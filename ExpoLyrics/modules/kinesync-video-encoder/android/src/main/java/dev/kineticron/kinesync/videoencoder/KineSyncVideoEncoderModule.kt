package dev.kineticron.kinesync.videoencoder

import android.media.Image
import android.media.MediaCodec
import android.media.MediaCodecInfo
import android.media.MediaFormat
import android.media.MediaMuxer
import android.net.Uri
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.typedarray.Uint8Array
import java.nio.ByteOrder
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.Executors

/** Turns frames drawn in JS into an H.264 MP4. There is never an audio track. */
class KineSyncVideoEncoderModule : Module() {
  // Encoding stays off the JS thread and keeps the frames in order.
  private val worker = Executors.newSingleThreadExecutor()
  @Volatile private var video: SilentVideo? = null
  private var failure: Throwable? = null

  private fun settle(promise: Promise, work: () -> Unit) = worker.execute {
    try {
      work()
      promise.resolve(null)
    } catch (error: Throwable) {
      promise.reject("ERR_VIDEO", error.message ?: "The video could not be made.", error)
    }
  }

  override fun definition() = ModuleDefinition {
    Name("KineSyncVideoEncoder")

    AsyncFunction("start") { uri: String, size: Int, fps: Int, bitrate: Int, promise: Promise ->
      settle(promise) {
        close()
        video = SilentVideo(requireNotNull(Uri.parse(uri).path), size, fps, bitrate)
      }
    }

    // Copies an RGBA frame, so JS can draw the next one into the same memory.
    Function("append") { pixels: Uint8Array ->
      val video = checkNotNull(video) { "The video is not open." }
      val frame = video.copy(pixels)
      worker.execute {
        if (failure == null) failure = runCatching { video.append(frame) }.exceptionOrNull()
      }
    }

    // Resolves once every appended frame is encoded, which keeps memory flat.
    AsyncFunction("ready") { promise: Promise -> settle(promise) { failure?.let { throw it } } }

    AsyncFunction("finish") { promise: Promise ->
      settle(promise) {
        try {
          failure?.let { throw it }
          checkNotNull(video) { "The video is not open." }.finish()
        } finally { close() }
      }
    }

    AsyncFunction("cancel") { promise: Promise -> settle(promise) { close() } }

    OnDestroy {
      worker.execute { close() }
      worker.shutdown()
    }
  }

  private fun close() {
    video?.release()
    video = null
    failure = null
  }
}

// Waits of 10 ms each before giving up, so Stop and the next video still work.
private const val STALLED = 1000

private class SilentVideo(path: String, private val size: Int, private val fps: Int, bitrate: Int) {
  private val codec = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_VIDEO_AVC)
  private val muxer: MediaMuxer
  private val info = MediaCodec.BufferInfo()
  private val spare = ConcurrentLinkedQueue<IntArray>()
  private val luma = ByteArray(size)
  private var track = -1
  private var frame = 0L

  init {
    try {
      codec.configure(MediaFormat.createVideoFormat(MediaFormat.MIMETYPE_VIDEO_AVC, size, size).apply {
        setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatYUV420Flexible)
        setInteger(MediaFormat.KEY_BIT_RATE, bitrate)
        setInteger(MediaFormat.KEY_FRAME_RATE, fps)
        setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, 1)
        setInteger(MediaFormat.KEY_COLOR_STANDARD, MediaFormat.COLOR_STANDARD_BT709)
        setInteger(MediaFormat.KEY_COLOR_RANGE, MediaFormat.COLOR_RANGE_LIMITED)
        setInteger(MediaFormat.KEY_COLOR_TRANSFER, MediaFormat.COLOR_TRANSFER_SDR_VIDEO)
      }, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
      codec.start()
      muxer = MediaMuxer(path, MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4)
    } catch (error: Throwable) {
      codec.release()
      throw error
    }
  }

  fun copy(pixels: Uint8Array): IntArray {
    require(pixels.byteLength == size * size * 4) { "The frame has the wrong size." }
    val frame = spare.poll() ?: IntArray(size * size)
    pixels.toDirectBuffer().order(ByteOrder.LITTLE_ENDIAN).asIntBuffer().get(frame)
    return frame
  }

  fun append(pixels: IntArray) {
    val index = inputIndex()
    // Read the length first: asking for the image retires the plain buffer.
    val length = checkNotNull(codec.getInputBuffer(index)).capacity()
    fill(checkNotNull(codec.getInputImage(index)) { "This phone cannot encode these frames." }, pixels)
    codec.queueInputBuffer(index, 0, length, frame++ * 1_000_000 / fps, 0)
    spare.offer(pixels)
    drain(false)
  }

  fun finish() {
    codec.queueInputBuffer(inputIndex(), 0, 0, frame * 1_000_000 / fps, MediaCodec.BUFFER_FLAG_END_OF_STREAM)
    drain(true)
    muxer.stop()
  }

  fun release() {
    runCatching { codec.stop() }
    codec.release()
    runCatching { muxer.release() }
  }

  private fun inputIndex(): Int {
    repeat(STALLED) {
      val index = codec.dequeueInputBuffer(10_000)
      if (index >= 0) return index
      drain(false)
    }
    error("The video encoder stopped responding.")
  }

  private fun drain(toEnd: Boolean) {
    var idle = 0
    while (true) {
      val index = codec.dequeueOutputBuffer(info, if (toEnd) 10_000 else 0)
      if (index == MediaCodec.INFO_TRY_AGAIN_LATER) {
        if (!toEnd) return
        check(++idle < STALLED) { "The video encoder stopped responding." }
      } else idle = 0
      if (index == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
        track = muxer.addTrack(codec.outputFormat)
        muxer.start()
      }
      if (index < 0) continue
      // The codec header already reached the muxer with the format.
      if (info.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG == 0 && info.size > 0) {
        muxer.writeSampleData(track, checkNotNull(codec.getOutputBuffer(index)), info)
      }
      codec.releaseOutputBuffer(index, false)
      if (info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM != 0) return
    }
  }

  /** RGBA to limited range BT.709, with color averaged over each 2 by 2 block. */
  private fun fill(image: Image, pixels: IntArray) {
    val (y, u, v) = image.planes
    for (row in 0 until size) {
      val from = row * size
      for (x in 0 until size) {
        val p = pixels[from + x]
        luma[x] = ((11966 * (p and 255) + 40254 * (p shr 8 and 255) + 4064 * (p shr 16 and 255) + 1081344) shr 16).toByte()
      }
      y.buffer.position(row * y.rowStride)
      y.buffer.put(luma, 0, size)
    }
    for (row in 0 until size / 2) for (x in 0 until size / 2) {
      val at = row * 2 * size + x * 2
      val a = pixels[at]
      val b = pixels[at + 1]
      val c = pixels[at + size]
      val d = pixels[at + size + 1]
      val red = (a and 255) + (b and 255) + (c and 255) + (d and 255)
      val green = (a shr 8 and 255) + (b shr 8 and 255) + (c shr 8 and 255) + (d shr 8 and 255)
      val blue = (a shr 16 and 255) + (b shr 16 and 255) + (c shr 16 and 255) + (d shr 16 and 255)
      u.buffer.put(row * u.rowStride + x * u.pixelStride,
        ((-6596 * red - 22188 * green + 28784 * blue + 33685504) shr 18).toByte())
      v.buffer.put(row * v.rowStride + x * v.pixelStride,
        ((28784 * red - 26145 * green - 2639 * blue + 33685504) shr 18).toByte())
    }
  }
}

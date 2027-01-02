import AVFoundation
import ExpoModulesCore

/// Turns frames drawn in JS into an H.264 MP4. There is never an audio track.
public final class KineSyncVideoEncoderModule: Module {
  // Encoding stays off the JS thread and keeps the frames in order.
  private let queue = DispatchQueue(label: "dev.kineticron.kinesync.video-encoder")
  private var video: SilentVideo?
  private var failure: Error?

  public func definition() -> ModuleDefinition {
    Name("KineSyncVideoEncoder")

    AsyncFunction("start") { (uri: URL, size: Int, fps: Int, bitrate: Int) in
      self.video?.writer.cancelWriting()
      self.failure = nil
      self.video = try SilentVideo(url: uri, size: size, fps: fps, bitrate: bitrate)
    }.runOnQueue(queue)

    // Copies a BGRA frame, so JS can draw the next one into the same memory.
    Function("append") { (pixels: Uint8Array) in
      guard let video = self.queue.sync(execute: { self.video }) else { throw VideoError("The video is not open.") }
      let buffer = try video.copy(pixels.rawPointer, count: pixels.byteLength)
      self.queue.async {
        guard self.failure == nil else { return }
        do { try video.append(buffer) } catch { self.failure = error }
      }
    }

    // Resolves once every appended frame is encoded, which keeps memory flat.
    AsyncFunction("ready") {
      if let failure = self.failure { throw failure }
    }.runOnQueue(queue)

    AsyncFunction("finish") { (promise: Promise) in
      guard let video = self.video, self.failure == nil else {
        promise.reject(self.failure ?? VideoError("The video is not open."))
        return
      }
      self.video = nil
      video.finish { error in
        if let error { promise.reject(error) } else { promise.resolve() }
      }
    }.runOnQueue(queue)

    AsyncFunction("cancel") { self.close() }.runOnQueue(queue)

    OnDestroy { self.queue.async { self.close() } }
  }

  private func close() {
    video?.writer.cancelWriting()
    video = nil
    failure = nil
  }
}

private final class VideoError: GenericException<String>, @unchecked Sendable {
  override var reason: String { param }
}

private final class SilentVideo {
  let writer: AVAssetWriter
  private let input: AVAssetWriterInput
  private let adaptor: AVAssetWriterInputPixelBufferAdaptor
  private let size: Int
  private let fps: CMTimeScale
  private var frame: CMTimeValue = 0

  init(url: URL, size: Int, fps: Int, bitrate: Int) throws {
    self.size = size
    self.fps = CMTimeScale(fps)
    try? FileManager.default.removeItem(at: url)
    writer = try AVAssetWriter(outputURL: url, fileType: .mp4)
    writer.shouldOptimizeForNetworkUse = true
    input = AVAssetWriterInput(mediaType: .video, outputSettings: [
      AVVideoCodecKey: AVVideoCodecType.h264,
      AVVideoWidthKey: size,
      AVVideoHeightKey: size,
      AVVideoCompressionPropertiesKey: [
        AVVideoAverageBitRateKey: bitrate,
        AVVideoExpectedSourceFrameRateKey: fps,
        AVVideoProfileLevelKey: AVVideoProfileLevelH264HighAutoLevel
      ] as [String: Any],
      AVVideoColorPropertiesKey: [
        AVVideoColorPrimariesKey: AVVideoColorPrimaries_ITU_R_709_2,
        AVVideoTransferFunctionKey: AVVideoTransferFunction_ITU_R_709_2,
        AVVideoYCbCrMatrixKey: AVVideoYCbCrMatrix_ITU_R_709_2
      ]
    ])
    input.expectsMediaDataInRealTime = false
    adaptor = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: input, sourcePixelBufferAttributes: [
      kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
      kCVPixelBufferWidthKey as String: size,
      kCVPixelBufferHeightKey as String: size,
      kCVPixelBufferIOSurfacePropertiesKey as String: [String: Any]()
    ])
    writer.add(input)
    guard writer.startWriting() else { throw writer.error ?? VideoError("The video could not be started.") }
    writer.startSession(atSourceTime: .zero)
  }

  func copy(_ pixels: UnsafeRawPointer, count: Int) throws -> CVPixelBuffer {
    let row = size * 4
    guard count == row * size else { throw VideoError("The frame has the wrong size.") }
    var created: CVPixelBuffer?
    if let pool = adaptor.pixelBufferPool { CVPixelBufferPoolCreatePixelBuffer(nil, pool, &created) }
    guard let buffer = created else { throw writer.error ?? VideoError("No memory for a video frame.") }
    CVPixelBufferLockBaseAddress(buffer, [])
    defer { CVPixelBufferUnlockBaseAddress(buffer, []) }
    guard let base = CVPixelBufferGetBaseAddress(buffer) else { throw VideoError("No memory for a video frame.") }
    let stride = CVPixelBufferGetBytesPerRow(buffer)
    for y in 0..<size { memcpy(base + y * stride, pixels + y * row, row) }
    return buffer
  }

  func append(_ buffer: CVPixelBuffer) throws {
    // ponytail: short sleeps on a private queue, requestMediaDataWhenReady if this ever shares one.
    let deadline = Date(timeIntervalSinceNow: 10)
    while !input.isReadyForMoreMediaData && writer.status == .writing && Date() < deadline { usleep(2000) }
    // AVFoundation stops the app when a frame reaches a writer that is not ready for it.
    guard writer.status == .writing, input.isReadyForMoreMediaData else {
      throw writer.error ?? VideoError("The video encoder stopped responding.")
    }
    guard adaptor.append(buffer, withPresentationTime: CMTime(value: frame, timescale: fps)) else {
      throw writer.error ?? VideoError("A video frame could not be saved.")
    }
    frame += 1
  }

  func finish(_ done: @escaping (Error?) -> Void) {
    guard writer.status == .writing else { return done(writer.error ?? VideoError("The video could not be saved.")) }
    writer.endSession(atSourceTime: CMTime(value: frame, timescale: fps))
    input.markAsFinished()
    writer.finishWriting { [writer] in
      done(writer.status == .completed ? nil : writer.error ?? VideoError("The video could not be saved."))
    }
  }
}

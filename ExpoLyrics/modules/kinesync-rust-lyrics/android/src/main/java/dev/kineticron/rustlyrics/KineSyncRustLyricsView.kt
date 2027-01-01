package dev.kineticron.rustlyrics

import android.content.Context
import android.graphics.Color
import android.graphics.SurfaceTexture
import android.os.Handler
import android.os.Looper
import android.view.Choreographer
import android.view.TextureView
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.Promise
import expo.modules.kotlin.viewevent.EventDispatcher
import expo.modules.kotlin.views.ExpoView
import org.json.JSONObject
import kotlin.math.ceil

/**
 * Parity port of the Swift view. TextureView hosts a transparent Vulkan surface,
 * Choreographer replaces CADisplayLink, and all Rust work stays on the shared worker.
 */
class KineSyncRustLyricsView(context: Context, appContext: AppContext) : ExpoView(context, appContext),
  TextureView.SurfaceTextureListener, Choreographer.FrameCallback {
  private val onStatus by EventDispatcher<Map<String, Any?>>()
  private val onMetrics by EventDispatcher<Map<String, Any?>>()
  private val main = Handler(Looper.getMainLooper())
  private val textureView = TextureView(context)
  private var owner: RustOwner? = null
  private var texture: SurfaceTexture? = null

  private var session = 0L
  private var generation = 0L
  private var sequence = 0L
  private var reportedWakeSequence = 0L
  private var track = ""
  private var trackId = ""
  private var renderEpoch = 0L
  private var anchor: Anchor? = null
  private var enabled = true
  // Desired follow ownership, replayed when the owner is created or the track changes.
  private var following = true
  // One JS epoch orders follow commands and owns any drag on this generation.
  private var ownershipEpoch = 0L
  private var gestureEpoch = -1L
  private var dragging = false
  private var releasePending = false
  private var foreground = true
  private var attached = false
  private var busy = false
  private var dirty = true
  private var frameRevision = 0L
  private var retryCount = 0
  private var retryBlocked = false
  private var retryWork: Runnable? = null
  private var displayedGeneration = -1L
  private var surfaceWaiting = false
  private var failed = false
  private var animating = false
  private var resumePending = false
  private var nextCueNativeMs = -1.0
  private var cueWork: Runnable? = null
  private var cueDeadline = -1.0
  private var callbackPosted = false

  private var callbacks = 0L
  private var submitted = 0L
  private var idle = 0L
  private var busyCallbacks = 0L
  private var inactive = 0L
  private var noDrawable = 0L
  private var presentCalls = 0L
  private var missedEstimate = 0L
  private var windowStart = 0.0
  private var windowCallbacks = 0L
  private var windowPresent = 0L
  private var windowBusy = 0L
  private var windowMissed = 0L
  private var previousFrameNs = 0L
  private var previousStepNs = 0L
  private var lastDrawNs = 0L
  /** Battery saver. Off means lyrics use the full refresh rate of the screen. */
  var limitTo60Fps = false
  private var tickMs = 0.0
  private var intervalMs = 0.0
  private var requestedHz = 0.0
  // Runs when a detach was not followed by a reattach, or the texture was lost some other way.
  private val retireSurface = Runnable { if (!attached || textureView.surfaceTexture !== texture) releaseOwner() }

  private val density get() = resources.displayMetrics.density

  companion object {
    private val retryDelays = longArrayOf(100, 200, 400, 800)
    // Just under one 60 Hz refresh, so draws stay a whole number of refreshes apart:
    // 60 a second on a 60 or 120 Hz screen, 45 on 90 Hz, 48 on 144 Hz.
    private const val SAVER_GAP_NS = 15_000_000L
  }

  init {
    clipChildren = true
    setBackgroundColor(Color.TRANSPARENT)
    textureView.isOpaque = false
    updatePresentationVisibility()
    textureView.surfaceTextureListener = this
    addView(textureView, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT))
  }

  // React Native does not lay out natively added children; size the texture to this view.
  override fun onLayout(changed: Boolean, l: Int, t: Int, r: Int, b: Int) {
    val w = r - l; val h = b - t
    textureView.measure(MeasureSpec.makeMeasureSpec(w, MeasureSpec.EXACTLY), MeasureSpec.makeMeasureSpec(h, MeasureSpec.EXACTLY))
    textureView.layout(0, 0, w, h)
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    attached = true; foreground = windowVisibility == VISIBLE
    // React reparents this view on track changes. Reuse the surface and engine it had before the detach.
    texture?.let { if (owner != null && textureView.surfaceTexture == null) textureView.setSurfaceTexture(it) }
    markDirty(); refresh(); lifecycle()
  }
  override fun onDetachedFromWindow() {
    super.onDetachedFromWindow()
    attached = false
    updatePresentationVisibility()
    clearGesture()
    Choreographer.getInstance().removeFrameCallback(this); callbackPosted = false
    cancelRetry(); cancelCue()
    owner?.setVisible(false)
    // A frame may still be on the worker. Only its result clears busy, or the next draw would overlap it.
    animating = false
  }
  override fun onWindowVisibilityChanged(visibility: Int) {
    super.onWindowVisibilityChanged(visibility)
    foreground = visibility == VISIBLE
    if (foreground) { markDirty(); refresh() }
    lifecycle()
  }
  override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) {
    super.onSizeChanged(w, h, oldw, oldh)
    markDirty(); refresh(); lifecycle()
  }

  // TextureView surface lifecycle. One owner per SurfaceTexture.
  override fun onSurfaceTextureAvailable(st: SurfaceTexture, w: Int, h: Int) {
    if (owner != null) releaseOwner()
    texture = st
    session++
    val epoch = session
    displayedGeneration = -1L
    surfaceWaiting = false
    failed = false; updatePresentationVisibility(); markDirty()
    owner = RustOwner(context, st) { event -> handleEvent(event, epoch) }
    refresh(); lifecycle()
  }
  override fun onSurfaceTextureSizeChanged(st: SurfaceTexture, w: Int, h: Int) { markDirty(); refresh(); lifecycle() }
  override fun onSurfaceTextureDestroyed(st: SurfaceTexture): Boolean {
    Choreographer.getInstance().removeFrameCallback(this); callbackPosted = false
    cancelRetry(); cancelCue()
    clearGesture()
    animating = false
    displayedGeneration = -1L
    updatePresentationVisibility()
    if (owner == null) { st.release(); texture = null }
    else { main.removeCallbacks(retireSurface); main.postDelayed(retireSurface, 500) }
    // Owner releases the texture after kr_destroy, so the view must not.
    return false
  }
  private fun releaseOwner() {
    owner?.dispose(); owner = null; texture = null
    session++; busy = false; animating = false
    displayedGeneration = -1L
    updatePresentationVisibility()
  }
  override fun onSurfaceTextureUpdated(st: SurfaceTexture) {}

  private fun handleEvent(event: Map<String, Any?>, epoch: Long) {
    if (session != epoch || (event["generation"] as? Long) != generation) return
    if (event["state"] == "metrics") {
      val elapsed = RustBridge.nowMs() / 1000 - windowStart
      if (elapsed < 1) return
      val m = HashMap(event)
      m["uiTickMs"] = tickMs; m["displayIntervalMs"] = intervalMs
      m["callbackTotal"] = callbacks; m["submitted"] = submitted; m["idle"] = idle; m["busy"] = busyCallbacks
      m["inactive"] = inactive; m["noDrawable"] = noDrawable; m["missedObservedIntervalsEstimate"] = missedEstimate
      m["requestedHz"] = requestedHz; m["windowSeconds"] = elapsed
      m["deliveredCallbackHz"] = (callbacks - windowCallbacks) / elapsed
      m["busyCallbacksInWindow"] = busyCallbacks - windowBusy
      m["missedIntervalsInWindow"] = missedEstimate - windowMissed
      m["presentCallRate"] = (presentCalls - windowPresent) / elapsed
      windowStart = RustBridge.nowMs() / 1000
      windowCallbacks = callbacks; windowPresent = presentCalls; windowBusy = busyCallbacks; windowMissed = missedEstimate
      onMetrics(m)
    } else {
      if (event["state"] == "error") {
        displayedGeneration = -1L
        failed = true; updatePresentationVisibility()
        Choreographer.getInstance().removeFrameCallback(this); callbackPosted = false
      }
      if (event["state"] == "ready") { markDirty(); lifecycle() }
      onStatus(event)
    }
  }

  fun setTrack(value: String) {
    if (value.length > 2_000_000) return
    val packet = try { JSONObject(value) } catch (_: Exception) { return }
    val id = try { packet.getLong("generation") } catch (_: Exception) { return }
    if (id <= generation) return
    val nextTrackId = try { packet.getString("track_id") } catch (_: Exception) { return }
    val nextEpoch = packet.optLong("render_epoch", 0L)
    generation = id; sequence = 0; anchor = null; animating = false
    reportedWakeSequence = 0L
    ownershipEpoch = 0
    clearGesture()
    // Only a track identity change restores follow. Translation, credit and
    // layout revisions keep the user's manual ownership.
    if (nextTrackId != trackId || nextEpoch != renderEpoch) {
      trackId = nextTrackId
      renderEpoch = nextEpoch
      displayedGeneration = -1L
      following = true
    }
    surfaceWaiting = false
    failed = false; updatePresentationVisibility()
    track = value; markDirty(); refresh(); lifecycle()
  }
  fun copyLayout(promise: Promise) {
    val o = owner ?: return promise.reject("ERR_RUST_LAYOUT", "Rust owner unavailable", null)
    o.copyLayout { r -> if (r != null) promise.resolve(r) else promise.reject("ERR_RUST_LAYOUT", "No prepared Rust layout receipt", null) }
  }
  // The return value advertises receipt support. Only wakeDrawAccepted acknowledges a draw.
  fun setAnchor(value: String): Boolean {
    val next = try {
      val j = JSONObject(value)
      Anchor(j.getLong("generation"), j.getLong("sequence"), j.getDouble("positionMs"), j.getDouble("nativeMs"),
        j.getBoolean("playing"), j.getDouble("rate"), j.getBoolean("snap"), j.optLong("wakeID").takeIf { it > 0 })
    } catch (_: Exception) {
      displayedGeneration = -1L
      failed = true; updatePresentationVisibility(); lifecycle()
      onStatus(mapOf("state" to "error", "generation" to generation, "message" to "Invalid Rust playback anchor"))
      return true
    }
    if (next.generation != generation || next.sequence <= sequence) return true
    sequence = next.sequence; anchor = next; markDirty()
    owner?.setAnchor(next)
    lifecycle()
    return true
  }
  fun setActive(value: Boolean) {
    enabled = value
    if (value) { markDirty(); refresh() }
    lifecycle()
  }
  private fun advanceOwnership(epoch: Double, commandGeneration: Double): Boolean {
    if (commandGeneration != generation.toDouble() || !epoch.isFinite()) return false
    val nextEpoch = epoch.toLong()
    if (nextEpoch <= ownershipEpoch) return false
    ownershipEpoch = nextEpoch
    return true
  }
  private fun clearGesture() {
    gestureEpoch = -1L
    dragging = false
    releasePending = false
  }
  fun setFollowing(value: Boolean, epoch: Double, commandGeneration: Double, gesture: Boolean) {
    if (!advanceOwnership(epoch, commandGeneration)) return
    clearGesture()
    if (gesture && !value) gestureEpoch = ownershipEpoch
    following = value
    owner?.setFollowing(value, generation); markDirty(); lifecycle()
  }
  fun reserveTouchEpoch(value: Boolean, epoch: Double, commandGeneration: Double) {
    if (!advanceOwnership(epoch, commandGeneration)) return
    val releaseMayHaveChangedFollow = releasePending || following != value
    clearGesture()
    // A reveal touch preserves JS follow intent. Reapply it only when the
    // preceding release may already have changed the worker's follow state.
    if (releaseMayHaveChangedFollow) {
      following = value
      owner?.setFollowing(value, generation); markDirty(); lifecycle()
    }
  }
  private fun ownsGesture(epoch: Double, commandGeneration: Double): Boolean =
    attached && !failed && gestureEpoch > 0 && epoch == gestureEpoch.toDouble() &&
      commandGeneration == generation.toDouble()

  fun scrollBy(dy: Double, epoch: Double, commandGeneration: Double) {
    if (!ownsGesture(epoch, commandGeneration) || !dy.isFinite() || dy == 0.0) return
    val o = owner ?: return
    dragging = true
    o.scrollBy(dy, generation); markDirty(); lifecycle()
  }
  fun fling(v: Double, epoch: Double, commandGeneration: Double) {
    if (!ownsGesture(epoch, commandGeneration) || !v.isFinite() || !dragging) return
    val o = owner ?: return
    val releaseSession = session
    val releaseGeneration = generation
    val releaseEpoch = ownershipEpoch
    clearGesture()
    releasePending = true
    o.fling(v, RustBridge.nowMs(), releaseGeneration) { resumed ->
      if (session == releaseSession && generation == releaseGeneration &&
        ownershipEpoch == releaseEpoch && releasePending && !failed) {
        releasePending = false
        if (resumed) {
          following = true
          onStatus(mapOf("state" to "follow", "generation" to releaseGeneration,
            "ownershipEpoch" to releaseEpoch,
            "message" to "Auto-follow resumed near the active line"))
        }
      }
    }
    markDirty(); lifecycle()
  }
  fun hitTest(x: Double, y: Double, promise: Promise) {
    if (!x.isFinite() || !y.isFinite()) return promise.reject("ERR_RUST_HIT", "Invalid lyric hit-test point", null)
    val o = owner ?: return promise.resolve(-1)
    if (displayedGeneration != generation || textureView.alpha == 0f) {
      return promise.resolve(if (renderEpoch != 0L) mapOf("unavailable" to true) else -1)
    }
    val requestedGeneration = generation
    val requestedSession = session
    o.hitTest(x, y, requestedGeneration) {
      if (failed || session != requestedSession || generation != requestedGeneration || displayedGeneration != requestedGeneration) {
        promise.resolve(-1)
      } else {
        promise.resolve(when (it) {
          -5 -> if (renderEpoch != 0L) mapOf("unavailable" to true) else -1
          -6 -> -5 // Provider link in the JS gesture protocol.
          else -> it
        })
      }
    }
  }

  private fun refresh() {
    if (!attached || !foreground || !enabled || failed) return
    val o = owner ?: return
    val d = density
    o.update(track, generation, renderEpoch, anchor, width, height, d)
    // The worker may have recaptured already while the result is in flight.
    if (!releasePending) o.setFollowing(following, generation)
  }

  // Alpha preserves the TextureView surface while inactive. Every presentation,
  // including a late worker completion, must pass the current lifecycle gate.
  private fun updatePresentationVisibility() {
    val presentable = attached && foreground && enabled && !failed &&
      owner != null && displayedGeneration >= 0
    textureView.alpha = if (presentable) 1f else 0f
  }

  private fun lifecycle() {
    updatePresentationVisibility()
    val visible = attached && foreground && enabled && !failed && width > 0 && height > 0 && owner != null
    owner?.setVisible(visible)
    if (!visible) { cancelRetry(); cancelCue(); resumePending = false }
    if (visible && retryWork == null && !retryBlocked && (dirty || animating)) {
      cancelCue()
      if (!callbackPosted) {
        val hz = display?.refreshRate?.toDouble() ?: 60.0
        requestedHz = hz
        windowStart = RustBridge.nowMs() / 1000
        windowCallbacks = callbacks; windowPresent = presentCalls; windowBusy = busyCallbacks; windowMissed = missedEstimate
        callbackPosted = true
        Choreographer.getInstance().postFrameCallback(this)
      }
    } else {
      Choreographer.getInstance().removeFrameCallback(this); callbackPosted = false
      previousFrameNs = 0; previousStepNs = 0
      if (visible && !busy && retryWork == null && !retryBlocked) {
        resumePending = anchor?.playing == true && (anchor?.rate ?: 0.0) > 0
        scheduleCue()
      }
    }
  }

  private fun cancelCue() { cueWork?.let { main.removeCallbacks(it) }; cueWork = null; cueDeadline = -1.0 }
  private fun cancelRetry() { retryWork?.let { main.removeCallbacks(it) }; retryWork = null }

  private fun scheduleCue() {
    val a = anchor
    if (!nextCueNativeMs.isFinite() || nextCueNativeMs < 0 || a?.playing != true || a.rate <= 0) { cancelCue(); return }
    if (cueWork != null && cueDeadline == nextCueNativeMs) return
    cancelCue()
    val deadline = nextCueNativeMs
    val revision = frameRevision
    val epoch = session
    val hz = display?.refreshRate?.toDouble() ?: 60.0
    val delay = maxOf(0.0, deadline - RustBridge.nowMs() - 1000 / hz).toLong()
    val work = object : Runnable {
      override fun run() {
        val an = anchor
        if (session != epoch || frameRevision != revision || nextCueNativeMs != deadline || cueDeadline != deadline ||
          cueWork !== this || !attached || !foreground || !enabled || failed || an?.playing != true || an.rate <= 0) return
        cancelCue(); markDirty(); lifecycle()
      }
    }
    cueDeadline = deadline; cueWork = work
    main.postDelayed(work, delay)
  }

  override fun doFrame(frameTimeNanos: Long) {
    callbackPosted = false
    val start = System.nanoTime()
    try { tick(frameTimeNanos) } finally { tickMs = (System.nanoTime() - start) / 1e6 }
  }

  private fun tick(frameNs: Long) {
    callbacks++
    if (!attached || !foreground || !enabled || failed || retryBlocked || retryWork != null) { inactive++; lifecycle(); return }
    if (previousFrameNs > 0) {
      val gap = frameNs - previousFrameNs
      intervalMs = gap / 1e6
      if (previousStepNs > 0) missedEstimate += maxOf(0.0, Math.rint(gap.toDouble() / previousStepNs) - 1).toLong()
    }
    previousFrameNs = frameNs
    val periodNs = (1e9 / (display?.refreshRate?.toDouble() ?: 60.0)).toLong()
    previousStepNs = periodNs
    // Keep the loop alive for the next vsync while work is pending.
    if (busy) { busyCallbacks++; repost(); return }
    if (!dirty && !animating) { idle++; lifecycle(); return }
    val o = owner ?: run { inactive++; return }
    if (limitTo60Fps && frameNs - lastDrawNs < SAVER_GAP_NS) { repost(); return }
    lastDrawNs = frameNs
    busy = true; dirty = false; submitted++
    val epoch = session
    val requestedRevision = frameRevision
    val resumeStepMs = if (resumePending) periodNs / 1e6 else 0.0
    resumePending = false
    o.draw((frameNs + periodNs) / 1e6, resumeStepMs) { r -> onFrame(r, epoch, requestedRevision, resumeStepMs) }
    repost()
  }

  private fun repost() {
    if (!callbackPosted && attached) { callbackPosted = true; Choreographer.getInstance().postFrameCallback(this) }
  }

  private fun onFrame(r: FrameResult, epoch: Long, requestedRevision: Long, resumeStepMs: Double) {
    if (session != epoch) return
    busy = false
    if (failed) return
    if (r.status == 0) presentCalls++
    if (r.status == 2) noDrawable++
    if (r.status == 3) dirty = true
    if (frameRevision != requestedRevision || r.generation != generation) { lifecycle(); return }
    animating = r.animating
    if (r.status != 0 && resumeStepMs > 0) resumePending = true
    when (r.status) {
      3 -> {}
      2 -> scheduleRetry(requestedRevision, epoch)
      1 -> retryBlocked = true
      0 -> {
        nextCueNativeMs = r.nextCueMs
        retryCount = 0
        val wake = r.wakeAnchor
        if (attached && foreground && enabled && wake != null && wake.wakeID != null &&
            anchor?.wakeID == wake.wakeID && sequence == wake.sequence && reportedWakeSequence != wake.sequence) {
          reportedWakeSequence = wake.sequence
          onStatus(mapOf("state" to "wakeDrawAccepted", "generation" to r.generation,
              "wakeID" to wake.wakeID, "sequence" to wake.sequence))
        }
        if (surfaceWaiting || displayedGeneration != r.generation) {
          surfaceWaiting = false; displayedGeneration = r.generation
          onStatus(mapOf("state" to "presented", "generation" to r.generation, "message" to "Rust submitted a present call for the current track"))
        }
      }
    }
    lifecycle()
  }

  private fun markDirty() {
    cancelCue(); nextCueNativeMs = -1.0
    dirty = true; frameRevision++; retryCount = 0; retryBlocked = false; cancelRetry()
  }

  private fun scheduleRetry(revision: Long, epoch: Long) {
    dirty = true
    if (retryCount >= retryDelays.size) {
      retryBlocked = true; surfaceWaiting = true; updatePresentationVisibility()
      onStatus(mapOf("state" to "waiting", "generation" to generation,
        "message" to "Rust surface unavailable after bounded retries. Resume, seek, resize or recreate to retry."))
      return
    }
    val delay = retryDelays[retryCount++]
    val work = object : Runnable {
      override fun run() {
        if (session != epoch || frameRevision != revision || !attached || !foreground || !enabled || failed) return
        retryWork = null; lifecycle()
      }
    }
    retryWork = work
    main.postDelayed(work, delay)
  }
}

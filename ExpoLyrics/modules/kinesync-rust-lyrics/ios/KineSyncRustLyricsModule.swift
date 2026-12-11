import CoreText
import ExpoModulesCore
import QuartzCore
import UIKit
import WebKit
import KineSyncLyrics

public final class KineSyncRustLyricsModule: Module {
  private static let spotifyTokenURL = URL(string: "https://open.spotify.com/api/token")!

  private static func isSpotifyAuthCookie(_ cookie: HTTPCookie) -> Bool {
    let domain = cookie.domain.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "."))
    return ["sp_dc", "sp_key"].contains(cookie.name) &&
      ["spotify.com", "open.spotify.com", "accounts.spotify.com"].contains(domain)
  }

  private static func matchesSpotifyTokenURL(_ cookie: HTTPCookie, now: Date) -> Bool {
    let url = spotifyTokenURL
    guard cookie.name == "sp_dc", let host = url.host,
          !cookie.isSecure || url.scheme == "https",
          cookie.expiresDate.map({ $0 > now }) ?? true else { return false }
    let domain = cookie.domain.lowercased()
    guard host == domain || (domain.hasPrefix(".") && (host == String(domain.dropFirst()) || host.hasSuffix(domain))) else {
      return false
    }
    let path = cookie.path
    return url.path == path || (url.path.hasPrefix(path) && (path.hasSuffix("/") || url.path.dropFirst(path.count).first == "/"))
  }

  public func definition() -> ModuleDefinition {
    Name("KineSyncRustLyrics")
    AsyncFunction("spotifyLoginCookie") { (promise: Promise) in
      WKWebsiteDataStore.default().httpCookieStore.getAllCookies { cookies in
        let now = Date()
        let matching = cookies.filter { Self.matchesSpotifyTokenURL($0, now: now) }
        // Prefer longer paths, then creation order when Foundation supplies it.
        let creationKey = HTTPCookiePropertyKey(rawValue: "Created")
        let cookie = matching.enumerated().min { lhs, rhs in
          if lhs.element.path.count != rhs.element.path.count {
            return lhs.element.path.count > rhs.element.path.count
          }
          if let left = lhs.element.properties?[creationKey] as? NSNumber,
             let right = rhs.element.properties?[creationKey] as? NSNumber,
             left.doubleValue != right.doubleValue {
            return left.doubleValue < right.doubleValue
          }
          return lhs.offset < rhs.offset
        }
        promise.resolve(cookie?.element.value)
      }
    }.runOnQueue(.main)
    AsyncFunction("clearSpotifyLoginCookie") { (promise: Promise) in
      let webKit = WKWebsiteDataStore.default().httpCookieStore
      let shared = HTTPCookieStorage.shared
      func clearSharedCookies() {
        for cookie in shared.cookies ?? [] where Self.isSpotifyAuthCookie(cookie) {
          shared.deleteCookie(cookie)
        }
      }
      clearSharedCookies()
      webKit.getAllCookies { cookies in
        let group = DispatchGroup()
        for cookie in cookies where Self.isSpotifyAuthCookie(cookie) {
          group.enter()
          webKit.delete(cookie) { group.leave() }
        }
        group.notify(queue: .main) {
          clearSharedCookies()
          webKit.getAllCookies { remaining in
            if remaining.contains(where: Self.isSpotifyAuthCookie) ||
                (shared.cookies ?? []).contains(where: Self.isSpotifyAuthCookie) {
              promise.reject("ERR_SPOTIFY_COOKIE_CLEAR", "Spotify login cookies could not be cleared.")
            } else {
              promise.resolve(nil)
            }
          }
        }
      }
    }.runOnQueue(.main)
    AsyncFunction("diagnosticActivateRuntime") { (id: String) in
      MainActor.assumeIsolated { DeviceViewDiagnostics.activateRuntime(id) }
    }.runOnQueue(.main)
    AsyncFunction("diagnosticActivateLogin") { (token: String, active: Bool) in
      MainActor.assumeIsolated { DeviceViewDiagnostics.activateLogin(token, active: active) }
    }.runOnQueue(.main)
    AsyncFunction("diagnosticWebViewDocument") { (promise: Promise) in
      MainActor.assumeIsolated { DeviceViewDiagnostics.readDocument(promise) }
    }.runOnQueue(.main)
    AsyncFunction("diagnosticViewSnapshot") { () -> [Int] in
      MainActor.assumeIsolated { DeviceViewDiagnostics.snapshot() }
    }.runOnQueue(.main)
    Function("abiVersion") { kr_abi_version() }
    Function("contentTransitionAvailable") { true }
    Function("monotonicMs") { CACurrentMediaTime() * 1000 }
    #if DEBUG
    Function("devTuningAvailable") { kr_dev_tuning_available() }
    Function("frameTraceAvailable") { kr_frame_trace_available() }
    Function("startRotationTrace") { RotationTrace.shared.start() }
    Function("hasRotationTrace") { RotationTrace.shared.hasCapture }
    AsyncFunction("exportRotationTrace") { () -> String in RotationTrace.shared.export() }
    #endif
    View(KineSyncRustLyricsView.self) {
      #if DEBUG
      Events("onStatus", "onFrameTrace", "onFrameTraceReset", "onDevTuningOwner")
      #else
      Events("onStatus")
      #endif
      Prop("diagnosticScope") { (view: KineSyncRustLyricsView, value: String?) in
        view.setDiagnosticScope(value)
      }
      Prop("trackJson") { (view: KineSyncRustLyricsView, value: String) in view.setTrack(value) }
      Prop("active") { (view: KineSyncRustLyricsView, value: Bool) in view.setActive(value) }
      #if DEBUG
      Prop("traceSession") { (view: KineSyncRustLyricsView, value: String) in view.setFrameTrace(value) }
      Prop("tracePanelVisible") { (view: KineSyncRustLyricsView, value: Bool) in view.setTracePanelVisible(value) }
      AsyncFunction("getDevTuningOwner") { (view: KineSyncRustLyricsView) in
        MainActor.assumeIsolated { view.devTuningOwnerState() }
      }
      AsyncFunction("applyDevTuning") { (view: KineSyncRustLyricsView, sequence: Double, value: String, session: Double, promise: Promise) in
        MainActor.assumeIsolated { view.applyDevTuning(sequence, value, session, promise) }
      }
      AsyncFunction("exportFrameTrace") { (view: KineSyncRustLyricsView, session: String, promise: Promise) in
        MainActor.assumeIsolated { view.exportFrameTrace(session, promise) }
      }
      AsyncFunction("copyLayout") { (view: KineSyncRustLyricsView, promise: Promise) in
        MainActor.assumeIsolated { view.copyLayout(promise) }
      }
      #endif
      AsyncFunction("setAnchor") { (view: KineSyncRustLyricsView, value: String) in
        // Expo's ViewDefinitionBuilder routes owner AsyncFunctions to main.
        MainActor.assumeIsolated { view.setAnchor(value) }
      }
      AsyncFunction("setFollowing") { (view: KineSyncRustLyricsView, value: Bool, epoch: Double, generation: Double, gesture: Bool) in
        MainActor.assumeIsolated { view.setFollowing(value, epoch: epoch, generation: generation, gesture: gesture) }
      }
      AsyncFunction("scrollBy") { (view: KineSyncRustLyricsView, dy: Double) in
        MainActor.assumeIsolated { view.scrollBy(dy) }
      }
      AsyncFunction("fling") { (view: KineSyncRustLyricsView, velocity: Double) in
        MainActor.assumeIsolated { view.fling(velocity) }
      }
      AsyncFunction("hitTest") { (view: KineSyncRustLyricsView, x: Double, y: Double, promise: Promise) in
        MainActor.assumeIsolated { view.hitTest(x, y, promise) }
      }
    }
  }
}

private struct Anchor: Decodable, Sendable {
  let generation: UInt64
  let sequence: UInt64
  let positionMs: Double
  let nativeMs: Double
  let playing: Bool
  let rate: Double
  let snap: Bool
  let wakeID: UInt64?
}
private struct TrackIdentity: Decodable {
  let generation: UInt64
  let track_id: String
  let render_epoch: UInt64?
}
private struct TraceFrameRequest: Sendable {
  let token: UInt64
  let id: UInt64
  let segment: UInt64
}
#if DEBUG
private struct TraceCapture: Sendable {
  let token: UInt64
  let generation: UInt64
  let surface: UInt64
  let startedMs: Double
  let session: String
}

// One process-local capture survives both the old view and its Rust owner.
// The lock protects bounded value snapshots only. Export never enters Rust.
private final class RotationTrace: @unchecked Sendable {
  struct Identity: Hashable, Sendable {
    let view: UInt64
    let owner: UInt64
    let session: UInt64
  }

  enum Operation: String, Hashable, Sendable {
    case input, create, resize, track, anchor, draw, destroy, traceSummary
  }

  struct Job: Hashable, Sendable {
    let identity: Identity
    let operation: Operation
    let request: UInt64
    let revision: UInt64?
  }

  private struct Progress {
    let phase: String
    let monotonicMs: Double
    let result: Int32?

    var isRunning: Bool { phase == "start" || phase == "render" || phase == "metrics" }
  }

  private struct WorkSnapshot {
    let jobs: [Job: Progress]
    let dropped: Int

    func rows(relativeTo started: Double) -> [[String: Any]] {
      jobs.sorted { $0.value.monotonicMs < $1.value.monotonicMs }.map { job, state in
        var fields: [String: Any] = [
          "operation": job.operation.rawValue, "phase": state.phase, "atMs": state.monotonicMs - started,
          "view": job.identity.view, "owner": job.identity.owner, "session": job.identity.session, "request": job.request
        ]
        if let revision = job.revision { fields["requestedRevision"] = revision }
        if let result = state.result { fields["result"] = result }
        return fields
      }
    }
  }

  private struct Ring {
    private var rows: [[String: Any]]
    private(set) var total = 0

    init(capacity: Int) { rows = [[String: Any]](repeating: [:], count: capacity) }

    mutating func append(_ row: [String: Any]) {
      rows[total % rows.count] = row
      total += 1
    }

    var dropped: Int { max(0, total - rows.count) }
    var snapshot: [[String: Any]] { (dropped..<total).map { rows[$0 % rows.count] } }
  }

  static let shared = RotationTrace()
  private let lock = NSLock()
  private var nextID: UInt64 = 0
  private var captureID: UInt64?
  private var started = 0.0
  private var stopped: Double?
  private var critical = Ring(capacity: 192)
  private var recurring = Ring(capacity: 64)
  // Live progress is maintained even with capture off. Capture only snapshots
  // this bounded table and controls whether event rows are collected.
  private var liveJobs: [Job: Progress] = [:]
  private var droppedLiveJobs = 0
  private var workAtStart = WorkSnapshot(jobs: [:], dropped: 0)
  private var workAtStop: WorkSnapshot?
  private var lastSample: [String: (owner: UInt64, atMs: Double)] = [:]

  func makeID() -> UInt64 {
    lock.lock(); defer { lock.unlock() }
    nextID &+= 1
    return nextID
  }

  var hasCapture: Bool {
    lock.lock(); defer { lock.unlock() }
    return captureID != nil
  }

  func start() {
    lock.lock(); defer { lock.unlock() }
    nextID &+= 1
    captureID = nextID
    started = CACurrentMediaTime() * 1000
    stopped = nil
    critical = Ring(capacity: 192)
    recurring = Ring(capacity: 64)
    workAtStart = WorkSnapshot(jobs: liveJobs, dropped: droppedLiveJobs)
    workAtStop = nil
    lastSample.removeAll(keepingCapacity: true)
  }

  private func stop(at duration: Double) {
    stopped = duration
    workAtStop = WorkSnapshot(jobs: liveJobs, dropped: droppedLiveJobs)
  }

  private func elapsed(at now: Double) -> Double? {
    guard captureID != nil, stopped == nil else { return nil }
    let duration = now - started
    guard duration < 120_000 else { stop(at: 120_000); return nil }
    return duration
  }

  private func append(_ event: String, identity: Identity, at now: Double, sampled: Bool,
                      _ fields: () -> [String: Any]) {
    if sampled {
      if let last = lastSample[event], last.owner == identity.owner, now - last.atMs < 500 { return }
      lastSample[event] = (identity.owner, now)
    }
    var row = fields()
    row["event"] = event
    row["atMs"] = now
    row["view"] = identity.view
    row["owner"] = identity.owner
    row["session"] = identity.session
    if sampled { recurring.append(row) } else { critical.append(row) }
  }

  func event(_ event: String, identity: Identity, sampled: Bool = false, _ fields: () -> [String: Any]) {
    lock.lock(); defer { lock.unlock() }
    guard let now = elapsed(at: CACurrentMediaTime() * 1000) else { return }
    append(event, identity: identity, at: now, sampled: sampled, fields)
  }

  private func updateLiveProgress(_ phase: String, job: Job, at now: Double, terminal: Bool, result: Int32?) {
    if terminal {
      liveJobs.removeValue(forKey: job)
      return
    }
    if liveJobs[job] == nil, liveJobs.count >= 32 {
      // An old running operation may be blocking every new owner. Let queued
      // work or an already-posted callback take the eviction instead.
      droppedLiveJobs += 1
      guard let oldest = liveJobs.lazy
        .filter({ !$0.value.isRunning })
        .min(by: { $0.value.monotonicMs < $1.value.monotonicMs })?.key else { return }
      liveJobs.removeValue(forKey: oldest)
    }
    liveJobs[job] = Progress(phase: phase, monotonicMs: now, result: result)
  }

  func phase(_ phase: String, job: Job, sampled: Bool = false, terminal: Bool = false, result: Int32? = nil,
             _ fields: () -> [String: Any] = { [:] }) {
    lock.lock(); defer { lock.unlock() }
    let now = CACurrentMediaTime() * 1000
    let duration = elapsed(at: now)
    updateLiveProgress(phase, job: job, at: now, terminal: terminal, result: result)
    guard let duration else { return }
    append("\(job.operation.rawValue).\(phase)", identity: job.identity, at: duration, sampled: sampled) {
      var row = fields()
      row["request"] = job.request
      if let revision = job.revision { row["requestedRevision"] = revision }
      if let result { row["result"] = result }
      return row
    }
  }

  func export() -> String {
    lock.lock()
    guard let captureID else { lock.unlock(); return "" }
    if stopped == nil { stop(at: min(120_000, CACurrentMediaTime() * 1000 - started)) }
    guard let duration = stopped, let finalWork = workAtStop else { lock.unlock(); return "" }
    let initialWork = workAtStart
    let origin = started
    var events = critical.snapshot
    var samples = recurring.snapshot
    var droppedEvents = critical.dropped
    var droppedSamples = recurring.dropped
    lock.unlock()

    let initialProgress = initialWork.rows(relativeTo: origin)
    let progress = finalWork.rows(relativeTo: origin)
    while true {
      let payload: [String: Any] = [
        "version": 1, "capture": captureID, "durationMs": duration, "events": events, "samples": samples,
        "inFlightAtStart": initialProgress, "inFlight": progress, "droppedEvents": droppedEvents, "droppedSamples": droppedSamples,
        "droppedInFlightBeforeStart": initialWork.dropped, "droppedInFlight": finalWork.dropped - initialWork.dropped
      ]
      guard let data = try? JSONSerialization.data(withJSONObject: payload) else { return "" }
      if data.count <= 192 * 1024 { return String(decoding: data, as: UTF8.self) }
      if !samples.isEmpty {
        let remove = min(16, samples.count)
        samples.removeFirst(remove)
        droppedSamples += remove
      } else if !events.isEmpty {
        let remove = min(16, events.count)
        events.removeFirst(remove)
        droppedEvents += remove
      } else { return "" }
    }
  }
}
#endif

// Only the serial queue touches Rust. Retirement is asynchronous and retains the
// layer until the last bounded frame and surface destruction have completed.
// HAL configuration synchronously dispatches only CAMetalLayer setters to main.
#if DEBUG
private struct DevTuningRequest {
  let sequence: UInt64
  let data: Data
}
#endif

// Main must never wait for this worker. Never hold gate across a Rust call,
// because main lifecycle callbacks also take gate. GPU waits stay on worker.
private final class RustOwner: @unchecked Sendable {
  // Shared serialization also orders old-owner retirement before a rapid remount
  // can create/configure another wgpu surface on the same retained layer.
  private static let worker = DispatchQueue(label: "dev.kineticron.rust-lyrics", qos: .userInteractive, autoreleaseFrequency: .workItem)
  private let queue = RustOwner.worker
  private let layer: CAMetalLayer
  private let report: @MainActor ([String: Any]) -> Void
  private var handle: UInt64 = 0
  private let gate = NSLock()
  private var retired = false
  private var visible = false
  private var failed = false
  private var track = ""
  private var currentGeneration: UInt64 = 0
  private var appliedGeneration: UInt64 = 0
  private var appliedRenderEpoch: UInt64?
  private var appliedTrack = ""
  private var anchor: Anchor?
  private var appliedWakeAnchor: Anchor?
  private var size = CGSize.zero
  private var scale: CGFloat = 1
  #if DEBUG
  private var traceCapture: TraceCapture?
  private var traceSummaryRevision: UInt64?
  let rotationIdentity: RotationTrace.Identity
  private var inputBatch: UInt64 = 0 // Under gate.
  private var tracedAnchorGeneration: UInt64?
  #endif
  // Bundle bytes are cached once, loaded on the worker, never resolved via Metro per frame.
  private static let fontBundle: Bundle? = {
    let url = [Bundle.main, Bundle(for: KineSyncRustLyricsModule.self)].compactMap { $0.url(forResource: "KineSyncLyricsFonts", withExtension: "bundle") }.first
    return url.flatMap { Bundle(url: $0) }
  }()
  private static let fontBytes: (Data, Data)? = {
    guard let bundle = fontBundle,
          let regular = bundle.url(forResource: "SF-Pro-Display-Regular", withExtension: "otf"),
          let bold = bundle.url(forResource: "SF-Pro-Display-Bold", withExtension: "otf"),
          let regularData = try? Data(contentsOf: regular), let boldData = try? Data(contentsOf: bold) else { return nil }
    return (regularData, boldData)
  }()
  // Register the bundled Simplified Chinese fallback before Fontique's CoreText
  // scan runs in kr_create. The fonts are process scoped and already loaded from
  // KineSyncLyricsFonts.bundle, so this adds no per-frame work or network access.
  private static func registerBundledCJKFonts() -> Bool {
    guard let bundle = fontBundle else { return false }
    var ready = true
    for name in ["NotoSansCJKsc-Regular", "NotoSansCJKsc-Bold"] {
      guard let url = bundle.url(forResource: name, withExtension: "otf") else {
        ready = false
        continue
      }
      var error: Unmanaged<CFError>?
      if CTFontManagerRegisterFontsForURL(url as CFURL, .process, &error) { continue }
      // A second renderer owner can find these fonts already registered.
      if let error = error?.takeRetainedValue(), CFErrorGetCode(error) == 105 { continue }
      ready = false
    }
    return ready
  }
  private func installFonts() -> Bool {
    guard let (regular, bold) = Self.fontBytes else {
      failed = true; emit(["state": "error", "message": "Bundled Rust lyric fonts unavailable; rebuild with KineSyncLyricsFonts.bundle"]); return false
    }
    let result = regular.withUnsafeBytes { r in bold.withUnsafeBytes { b in
      kr_set_fonts(handle, r.baseAddress!.assumingMemoryBound(to: UInt8.self), r.count,
                   b.baseAddress!.assumingMemoryBound(to: UInt8.self), b.count)
    } }
    if result < 0 { failure(); return false }
    return true
  }
  #if DEBUG
  private func layoutReceipt() -> String {
    let capacity = kr_copy_layout_json(handle, nil, 0)
    guard capacity > 0, capacity <= 8_000_000 else { return "" }
    var bytes = [UInt8](repeating: 0, count: capacity)
    let actual = bytes.withUnsafeMutableBufferPointer { kr_copy_layout_json(handle, $0.baseAddress, $0.count) }
    guard actual == capacity else { return "" }
    return String(decoding: bytes.dropLast(), as: UTF8.self)
  }
  #endif
  private struct SurfaceInput {
    let track: String
    let anchor: Anchor?
    let size: CGSize
    let scale: CGFloat
  }
  // Under gate: one pending latest snapshot and one scheduled drain at most.
  private var pendingUpdate: SurfaceInput?
  private var pendingAnchor: Anchor?
  private var pendingSnap = false
  private var inputScheduled = false
  #if DEBUG
  private struct PendingDevTuning {
    let request: DevTuningRequest
    let completion: @MainActor (String, String?) -> Void

    func finish(_ status: String, _ message: String? = nil) {
      DispatchQueue.main.async { completion(status, message) }
    }
  }
  private var pendingDevTuning: PendingDevTuning?
  private var devTuningScheduled = false
  private var acceptedDevTuning: DevTuningRequest?
  #endif


  init(layer: CAMetalLayer, viewID: UInt64, ownerID: UInt64, session: UInt64,
       report: @escaping @MainActor ([String: Any]) -> Void) {
    assert(Thread.isMainThread, "RustOwner must be created on main")
    self.layer = layer
    self.report = report
    #if DEBUG
    self.rotationIdentity = RotationTrace.Identity(view: viewID, owner: ownerID, session: session)
    #endif
  }
  #if DEBUG
  private func rotationJob(_ operation: RotationTrace.Operation, _ request: UInt64, revision: UInt64? = nil) -> RotationTrace.Job {
    RotationTrace.Job(identity: rotationIdentity, operation: operation, request: request, revision: revision)
  }

  private func workerPhase(_ phase: String, _ job: RotationTrace.Job, sampled: Bool = false, terminal: Bool = false,
                           result: Int32? = nil,
                           _ details: () -> [String: Any] = { [:] }) {
    RotationTrace.shared.phase(phase, job: job, sampled: sampled, terminal: terminal, result: result) {
      var fields = details()
      fields["generation"] = currentGeneration
      fields["appliedGeneration"] = appliedGeneration
      fields["renderEpoch"] = appliedRenderEpoch ?? 0
      return fields
    }
  }
  #endif
  private func permitted(rendering: Bool = false) -> Bool {
    gate.lock(); defer { gate.unlock() }
    return !retired && (!rendering || visible)
  }
  private func emit(_ event: [String: Any]) {
    var tagged = event
    tagged["generation"] = currentGeneration
    let snapshot = tagged
    DispatchQueue.main.async { self.report(snapshot) }
  }
  private func failure() {
    failed = true
    #if DEBUG
    var bytes = [CChar](repeating: 0, count: 2048)
    let capacity = bytes.count
    bytes.withUnsafeMutableBufferPointer { buffer in kr_copy_error(buffer.baseAddress, capacity) }
    emit(["state": "error", "message": String(cString: bytes)])
    #else
    emit(["state": "error", "message": "Lyrics renderer unavailable."])
    #endif
  }
  private func applyAnchor(forceSnap: Bool = false, batch: UInt64) {
    guard handle != 0, let anchor else { return }
    let snap = anchor.snap || forceSnap
    #if DEBUG
    let job = rotationJob(.anchor, batch)
    let recurring = tracedAnchorGeneration == anchor.generation
    tracedAnchorGeneration = anchor.generation
    workerPhase("start", job, sampled: recurring) { ["anchorGeneration": anchor.generation, "sequence": anchor.sequence] }
    #endif
    let result = kr_set_anchor(handle, anchor.generation, anchor.sequence, anchor.positionMs,
                               anchor.nativeMs, CACurrentMediaTime() * 1000, anchor.playing, anchor.rate, snap)
    #if DEBUG
    workerPhase("end", job, sampled: recurring && result >= 0, terminal: true, result: result) {
      ["anchorGeneration": anchor.generation, "sequence": anchor.sequence, "playing": anchor.playing]
    }
    #endif
    if result < 0 { failure() }
    if result == 0 { appliedWakeAnchor = anchor.wakeID == nil ? nil : anchor }
    if result == 0, snap, let appliedRenderEpoch {
      emit(["state": "snapApplied", "sequence": anchor.sequence, "renderEpoch": appliedRenderEpoch])
    }
  }
  func update(track: String, anchor: Anchor?, size: CGSize, scale: CGFloat) {
    enqueue(update: SurfaceInput(track: track, anchor: anchor, size: size, scale: scale))
  }
  func setAnchor(_ value: Anchor) { enqueue(anchor: value) }
  // Gestures bypass the latest-wins anchor coalescer: every drag delta and the
  // follow handoff must arrive in touch order. The shared serial queue still
  // orders them against frames, anchors, resize and track replacement.
  func setFollowing(_ value: Bool, generation: UInt64) {
    queue.async {
      guard self.permitted(), self.handle != 0, !self.failed, self.appliedGeneration == generation else { return }
      if kr_set_following(self.handle, value) < 0 { self.failure() }
    }
  }
  func scrollBy(_ dy: Double, generation: UInt64) {
    guard dy.isFinite else { return }
    queue.async {
      guard self.permitted(), self.handle != 0, !self.failed, self.appliedGeneration == generation else { return }
      if kr_scroll_by(self.handle, dy) < 0 { self.failure() }
    }
  }
  func fling(_ velocity: Double, nativeMs: Double, generation: UInt64, completion: @escaping @MainActor (Bool) -> Void) {
    guard velocity.isFinite, nativeMs.isFinite, nativeMs >= 0 else { return }
    queue.async {
      guard self.permitted(), self.handle != 0, !self.failed, self.appliedGeneration == generation else { return }
      let result = kr_fling(self.handle, velocity, nativeMs)
      if result < 0 { self.failure(); return }
      let resumed = result == 1
      DispatchQueue.main.async { completion(resumed) }
    }
  }
  func hitTest(_ x: Double, _ y: Double, generation: UInt64, _ completion: @escaping @MainActor (Int32) -> Void) {
    queue.async {
      var index: Int32 = -1
      if self.permitted(), self.handle != 0, !self.failed, self.appliedGeneration == generation {
        index = kr_hit_test(self.handle, x, y)
      }
      DispatchQueue.main.async { completion(index) }
    }
  }
  #if DEBUG
  func copyLayout(_ completion: @escaping @MainActor (String?) -> Void) {
    queue.async {
      let receipt = self.permitted() && self.handle != 0 ? self.layoutReceipt() : ""
      DispatchQueue.main.async { completion(receipt.isEmpty ? nil : receipt) }
    }
  }
  #endif
  private func enqueue(update: SurfaceInput? = nil, anchor: Anchor? = nil) {
    gate.lock()
    guard !retired else { gate.unlock(); return }
    if let update { pendingUpdate = update }
    if let anchor, anchor.sequence > (pendingAnchor?.sequence ?? 0) {
      pendingSnap = anchor.snap || (pendingAnchor?.generation == anchor.generation && pendingSnap)
      pendingAnchor = anchor
    }
    let schedule = !inputScheduled
    inputScheduled = true
    #if DEBUG
    if schedule { inputBatch &+= 1 }
    let batch = inputBatch
    #else
    let batch: UInt64 = 0
    #endif
    gate.unlock()
    #if DEBUG
    let job = rotationJob(.input, batch)
    if schedule {
      RotationTrace.shared.phase("queued", job: job, sampled: update == nil) {
        ["update": update != nil, "anchorGeneration": anchor?.generation ?? 0, "sequence": anchor?.sequence ?? 0]
      }
    } else {
      RotationTrace.shared.event("inputCoalesced", identity: rotationIdentity, sampled: update == nil) {
        ["request": batch, "update": update != nil, "anchorGeneration": anchor?.generation ?? 0, "sequence": anchor?.sequence ?? 0]
      }
    }
    #endif
    guard schedule else { return }
    queue.async { self.drainInput(batch: batch) }
  }
  private func drainInput(batch: UInt64) {
    gate.lock()
    let update = pendingUpdate
    let anchor = pendingAnchor
    let forceSnap = pendingSnap
    pendingSnap = false
    pendingUpdate = nil; pendingAnchor = nil; inputScheduled = false
    gate.unlock()
    #if DEBUG
    let job = rotationJob(.input, batch)
    let sampled = update == nil
    workerPhase("start", job, sampled: sampled) {
      ["update": update != nil, "anchorGeneration": anchor?.generation ?? 0, "sequence": anchor?.sequence ?? 0]
    }
    defer { workerPhase("end", job, sampled: sampled, terminal: true) }
    #endif
    guard permitted() else { return }
    if let update {
      applyUpdate(update, queuedAnchor: anchor, forceSnap: forceSnap, batch: batch)
    } else if let anchor, !failed, anchor.generation == currentGeneration,
              anchor.sequence > (self.anchor?.sequence ?? 0) {
      self.anchor = anchor
      applyAnchor(forceSnap: forceSnap, batch: batch)
    } else {
      #if DEBUG
      if let anchor {
        workerPhase("skipped", rotationJob(.anchor, batch), sampled: true, terminal: true) {
          ["anchorGeneration": anchor.generation, "sequence": anchor.sequence, "failed": failed]
        }
      }
      #endif
    }
  }
  private func applyUpdate(_ update: SurfaceInput, queuedAnchor: Anchor?, forceSnap: Bool, batch: UInt64) {
    #if DEBUG
    dispatchPrecondition(condition: .onQueue(queue))
    assert(!Thread.isMainThread, "GPU creation and resize must stay on worker")
    #endif
    guard self.permitted() else { return }
    let (track, size, scale) = (update.track, update.size, update.scale)
    let identity = track.data(using: .utf8).flatMap { try? JSONDecoder().decode(TrackIdentity.self, from: $0) }
    if let identity, identity.generation < self.currentGeneration { return }
    if self.failed {
      guard let identity, identity.generation > self.currentGeneration else { return }
      if self.handle != 0 { destroyHandle(batch: batch) }
      self.failed = false; self.appliedTrack = ""; self.appliedGeneration = 0; self.appliedRenderEpoch = nil
    }
    self.track = track
    if let identity, identity.generation != self.currentGeneration {
      self.currentGeneration = identity.generation
      self.anchor = nil
    }
    if let anchor = update.anchor, anchor.generation == self.currentGeneration,
       anchor.sequence >= (self.anchor?.sequence ?? 0) { self.anchor = anchor }
    if let queuedAnchor, queuedAnchor.generation == self.currentGeneration,
       queuedAnchor.sequence >= (self.anchor?.sequence ?? 0) { self.anchor = queuedAnchor }
    guard size.width > 0, size.height > 0 else { return }
    let width = UInt32(min(8192, ceil(size.width * scale)))
    let height = UInt32(min(8192, ceil(size.height * scale)))
    if self.handle == 0 {
      guard kr_abi_version() == 12 else { self.failed = true; self.emit(["state": "error", "message": "Rust ABI mismatch"]); return }
      guard Self.registerBundledCJKFonts() else {
        self.failed = true
        self.emit(["state": "error", "message": "Bundled CJK lyric font unavailable; rebuild with KineSyncLyricsFonts.bundle"])
        return
      }
      #if DEBUG
      let job = rotationJob(.create, batch)
      workerPhase("start", job) { ["width": width, "height": height, "scale": Double(scale)] }
      #endif
      self.handle = kr_create(Unmanaged.passUnretained(self.layer).toOpaque(), width, height, Float(scale))
      #if DEBUG
      workerPhase("end", job, terminal: true) { ["created": handle != 0] }
      #endif
      if self.handle == 0 { self.failure(); return }
      #if DEBUG
      if let capture = self.traceCapture { self.applyFrameTrace(capture) }
      #endif
      if !self.installFonts() { return }
      #if DEBUG
      if kr_dev_tuning_available() {
        if let acceptedDevTuning, runDevTuning(acceptedDevTuning) != 0 {
          self.acceptedDevTuning = nil
        }
        self.emit(["state": "devTuningOwnerReady"])
      }
      #endif
    } else if self.size != size || self.scale != scale {
      #if DEBUG
      let job = rotationJob(.resize, batch)
      workerPhase("start", job) { ["width": width, "height": height, "scale": Double(scale)] }
      #endif
      let result = kr_resize(self.handle, width, height, Float(scale))
      #if DEBUG
      workerPhase("end", job, terminal: true, result: result)
      #endif
      if result < 0 { self.failure(); return }
    }
    self.size = size
    self.scale = scale
    if !track.isEmpty && track != self.appliedTrack {
      let data = Data(track.utf8)
      #if DEBUG
      let job = rotationJob(.track, batch)
      workerPhase("start", job) { ["packetEpoch": identity?.render_epoch ?? 0] }
      #endif
      let result = data.withUnsafeBytes { (buffer: UnsafeRawBufferPointer) -> Int32 in
        kr_set_track(self.handle, buffer.baseAddress!.assumingMemoryBound(to: UInt8.self), buffer.count)
      }
      #if DEBUG
      workerPhase("end", job, terminal: true, result: result)
      #endif
      if result < 0 { self.failure(); return }
      guard result == 0, let identity else { return }
      self.appliedTrack = track
      self.appliedGeneration = identity.generation
      self.appliedRenderEpoch = identity.render_epoch
      self.emit(["state": "ready", "message": "Rust Metal surface and live track ready"])
    }
    self.applyAnchor(forceSnap: forceSnap && queuedAnchor?.generation == self.currentGeneration, batch: batch)
  }
  func setVisible(_ value: Bool) {
    // Immediate gate only; lifecycle never waits for GPU/worker completion on main.
    gate.lock(); visible = value; gate.unlock()
  }
  #if DEBUG
  // Called before the view queues its first refresh. A zero-sized or inactive
  // attach can postpone initialization without consuming the seed.
  func seedDevTuning(_ request: DevTuningRequest) {
    queue.async { self.acceptedDevTuning = request }
  }

  func enqueueDevTuning(_ request: DevTuningRequest, completion: @escaping @MainActor (String, String?) -> Void) {
    let job = PendingDevTuning(request: request, completion: completion)
    gate.lock()
    guard !retired else { gate.unlock(); job.finish("disposed"); return }
    if let pendingDevTuning, pendingDevTuning.request.sequence >= request.sequence {
      gate.unlock(); job.finish("stale"); return
    }
    let replaced = pendingDevTuning
    pendingDevTuning = job
    let schedule = !devTuningScheduled
    devTuningScheduled = true
    gate.unlock()

    replaced?.finish("superseded")
    if schedule { queue.async { self.drainDevTuning() } }
  }

  private func drainDevTuning() {
    gate.lock()
    let job = pendingDevTuning
    pendingDevTuning = nil
    devTuningScheduled = false
    gate.unlock()
    guard let job else { return }
    guard permitted() else { job.finish("disposed"); return }
    guard kr_dev_tuning_available() else { job.finish("unavailable"); return }
    guard handle != 0, !failed else { job.finish("retry"); return }
    switch runDevTuning(job.request) {
    case 0:
      acceptedDevTuning = job.request
      job.finish("applied")
    case 1: job.finish("stale")
    case 2: job.finish("retry")
    case 3: job.finish("unavailable")
    default:
      // Rust's error text is thread local. Copy it in the same worker closure.
      var bytes = [CChar](repeating: 0, count: 512)
      bytes.withUnsafeMutableBufferPointer { kr_copy_error($0.baseAddress, $0.count) }
      let message = String(decoding: bytes.prefix { $0 != 0 }.map { UInt8(bitPattern: $0) }, as: UTF8.self)
      job.finish("rejected", message)
    }
  }

  private func runDevTuning(_ request: DevTuningRequest) -> Int32 {
    dispatchPrecondition(condition: .onQueue(queue))
    return request.data.withUnsafeBytes { (bytes: UnsafeRawBufferPointer) in
      kr_apply_dev_tuning(handle, request.sequence, CACurrentMediaTime() * 1000,
                          bytes.baseAddress?.assumingMemoryBound(to: UInt8.self), bytes.count)
    }
  }

  private func applyFrameTrace(_ capture: TraceCapture?) {
    _ = kr_frame_trace_set(handle, capture?.token ?? 0, capture?.generation ?? 0,
                           capture?.surface ?? 0, capture?.startedMs ?? 0)
  }

  func setFrameTrace(_ capture: TraceCapture?) {
    queue.async {
      guard self.permitted(), self.traceCapture?.token != capture?.token else { return }
      self.traceCapture = capture
      if self.handle != 0 { self.applyFrameTrace(capture) }
    }
  }

  func setTraceSummaryRevision(_ revision: UInt64?) {
    gate.lock(); defer { gate.unlock() }
    traceSummaryRevision = revision
  }

  private func canCopyTrace(_ summaryRevision: UInt64?) -> Bool {
    gate.lock(); defer { gate.unlock() }
    return !retired && (summaryRevision == nil || traceSummaryRevision == summaryRevision)
  }

  func copyFrameTrace(capture: TraceCapture, cutoff: Double, segment: UInt64, summaryRevision: UInt64?,
                      completion: @escaping @MainActor (String?) -> Void) {
    let summaryJob = summaryRevision.map { revision in
      rotationJob(.traceSummary, RotationTrace.shared.makeID(), revision: revision)
    }
    if let summaryJob {
      RotationTrace.shared.phase("queued", job: summaryJob, sampled: true)
    }
    queue.async {
      let now = CACurrentMediaTime() * 1000
      var json: String?
      if self.canCopyTrace(summaryRevision), self.handle != 0,
         self.traceCapture?.token == capture.token, self.currentGeneration == capture.generation, !self.failed {
        if let summaryJob { self.workerPhase("start", summaryJob, sampled: true) }
        let export = summaryRevision == nil
        let capacity = export ? 512 * 1024 : 8192
        var bytes = Data(count: capacity)
        let count = bytes.withUnsafeMutableBytes { buffer in
          kr_frame_trace_copy_json(self.handle, cutoff, now, segment, export,
                                   buffer.bindMemory(to: UInt8.self).baseAddress, capacity)
        }
        if count > 0 && Int(count) <= capacity {
          bytes.count = Int(count)
          json = String(data: bytes, encoding: .utf8)
        }
        if let summaryJob {
          self.workerPhase("end", summaryJob, sampled: true, terminal: true) { ["copied": json != nil] }
        }
      } else if let summaryJob {
        self.workerPhase("skipped", summaryJob, sampled: true, terminal: true)
      }
      let result = json
      DispatchQueue.main.async { completion(result) }
    }
  }
  #endif

  func draw(targetMs: Double, resumeStepMs: Double, trace: TraceFrameRequest?, request: UInt64, revision: UInt64,
            completion: @escaping @MainActor (Int32, UInt64, Bool, Double, Anchor?) -> Void) {
    queue.async {
      #if DEBUG
      dispatchPrecondition(condition: .onQueue(self.queue))
      assert(!Thread.isMainThread, "GPU acquire and Outdated recovery must stay on worker")
      let job = self.rotationJob(.draw, request, revision: revision)
      self.workerPhase("start", job, sampled: true)
      var enteredRender = false
      var metricsResult: Int32?
      var metrics = KRMetrics()
      #endif
      var result: Int32 = 1
      var renderedGeneration = self.currentGeneration
      var animating = false
      var nextCue = -1.0
      var wakeAnchor: Anchor?
      defer {
        let status = result
        let generation = renderedGeneration
        let settling = animating
        let wakeup = nextCue
        let acceptedWake = wakeAnchor
        #if DEBUG
        self.workerPhase("completionQueued", job, sampled: status >= 0 && (metricsResult ?? 0) >= 0, result: status) {
          ["renderedGeneration": generation, "enteredRender": enteredRender,
           "metricsResult": metricsResult ?? -2, "metricsGeneration": metrics.generation,
           "width": metrics.width, "height": metrics.height, "frames": metrics.frames,
           "outstanding": metrics.outstanding, "completed": metrics.completed,
           "animating": settling, "hasCue": wakeup.isFinite && wakeup >= 0]
        }
        #endif
        DispatchQueue.main.async { completion(status, generation, settling, wakeup, acceptedWake) }
      }
      guard self.permitted(rendering: true), !self.failed, self.handle != 0 else { return }
      let sampled = CACurrentMediaTime() * 1000
      // Never replay a target which became stale while input/resize work ran.
      let frameTarget = max(targetMs, sampled)
      #if DEBUG
      enteredRender = true
      self.workerPhase("render", job, sampled: true)
      if let trace, let capture = self.traceCapture, capture.token == trace.token,
         capture.generation == self.currentGeneration {
        result = kr_frame_trace_render(self.handle, frameTarget, sampled, resumeStepMs, trace.id, trace.segment)
      } else {
        result = kr_render(self.handle, frameTarget, sampled, resumeStepMs)
      }
      #else
      result = kr_render(self.handle, frameTarget, sampled, resumeStepMs)
      #endif
      if result < 0 { self.failure(); return }
      var m = KRMetrics()
      #if DEBUG
      self.workerPhase("metrics", job, sampled: true)
      #endif
      let status = kr_metrics(self.handle, &m)
      #if DEBUG
      metricsResult = status
      metrics = m
      #endif
      if status < 0 { self.failure(); return }
      if result == 0 { renderedGeneration = m.generation }
      animating = m.animating != 0
      nextCue = m.next_cue_native_ms
      if result == 0, self.appliedWakeAnchor?.generation == renderedGeneration {
        wakeAnchor = self.appliedWakeAnchor
      }
    }
  }
  func dispose() {
    gate.lock()
    let shouldRetire = !retired
    retired = true; visible = false
    pendingUpdate = nil; pendingAnchor = nil
    pendingSnap = false
    #if DEBUG
    let tuning = pendingDevTuning
    pendingDevTuning = nil
    #endif
    gate.unlock()
    #if DEBUG
    tuning?.finish("disposed")
    #endif
    guard shouldRetire else { return }
    #if DEBUG
    RotationTrace.shared.phase("queued", job: rotationJob(.destroy, 0))
    #endif
    // Closure owns self/layer until queued work drains. No sync wait on UIKit.
    queue.async {
      self.destroyHandle(batch: 0)
    }
  }

  private func destroyHandle(batch: UInt64) {
    #if DEBUG
    let job = rotationJob(.destroy, batch)
    workerPhase("start", job) { ["hasHandle": handle != 0] }
    #endif
    let result = handle == 0 ? 0 : kr_destroy(handle)
    handle = 0
    #if DEBUG
    workerPhase("end", job, terminal: true, result: result)
    #else
    _ = result
    #endif
  }
}

private final class MetalHost: UIView {
  override class var layerClass: AnyClass { CAMetalLayer.self }
}
@MainActor
private final class DisplayTarget: NSObject {
  weak var view: KineSyncRustLyricsView?
  @objc func tick(_ link: CADisplayLink) { view?.tick(link) }
  #if DEBUG
  @objc func tracePulse(_ timer: Timer) { view?.tracePulse() }
  #endif
}

#if DEBUG
@MainActor
private final class CallbackTrace {
  enum Action: String, Hashable { case request, busy, idle, inactive }

  private struct Sample {
    let id: UInt64
    let segment: UInt64
    let arrivalMs: Double
    let timestampMs: Double
    let targetMs: Double
    let requestedHz: Double
    let action: Action
    let warmup: Bool
    let intervalMs: Double?
    let missed: Int
    let recordCpuMs: Double

    func export() -> [String: Any] {
      var result: [String: Any] = [
        "id": id, "segment": segment, "arrivalMs": arrivalMs, "timestampMs": timestampMs,
        "targetMs": targetMs, "requestedHz": requestedHz, "action": action.rawValue,
        "warmup": warmup, "missedCallbackVsyncsEstimate": missed, "recordCpuMs": recordCpuMs
      ]
      if let intervalMs { result["intervalMs"] = intervalMs }
      return result
    }
  }

  private static let capacity = 1200
  private static let windowMs = 5000.0
  static var nextToken: UInt64 = 0
  let capture: TraceCapture
  private var samples = [Sample?](repeating: nil, count: CallbackTrace.capacity)
  private var start = 0
  private var count = 0
  private var overwritten = 0
  private var segment: UInt64 = 1
  private var previousTimestamp: Double?
  private var segmentPeriod = 0.0
  private var stableCount = 0
  private var summaryCpuMs = 0.0
  var lastSummaryDeliveryMs = -Double.infinity
  var summaryPending = false
  var exportPending = false

  init(capture: TraceCapture) { self.capture = capture }

  func activeSegment(phase: String) -> UInt64 {
    phase == "active" && stableCount == 3 ? segment : 0
  }

  func pause() {
    if previousTimestamp != nil { segment &+= 1 }
    previousTimestamp = nil
    segmentPeriod = 0
    stableCount = 0
  }

  private func popFirst() {
    samples[start] = nil
    start = (start + 1) % Self.capacity
    count -= 1
  }

  private func evict(_ nowMs: Double) {
    while count > 0, let first = samples[start], nowMs - first.arrivalMs > Self.windowMs { popFirst() }
  }

  func record(id: UInt64, display: CADisplayLink, arrival: Double, requestedHz: Double, action: Action) -> TraceFrameRequest {
    let began = CACurrentMediaTime()
    let timestamp = display.timestamp * 1000
    let target = display.targetTimestamp * 1000
    let period = target - timestamp
    let active = (action == .request || action == .busy) && period.isFinite && period > 0
    var interval: Double?
    var missed = 0
    if active {
      if let previousTimestamp, abs(period - segmentPeriod) <= max(0.35, segmentPeriod * 0.08),
         timestamp > previousTimestamp {
        stableCount = min(stableCount + 1, 3)
        interval = timestamp - previousTimestamp
        if stableCount == 3, let interval {
          let steps = interval / segmentPeriod
          let rounded = steps.rounded()
          if rounded <= 600, abs(steps - rounded) <= 0.20 { missed = Int(max(0, rounded - 1)) }
        }
      } else {
        pause()
        segmentPeriod = period
      }
      previousTimestamp = timestamp
    } else {
      pause()
    }
    let now = arrival * 1000
    evict(now)
    if count == Self.capacity {
      popFirst()
      overwritten += 1
    }
    let index = (start + count) % Self.capacity
    count += 1
    samples[index] = Sample(id: id, segment: segment, arrivalMs: now, timestampMs: timestamp, targetMs: target,
                            requestedHz: requestedHz, action: action, warmup: active && stableCount < 3,
                            intervalMs: interval, missed: missed, recordCpuMs: (CACurrentMediaTime() - began) * 1000)
    return TraceFrameRequest(token: capture.token, id: id, segment: segment)
  }

  func snapshot(now: Double, requestedHz: Double, phase: String, export: Bool) -> [String: Any] {
    let began = CACurrentMediaTime()
    evict(now)
    let window = (0..<count).compactMap { samples[(start + $0) % Self.capacity] }.filter { $0.arrivalMs <= now }
    let active = activeSegment(phase: phase)
    let intervals = window.filter { $0.segment == active && !$0.warmup }.compactMap(\.intervalMs)
    let windowMs = min(Self.windowMs, max(0, now - capture.startedMs))
    var actions: [Action: Int] = [:]
    for sample in window { actions[sample.action, default: 0] += 1 }
    var summary: [String: Any] = [
      "requestedHz": requestedHz, "phase": phase == "active" && stableCount < 3 ? "warmup" : phase,
      "deliveredCallbacks": window.count, "busyCallbacks": actions[.busy, default: 0],
      "inactiveCallbacks": actions[.inactive, default: 0], "idleCallbacks": actions[.idle, default: 0],
      "estimatedMissedCallbackVsyncs": window.reduce(0) { $0 + $1.missed }, "overwritten": overwritten,
      "windowMs": windowMs, "activeSegment": active, "previousSummaryCpuMs": summaryCpuMs
    ]
    if windowMs > 0 { summary["windowCallbackHz"] = Double(window.count) * 1000 / windowMs }
    if !intervals.isEmpty {
      summary["activeCallbackHz"] = Double(intervals.count) * 1000 / intervals.reduce(0, +)
      summary["callbackIntervalMs"] = distribution(intervals)
    }
    if active != 0 { summary["budgetMs"] = segmentPeriod }
    if let value = distribution(window.map(\.recordCpuMs)) { summary["recordCpuMs"] = value }
    let result: [String: Any] = export ? ["summary": summary, "callbacks": window.map { $0.export() }] : summary
    summaryCpuMs = (CACurrentMediaTime() - began) * 1000
    return result
  }

  private func distribution(_ values: [Double]) -> [String: Any]? {
    let sorted = values.sorted()
    guard let worst = sorted.last else { return nil }
    return ["count": sorted.count, "p50": sorted[(sorted.count + 1) / 2 - 1],
            "p95": sorted[(sorted.count * 95 + 99) / 100 - 1], "worst": worst]
  }
}
#endif

// Main-queue only. Retain no views, URLs, document objects or account data.
@MainActor
private enum DeviceViewDiagnostics {
  private static var runtime: String?
  private static var login: String?
  private static weak var previousWeb: WKWebView?
  private static weak var retiredWeb: WKWebView?
  private final class RustEntry {
    weak var view: KineSyncRustLyricsView?
    init(_ view: KineSyncRustLyricsView) { self.view = view }
  }
  private static var rustViews: [RustEntry] = []
  private static var documentTicket: UInt64 = 0
  private static var pendingDocument: (ticket: UInt64, promise: Promise)?
  private static var documentPending: Bool { pendingDocument != nil }
  private static var remainingReads = 0

  static func activateRuntime(_ id: String) {
    guard id.utf8.count == 16, id.utf8.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) }),
          runtime != id else { return }
    runtime = id
    login = nil
    retiredWeb = previousWeb ?? retiredWeb
    previousWeb = nil
    rustViews.removeAll()
    remainingReads = 0
    // A replaced runtime invalidates the reply, but does not cancel WebKit's pending call.
  }

  static func scope(_ token: String) -> Int? {
    guard let runtime, token.utf8.count <= 24, token.hasPrefix(runtime + "-"),
          let scope = Int(token.dropFirst(17)), (1...1_000_000).contains(scope),
          token == runtime + "-" + String(scope) else { return nil }
    return scope
  }

  static func activateLogin(_ token: String, active: Bool) {
    guard scope(token) != nil else { return }
    if active {
      guard login != token else { return }
      login = token
      remainingReads = 4
    } else {
      guard login == token else { return }
      login = nil
      remainingReads = 0
    }
    retiredWeb = previousWeb ?? retiredWeb
    previousWeb = nil
  }

  // Legacy preview tokens remain unchanged. Main player suffix is validated
  // separately, so auth scopes cannot accidentally be accepted as player scopes.
  static func rustScope(_ token: String) -> (scope: Int, association: Int)? {
    if token.hasSuffix("-p") || token.hasSuffix("-l") {
      guard let value = scope(String(token.dropLast(2))) else { return nil }
      return (value, token.hasSuffix("-p") ? 2 : 3)
    }
    guard let value = scope(token) else { return nil }
    return (value, 1)
  }

  static func registerRust(_ view: KineSyncRustLyricsView, token: String?) {
    rustViews.removeAll { $0.view == nil || $0.view === view }
    if let token, rustScope(token) != nil, rustViews.count < 8 { rustViews.append(RustEntry(view)) }
  }

  private static func rustSnapshot() -> [Int] {
    rustViews.removeAll { $0.view == nil }
    let snapshots = rustViews.compactMap { $0.view?.diagnosticSnapshot() }
    // Never pick the last registered view. Rotation can leave two surfaces
    // attached together. Prefer a unique active main player, else report ambiguity.
    let active = snapshots.filter { $0[1] == 1 && $0[16] == 1 }
    let main = active.filter { $0[15] == 2 || $0[15] == 3 }
    let candidates = !main.isEmpty ? main : !active.isEmpty ? active : snapshots
    if candidates.count == 1 { return candidates[0] }
    var empty = Array(repeating: 0, count: 24)
    if candidates.count > 1 { empty[15] = 4 }
    return empty
  }

  static func ancestorVisibility(_ root: UIView) -> [Int] {
    var current: UIView? = root
    var hidden = false
    var alpha: CGFloat = 1
    var presentationAlpha: CGFloat = 1
    var depth = 0
    for _ in 0..<32 {
      guard let view = current else { break }
      hidden = hidden || view.isHidden
      alpha *= view.alpha
      presentationAlpha *= CGFloat(view.layer.presentation()?.opacity ?? view.layer.opacity)
      depth += 1
      current = view.superview
    }
    return [hidden ? 1 : 0, alphaClass(alpha), alphaClass(presentationAlpha), depth, current == nil ? 0 : 1]
  }

  static func ownAlpha(_ view: UIView) -> Int { alphaClass(view.alpha) }

  private static func hostClass(_ web: WKWebView) -> Int {
    guard let url = web.url, url.scheme == "https",
          url.port == nil || url.port == 443 else { return 0 }
    switch url.host?.lowercased() {
    case "accounts.spotify.com": return 1
    case "open.spotify.com": return 2
    case "challenge.spotify.com": return 3
    default: return 0
    }
  }

  // 0 inactive, 1 marker, 2 unique foreground fallback, 3 unassociated,
  // 4 ambiguous, 5 budget exceeded, 6 previously associated and detached,
  // 7 exact marker found before budget exhaustion (search incomplete).
  private static func locate() -> (Int, UIView?, WKWebView?) {
    guard let login else { return (0, nil, nil) }
    let marker = "kinesync-login-" + login
    var visited = 0
    var windows = 0
    var limited = false
    var markedHosts = 0
    var markedCount = 0
    var totalCount = 0
    var marked: (UIView, WKWebView)?
    var uniqueForeground: WKWebView?
    func visit(_ view: UIView, depth: Int, host: UIView?, foregroundContent: Bool,
               fallbackContent: Bool = false, skip: UIView? = nil) {
      if view === skip { return }
      guard visited < 2048, depth <= 32 else { limited = true; return }
      visited += 1
      var host = host
      if foregroundContent && view.accessibilityIdentifier == marker {
        markedHosts += 1
        host = view
      }
      if let web = view as? WKWebView {
        totalCount += 1
        if fallbackContent { uniqueForeground = web }
        if let host {
          markedCount += 1
          marked = (host, web)
        }
        return
      }
      if depth == 32 {
        if !view.subviews.isEmpty { limited = true }
        return
      }
      for child in view.subviews {
        if visited >= 2048 { limited = true; break }
        visit(child, depth: depth + 1, host: host, foregroundContent: foregroundContent,
              fallbackContent: fallbackContent, skip: skip)
      }
    }
    for case let scene as UIWindowScene in UIApplication.shared.connectedScenes where scene.activationState == .foregroundActive {
      for window in scene.windows where window.isKeyWindow && !window.isHidden {
        windows += 1
        if windows > 4 || visited >= 2048 { limited = true; break }
        var presented = window.rootViewController
        for _ in 0..<32 {
          guard let next = presented?.presentedViewController else { break }
          presented = next
        }
        if presented?.presentedViewController != nil { limited = true }
        let hasPresentation = presented !== window.rootViewController
        if hasPresentation, let presented, !presented.isBeingDismissed, let top = presented.viewIfLoaded, top.window === window {
          // Login lives in a native modal. Never fall back to a player underneath a dismissed login.
          visit(top, depth: 0, host: nil, foregroundContent: true, fallbackContent: true)
          visit(window, depth: 0, host: nil, foregroundContent: false, skip: top)
        } else {
          visit(window, depth: 0, host: nil, foregroundContent: !hasPresentation)
        }
      }
      if windows > 4 || visited >= 2048 { break }
    }
    if markedHosts > 1 || markedCount > 1 { return (4, nil, nil) }
    if let (host, web) = marked, web !== retiredWeb {
      previousWeb = web
      return (limited ? 7 : 1, host, web)
    }
    if limited { return (5, nil, nil) }
    if markedHosts == 0 {
      if totalCount > 1 { return (4, nil, nil) }
      if let web = uniqueForeground, web !== retiredWeb, isLoginDocument(web) {
        let state = visibility(web)
        if state.hidden == 0 && state.alpha > 0 {
          previousWeb = web
          return (2, nil, web)
        }
      }
    }
    return (previousWeb.map { $0.window == nil } == true ? 6 : 3, nil, nil)
  }

  static func dimension(_ value: CGFloat) -> Int {
    guard value.isFinite, value > 0 else { return 0 }
    return Int(ceil(min(value, 2048) / 16))
  }

  private static func alphaClass(_ alpha: CGFloat) -> Int {
    alpha <= 0 ? 0 : alpha < 0.99 ? 1 : 2
  }

  private static func isLoginDocument(_ web: WKWebView) -> Bool {
    let host = hostClass(web)
    return host == 1 || host == 2
  }

  private static func visibility(_ web: WKWebView) -> (hidden: Int, alpha: Int, clipping: Int) {
    guard let window = web.window else { return (web.isHidden ? 1 : 0, alphaClass(web.alpha), 2) }
    var rect = web.convert(web.bounds, to: window).intersection(window.bounds)
    var effectiveAlpha: CGFloat = 1
    var hidden = false
    var current: UIView? = web
    for _ in 0..<32 {
      guard let view = current else { break }
      hidden = hidden || view.isHidden
      effectiveAlpha *= view.alpha
      if view.clipsToBounds { rect = rect.intersection(view.convert(view.bounds, to: window)) }
      current = view.superview
    }
    return (hidden ? 1 : 0, alphaClass(effectiveAlpha),
            current != nil ? 2 : rect.isEmpty ? 1 : 0)
  }

  static func snapshot() -> [Int] {
    let (association, host, web) = locate()
    var result = [association, 0, 0, 0, 0, 0, 0, 0, 0, 2, 0, 0, 0, documentPending ? 1 : 0, 0, 0, 0, 0]
    if let web {
      let state = visibility(web)
      result = [
        association, hostClass(web), dimension(host?.frame.width ?? 0), dimension(host?.frame.height ?? 0),
        dimension(web.bounds.width), dimension(web.bounds.height), web.window == nil ? 0 : 1,
        state.hidden, state.alpha, state.clipping, web.isLoading ? 1 : 0,
        web.estimatedProgress >= 1 ? 2 : web.estimatedProgress > 0 ? 1 : 0,
        web.scrollView.contentSize.width > 0 && web.scrollView.contentSize.height > 0 ? 1 : 0,
        documentPending ? 1 : 0, dimension(web.frame.width), dimension(web.frame.height),
        web.isHidden ? 1 : 0, alphaClass(web.alpha),
      ]
    }
    result += rustSnapshot()
    // Optional numeric-only Loom extension. An older/Fabric native runtime has no class.
    // It does not change the renderer ABI or any mounting/visibility behavior.
    let roots = rustViews.compactMap { $0.view }.prefix(4)
    if let type = NSClassFromString("RCTLoomMountTrace") as? NSObject.Type {
      let trace = type.init()
      let selector = NSSelectorFromString("snapshotForRoots:")
      if trace.responds(to: selector),
         let numbers = trace.perform(selector, with: Array(roots))?.takeUnretainedValue() as? [Int],
         numbers.count >= 5, numbers.count <= 3205 {
        let metadata = roots.flatMap { view -> [Int] in
          guard let fields = view.diagnosticSnapshot() else { return [0, 0] }
          return [fields[0], fields[15]]
        }
        result += Array(numbers.prefix(5)) + [roots.count] + metadata + Array(numbers.dropFirst(5))
      }
    }
    return result
  }

  static func readDocument(_ promise: Promise) {
    guard let login, remainingReads > 0 else { promise.resolve([0, 0, 0, 0]); return }
    remainingReads -= 1
    let (association, _, selected) = locate()
    guard !documentPending else { promise.resolve([association, 6, 0, 0]); return }
    guard let web = selected, isLoginDocument(web) else {
      promise.resolve([association, 7, 0, 0])
      return
    }
    documentTicket &+= 1
    let ticket = documentTicket
    pendingDocument = (ticket, promise)
    DispatchQueue.main.asyncAfter(deadline: .now() + 2) {
      MainActor.assumeIsolated {
        Self.finishDocument(ticket, [association, 5, 0, 0])
      }
    }
    let script = """
      (() => {
        const s = document.readyState;
        const b = document.body;
        return [s === 'loading' ? 1 : s === 'interactive' ? 2 : s === 'complete' ? 3 : 4,
                b ? 1 : 0, b && b.childElementCount > 0 ? 1 : 0];
      })()
      """
    web.evaluateJavaScript(script, in: nil, in: .defaultClient) { [weak web] result in
      MainActor.assumeIsolated {
        guard Self.pendingDocument?.ticket == ticket else { return }
        guard let web, Self.login == login, web.window?.windowScene?.activationState == .foregroundActive,
              Self.isLoginDocument(web),
              case let .success(payload) = result, let values = payload as? [Int], values.count == 3,
              (1...4).contains(values[0]), (0...1).contains(values[1]), (0...1).contains(values[2]) else {
          Self.finishDocument(ticket, [association, 0, 0, 0])
          return
        }
        Self.finishDocument(ticket, [association] + values)
      }
    }
  }

  private static func finishDocument(_ ticket: UInt64, _ result: [Int]) {
    guard let pending = pendingDocument, pending.ticket == ticket else { return }
    pendingDocument = nil
    pending.promise.resolve(result)
  }
}

final class KineSyncRustLyricsView: ExpoView, UIGestureRecognizerDelegate {
  let onStatus = EventDispatcher()
  #if DEBUG
  let onFrameTrace = EventDispatcher()
  let onFrameTraceReset = EventDispatcher()
  let onDevTuningOwner = EventDispatcher()
  private var requestedHz = 0.0
  private var traceRequested = ""
  private var tracePanelVisible = false
  private var traceSummaryRevision: UInt64 = 0
  private var traceCallbackID: UInt64 = 0
  private var frameTrace: CallbackTrace?
  private var traceTimer: Timer?
  private let rotationViewID = RotationTrace.shared.makeID()
  private var rotationOwnerID: UInt64 = 0
  private var rotationDrawID: UInt64 = 0
  private var lastRotationSchedule = ""
  #endif
  private let metal = MetalHost()
  private let target = DisplayTarget()
  private var owner: RustOwner?
  private var link: CADisplayLink?
  private var session: UInt64 = 0
  private var generation: UInt64 = 0
  private var sequence: UInt64 = 0
  private var reportedWakeSequence: UInt64 = 0
  private var track = ""
  private var trackId = ""
  private var renderEpoch: UInt64?
  private var panIdentity: (session: UInt64, trackId: String, renderEpoch: UInt64?)?
  private var anchor: Anchor?
  private var enabled = true
  // Desired follow ownership. Kept here so a handoff sent before the native
  // owner exists is replayed when the owner is created or the track changes.
  private var following = true
  // Invalidates an asynchronous release handoff after a newer touch, track or
  // follow command. A stale completion must never resume a later gesture.
  private var followEpoch: UInt64 = 0
  // A queued JS touch-down false must not undo a release recapture. It clears
  // on a new touch, explicit follow true, or track identity change.
  private var releasePending = false
  private var releaseRecaptured = false
  private var releaseSerial: UInt64 = 0
  // JS ownership epochs order touches, parent changes and track resets. Native
  // rejects true commands from an older epoch and while a newer touch is active.
  private var ownershipEpoch: UInt64 = 0
  private var ownershipFloor: UInt64 = 0
  private var touchActive = false
  private var foreground = UIApplication.shared.applicationState == .active
  private var busy = false
  private var dirty = true
  private var frameRevision: UInt64 = 0
  private var retryCount = 0
  private var retryBlocked = false // Waiting for track or anchor input after status 1.
  private var retryWork: DispatchWorkItem?
  private static let retryDelays: [TimeInterval] = [0.1, 0.2, 0.4, 0.8]
  private static let recoveryDelay: TimeInterval = 1.0
  private var diagnosticScope: String?
  private var diagnosticReadyGeneration: UInt64?
  private var diagnosticRejectedPacket = false

  func setDiagnosticScope(_ token: String?) {
    if let token, DeviceViewDiagnostics.rustScope(token) != nil { diagnosticScope = token }
    else { diagnosticScope = nil }
    DeviceViewDiagnostics.registerRust(self, token: diagnosticScope)
  }

  func diagnosticSnapshot() -> [Int]? {
    guard let token = diagnosticScope, let scope = DeviceViewDiagnostics.rustScope(token) else { return nil }
    let packet = diagnosticRejectedPacket ? 2 : generation != 0 ? 1 : 0
    // Existing main-queue draw completion sets displayedGeneration after a validated submission.
    let submitted = owner != nil && generation != 0 && displayedGeneration == generation
    return [
      scope.scope, window == nil ? 0 : 1, DeviceViewDiagnostics.dimension(bounds.width), DeviceViewDiagnostics.dimension(bounds.height),
      DeviceViewDiagnostics.dimension(metal.bounds.width), DeviceViewDiagnostics.dimension(metal.bounds.height),
      owner == nil ? 0 : 1, packet, anchor == nil ? 0 : 1, surfaceWaiting ? 1 : 0, failed ? 1 : 0,
      owner != nil && diagnosticReadyGeneration == generation ? 1 : 0, submitted ? 1 : 0,
      surfaceVisible ? 1 : 0, metal.isHidden ? 1 : 0,
      scope.association, enabled && foreground ? 1 : 0, isHidden ? 1 : 0, DeviceViewDiagnostics.ownAlpha(self),
    ] + DeviceViewDiagnostics.ancestorVisibility(self)
  }

  #if DEBUG
  private var lastDevTuning: DevTuningRequest?
  // Main-actor reservation floor, independent of successfully retained content.
  // Includes requests whose native work or completion is still in flight.
  private var devTuningSequenceFloor: UInt64 = 0
  private var devTuningOwnerReady = false
  #endif
  private var displayedGeneration: UInt64 = 0
  private var surfaceWaiting = false
  private var failed = false
  private var animating = false
  private var resumePending = false
  private var nextCueNativeMs = -1.0
  private var cueWork: DispatchWorkItem?
  private var cueDeadline = -1.0

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    clipsToBounds = true
    backgroundColor = .clear
    isOpaque = false
    metal.backgroundColor = .clear
    metal.isOpaque = false
    (metal.layer as? CAMetalLayer)?.isOpaque = false
    (metal.layer as? CAMetalLayer)?.backgroundColor = UIColor.clear.cgColor
    (metal.layer as? CAMetalLayer)?.presentsWithTransaction = false
    addSubview(metal)
    let pan = UIPanGestureRecognizer(target: self, action: #selector(manualPan(_:)))
    pan.cancelsTouchesInView = false
    pan.delegate = self
    addGestureRecognizer(pan)
    target.view = self
    NotificationCenter.default.addObserver(self, selector: #selector(background), name: UIApplication.willResignActiveNotification, object: nil)
    NotificationCenter.default.addObserver(self, selector: #selector(foregrounded), name: UIApplication.didBecomeActiveNotification, object: nil)
  }
  // UIKit owns translation/velocity sampling. JS only classifies taps and holds;
  // it never sends per-move scrolling commands.
  func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer,
                         shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer) -> Bool { true }
  @objc private func manualPan(_ pan: UIPanGestureRecognizer) {
    if pan.state == .began {
      panIdentity = (session, trackId, renderEpoch)
    }
    guard let identity = panIdentity, identity.session == session,
          identity.trackId == trackId, identity.renderEpoch == renderEpoch else { return }
    switch pan.state {
    case .began:
      takeOwnership()
      fallthrough
    case .changed:
      let dy = pan.translation(in: self).y
      pan.setTranslation(.zero, in: self)
      owner?.scrollBy(-Double(dy), generation: generation)
      markDirty(); lifecycle()
    case .ended:
      panIdentity = nil
      fling(-Double(pan.velocity(in: self).y) / 1000.0)
    case .cancelled, .failed:
      panIdentity = nil
      fling(0)
    default: break
    }
  }
  override func didMoveToWindow() {
    super.didMoveToWindow()
    if window == nil {
      #if DEBUG
      rotationEvent("windowDetached")
      #endif
      panIdentity = nil
      link?.invalidate(); link = nil
      cancelRetry()
      cancelCue()
      owner?.dispose(); owner = nil
      session &+= 1; busy = false; animating = false
      #if DEBUG
      rotationOwnerID = 0
      publishDevTuningOwner(ready: false)
      #endif
    } else if owner == nil {
      session &+= 1
      let epoch = session
      displayedGeneration = 0
      diagnosticReadyGeneration = nil
      failed = false; surfaceWaiting = false; metal.isHidden = true; markDirty()
      #if DEBUG
      rotationOwnerID = RotationTrace.shared.makeID()
      let identity = rotationIdentity
      let viewID = identity.view
      let ownerID = identity.owner
      #else
      let viewID: UInt64 = 0
      let ownerID: UInt64 = 0
      #endif
      owner = RustOwner(layer: metal.layer as! CAMetalLayer, viewID: viewID, ownerID: ownerID, session: epoch) { [weak self] event in
        #if DEBUG
        let reported = event["generation"] as? UInt64
        let reason = self.map { $0.session != epoch ? "staleSession" : (reported != $0.generation ? "staleGeneration" : "accepted") } ?? "viewGone"
        let state: String
        switch event["state"] as? String {
        case "error": state = "error"
        case "ready": state = "ready"
        case "snapApplied": state = "snapApplied"
        default: state = "other"
        }
        RotationTrace.shared.event("ownerStatus", identity: identity, sampled: reason == "accepted" && state == "snapApplied") {
          ["state": state, "reason": reason, "reportedGeneration": reported ?? 0,
           "currentSession": self?.session ?? 0, "currentGeneration": self?.generation ?? 0]
        }
        #endif
        guard let self, self.session == epoch else { return }
        #if DEBUG
        if event["state"] as? String == "devTuningOwnerReady" {
          self.publishDevTuningOwner(ready: true)
          return
        }
        #endif
        guard (event["generation"] as? UInt64) == self.generation else { return }
        if event["state"] as? String == "error" {
          self.failed = true; self.metal.isHidden = true
          self.lifecycle()
          #if DEBUG
          self.publishDevTuningOwner(ready: false)
          #endif
        }
        if event["state"] as? String == "ready" {
          self.markDirty()
          self.lifecycle()
          if self.diagnosticScope != nil { self.diagnosticReadyGeneration = self.generation }
        }
        self.onStatus(event)
      }
      #if DEBUG
      rotationEvent("ownerAttached")
      if let lastDevTuning { owner?.seedDevTuning(lastDevTuning) }
      publishDevTuningOwner(ready: false)
      #endif
      refresh()
    }
    #if DEBUG
    syncFrameTrace()
    #endif
    lifecycle()
  }
  override func layoutSubviews() {
    super.layoutSubviews()
    metal.frame = bounds
    metal.contentScaleFactor = window?.screen.scale ?? UIScreen.main.scale
    markDirty()
    #if DEBUG
    rotationEvent("layout")
    #endif
    refresh()
    lifecycle()
  }
  func setTrack(_ value: String) {
    guard value.utf8.count <= 2_000_000,
          let data = value.data(using: .utf8), let identity = try? JSONDecoder().decode(TrackIdentity.self, from: data) else {
      if diagnosticScope != nil { diagnosticRejectedPacket = true }
      return
    }
    guard identity.generation > generation else { return }
    diagnosticRejectedPacket = false
    diagnosticReadyGeneration = nil
    generation = identity.generation; sequence = 0; anchor = nil; animating = false
    reportedWakeSequence = 0
    ownershipEpoch = 0; ownershipFloor = 0; touchActive = false
    releasePending = false; releaseRecaptured = false
    // Only a track identity change restores follow. Translation, credit and
    // layout revisions keep the user's manual ownership.
    if identity.track_id != trackId || identity.render_epoch != renderEpoch {
      panIdentity = nil
      trackId = identity.track_id
      renderEpoch = identity.render_epoch
      displayedGeneration = 0
      metal.isHidden = true
      following = true
      releasePending = false
      followEpoch &+= 1
    }
    failed = false; surfaceWaiting = false
    track = value; markDirty()
    #if DEBUG
    rotationEvent("trackAccepted")
    #endif
    refresh()
    #if DEBUG
    syncFrameTrace()
    #endif
    lifecycle()
  }
  #if DEBUG
  func setFrameTrace(_ session: String) {
    traceRequested = session.utf8.count <= 80 && kr_frame_trace_available() ? session : ""
    syncFrameTrace()
  }

  func setTracePanelVisible(_ visible: Bool) {
    tracePanelVisible = visible
    rotationEvent("tracePanelVisibility")
    syncTraceTimer()
  }

  private func syncFrameTrace() {
    let parts = traceRequested.split(separator: ":", omittingEmptySubsequences: false)
    if parts.count == 3, UInt64(parts[0]) == generation, let surface = UInt64(parts[1]),
       let run = UInt64(parts[2]), run > 0, window != nil, let owner {
      if frameTrace?.capture.session != traceRequested {
        CallbackTrace.nextToken &+= 1
        let capture = TraceCapture(token: CallbackTrace.nextToken, generation: generation, surface: surface,
                                   startedMs: CACurrentMediaTime() * 1000, session: traceRequested)
        frameTrace = CallbackTrace(capture: capture)
        owner.setFrameTrace(capture)
        emitTraceReset(capture, token: capture.token, active: true)
        rotationEvent("frameTraceStarted")
      }
    } else if let previous = frameTrace {
      frameTrace = nil
      owner?.setFrameTrace(nil)
      CallbackTrace.nextToken &+= 1
      emitTraceReset(previous.capture, token: CallbackTrace.nextToken, active: false)
      rotationEvent("frameTraceStopped")
    }
    syncTraceTimer()
  }

  private func emitTraceReset(_ capture: TraceCapture, token: UInt64, active: Bool) {
    onFrameTraceReset(["token": token, "session": capture.session, "generation": capture.generation,
                       "surface": capture.surface, "active": active])
  }

  private func syncTraceTimer() {
    if tracePanelVisible, frameTrace != nil, surfaceVisible, let owner {
      guard traceTimer == nil else { return }
      traceSummaryRevision &+= 1
      owner.setTraceSummaryRevision(traceSummaryRevision)
      let timer = Timer(timeInterval: 0.5, target: target, selector: #selector(DisplayTarget.tracePulse(_:)),
                        userInfo: nil, repeats: true)
      timer.tolerance = 0.05
      RunLoop.main.add(timer, forMode: .common)
      traceTimer = timer
      rotationEvent("traceSummaryTimerArmed")
    } else if traceTimer != nil {
      traceTimer?.invalidate()
      traceTimer = nil
      traceSummaryRevision &+= 1
      owner?.setTraceSummaryRevision(nil)
      rotationEvent("traceSummaryTimerCanceled")
    }
  }

  private func recordTrace(_ display: CADisplayLink, _ start: Double, _ action: CallbackTrace.Action) -> TraceFrameRequest? {
    guard let frameTrace else { return nil }
    traceCallbackID &+= 1
    return frameTrace.record(id: traceCallbackID, display: display, arrival: start, requestedHz: requestedHz, action: action)
  }

  private var tracePhase: String {
    if !foreground || window == nil || !enabled || failed || bounds.isEmpty { return "inactive" }
    if retryBlocked || retryWork != nil { return "waiting" }
    if link == nil { return "idle" }
    return "active"
  }

  fileprivate func tracePulse() {
    let now = CACurrentMediaTime() * 1000
    guard foreground, tracePanelVisible, let owner, let trace = frameTrace, !trace.summaryPending, !trace.exportPending,
          now - trace.lastSummaryDeliveryMs >= 500 else { return }
    let phase = tracePhase
    let segment = trace.activeSegment(phase: phase)
    let callbacks = trace.snapshot(now: now, requestedHz: requestedHz, phase: phase, export: false)
    let summaryRevision = traceSummaryRevision
    trace.summaryPending = true
    owner.copyFrameTrace(capture: trace.capture, cutoff: now, segment: segment, summaryRevision: summaryRevision) { [weak self, weak trace] worker in
      guard let self, let trace, self.frameTrace === trace else { return }
      trace.summaryPending = false
      guard self.foreground, self.tracePanelVisible, self.traceSummaryRevision == summaryRevision,
            self.generation == trace.capture.generation else { return }
      trace.lastSummaryDeliveryMs = CACurrentMediaTime() * 1000
      self.onFrameTrace([
        "worker": worker ?? "", "snapshotMs": now, "generation": trace.capture.generation,
        "surface": trace.capture.surface, "token": trace.capture.token, "session": trace.capture.session,
        "callbacks": callbacks
      ])
    }
  }

  func exportFrameTrace(_ session: String, _ promise: Promise) {
    guard let owner, let trace = frameTrace, trace.capture.session == session, !trace.exportPending else {
      promise.reject("ERR_RUST_TRACE", "Frame trace export is unavailable or already in progress.")
      return
    }
    trace.exportPending = true
    let now = CACurrentMediaTime() * 1000
    let phase = tracePhase
    let callbacks = trace.snapshot(now: now, requestedHz: requestedHz, phase: phase, export: true)
    owner.copyFrameTrace(capture: trace.capture, cutoff: now, segment: trace.activeSegment(phase: phase),
                         summaryRevision: nil) { [weak self, weak trace] worker in
      guard let self, let trace, self.frameTrace === trace, self.generation == trace.capture.generation,
            self.traceRequested == session, self.window != nil else {
        promise.reject("ERR_RUST_TRACE", "The trace ended before export.")
        return
      }
      trace.exportPending = false
      guard let worker else {
        promise.reject("ERR_RUST_TRACE", "The renderer could not export the trace.")
        return
      }
      do {
        let capture = ["token": trace.capture.token, "generation": trace.capture.generation, "surface": trace.capture.surface]
        let payload: [String: Any] = ["capture": capture, "session": session, "records": callbacks]
        let data = try JSONSerialization.data(withJSONObject: payload)
        let callbackJSON = String(decoding: data, as: UTF8.self)
        let json = "{\"version\":2,\"snapshotMs\":\(now),\"callbacks\":\(callbackJSON),\"worker\":\(worker)}"
        guard json.utf8.count <= 1024 * 1024 - 1024 else {
          promise.reject("ERR_RUST_TRACE_SIZE", "Capture exceeds the share limit. Start a shorter capture and try again.")
          return
        }
        promise.resolve(json)
      } catch {
        promise.reject("ERR_RUST_TRACE", "Callback records could not be encoded.")
      }
    }
  }

  func devTuningOwnerState() -> [String: Any] {
    ["session": Double(session), "ready": devTuningOwnerReady,
     "acceptedSequence": Double(lastDevTuning?.sequence ?? 0)]
  }

  private func publishDevTuningOwner(ready: Bool) {
    devTuningOwnerReady = ready
    if kr_dev_tuning_available() { onDevTuningOwner(devTuningOwnerState()) }
  }

  func applyDevTuning(_ sequence: Double, _ value: String, _ expectedSession: Double, _ promise: Promise) {
    guard let token = UInt64(exactly: sequence), token > 0, token <= 9_007_199_254_740_991,
          !value.isEmpty, value.utf8.count <= 8192 else {
      promise.resolve(["sequence": sequence, "status": "rejected", "message": "Invalid tuning message bounds"] as [String: Any])
      return
    }
    guard let owner, devTuningOwnerReady, UInt64(exactly: expectedSession) == session else {
      promise.resolve(["sequence": sequence, "status": "disposed"] as [String: Any])
      return
    }
    let epoch = session
    devTuningSequenceFloor = max(devTuningSequenceFloor, token)
    let request = DevTuningRequest(sequence: token, data: Data(value.utf8))
    owner.enqueueDevTuning(request) { [weak self] status, message in
      guard let self, self.session == epoch else {
        promise.resolve(["sequence": sequence, "status": "disposed"] as [String: Any])
        return
      }
      if status == "applied", token > (self.lastDevTuning?.sequence ?? 0) {
        self.lastDevTuning = request
      }
      if status == "applied" || status == "retry" {
        self.markDirty()
        self.lifecycle()
      }
      var result: [String: Any] = [
        "sequence": sequence, "status": status,
        "sequenceFloor": Double(self.devTuningSequenceFloor),
      ]
      if let message { result["message"] = message }
      promise.resolve(result)
    }
  }

  func copyLayout(_ promise: Promise) {
    guard let owner else { promise.reject("ERR_RUST_LAYOUT", "Rust owner unavailable"); return }
    owner.copyLayout { receipt in
      if let receipt { promise.resolve(receipt) }
      else { promise.reject("ERR_RUST_LAYOUT", "No prepared Rust layout receipt") }
    }
  }
  #endif
  // The return value advertises receipt support. Only wakeDrawAccepted acknowledges a draw.
  func setAnchor(_ value: String) -> Bool {
    guard let data = value.data(using: .utf8), let next = try? JSONDecoder().decode(Anchor.self, from: data) else {
      failed = true; metal.isHidden = true
      lifecycle()
      onStatus(["state": "error", "generation": generation, "message": "Invalid Rust playback anchor"])
      return true
    }
    guard next.generation == generation, next.sequence > sequence else {
      #if DEBUG
      rotationEvent("viewAnchorRejected", sampled: true) {
        ["inputGeneration": next.generation, "inputSequence": next.sequence]
      }
      #endif
      return true
    }
    sequence = next.sequence; anchor = next; markDirty()
    #if DEBUG
    rotationEvent("viewAnchorAccepted", sampled: true)
    #endif
    owner?.setAnchor(next)
    lifecycle()
    return true
  }
  func setActive(_ value: Bool) {
    enabled = value
    if value { markDirty(); refresh() }
    #if DEBUG
    rotationEvent("activeChanged")
    #endif
    lifecycle()
  }
  func setFollowing(_ value: Bool, epoch: Double, generation commandGeneration: Double, gesture: Bool) {
    guard epoch.isFinite, epoch >= 0, commandGeneration.isFinite, commandGeneration >= 0,
          UInt64(commandGeneration) == generation else { return }
    let nextEpoch = UInt64(epoch)
    // A delayed touch-down false belongs to the release gesture even when the
    // near recapture already won physical ownership. Record its epoch without
    // undoing the recapture, then re-announce the recapture at that epoch so JS
    // can accept the current gesture instead of rejecting an older event.
    if lateGestureOwnershipAllowed(value, gesture: gesture, nextEpoch: nextEpoch, identity: UInt64(commandGeneration)) {
      ownershipEpoch = nextEpoch
      if releaseRecaptured { emitRecapturedFollow() }
      return
    }
    guard followCommandAllowed(value, nextEpoch: nextEpoch, identity: UInt64(commandGeneration)) else { return }
    ownershipEpoch = nextEpoch
    if value { ownershipFloor = max(ownershipFloor, nextEpoch) }
    releasePending = false
    releaseRecaptured = false
    following = value
    followEpoch &+= 1
    owner?.setFollowing(value, generation: generation)
    // A paused/settled surface still needs frames while the spring settles.
    markDirty()
    lifecycle()
  }
  private func lateGestureOwnershipAllowed(_ value: Bool, gesture: Bool, nextEpoch: UInt64, identity: UInt64) -> Bool {
    guard identity == self.generation, nextEpoch > self.ownershipEpoch else { return false }
    guard !value, gesture, self.releasePending else { return false }
    return true
  }
  private func emitRecapturedFollow() {
    onStatus(["state": "follow", "generation": generation,
              "ownershipEpoch": ownershipEpoch,
              "message": "Auto-follow resumed near the active line"])
  }
  // A true from before a newer touch, or while that touch owns the viewport,
  // must not reclaim follow even when its JS callback is delayed.
  private func followCommandAllowed(_ value: Bool, nextEpoch: UInt64, identity: UInt64) -> Bool {
    guard identity == self.generation, nextEpoch > self.ownershipEpoch else { return false }
    guard !value || (!self.touchActive && nextEpoch > self.ownershipFloor) else { return false }
    return true
  }
  // Native drag starts ownership without consuming a JS epoch. The following
  // JS false command still records the epoch and keeps command ordering intact.
  private func takeOwnership() {
    releasePending = false
    releaseRecaptured = false
    following = false
    followEpoch &+= 1
    owner?.setFollowing(false, generation: generation)
    markDirty()
    lifecycle()
  }
  override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent?) {
    // Invalidate an in-flight release before JS or the pan recognizer can
    // deliver the next ownership command.
    releasePending = false
    releaseRecaptured = false
    touchActive = true
    ownershipFloor = max(ownershipFloor, ownershipEpoch &+ 1)
    followEpoch &+= 1
    super.touchesBegan(touches, with: event)
  }
  override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent?) {
    touchActive = false
    super.touchesEnded(touches, with: event)
  }
  override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent?) {
    touchActive = false
    super.touchesCancelled(touches, with: event)
  }
  func scrollBy(_ dy: Double) {
    guard dy.isFinite, dy != 0 else { return }
    owner?.scrollBy(dy, generation: generation)
    markDirty()
    lifecycle()
  }
  func fling(_ velocity: Double) {
    guard velocity.isFinite else { return }
    let releaseSession = session
    let releaseGeneration = generation
    let releaseEpoch = followEpoch
    releaseSerial &+= 1
    let serial = releaseSerial
    releasePending = true
    releaseRecaptured = false
    owner?.fling(velocity, nativeMs: CACurrentMediaTime() * 1000, generation: releaseGeneration) { [weak self] resumed in
      guard let self,
            self.session == releaseSession,
            self.generation == releaseGeneration,
            self.followEpoch == releaseEpoch,
            self.releaseSerial == serial,
            !self.failed else { return }
      if resumed {
        self.following = true
        self.releaseRecaptured = true
        self.emitRecapturedFollow()
      } else {
        self.releasePending = false
        self.releaseRecaptured = false
      }
    }
    markDirty()
    lifecycle()
  }
  func hitTest(_ x: Double, _ y: Double, _ promise: Promise) {
    guard x.isFinite, y.isFinite else { promise.reject("ERR_RUST_HIT", "Invalid lyric hit-test point"); return }
    guard let owner, displayedGeneration == generation, !metal.isHidden else {
      if renderEpoch != nil { promise.resolve(["unavailable": true]) }
      else { promise.resolve(Int32(-1)) }
      return
    }
    let requestedGeneration = generation
    let requestedSession = session
    owner.hitTest(x, y, generation: requestedGeneration) { [weak self] index in
      guard let self, !self.failed, self.session == requestedSession,
            self.generation == requestedGeneration, self.displayedGeneration == requestedGeneration else {
        promise.resolve(Int32(-1)); return
      }
      if index == -5, self.renderEpoch != nil { promise.resolve(["unavailable": true]) }
      else { promise.resolve(index) }
    }
  }
  private func refresh() {
    guard window != nil, foreground, enabled, !failed else { return }
    owner?.update(track: track, anchor: anchor, size: bounds.size, scale: window?.screen.scale ?? UIScreen.main.scale)
    owner?.setFollowing(following, generation: generation)
  }
  @objc private func background() { foreground = false; lifecycle() }
  @objc private func foregrounded() { foreground = true; markDirty(); refresh(); lifecycle() }
  private var surfaceVisible: Bool {
    window != nil && foreground && enabled && !failed && bounds.width > 0 && bounds.height > 0
  }
  #if DEBUG
  private var rotationIdentity: RotationTrace.Identity {
    RotationTrace.Identity(view: rotationViewID, owner: rotationOwnerID, session: session)
  }

  private func rotationState() -> [String: Any] {
    let drawable = (metal.layer as! CAMetalLayer).drawableSize
    return [
      "orientation": window?.windowScene?.interfaceOrientation.rawValue ?? 0,
      "bounds": [Double(bounds.width), Double(bounds.height)],
      "drawable": [Double(drawable.width), Double(drawable.height)],
      "scale": Double(metal.contentScaleFactor), "generation": generation, "renderEpoch": renderEpoch ?? 0,
      "revision": frameRevision, "displayedGeneration": displayedGeneration,
      "anchorGeneration": anchor?.generation ?? 0, "anchorSequence": sequence, "playing": anchor?.playing ?? false,
      "visible": surfaceVisible, "foreground": foreground, "active": enabled, "hidden": metal.isHidden,
      "failed": failed, "dirty": dirty, "animating": animating, "busy": busy,
      "link": link != nil, "linkPaused": link?.isPaused ?? false,
      "cuePending": cueWork != nil, "hasCue": nextCueNativeMs.isFinite && nextCueNativeMs >= 0,
      "retryPending": retryWork != nil, "retryCount": retryCount, "retryBlocked": retryBlocked,
      "tracePanelVisible": tracePanelVisible, "frameTraceActive": frameTrace != nil, "traceSummaryTimer": traceTimer != nil
    ]
  }

  private func rotationEvent(_ event: String, sampled: Bool = false, _ extra: () -> [String: Any] = { [:] }) {
    RotationTrace.shared.event(event, identity: rotationIdentity, sampled: sampled) {
      rotationState().merging(extra()) { _, detail in detail }
    }
  }
  #endif
  private func lifecycle() {
    let visible = surfaceVisible
    owner?.setVisible(visible)
    if !visible { cancelRetry(); cancelCue(); resumePending = false }
    if visible && retryWork == nil && !retryBlocked && (dirty || animating) {
      cancelCue()
      if link == nil {
        let next = CADisplayLink(target: target, selector: #selector(DisplayTarget.tick(_:)))
        let maximum = Float(min(120, window?.screen.maximumFramesPerSecond ?? 60))
        #if DEBUG
        requestedHz = Double(maximum)
        #endif
        next.preferredFrameRateRange = CAFrameRateRange(minimum: maximum, maximum: maximum, preferred: maximum)
        next.add(to: .main, forMode: .common)
        link = next
      }
    } else {
      #if DEBUG
      if link != nil { frameTrace?.pause() }
      #endif
      link?.invalidate(); link = nil
      if visible && !busy && retryWork == nil && !retryBlocked {
        resumePending = anchor?.playing == true && (anchor?.rate ?? 0) > 0
        scheduleCue()
      }
    }
    #if DEBUG
    syncTraceTimer()
    let reason: String
    if !visible { reason = "invisible" }
    else if retryBlocked { reason = "awaitInput" }
    else if retryWork != nil { reason = "awaitRetry" }
    else if link != nil { reason = dirty ? "dirty" : "animating" }
    else if busy { reason = "awaitCompletion" }
    else if cueWork != nil { reason = "awaitCue" }
    else { reason = "noCue" }
    if lastRotationSchedule != reason {
      lastRotationSchedule = reason
      rotationEvent("schedule", sampled: reason == "dirty" || reason == "animating") { ["reason": reason] }
    }
    #endif
  }
  private func cancelCue() {
    cueWork?.cancel(); cueWork = nil; cueDeadline = -1
  }
  private func scheduleCue() {
    guard nextCueNativeMs.isFinite, nextCueNativeMs >= 0,
          anchor?.playing == true, (anchor?.rate ?? 0) > 0 else { cancelCue(); return }
    if cueWork != nil && cueDeadline == nextCueNativeMs { return }
    cancelCue()
    let deadline = nextCueNativeMs
    let revision = frameRevision
    let epoch = session
    // Rearm one display interval early. The next vsync still supplies the
    // actual target, and a late timer never replays its stored cue time.
    let hz = Double(min(120, window?.screen.maximumFramesPerSecond ?? 60))
    let delay = max(0, (deadline - CACurrentMediaTime() * 1000) / 1000 - 1 / hz)
    let work = DispatchWorkItem { [weak self] in
      guard let self, self.session == epoch, self.frameRevision == revision,
            self.nextCueNativeMs == deadline, self.cueDeadline == deadline, self.cueWork != nil,
            self.window != nil, self.foreground,
            self.enabled, !self.failed, self.anchor?.playing == true,
            (self.anchor?.rate ?? 0) > 0 else { return }
      self.cancelCue()
      self.markDirty()
      #if DEBUG
      self.rotationEvent("cueFired", sampled: true)
      #endif
      self.lifecycle()
    }
    cueDeadline = deadline
    cueWork = work
    #if DEBUG
    rotationEvent("cueScheduled", sampled: true) { ["delayMs": delay * 1000] }
    #endif
    DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: work)
  }
  fileprivate func tick(_ display: CADisplayLink) {
    #if DEBUG
    let start = frameTrace == nil ? 0 : CACurrentMediaTime()
    #endif
    guard surfaceVisible, !retryBlocked, retryWork == nil else {
      #if DEBUG
      _ = recordTrace(display, start, .inactive)
      #endif
      lifecycle(); return
    }
    if busy {
      #if DEBUG
      _ = recordTrace(display, start, .busy)
      rotationEvent("busyTick", sampled: true) { ["request": rotationDrawID] }
      #endif
      return
    }
    guard dirty || animating else {
      #if DEBUG
      _ = recordTrace(display, start, .idle)
      #endif
      lifecycle(); return
    }
    guard let owner else {
      #if DEBUG
      _ = recordTrace(display, start, .inactive)
      #endif
      return
    }
    busy = true; dirty = false
    let epoch = session
    let requestedRevision = frameRevision
    let resumeStepMs = resumePending ? max(0, display.targetTimestamp - display.timestamp) * 1000 : 0
    resumePending = false
    #if DEBUG
    let trace = recordTrace(display, start, .request)
    rotationDrawID &+= 1
    let request = rotationDrawID
    let job = RotationTrace.Job(identity: owner.rotationIdentity, operation: .draw, request: request, revision: requestedRevision)
    RotationTrace.shared.phase("queued", job: job, sampled: true) { rotationState() }
    #else
    let trace: TraceFrameRequest? = nil
    let request: UInt64 = 0
    #endif
    owner.draw(targetMs: display.targetTimestamp * 1000, resumeStepMs: resumeStepMs, trace: trace, request: request, revision: requestedRevision) { [weak self] result, renderedGeneration, settling, nextCue, wakeAnchor in
      #if DEBUG
      let reason: String
      if let self {
        if self.session != epoch { reason = "staleSession" }
        else if self.failed { reason = "failed" }
        else if self.frameRevision != requestedRevision { reason = "staleRevision" }
        else if renderedGeneration != self.generation { reason = "staleGeneration" }
        else if !self.surfaceVisible { reason = "invisible" }
        else { reason = "accepted" }
      } else { reason = "viewGone" }
      RotationTrace.shared.phase("callback", job: job, sampled: reason == "accepted", terminal: true, result: result) {
        var fields = self?.rotationState() ?? [:]
        fields["reason"] = reason
        fields["currentSession"] = self?.session ?? 0
        fields["currentOwner"] = self?.rotationOwnerID ?? 0
        fields["renderedGeneration"] = renderedGeneration
        fields["settling"] = settling
        fields["resultHasCue"] = nextCue.isFinite && nextCue >= 0
        return fields
      }
      #endif
      guard let self, self.session == epoch else { return }
      self.busy = false
      guard !self.failed else { return }
      if result == 3 { self.dirty = true } // capacity retry at next fresh vsync
      guard self.frameRevision == requestedRevision, renderedGeneration == self.generation, self.surfaceVisible else {
        self.lifecycle(); return
      }
      self.animating = settling
      if result != 0 && resumeStepMs > 0 { self.resumePending = true }
      if result == 3 {
        // No backoff and no stored target; completion polling continues at vsync.
      } else if result == 2 {
        self.scheduleRetry(revision: requestedRevision, epoch: epoch)
      } else if result == 1 {
        // No anchor/track yet. A new input/ready handshake will rearm, not a frame loop.
        self.retryBlocked = true
      } else if result == 0 {
        self.nextCueNativeMs = nextCue
        self.retryCount = 0
        self.metal.isHidden = false
        if let wakeAnchor, let wakeID = wakeAnchor.wakeID,
           self.anchor?.wakeID == wakeID, self.sequence == wakeAnchor.sequence,
           self.reportedWakeSequence != wakeAnchor.sequence {
          self.reportedWakeSequence = wakeAnchor.sequence
          self.onStatus(["state": "wakeDrawAccepted", "generation": renderedGeneration,
                         "wakeID": wakeID, "sequence": wakeAnchor.sequence])
        }
        if self.surfaceWaiting || self.displayedGeneration != renderedGeneration {
          self.surfaceWaiting = false
          self.displayedGeneration = renderedGeneration
          self.onStatus(["state": "presented", "generation": renderedGeneration, "message": "Rust submitted a present call for the current track"])
        }
      }
      self.lifecycle()
    }
  }
  private func markDirty() {
    cancelCue()
    nextCueNativeMs = -1
    dirty = true
    frameRevision &+= 1
    retryCount = 0
    retryBlocked = false
    cancelRetry()
  }
  private func cancelRetry() {
    retryWork?.cancel(); retryWork = nil
  }
  private func scheduleRetry(revision: UInt64, epoch: UInt64) {
    guard surfaceVisible, retryWork == nil else { return }
    dirty = true
    let recovering = retryCount >= Self.retryDelays.count
    let delay = recovering ? Self.recoveryDelay : Self.retryDelays[retryCount]
    if !recovering { retryCount += 1 }
    if recovering && !surfaceWaiting {
      surfaceWaiting = true
      onStatus(["state": "waiting", "generation": generation,
                "message": "Rust surface temporarily unavailable. Retrying."])
    }
    // Rearm the display link. The next callback supplies a fresh frame target.
    let work = DispatchWorkItem { [weak self] in
      guard let self, self.session == epoch, self.frameRevision == revision,
            self.surfaceVisible, self.retryWork != nil else { return }
      self.retryWork = nil
      self.lifecycle()
      #if DEBUG
      self.rotationEvent("retryFired", sampled: recovering)
      #endif
    }
    retryWork = work
    DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: work)
    #if DEBUG
    rotationEvent("retryScheduled", sampled: recovering) { ["delayMs": delay * 1000, "recovering": recovering] }
    #endif
  }
  deinit {
    cueWork?.cancel()
    retryWork?.cancel()
    link?.invalidate()
    #if DEBUG
    traceTimer?.invalidate()
    #endif
    NotificationCenter.default.removeObserver(self)
    owner?.dispose()
  }
}

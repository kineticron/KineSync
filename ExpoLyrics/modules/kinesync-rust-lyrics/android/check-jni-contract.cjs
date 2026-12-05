// Limited JNI and Kotlin source contract. Predicate probes do not exercise JNI symbols, Kotlin lifecycle, or TextureView presentation on Android.
// Verifies every RustBridge external fun has a matching JNI symbol, and the CMake header path resolves.
const fs = require("fs"), path = require("path");
const d = __dirname;
const kt = fs.readFileSync(path.join(d, "src/main/java/dev/kineticron/rustlyrics/RustBridge.kt"), "utf8");
const cpp = fs.readFileSync(path.join(d, "src/main/cpp/kinesync_rust_lyrics.cpp"), "utf8");
const ext = [...kt.matchAll(/external fun (\w+)/g)].map((m) => m[1]);
const nat = [...cpp.matchAll(/^FN\(\w+, (\w+)\)/gm)].map((m) => m[1]);
const errs = [];
for (const n of ext) if (!nat.includes(n)) errs.push("missing JNI symbol " + n);
for (const n of nat) if (!ext.includes(n)) errs.push("unused JNI symbol " + n);
if (!/^#define FN\(type, name\)/m.test(cpp)) errs.push("FN macro must take a return type");
const header = path.resolve(d, "src/main/cpp", "../../../../../../../native/lyrics-renderer/include/KineSyncLyrics.h");
if (!fs.existsSync(header)) errs.push("header path unresolved " + header);
const view = fs.readFileSync(path.join(d, "src/main/java/dev/kineticron/rustlyrics/KineSyncRustLyricsView.kt"), "utf8");
const owner = fs.readFileSync(path.join(d, "src/main/java/dev/kineticron/rustlyrics/RustOwner.kt"), "utf8");
const moduleSource = fs.readFileSync(path.join(d, "src/main/java/dev/kineticron/rustlyrics/KineSyncRustLyricsModule.kt"), "utf8");
const metrics = cpp.match(/^FN\(jboolean, fillMetrics\)\(JNIEnv \*env, jobject, jlong p, jdoubleArray out\) \{([\s\S]*?)\n\}/m)?.[1] || "";
const metricSlots = [
  ["FRAMES", "frames"], ["GENERATION", "generation"], ["POSITION", "position_ms"],
  ["CPU_SCENE", "cpu_scene_ms"], ["CPU_ENCODE", "cpu_encode_ms"], ["GPU_INTERVAL", "gpu_interval_ms"],
  ["WAIT", "wait_ms"], ["CPU_BLIT", "cpu_blit_ms"], ["LAYOUT", "layout_ms"], ["WIDTH", "width"],
  ["HEIGHT", "height"], ["CAPS", "capabilities"], ["ANIMATING", "animating"], ["ACQUIRE", "acquire_ms"],
  ["BLIT_SUBMIT", "blit_submit_ms"], ["POLL", "poll_ms"], ["PRESENT_CALL", "present_call_ms"],
  ["COMPLETED", "completed"], ["OUTSTANDING", "outstanding"], ["GPU_BUSY", "gpu_busy"],
  ["TARGET", "target_native_ms"], ["NEXT_CUE", "next_cue_native_ms"], ["VISIBLE_CHANGES", "visible_changes"],
];
const nativeSlots = metrics.match(/const double v\[\] = \{([^}]+)\}/)?.[1]
  .split(",").map((slot) => slot.trim().replace(/^\(double\)/, "")) || [];
const kotlinSlots = new Map([...kt.matchAll(/\bconst val M_(\w+) = (\d+)\b/g)].map(([, name, index]) => [name, Number(index)]));
const kotlinSlotCount = Number(kt.match(/\bconst val METRIC_SLOT_COUNT = (\d+)\b/)?.[1]);
const nativeSlotCount = Number(metrics.match(/\bconstexpr jsize slotCount = (\d+)\b/)?.[1]);
if (kotlinSlotCount !== metricSlots.length || nativeSlotCount !== metricSlots.length ||
    nativeSlots.length !== metricSlots.length || kotlinSlots.size !== metricSlots.length ||
    metricSlots.some(([name, field], index) => kotlinSlots.get(name) !== index || nativeSlots[index] !== "m." + field)) {
  errs.push("metrics must preserve all 23 JNI slots in Kotlin and C++");
}
if (!/external fun fillMetrics\(owner: Long, out: DoubleArray\): Boolean\b/.test(kt) ||
    /NewDoubleArray/.test(metrics) ||
    !/if \(!p \|\| !out \|\| env->GetArrayLength\(out\) < slotCount\) return JNI_FALSE;[\s\S]*?if \(kr_metrics\(owner\(p\)->handle, &m\) < 0\) return JNI_FALSE;[\s\S]*?SetDoubleArrayRegion\(out, 0, slotCount, v\);\s*return JNI_TRUE;/.test(metrics)) {
  errs.push("JNI fillMetrics must validate the caller buffer and write only on success without allocating an array");
}
const draw = owner.match(/\bfun draw\([^\n]+ = worker\.post \{([\s\S]*?)\n  \}/)?.[1] || "";
if (!/private val metricsBuffer = DoubleArray\(RustBridge\.METRIC_SLOT_COUNT\)/.test(owner) ||
    /\bDoubleArray\s*\(/.test(draw) ||
    !/val m = metricsBuffer\s+if \(!RustBridge\.fillMetrics\(handle, m\)\) \{ failure\(\); return@post \}\s+if \(result == 0\) renderedGeneration = m\[RustBridge\.M_GENERATION\]\.toLong\(\)\s+animating = m\[/.test(draw) ||
    !/FrameResult\(result, renderedGeneration, animating, nextCue, wakeAnchor\)/.test(draw)) {
  errs.push("worker draw must reuse the owner metrics buffer and handle failure before reading slots");
}
if (/textureView\.visibility\s*=/.test(view)) errs.push("TextureView must stay VISIBLE; use alpha");
// Settings must hide the retained texture even when a worker frame arrives late.
const viewMethod = (name) => view.match(new RegExp("\\bfun " + name + "\\([\\s\\S]*?\\n  \\}"))?.[0] || "";
const presentation = viewMethod("updatePresentationVisibility");
const alphaWrites = view.match(/textureView\.alpha\s*=(?!=)/g) || [];
if (alphaWrites.length !== 1 || !/textureView\.alpha = if \(presentable\) 1f else 0f/.test(presentation)) {
  errs.push("all texture alpha writes must use the centralized presentation gate");
}
for (const name of ["lifecycle", "onDetachedFromWindow", "onSurfaceTextureAvailable", "onSurfaceTextureDestroyed"]) {
  if (!/updatePresentationVisibility\(\)/.test(viewMethod(name))) errs.push(name + " must update texture presentation");
}
for (const name of ["setActive", "onWindowVisibilityChanged", "onAttachedToWindow"]) {
  if (!/lifecycle\(\)/.test(viewMethod(name))) errs.push(name + " must apply the presentation lifecycle");
}
for (const name of ["onSurfaceTextureAvailable", "onSurfaceTextureDestroyed"]) {
  if (!/displayedGeneration = -1L/.test(viewMethod(name))) errs.push(name + " must invalidate the presented generation");
}
if (!/private var displayedGeneration = -1L/.test(view)) errs.push("a new view must start without presented content");
const frame = viewMethod("onFrame");
if (!/if \(session != epoch\) return[\s\S]*?if \(failed\) return[\s\S]*?if \(frameRevision != requestedRevision \|\| r\.generation != generation\) \{ lifecycle\(\); return \}[\s\S]*?0 -> \{[\s\S]*?displayedGeneration = r\.generation[\s\S]*?lifecycle\(\)/.test(frame)) {
  errs.push("only a successful frame matching the current session, revision and generation may update presentation");
}
const setTrack = viewMethod("setTrack");
const trackChange = setTrack.match(/if \((nextTrackId[^\n]+)\) \{([^}]+)\}/);
if (!trackChange || !/displayedGeneration = -1L/.test(trackChange[2]) ||
    (setTrack.match(/displayedGeneration\s*=/g) || []).length !== 1 ||
    setTrack.indexOf("updatePresentationVisibility()") < setTrack.indexOf("displayedGeneration = -1L")) {
  errs.push("setTrack must invalidate old pixels on an identity change before applying the presentation gate");
}
// Exercise the actual Kotlin Boolean expression, which also uses valid JS syntax.
const gate = presentation.match(/val presentable = ([\s\S]*?)\n    textureView\.alpha/);
if (!gate) {
  errs.push("missing texture presentation predicate");
} else {
  const fields = ["attached", "foreground", "enabled", "failed", "surfaceWaiting", "owner", "displayedGeneration", "generation"];
  const presentable = new Function(...fields, "return (" + gate[1] + ");");
  const state = { attached: true, foreground: true, enabled: true, failed: false, surfaceWaiting: false,
    owner: {}, displayedGeneration: 7, generation: 7 };
  const expectPresentation = (label, patch, expected) => {
    const sample = { ...state, ...patch };
    if (presentable(...fields.map((key) => sample[key])) !== expected) errs.push("texture presentation: " + label);
  };
  expectPresentation("current content", {}, true);
  expectPresentation("inactive retained content", { enabled: false }, false);
  expectPresentation("late current frame while inactive", { enabled: false, displayedGeneration: 7 }, false);
  expectPresentation("reactivation with current content", { enabled: true }, true);
  if (trackChange) {
    const changesInstance = new Function("nextTrackId", "trackId", "nextEpoch", "renderEpoch", "return (" + trackChange[1] + ");");
    for (const [label, nextTrackId, nextEpoch, expected] of [
      ["same-instance revision", "song", 1, true],
      ["different track", "other", 1, false],
      ["coalesced return to the same track ID", "song", 2, false],
    ]) {
      const displayedGeneration = changesInstance(nextTrackId, "song", nextEpoch, 1) ? -1 : 7;
      expectPresentation("reactivation after " + label, { enabled: true, displayedGeneration, generation: 8 }, expected);
    }
  }
  expectPresentation("new surface without a frame", { displayedGeneration: -1, generation: 0 }, false);
  expectPresentation("surface retry retains an already presented same-instance frame", { surfaceWaiting: true }, true);
  expectPresentation("surface retry before the first eligible frame stays hidden", { surfaceWaiting: true, displayedGeneration: -1 }, false);
  for (const patch of [{ attached: false }, { foreground: false }, { failed: true }, { owner: null }]) {
    expectPresentation("late frame while " + JSON.stringify(patch), { ...patch, displayedGeneration: 7 }, false);
  }
}
if (!/override fun onLayout/.test(view)) errs.push("view must lay out its TextureView");
if (!/onSurfaceTextureDestroyed[\s\S]*?removeFrameCallback/.test(view)) errs.push("destroy must cancel Choreographer");
if (!/profilerReason/.test(owner)) errs.push("metrics need profilerReason");
if (/new Owner\{/.test(cpp)) errs.push("use nothrow new");
if (/dispatchTouchEvent|onTouchEvent|onInterceptTouchEvent|VelocityTracker|MotionEvent|requestDisallowInterceptTouchEvent|touchActive|ownershipFloor/.test(view)) {
  errs.push("Android must leave touch classification and movement to JS");
}
for (const name of ["setTrack", "onDetachedFromWindow", "onSurfaceTextureDestroyed"]) {
  if (!/clearGesture\(\)/.test(viewMethod(name))) errs.push(name + " must invalidate Android gesture ownership");
}
for (const [name, args] of [
  ["setFollowing", "value, epoch, generation, gesture"],
  ["reserveTouchEpoch", "value, epoch, generation"],
  ["scrollBy", "dy, epoch, generation"],
  ["fling", "velocity, epoch, generation"],
]) {
  const forward = `-> view.${name}(${args}) }.runOnQueue(Queues.MAIN)`;
  if (!moduleSource.split("\n").some(line => line.includes(`AsyncFunction("${name}")`) && line.includes(forward))) {
    errs.push(name + " must forward the JS ownership arguments on the main queue");
  }
}
for (const name of ["scrollBy", "fling"]) {
  const call = new RegExp("\\." + name + "\\(", "g");
  if ((view.match(call) || []).length !== 1 || !viewMethod(name).includes("o." + name + "(")) {
    errs.push(name + " must have exactly one forwarding path to the Rust owner");
  }
}
if (!/kPremul/.test(cpp)) errs.push("JNI creation boundary must document premultiplied alpha");
if (errs.length) { console.error(errs.join("\n")); process.exit(1); }
console.log("Android JNI source contract ok:", ext.length, "functions");

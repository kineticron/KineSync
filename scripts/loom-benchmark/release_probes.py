"""Insert the same observations into generated copies of two different Android views."""
from difflib import unified_diff
from hashlib import sha256
from pathlib import Path
from shutil import copytree
import sys

VIEW = "dev/kineticron/rustlyrics/KineSyncRustLyricsView.kt"
# Different production views require distinct whole-file postimages.
GENERATED = {
    "baseline": "53d5e7113a4d00501363d8c64f1670cb9df87b05198d4a63edf57c5ca367349d",
    "loom": "c18619662c2be9e09a8abbfa7b44480a0bb7483397fe725853e46262bba7b75e",
}
PROBES = {
    "  private var session = 0L": '''
  private var benchmarkPresentedFrame = ""
  private var benchmarkPresents = 0L
  private var benchmarkCallbacks = 0L
  private var benchmarkSampleNativeMs = 0.0
  private fun benchmarkScroll(delta: Double) {
    if (delta != 0.0 && delta.isFinite()) {
      android.util.Log.i("KineSyncBench", "state=scroll view=${System.identityHashCode(this)} generation=$generation direction=${if (delta > 0) 1 else -1}")
    }
  }''',
    "  private fun tick(frameNs: Long) {": "    benchmarkCallbacks++",
    '    if (session != epoch || (event["generation"] as? Long) != generation) return': '''
    if (event["state"] == "metrics") {
      android.util.Log.i("KineSyncBench", "nativeMetrics=" + JSONObject(event.mapValues { (_, v) -> if (v is Double && !v.isFinite()) null else v }).toString())
    } else {
      android.util.Log.i("KineSyncBench", "state=${event["state"]} view=${System.identityHashCode(this)} generation=$generation")
    }''',
    "    generation = id; sequence = 0; anchor = null; animating = false": '''
    benchmarkPresentedFrame = ""
    android.util.Log.i("KineSyncBench", "state=track view=${System.identityHashCode(this)} generation=$id lines=${JSONObject(value).getJSONArray("lines").length()}")''',
    "    sequence = next.sequence; anchor = next; markDirty()":
        '    android.util.Log.i("KineSyncBench", "state=anchor view=${System.identityHashCode(this)} generation=$generation sequence=${next.sequence} position=${next.positionMs} nativeMs=${RustBridge.nowMs()}")',
    '      onStatus(mapOf("state" to "error", "generation" to generation, "message" to "Invalid Rust playback anchor"))':
        '      android.util.Log.i("KineSyncBench", "state=error view=${System.identityHashCode(this)} generation=$generation")',
    "      retryBlocked = true; surfaceWaiting = true; updatePresentationVisibility()": '''
      benchmarkPresentedFrame = ""
      android.util.Log.i("KineSyncBench", "state=waiting view=${System.identityHashCode(this)} generation=$generation")''',
    "    session++; busy = false; animating = false": '''
    benchmarkPresentedFrame = ""
    android.util.Log.i("KineSyncBench", "state=surfaceDestroyed view=${System.identityHashCode(this)} generation=$generation")''',
    "        nextCueNativeMs = r.nextCueMs": '''
        benchmarkPresents++
        val benchmarkNow = RustBridge.nowMs()
        if (benchmarkNow - benchmarkSampleNativeMs >= 1000.0) {
          benchmarkSampleNativeMs = benchmarkNow
          android.util.Log.i("KineSyncBench", "state=presentSample view=${System.identityHashCode(this)} generation=$generation sequence=$sequence sampleNativeMs=$benchmarkNow width=$width height=$height presentCalls=$benchmarkPresents callbacks=$benchmarkCallbacks")
        }
        val benchmarkFrame = "$session:$sequence:$width:$height"
        if (benchmarkFrame != benchmarkPresentedFrame) {
          benchmarkPresentedFrame = benchmarkFrame
          android.util.Log.i("KineSyncBench", "state=presented view=${System.identityHashCode(this)} generation=$generation sequence=$sequence nativeMs=${RustBridge.nowMs()}")
        }''',
}
# The release consumes touch pixels here. The candidate already receives logical scroll units.
SCROLL = {
    "baseline": ("          owner?.scrollBy(-dy / density.toDouble()); markDirty(); lifecycle()",
                 "          if (owner != null) benchmarkScroll(-dy / density.toDouble())"),
    "loom": ("    o.scrollBy(dy, generation); markDirty(); lifecycle()", "    benchmarkScroll(dy)"),
}


def instrument(original, variant):
    source = original
    anchor, call = SCROLL[variant]
    for line, probe in [*PROBES.items(), (anchor, call)]:
        if source.splitlines().count(line) != 1:
            raise ValueError("Expected a unique Kotlin instrumentation anchor: " + line)
        source = source.replace(line + "\n", line + "\n" + probe.lstrip("\n") + "\n", 1)
    if sha256(source.encode()).hexdigest() != GENERATED[variant]:
        raise ValueError("Unexpected generated view bytes")
    return source


def generate(variant, evidence, build):
    java = Path("modules/kinesync-rust-lyrics/android/src/main/java")
    original = (java / VIEW).read_text()
    source = instrument(original, variant)
    if build:
        generated = Path("android/benchmark-instrumentation")
        copytree(java, generated)
        (generated / VIEW).write_text(source)
    patch = unified_diff(original.splitlines(True), source.splitlines(True),
                         fromfile="production/" + VIEW, tofile="generated/" + VIEW)
    (evidence / "instrumentation.patch").write_text("".join(patch))
    (evidence / "instrumentation.sha256").write_text(sha256(source.encode()).hexdigest() + "\n")
    (evidence / "probes.kt").write_text("\n".join(PROBES.values()) + "\n")


if __name__ == "__main__":
    generate(sys.argv[1], Path(sys.argv[2]), sys.argv[3] == "build")

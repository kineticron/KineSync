#!/usr/bin/env bash
set -euo pipefail

if [[ $# != 4 || ! "$1" =~ ^(deps|build)$ || ! "$2" =~ ^(baseline|loom)$ ]]; then
  echo 'Usage: build.sh <deps|build> <baseline|loom> <checkout> <artifact-dir>' >&2
  exit 2
fi
# Validate resource hooks before any filesystem or build side effect.
resource_override=0
resource_number() {
  local name=$1 fallback=$2 minimum=$3 maximum=$4 value
  value=${!name-$fallback}
  if [[ ${!name+x} ]]; then resource_override=1; fi
  if [[ ! "$value" =~ ^[1-9][0-9]*$ || ${#value} -gt 4 ]]; then
    echo "Invalid bounded resource control: $name" >&2; exit 2
  fi
  if (( value < minimum || value > maximum )); then
    echo "Out-of-range resource control: $name" >&2; exit 2
  fi
  printf -v "$5" '%s' "$value"
}
resource_number KINESYNC_GRADLE_HEAP_MB 5120 512 5120 gradle_heap_mb
resource_number KINESYNC_GRADLE_METASPACE_MB 1024 128 1024 gradle_meta_mb
resource_number KINESYNC_GRADLE_WORKERS 2 1 2 gradle_workers
gradle_heap=5g
gradle_meta=1g
wrapper_heap=default
if [[ ${KINESYNC_GRADLE_HEAP_MB+x} ]]; then
  gradle_heap="${gradle_heap_mb}m"
  wrapper_heap="$gradle_heap"
fi
if [[ ${KINESYNC_GRADLE_METASPACE_MB+x} ]]; then gradle_meta="${gradle_meta_mb}m"; fi
if [[ ${KINESYNC_CARGO_BUILD_JOBS+x} ]]; then
  resource_number KINESYNC_CARGO_BUILD_JOBS 1 1 2 cargo_jobs
  export CARGO_BUILD_JOBS="$cargo_jobs"
fi
kotlin_args=()
kotlin_strategy=default
if [[ "$resource_override" == 1 ]]; then
  kotlin_args=(-Pkotlin.compiler.execution.strategy=in-process)
  kotlin_strategy=in-process
fi
native_pool=unset
if [[ ${KINESYNC_NATIVE_JOB_POOL_SIZE+x} ]]; then
  if [[ "$KINESYNC_NATIVE_JOB_POOL_SIZE" != 1 ]]; then
    echo 'KINESYNC_NATIVE_JOB_POOL_SIZE must be canonical 1' >&2; exit 2
  fi
  native_pool=1
  export KINESYNC_NATIVE_JOB_POOL_SIZE
fi
# End bounded resource hooks.
task=$1
variant=$2
harness_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
harness=$(cd "$(dirname "${BASH_SOURCE[0]}")" && git rev-parse HEAD)
: "${KINESYNC_EXPECTED_HARNESS_SHA:?Explicit coordinated invocation H is required}"
test "$harness" = "$KINESYNC_EXPECTED_HARNESS_SHA"
repo=$(realpath "$3")
mkdir -p "$4"
output=$(realpath "$4")
# Source IDs remain original checkout IDs. Only gpu.rs may be injected.
source_sha=$(git -C "$repo" rev-parse HEAD)
policy="$harness_dir/scripts/loom-benchmark/android-pair-policy.json"
patch="$harness_dir/scripts/loom-benchmark/android-pair-policy.patch"
python3 "$harness_dir/scripts/loom-benchmark/android-pair-policy.py" \
  --source "$repo" --variant "$variant" --expected-source "$source_sha" \
  --harness "$harness_dir" --expected-harness "$KINESYNC_EXPECTED_HARNESS_SHA" \
  --child "$harness_dir/scripts/loom-benchmark/android-pair-child.json" \
  --policy "$policy" --patch "$patch" --scratch "$output/policy-staging" \
  --evidence "$output/android-pair-policy.json"
export KINESYNC_BENCHMARK_RETAIN_OUTPUTS=1 KINESYNC_ANDROID_RETAIN_OUTPUTS=1
# npm and Expo may remove files internally even in otherwise fresh trees.
# This route is deliberately blocked until the reviewed Linux guard is present.
node_guard="$harness_dir/scripts/loom-benchmark/retain-node-cleanup.cjs"
test -f "$node_guard" || { echo 'Reviewed Node retention guard is required' >&2; exit 1; }
export KINESYNC_PRIVATE_ROOT="$repo"
# Confine cooperative Node cleanup and cache writes to this fresh checkout.
private="$repo/.benchmark-private"
test ! -e "$private" && test ! -L "$private" || { echo 'Refusing existing private environment' >&2; exit 1; }
mkdir "$private"
mkdir "$private/home" "$private/tmp" "$private/npm-cache" \
  "$private/cargo" "$private/rustup" "$private/gradle" "$private/android-user"
export HOME="$private/home" TMPDIR="$private/tmp" TMP="$private/tmp" TEMP="$private/tmp"
export npm_config_cache="$private/npm-cache"
# Never inherit shared native cache homes. Keep job-owned caches after the run.
export CARGO_HOME="$private/cargo" RUSTUP_HOME="$private/rustup"
export GRADLE_USER_HOME="$private/gradle" ANDROID_USER_HOME="$private/android-user"
export PATH="$CARGO_HOME/bin:$PATH"
# All JVM startups, including the wrapper and inherited worker environments,
# use this job-owned temp path. Do not inherit higher-precedence JVM options.
unset JAVA_OPTS GRADLE_OPTS JDK_JAVA_OPTIONS _JAVA_OPTIONS
export JAVA_TOOL_OPTIONS="-Djava.io.tmpdir=\"$private/tmp\""
if [[ "$wrapper_heap" != default ]]; then export JAVA_TOOL_OPTIONS="$JAVA_TOOL_OPTIONS -Xmx$wrapper_heap"; fi
export NODE_OPTIONS="--require=$node_guard"
test ! -e "$repo/ExpoLyrics/node_modules"
test ! -e "$repo/ExpoLyrics/android"
cd "$repo/ExpoLyrics"
export CI=1 EXPO_OFFLINE=1 KINESYNC_ISOLATED_LYRICS_LAB=1 KINESYNC_RENDERER=fabric
template=58.0.16
loom_commit=355e53b9e36129fbee6d6bc1257156755965c720
peer_flags=(--legacy-peer-deps=false --strict-peer-deps)
if [[ "$variant" == loom ]]; then
  export KINESYNC_RENDERER=loom
  template=58.0.35
  echo "b4e6dd100958100e6e7ab1abd46a7e3971ecf17d11fdce308cce704a2a5ab661  ../vendor/react-native-loom-$loom_commit.tgz" | sha256sum --check
elif [[ "${BASELINE_PEER_POLICY:-strict}" == recorded-baseline ]]; then
  # The exact RC baseline has an incompatible prerelease peer range. Honor its
  # checked-in npm policy only for the explicitly configured baseline.
  test "$(git rev-parse HEAD)" = 630b3f75146f6dad7f49cd98284f72f1d0cdc0e2
  grep -qx 'legacy-peer-deps=true' .npmrc
  peer_flags=(--legacy-peer-deps=true --strict-peer-deps=false)
fi

{
  printf 'variant=%s\nsource_sha=%s\nharness_sha=%s\nmode=%s\nnode=%s\nnpm=%s\n' \
    "$variant" "$(git rev-parse HEAD)" "$harness" \
    "$KINESYNC_RENDERER" "$(node --version)" "$(npm --version)"
  printf 'peer_policy=%s\ntemplate=expo-template-bare-minimum@%s\nabi=x86_64\n' "${peer_flags[*]}" "$template"
  printf 'gradle_heap=%s\ngradle_metaspace=%s\ngradle_workers=%s\ncargo_build_jobs=%s\nkotlin_strategy=%s\nwrapper_heap=%s\n' \
    "$gradle_heap" "$gradle_meta" "$gradle_workers" "${CARGO_BUILD_JOBS-unset}" "$kotlin_strategy" "$wrapper_heap"
  printf 'native_shared_pool=%s\n' "$native_pool"
  sha256sum package-lock.json
} > "$output/build-info.txt"
python3 - "$output/android-pair-policy.json" <<'PINS' >> "$output/build-info.txt"
import json, sys
for key, value in sorted(json.load(open(sys.argv[1])).items()):
    print("android_pair_" + key + "=" + value)
PINS
npm ci --ignore-scripts "${peer_flags[@]}" --no-audit --no-fund 2>&1 | tee "$output/npm.log"
node - <<'JS' >> "$output/build-info.txt"
const fs = require('node:fs');
const lock = require('./package-lock.json').packages;
for (const name of ['react', 'react-native', 'expo', 'expo-modules-core', 'react-native-loom', '@shopify/react-native-skia', 'react-native-skia-android', 'react-native-reanimated', 'react-native-worklets']) {
  const entry = lock['node_modules/' + name];
  if (entry) console.log(name + '=' + entry.version);
}
const skia = require('./node_modules/@shopify/react-native-skia/package.json');
const android = require('./node_modules/react-native-skia-android/package.json');
if (skia.dependencies['react-native-skia-android'] !== android.version ||
    !fs.statSync('node_modules/react-native-skia-android/libs/x86_64/libskia.a').size) {
  throw Error('The locked Skia Android binary package is incomplete');
}
JS
# This package ships the x86_64 static libs directly. The esbuild platform
# optional dependency also ships its executable, so no lifecycle is needed.
if [[ "$task" == deps ]]; then exit 0; fi

# Stage the pinned, checksum-verified implementation with bounded network
# retries before expensive native work. Both APK variants use the same bytes.
export KINESYNC_BENCHMARK_PLUGIN_REPO="$output/foojay-repository"
bash "$harness_dir/scripts/loom-benchmark/prepare-foojay.sh" "$KINESYNC_BENCHMARK_PLUGIN_REPO" 2>&1 | tee "$output/foojay-download.log"
sha256sum "$KINESYNC_BENCHMARK_PLUGIN_REPO/org/gradle/toolchains/foojay-resolver/1.0.0/foojay-resolver-1.0.0.jar" >> "$output/build-info.txt"
cp "$harness_dir/scripts/loom-benchmark/foojay.gradle" "$output/"

test ! -e android
sdk_root=${ANDROID_HOME:-${ANDROID_SDK_ROOT:?Android SDK required}}
sdk_root=$(realpath "$sdk_root")
export ANDROID_HOME="$sdk_root" ANDROID_SDK_ROOT="$sdk_root"
sdk_value() { sed -nE "s/^$1[[:space:]]*=[[:space:]]*\"([0-9.]+)\".*/\1/p" node_modules/react-native/gradle/libs.versions.toml; }
sdk=$(sdk_value compileSdk)
tools=$(sdk_value buildTools)
ndk=$(sdk_value ndkVersion)
cmake=$(sed -nE 's/.*System.getenv\("CMAKE_VERSION"\) \?: "([0-9.]+)".*/\1/p' node_modules/react-native/ReactAndroid/build.gradle.kts)
test -n "$sdk" && test -n "$tools" && test -n "$ndk" && test -n "$cmake"
# Read installed metadata only. Missing packages need separate private staging review.
# No SDK manager runs against the shared installation.
python3 - "$sdk_root" "$sdk" "$tools" "$ndk" "$cmake" <<'SDK' 2>&1 | tee "$output/android-sdk.log"
from pathlib import Path
import sys
import re
import xml.etree.ElementTree as ET

root = Path(sys.argv[1])
api, tools, ndk, cmake = sys.argv[2:]
platforms = [root / "platforms" / ("android-" + api + suffix) for suffix in (".0", "")]
platform = next((path for path in platforms if path.is_dir()), platforms[0])
packages = [
    (platform, "platforms;" + platform.name, None, ["android.jar"]),
    (root / "build-tools" / tools, "build-tools;" + tools, tools, ["aapt2", "zipalign"]),
    (root / "ndk" / ndk, "ndk;" + ndk, ndk, ["build/cmake/android.toolchain.cmake"]),
    (root / "cmake" / cmake, "cmake;" + cmake, cmake, ["bin/cmake", "bin/ninja"]),
]
def stable_platform(props, metadata, package):
    def canonical(value):
        return bool(re.fullmatch(r"(0|[1-9][0-9]*)", value))
    if not re.fullmatch(r"[1-9][0-9]*", api):
        raise ValueError("invalid expected API")
    allowed_api = (api, api + ".0")
    if package not in ("platforms;android-" + value for value in allowed_api):
        raise ValueError("noncanonical platform package")
    if props.get("AndroidVersion.ApiLevel") not in allowed_api:
        raise ValueError("installed platform API mismatch")
    for key in ("AndroidVersion.CodeName", "Platform.CodeName"):
        if props.get(key, "") not in ("", "REL"):
            raise ValueError("preview platform codename")
    for key, allowed in (("AndroidVersion.PreviewSdkInt", ("0",)),
                         ("AndroidVersion.IsPreview", ("false",)),
                         ("AndroidVersion.BetaVersion", ("", "0"))):
        if key in props and props[key] not in allowed:
            raise ValueError("preview or malformed platform flag")
    extension = props.get("AndroidVersion.ExtensionLevel")
    if extension is not None and not canonical(extension):
        raise ValueError("invalid platform extension")
    base = props.get("AndroidVersion.IsBaseSdk")
    if base is not None and base not in ("true", "false"):
        raise ValueError("invalid base SDK flag")
    fields = {}
    relevant = {"api-level", "codename", "preview-sdk-int", "is-preview",
                "extension-level", "base-extension", "is-base-sdk", "beta-version"}
    for item in metadata.iter():
        name = item.tag.rsplit("}", 1)[-1]
        if name in relevant:
            if name in fields:
                raise ValueError("duplicate platform XML field")
            fields[name] = item.text or ""
    if "api-level" in fields and fields["api-level"] not in allowed_api:
        raise ValueError("XML API mismatch")
    if fields.get("codename", "") not in ("", "REL"):
        raise ValueError("XML preview codename")
    for key, allowed in (("preview-sdk-int", ("0",)), ("is-preview", ("false",)),
                         ("beta-version", ("", "0"))):
        if key in fields and fields[key] not in allowed:
            raise ValueError("XML preview or malformed flag")
    if "extension-level" in fields:
        if not canonical(fields["extension-level"]) or (
                extension is not None and fields["extension-level"] != extension):
            raise ValueError("XML extension mismatch")
    for key in ("base-extension", "is-base-sdk"):
        if key in fields and (fields[key] not in ("true", "false") or (
                base is not None and fields[key] != base)):
            raise ValueError("XML base SDK mismatch")

errors = []
for directory, package, revision, files in packages:
    try:
        props = {}
        for line in (directory / "source.properties").read_bytes().decode("utf-8").split("\n"):
            if "=" not in line or line.lstrip().startswith("#"):
                continue
            key, value = line.split("=", 1)
            key = key.strip()
            if key in props:
                raise ValueError("duplicate installed property")
            # Preserve raw values, including whitespace, for strict validation.
            props[key] = value
        metadata = ET.parse(directory / "package.xml")
        paths = [item.attrib.get("path") for item in metadata.iter()
                 if item.tag.rsplit("}", 1)[-1] == "localPackage"]
        if paths != [package]:
            raise ValueError("installed package identity mismatch")
        if revision is not None and props.get("Pkg.Revision", "").strip(" \t") != revision:
            raise ValueError("installed revision mismatch")
        if revision is None:
            stable_platform(props, metadata, package)
        for name in files:
            path = directory / name
            if not path.is_file() or path.stat().st_size == 0:
                raise ValueError("missing or empty " + name)
        print("installed_input=" + package + " path=" + str(directory))
    except (OSError, ValueError, ET.ParseError) as error:
        errors.append(package + " (" + str(error) + ")")
if errors:
    for error in errors:
        print("Missing or invalid exact SDK component: " + error, file=sys.stderr)
    raise SystemExit("STOP: private SDK staging needs separate review, shared SDK unchanged")
SDK
if [[ -d "$sdk_root/platforms/android-$sdk.0" ]]; then
  sdk_package="platforms;android-$sdk.0"
else
  sdk_package="platforms;android-$sdk"
fi
export KINESYNC_ANDROID_COMPILE_API="$sdk"
export KINESYNC_ANDROID_COMPILE_TARGET="${sdk_package#platforms;}"
export KINESYNC_ANDROID_COMPILE_JAR="$sdk_root/platforms/$KINESYNC_ANDROID_COMPILE_TARGET/android.jar"

export ANDROID_NDK_HOME="$sdk_root/ndk/$ndk"
export CARGO_TARGET_DIR="$RUNNER_TEMP/loom-benchmark-$variant-cargo"
test ! -e "$CARGO_TARGET_DIR" || { echo 'Refusing existing Cargo target' >&2; exit 1; }
{
  printf 'sdk=%s\nsdk_package=%s\ncompile_target=%s\nbuild_tools=%s\nndk=%s\ncmake=%s\n' \
    "$sdk" "$sdk_package" "$KINESYNC_ANDROID_COMPILE_TARGET" "$tools" "$ndk" "$cmake"
  java -version
} >> "$output/build-info.txt" 2>&1
test -s "$KINESYNC_ANDROID_COMPILE_JAR"

rustup toolchain install 1.97.0 --profile minimal 2>&1 | tee "$output/rust-toolchain.log"
rustc +1.97.0 -vV >> "$output/build-info.txt"
cargo +1.97.0 install cargo-ndk --version 4.1.2 --locked 2>&1 | tee "$output/cargo-ndk.log"
KINESYNC_ANDROID_SOURCE_ROOT="$repo" bash "$harness_dir/scripts/build-rust-lyrics-android.sh" x86_64 2>&1 | tee "$output/rust.log"
archive=modules/kinesync-rust-lyrics/android/src/main/jniLibs/x86_64/liblyrics_renderer.a
test -s "$archive"
sha256sum "$archive" >> "$output/build-info.txt"
# Compiler intermediates remain available as retained build evidence.

# Pin the template to each Expo/RN pair. Allow the template download only here.
env -u EXPO_OFFLINE node node_modules/expo/bin/cli prebuild --platform android --no-install \
  --template "expo-template-bare-minimum@$template" \
  --skip-dependency-update expo,react,react-native,expo-status-bar 2>&1 | tee "$output/prebuild.log"

# Add identical logging to a generated copy only. The app's Expo module,
# renderer logic, JNI library and TS source files are untouched.
python3 - "$output" <<'PY'
from difflib import unified_diff
from hashlib import sha256
from pathlib import Path
from shutil import copytree
import sys

root = Path('android')
generated = root / 'benchmark-instrumentation'
copytree(Path('modules/kinesync-rust-lyrics/android/src/main/java'), generated)
view = generated / 'dev/kineticron/rustlyrics/KineSyncRustLyricsView.kt'
source = original = view.read_text()
patches = {
    '      onStatus(event)': '''      android.util.Log.i("KineSyncBench", "state=${event["state"]} view=${System.identityHashCode(this)} generation=$generation")
      onStatus(event)''',
    '      onMetrics(m)': '''      android.util.Log.i("KineSyncBench", "state=metrics view=${System.identityHashCode(this)} generation=$generation sequence=$sequence frames=${m["frames"]} sampleNativeMs=${m["sampleNativeMs"]} position=${m["positionMs"]} width=${m["width"]} height=${m["height"]} presentCalls=$presentCalls callbacks=$callbacks")
      android.util.Log.i("KineSyncBench", "nativeMetrics=" + JSONObject(m.mapValues { (_, v) -> if (v is Double && !v.isFinite()) null else v }).toString())
      onMetrics(m)''',
    '    sequence = next.sequence; anchor = next; markDirty()': '''    android.util.Log.i("KineSyncBench", "state=anchor view=${System.identityHashCode(this)} generation=$generation sequence=${next.sequence} position=${next.positionMs} nativeMs=${RustBridge.nowMs()}")
    sequence = next.sequence; anchor = next; markDirty()''',
    '    dragging = true\n    o.scrollBy(dy, generation); markDirty(); lifecycle()': '''    if (!dragging) android.util.Log.i("KineSyncBench", "state=scroll view=${System.identityHashCode(this)} generation=$generation direction=${if (dy > 0) 1 else -1}")
    dragging = true
    o.scrollBy(dy, generation); markDirty(); lifecycle()''',
    '      onStatus(mapOf("state" to "error", "generation" to generation, "message" to "Invalid Rust playback anchor"))': '''      android.util.Log.i("KineSyncBench", "state=error view=${System.identityHashCode(this)} generation=$generation")
      onStatus(mapOf("state" to "error", "generation" to generation, "message" to "Invalid Rust playback anchor"))''',
    '  private var presentCalls = 0L': '''  private var presentCalls = 0L
  private var benchmarkPresentedFrame = ""''',
    '    generation = id; sequence = 0; anchor = null; animating = false': '''    android.util.Log.i("KineSyncBench", "state=track view=${System.identityHashCode(this)} generation=$id lines=${packet.optJSONArray("lines")?.length() ?: 0}")
    benchmarkPresentedFrame = ""
    generation = id; sequence = 0; anchor = null; animating = false''',
    '      retryBlocked = true; surfaceWaiting = true; updatePresentationVisibility()': '''      benchmarkPresentedFrame = ""
      android.util.Log.i("KineSyncBench", "state=waiting view=${System.identityHashCode(this)} generation=$generation")
      retryBlocked = true; surfaceWaiting = true; updatePresentationVisibility()''',
    '    session++; busy = false; animating = false': '''    benchmarkPresentedFrame = ""
    android.util.Log.i("KineSyncBench", "state=surfaceDestroyed view=${System.identityHashCode(this)} generation=$generation")
    session++; busy = false; animating = false''',
    '        nextCueNativeMs = r.nextCueMs': '''        val benchmarkFrame = "$session:$sequence:$width:$height"
        if (benchmarkFrame != benchmarkPresentedFrame) {
          benchmarkPresentedFrame = benchmarkFrame
          android.util.Log.i("KineSyncBench", "state=presented view=${System.identityHashCode(this)} generation=$generation sequence=$sequence nativeMs=${RustBridge.nowMs()}")
        }
        nextCueNativeMs = r.nextCueMs''',
}
for anchor, replacement in patches.items():
    if source.count(anchor) != 1:
        raise SystemExit(f'Expected a unique Kotlin instrumentation anchor: {anchor}')
    source = source.replace(anchor, replacement, 1)
view.write_text(source)
evidence = Path(sys.argv[1])
patch = ''.join(unified_diff(original.splitlines(keepends=True), source.splitlines(keepends=True),
                             fromfile='production/KineSyncRustLyricsView.kt',
                             tofile='generated/KineSyncRustLyricsView.kt'))
(evidence / 'instrumentation.patch').write_text(patch)
(evidence / 'instrumentation.sha256').write_text(sha256(source.encode()).hexdigest() + '\n')

settings = root / 'settings.gradle'
with settings.open('a') as stream:
    stream.write("""
gradle.beforeProject { p ->
  if (p.name == 'kinesync-rust-lyrics') {
    p.plugins.withId('com.android.library') {
      p.extensions.getByName('androidComponents').finalizeDsl { android ->
        android.sourceSets.getByName('main').java.setSrcDirs([new File(p.rootProject.projectDir, 'benchmark-instrumentation')])
      }
    }
  }
}
""")
PY

if [[ "$variant" == loom ]]; then
  node node_modules/react-native-loom/bin/loom.js validate 2>&1 | tee "$output/loom-validate.log"
  node node_modules/react-native-loom/bin/loom.js materialize 2>&1 | tee "$output/loom-materialize.log"
  printf 'loom_source_sha=%s\n' "$loom_commit" >> "$output/build-info.txt"
fi

# Check generated Ninja scheduling before each affected AGP buildCMake task.
# This is graph evidence, not a combined-process or linker-thread memory bound.
if [[ "$native_pool" == 1 ]]; then
  export KINESYNC_NATIVE_POOL_VERIFIER="$output/verify-native-pools.py"
  cat > "$KINESYNC_NATIVE_POOL_VERIFIER" <<'NATIVE_POOL_PY'
from pathlib import Path
import hashlib
import json
import re
import sys
graph = Path(sys.argv[1]).resolve(strict=True)
task, variant, abi = sys.argv[2:]
root = graph.parent
seen = set()
rules, pools, edges = {}, {}, []
def fail(message):
    raise SystemExit(message)
def read(path):
    path = path.resolve(strict=True)
    if not path.is_relative_to(root) or path in seen:
        fail("Escaping, cyclic or duplicate Ninja include: " + str(path))
    seen.add(path)
    text = re.sub(r"\$\n[ \t]*", "", path.read_text())
    current = None
    for line in text.splitlines():
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        if line[:1].isspace():
            if current is not None:
                match = re.fullmatch(r"[ \t]+([A-Za-z_][A-Za-z_0-9]*)[ \t]*=[ \t]*(.*)", line)
                if not match:
                    fail("Unsupported Ninja binding: " + line)
                key, value = match.groups()
                if key in current:
                    fail("Duplicate Ninja binding: " + key)
                current[key] = value
            continue
        current = None
        match = re.fullmatch(r"(include|subninja) (.+)", line)
        if match:
            name = match[2]
            if "$" in name or not name or Path(name).is_absolute():
                fail("Unsupported Ninja include: " + line)
            read(root / name)
        elif line.startswith("pool "):
            name = line[5:]
            if not re.fullmatch(r"[A-Za-z_][A-Za-z_0-9]*", name) or name in pools:
                fail("Duplicate or unsupported Ninja pool: " + name)
            pools[name] = current = {}
        elif line.startswith("rule "):
            name = line[5:]
            if not re.fullmatch(r"[A-Za-z_][A-Za-z_0-9]*", name) or name in rules:
                fail("Duplicate or unsupported Ninja rule: " + name)
            rules[name] = current = {}
        elif line.startswith("build "):
            match = re.search(r"(?<!\$): ([A-Za-z_][A-Za-z_0-9]*)(?: |$)", line)
            if not match:
                fail("Unsupported Ninja edge: " + line)
            current = {}
            edges.append((match[1], current, line))
        elif re.match(r"(?:pool|depth)\s*=", line):
            fail("Unsupported global scheduling assignment: " + line)
        elif not re.match(r"(?:[A-Za-z_][A-Za-z_0-9]*\s*=|default )", line):
            fail("Unsupported Ninja statement: " + line)
read(graph)
if pools.get("kinesync_native") != {"depth": "1"}:
    fail("Missing exact shared width-one pool")
counts = dict(compile=0, link=0)
unbounded = []
for rule, binding, line in edges:
    if rule != "phony" and rule not in rules:
        fail("Undefined Ninja rule: " + rule)
    kind = "compile" if "COMPILER" in rule else "link" if "LINKER" in rule else None
    if kind:
        if binding.get("pool") != "kinesync_native":
            fail("Unpooled compile/link edge: " + line)
        if "pool" in rules[rule] and rules[rule]["pool"] != "kinesync_native":
            fail("Conflicting rule pool: " + rule)
        counts[kind] += 1
    elif rule != "phony":
        unbounded.append(dict(rule=rule, edge=line))
if not counts["compile"] or not counts["link"]:
    fail("Require separate compile and link coverage")
print(json.dumps(dict(task=task, variant=variant, abi=abi, graph=str(graph),
    files={str(p): hashlib.sha256(p.read_bytes()).hexdigest() for p in sorted(seen)},
    pooled_compile_edges=counts["compile"], pooled_link_edges=counts["link"],
    custom_or_unrecognized_edges_not_bounded=unbounded,
    scope="shared pool in this Ninja graph only, not nested work or linker-internal threads"),
    sort_keys=True))
NATIVE_POOL_PY
fi

# A Gradle init script also reaches Loom's included ReactAndroid build. Leave
# any modules declaring a different API alone and verify the actual android.jar.
cat > android/kinesync-benchmark-sdk.gradle <<'GRADLE'
def nativePool = System.getenv('KINESYNC_NATIVE_JOB_POOL_SIZE')
def api = Integer.parseInt(System.getenv('KINESYNC_ANDROID_COMPILE_API'))
def platform = System.getenv('KINESYNC_ANDROID_COMPILE_TARGET')
def expectedJar = new File(System.getenv('KINESYNC_ANDROID_COMPILE_JAR')).canonicalFile

gradle.beforeProject { project ->
  ['com.android.application', 'com.android.library'].each { plugin ->
    project.pluginManager.withPlugin(plugin) {
      def components = project.extensions.getByName('androidComponents')
      if (nativePool != null) {
        def loader = project.plugins.getPlugin(plugin).class.classLoader
        def taskType = loader.loadClass('com.android.build.gradle.tasks.ExternalNativeBuildTask')
        def abiType = loader.loadClass('com.android.build.gradle.internal.cxx.model.CxxAbiModel')
        def modelKt = loader.loadClass('com.android.build.gradle.internal.cxx.model.CxxAbiModelKt')
        project.tasks.withType(taskType).configureEach { nativeTask ->
          nativeTask.doFirst {
            def builder = taskType.getMethod('getBuilder$gradle_core').invoke(nativeTask)
            if (builder.class.name == 'com.android.build.gradle.internal.cxx.build.CxxRepublishBuilder') {
              logger.lifecycle("Native pool not applicable (republish only): ${nativeTask.path}")
            } else {
              if (builder.class.name != 'com.android.build.gradle.internal.cxx.build.CxxRegularBuilder') {
                throw new GradleException("Unsupported native builder: ${nativeTask.path} ${builder.class.name}")
              }
              def abiModel = builder.class.getMethod('getAbi').invoke(builder)
              if (abiModel.cmake == null) throw new GradleException("Unsupported non-CMake native task ${nativeTask.path}")
              // AGP resolves staging overrides and build.ninja.txt redirection.
              def graph = modelKt.getMethod('getNinjaBuildFile', abiType).invoke(null, abiModel).canonicalFile
              logger.lifecycle("Native pool graph ${nativeTask.path} variant=${abiModel.variant.variantName} abi=${abiModel.info} graph=${graph}")
              def proof = project.providers.exec {
                commandLine 'python3', System.getenv('KINESYNC_NATIVE_POOL_VERIFIER'),
                            graph.absolutePath, nativeTask.path, abiModel.variant.variantName,
                            abiModel.info.toString()
              }
              logger.lifecycle(proof.standardOutput.asText.get())
              logger.lifecycle(proof.standardError.asText.get())
              proof.result.get().assertNormalExitValue()
            }
          }
        }
      }
      components.finalizeDsl { android ->
        if (nativePool != null) {
          if (nativePool != '1') throw new GradleException('Invalid native job pool')
          if (android.externalNativeBuild.cmake.path != null) {
            def layers = [android.defaultConfig] + android.buildTypes.toList() + android.productFlavors.toList()
            def scheduling = ['CMAKE_JOB_POOLS', 'CMAKE_JOB_POOL_COMPILE', 'CMAKE_JOB_POOL_LINK']
            layers.each { layer ->
              if (layer.externalNativeBuild.cmake.arguments.any { arg ->
                scheduling.any { key -> arg.toString().contains(key) }
              }) throw new GradleException("Conflicting native pool arguments in ${project.path} layer ${layer.name}")
            }
            android.defaultConfig.externalNativeBuild.cmake.arguments.addAll([
              '-DCMAKE_JOB_POOLS=kinesync_native=1',
              '-DCMAKE_JOB_POOL_COMPILE=kinesync_native',
              '-DCMAKE_JOB_POOL_LINK=kinesync_native'])
            logger.lifecycle("Native shared pool configured ${project.path}: width=1 compile+link")
          }
        }
        if (android.compileSdk == api && (android.compileSdkMinor ?: 0) == 0) {
          android.compileSdkVersion(platform)
          if (plugin == 'com.android.application' || project.name == 'ReactAndroid') {
            def check = project.tasks.register('verifyBenchmarkCompileSdk') {
              doLast {
                def files = project.files(components.sdkComponents.bootClasspath).files*.canonicalFile
                if (!files.contains(expectedJar)) {
                  throw new GradleException("Expected ${expectedJar} on ${project.path} boot classpath, found ${files}")
                }
                logger.lifecycle("Benchmark compile SDK ${project.path}: ${expectedJar}")
              }
            }
            project.tasks.matching { it.name == 'preBuild' }.configureEach { dependsOn(check) }
          }
        } else if (plugin == 'com.android.application') {
          throw new GradleException("Unexpected app compile SDK: ${android.compileSdk}")
        }
      }
    }
  }
}
GRADLE
cp android/kinesync-benchmark-sdk.gradle "$output/"

(
  cd android
  ./gradlew --init-script "$harness_dir/scripts/loom-benchmark/foojay.gradle" \
    --init-script kinesync-benchmark-sdk.gradle --no-daemon --stacktrace --max-workers="$gradle_workers" \
    "-Dorg.gradle.jvmargs=-Xmx$gradle_heap -XX:MaxMetaspaceSize=$gradle_meta -Djava.io.tmpdir=\"$private/tmp\"" \
    "${kotlin_args[@]}" -Pandroid.builder.sdkDownload=false \
    -PreactNativeArchitectures=x86_64 :app:verifyBenchmarkCompileSdk :app:assembleDebug
) 2>&1 | tee "$output/gradle.log"
apk=android/app/build/outputs/apk/debug/app-debug.apk
python3 - "$apk" <<'PY'
import sys
from zipfile import ZipFile
with ZipFile(sys.argv[1]) as apk:
    names = apk.namelist()
    if 'lib/x86_64/libkinesync_rust_lyrics.so' not in names:
        raise SystemExit('APK is missing the Rust JNI library')
    if any(name.startswith('lib/') and name.endswith('.so') and not name.startswith('lib/x86_64/') for name in names):
        raise SystemExit('APK contains an unexpected ABI')
    if not any(b'KineSyncBench' in apk.read(name) for name in names if name.endswith('.dex')):
        raise SystemExit('APK is missing the native logging instrumentation')
PY
cp "$apk" "$output/$variant.apk"
(cd "$output" && sha256sum "$variant.apk" > "$variant.apk.sha256")

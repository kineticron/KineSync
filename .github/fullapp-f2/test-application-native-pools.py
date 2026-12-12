"""Offline real AGP lifecycle/configure-only regression, never builds the app.
Requires existing Gradle/AGP cache and Android SDK paths via explicit environment.
All writes go to a fresh retained fixture. No downloads, installs, or cleanup.
"""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

CONTROL = Path(__file__).resolve().parent
REQUIRED = ("POOL_TEST_GRADLE", "POOL_TEST_AGP_CACHE", "POOL_TEST_SDK", "POOL_TEST_OUTPUT")
for key in REQUIRED:
    if not os.environ.get(key):
        raise SystemExit("Explicit existing fixture resource required: " + key)
ROOT = Path(tempfile.mkdtemp(prefix="app-pool-agp-", dir=os.environ["POOL_TEST_OUTPUT"]))
SDK = Path(os.environ["POOL_TEST_SDK"]).resolve(strict=True)
CACHE = Path(os.environ["POOL_TEST_AGP_CACHE"]).resolve(strict=True)
GRADLE = Path(os.environ["POOL_TEST_GRADLE"]).resolve(strict=True)
ARGS = ["-DCMAKE_JOB_POOLS=kinesync_native=1",
        "-DCMAKE_JOB_POOL_COMPILE=kinesync_native",
        "-DCMAKE_JOB_POOL_LINK=kinesync_native"]

def write(name, data):
    path = ROOT / name
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("x", encoding="utf-8") as stream:
        stream.write(data)
    return path

def setup():
    write("settings.gradle", "rootProject.name='pool-lifecycle-fixture'\n"
          "include ':appNull', ':appKnown', ':libKnown', ':libNone'\n")
    write("gradle.properties", "org.gradle.daemon=false\norg.gradle.workers.max=1\n"
          "org.gradle.parallel=false\nandroid.builder.sdkDownload=false\n")
    # Read existing modules without mixing historical AGP versions.
    import re
    jars = []
    for group in sorted(CACHE.iterdir()):
        if not group.is_dir():
            continue
        for module in sorted(group.iterdir()):
            if not module.is_dir():
                continue
            versions = [p for p in module.iterdir() if p.is_dir() and list(p.rglob('*.jar'))]
            if not versions:
                continue
            version = max(versions, key=lambda p: tuple(
                (0, int(x)) if x.isdigit() else (1, x)
                for x in re.split(r"(\d+)", p.name)))
            jars.extend(sorted(version.rglob("*.jar")))
    expected = CACHE / "com.android.tools.build" / "gradle" / "9.2.1"
    if not expected.is_dir() or not any(p.is_relative_to(expected) for p in jars):
        raise RuntimeError("Existing AGP 9.2.1 jar required")
    write("classpath.json", json.dumps([str(p) for p in jars], indent=2))
    write("build.gradle", "buildscript { dependencies { classpath files(" +
          ", ".join("'" + str(p) + "'" for p in jars) + ") } }\n")
    write("native/CMakeLists.txt", """cmake_minimum_required(VERSION 3.22)
project(pool_fixture LANGUAGES CXX)
add_library(pool_lib SHARED fixture.cpp)
add_executable(pool_exe fixture.cpp)
""")
    write("native/fixture.cpp", "int main() { return 0; }\n")
    for name in ("appNull", "appKnown", "libKnown", "libNone"):
        plugin = "com.android.application" if name.startswith("app") else "com.android.library"
        known = name in ("appKnown", "libKnown")
        script = """apply plugin: '%s'
android {
  namespace = 'fixture.%s'
  compileSdk = 37
  buildToolsVersion = '37.0.0'
  ndkVersion = '27.1.12297006'
  defaultConfig { minSdk = 26; ndk { abiFilters 'x86_64' } }
  externalNativeBuild { cmake { version = '3.30.5' } }
}
""" % (plugin, name)
        if known:
            script += "android.externalNativeBuild.cmake.path = rootProject.file('native/CMakeLists.txt')\n"
        script += """def injected = ['-DCMAKE_JOB_POOLS=kinesync_native=1',
                '-DCMAKE_JOB_POOL_COMPILE=kinesync_native', '-DCMAKE_JOB_POOL_LINK=kinesync_native']
def shouldPool = project.name != 'libNone'
if (project.name == 'appNull') {
  assert android.externalNativeBuild.cmake.path == null
  println('POOL_FIXTURE appNull path=null before finalizeDsl')
}
if (project.name == 'appNull' && providers.gradleProperty('conflict').isPresent()) {
  def which = providers.gradleProperty('conflict').get()
  if (which == 'default') android.defaultConfig.externalNativeBuild.cmake.arguments.add('-DCMAKE_JOB_POOLS=other=2')
  if (which == 'buildtype') android.buildTypes.debug.externalNativeBuild.cmake.arguments.add('-DCMAKE_JOB_POOL_COMPILE=other')
  if (which == 'flavor') {
    android.flavorDimensions.add('probe')
    android.productFlavors.create('probe') {
      dimension = 'probe'
      externalNativeBuild.cmake.arguments.add('-DCMAKE_JOB_POOL_LINK=other')
    }
  }
}
androidComponents.finalizeDsl { a ->
  def args = a.defaultConfig.externalNativeBuild.cmake.arguments
  assert args.findAll { it.startsWith('-DCMAKE_JOB_POOL') } == (shouldPool ? injected : [])
  if (project.name == 'appNull') {
    assert a.externalNativeBuild.cmake.path == null : 'Production script must not set CMake path'
    println('POOL_FIXTURE appNull path=null and all pool args applied')
    a.externalNativeBuild.cmake.path = rootProject.file('native/CMakeLists.txt')
    println('POOL_FIXTURE appNull path configured by later fixture callback')
  } else {
    assert (a.externalNativeBuild.cmake.path != null) == shouldPool
  }
}
tasks.configureEach { t ->
  if (t.name.startsWith('buildCMake')) {
    println('POOL_FIXTURE native task configured ' + project.path + ':' + t.name)
  }
}
tasks.register('assertPoolFixture') {
  doLast {
    def nativeTasks = tasks.names.findAll { it.startsWith('buildCMake') }
    assert !nativeTasks.empty == shouldPool
    nativeTasks.each { tasks.named(it).get() }
    println('POOL_FIXTURE task creation verified ' + project.path)
  }
}
"""
        write(name + "/build.gradle", script)
    write("init-parse.groovy", """def input = new File(args[0])
new GroovyClassLoader().parseClass(input)
println('FULL_PRODUCTION_GROOVY_PARSE_PASS')
""")

def execute(label, args, init=None):
    env = {key: value for key, value in os.environ.items()
           if key not in ("JAVA_TOOL_OPTIONS", "JDK_JAVA_OPTIONS", "_JAVA_OPTIONS", "GRADLE_OPTS", "JAVA_OPTS")}
    for key, folder in (("GRADLE_USER_HOME", "gradle-home"), ("HOME", "home"),
                        ("ANDROID_USER_HOME", "android-user"), ("TMPDIR", "tmp")):
        path = ROOT / folder
        path.mkdir(exist_ok=True)
        env[key] = str(path)
    env.update(ANDROID_HOME=str(SDK), ANDROID_SDK_ROOT=str(SDK),
               KINESYNC_NATIVE_JOB_POOL_SIZE="1", KINESYNC_ANDROID_COMPILE_API="37",
               KINESYNC_ANDROID_COMPILE_TARGET="android-37.0",
               KINESYNC_ANDROID_COMPILE_JAR=str(SDK / "platforms/android-37.0/android.jar"),
               KINESYNC_NATIVE_POOL_VERIFIER=str(CONTROL / "verify-native-pools.py"),
               KINESYNC_NATIVE_POOL_DIAGNOSTIC_RUNNER=str(CONTROL / "retain-native-pool.py"),
               KINESYNC_NATIVE_POOL_DIAGNOSTICS=str(ROOT / "native-diagnostics"))
    command = [str(GRADLE), "--offline", "--no-daemon", "--max-workers=1", "--console=plain",
               "-Dorg.gradle.jvmargs=-Xmx768m -XX:MaxMetaspaceSize=384m -Duser.home=" + str(ROOT / "home"),
               "--init-script", str(init or CONTROL / "sdk-native.gradle"), *args]
    result = subprocess.run(command, cwd=ROOT, env=env, capture_output=True, text=True, timeout=240)
    write(label + ".stdout", result.stdout)
    write(label + ".stderr", result.stderr)
    write(label + ".json", json.dumps(dict(command=command, exit=result.returncode,
          stdout_sha256=hashlib.sha256(result.stdout.encode()).hexdigest(),
          stderr_sha256=hashlib.sha256(result.stderr.encode()).hexdigest()), indent=2))
    return result

class ApplicationPool(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        setup()

    def test_01_actual_agp_lifecycle_and_native_graphs(self):
        result = execute("positive", [
            ":appNull:configureCMakeDebug[x86_64]", ":appKnown:configureCMakeDebug[x86_64]",
            ":libKnown:configureCMakeDebug[x86_64]",
            ":appNull:assertPoolFixture", ":appKnown:assertPoolFixture",
            ":libKnown:assertPoolFixture", ":libNone:assertPoolFixture"])
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("appNull path=null and all pool args applied", result.stdout)
        self.assertIn("appNull path configured by later fixture callback", result.stdout)
        for name in ("appNull", "appKnown", "libKnown"):
            self.assertIn("task creation verified :" + name, result.stdout)
            graphs = list((ROOT / name / ".cxx").rglob("build.ninja"))
            self.assertEqual(len(graphs), 1)
            proof = subprocess.run([sys.executable, "-B", str(CONTROL / "verify-native-pools.py"),
                                    str(graphs[0]), name, "debug", "x86_64"], capture_output=True, text=True)
            write(name + "-proof.stdout", proof.stdout)
            write(name + "-proof.stderr", proof.stderr)
            self.assertEqual(proof.returncode, 0, proof.stderr)
            data = json.loads(proof.stdout)
            self.assertGreaterEqual(data["pooled_compile_edges"], 2)
            self.assertGreaterEqual(data["pooled_link_edges"], 2)
        self.assertFalse(list((ROOT / "libNone").rglob("build.ninja")))

    def test_02_actual_agp_conflicting_arguments_reject(self):
        for layer in ("default", "buildtype", "flavor"):
            with self.subTest(layer=layer):
                result = execute("conflict-" + layer, [":appNull:assertPoolFixture", "-Pconflict=" + layer])
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("Conflicting native pool arguments in :appNull", result.stdout + result.stderr)

    def test_03_prechange_null_path_regression_rejects(self):
        parent = subprocess.check_output(["git", "-C", str(CONTROL), "show",
                   "cb8f5128e0e47b69924e548e039468aae2716405:.github/fullapp-f2/sdk-native.gradle"], text=True)
        init = write("unchanged-parent-sdk-native.gradle", parent)
        result = execute("prechange", [":appNull:assertPoolFixture"], init)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("assert args.findAll", result.stdout + result.stderr)

    def test_04_actual_retained_unpooled_graph_rejects(self):
        graph = os.environ.get("POOL_TEST_RETAINED_GRAPH")
        self.assertTrue(graph, "Explicit retained failed-run graph required")
        result = subprocess.run([sys.executable, "-B", str(CONTROL / "verify-native-pools.py"),
                                 graph, ":app:buildCMakeDebug[x86_64]", "debug", "x86_64"],
                                capture_output=True, text=True)
        write("retained-unpooled.stdout", result.stdout)
        write("retained-unpooled.stderr", result.stderr)
        self.assertEqual(result.returncode, 1)
        self.assertEqual(result.stdout, "")
        self.assertEqual(result.stderr, "Missing exact shared width-one pool\n")

if __name__ == "__main__":
    print("Retained actual AGP fixture at", ROOT, flush=True)
    unittest.main()

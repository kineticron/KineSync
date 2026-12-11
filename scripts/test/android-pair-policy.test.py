"""Retained synthetic host fixtures, not actual-source/native proof."""
import copy
import importlib.util
import json
import os
from pathlib import Path
import tempfile
import subprocess
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
VALUE = os.environ.get("KINESYNC_TEST_RETAIN_ROOT")
if not VALUE or not Path(VALUE).is_absolute():
    raise RuntimeError("absolute KINESYNC_TEST_RETAIN_ROOT required")
RETAIN_ROOT = Path(VALUE)
RETAIN_ROOT.mkdir(parents=True, exist_ok=True)
spec = importlib.util.spec_from_file_location("pair", ROOT / "scripts/loom-benchmark/android-pair-policy.py")
pair = importlib.util.module_from_spec(spec)
spec.loader.exec_module(pair)


class PolicyTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp(prefix="per-variant-policy-", dir=RETAIN_ROOT))
        print("retained fixture", self.root)
        self.patch = (ROOT / "scripts/loom-benchmark/android-pair-policy.patch").read_bytes()
        self.policy = pair.strict_json((ROOT / "scripts/loom-benchmark/android-pair-policy.json").read_bytes())
        lines = self.patch.splitlines(keepends=True)
        context = b"".join(l[1:] for l in lines if l.startswith(b" "))
        self.added = b"".join(l[1:] for l in lines if l.startswith(b"+") and not l.startswith(b"+++ "))
        self.sources = {}
        self.old = {}
        self.new = {}
        self.heads = {}
        for variant in ("baseline", "loom"):
            source = self.root / variant
            source.mkdir()
            template = self.root / (variant + "-template")
            template.mkdir()
            pair.git(source, "init", "-q", "--template=" + str(template))
            target = source / pair.GPU
            target.parent.mkdir(parents=True)
            original = variant.encode() + b" fixture prefix\n" + context + b"unchanged tuning fixture\n"
            target.write_bytes(original)
            pair.git(source, "add", "--", pair.GPU)
            self.commit(source, "fixture parent")
            parent = pair.git(source, "rev-parse", "HEAD").decode().strip()
            (source / "marker").write_text(variant)
            pair.git(source, "add", "--", "marker")
            self.commit(source, "fixture original")
            head = pair.git(source, "rev-parse", "HEAD").decode().strip()
            ordered_parents = [parent]
            if variant == "loom":
                tree = pair.git(source, "rev-parse", "HEAD^{tree}").decode().strip()
                merge = pair.git(source, "-c", "user.name=Fixture", "-c",
                                 "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false",
                                 "commit-tree", tree, "-p", head, "-p", parent,
                                 data=b"synthetic two-parent original\\n").decode().strip()
                ordered_parents = [head, parent]
                pair.git(source, "update-ref", "HEAD", merge)
                head = merge
            self.sources[variant], self.old[variant], self.heads[variant] = source, original, head
            self.policy["variants"][variant] = dict(
                source_sha=head, parents=ordered_parents,
                original_blob=pair.blob(original), original_sha256=pair.sha(original),
                result_blob="0"*40, result_sha256="0"*64)
        # Explicit synthetic boundary. Production source constants remain fixed on disk.
        self.saved = pair.SOURCES
        pair.SOURCES = self.heads.copy()
        for variant in self.sources:
            offset, added = pair.insertion(self.patch, self.old[variant], self.policy)
            result = self.old[variant][:offset] + added + self.old[variant][offset:]
            self.new[variant] = result
            self.policy["variants"][variant].update(result_blob=pair.blob(result), result_sha256=pair.sha(result))

    def tearDown(self):
        pair.SOURCES = self.saved
        # No fixture cleanup.

    def commit(self, source, message):
        pair.git(source, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
                 "-c", "commit.gpgsign=false", "commit", "-qm", message)

    def apply(self, variant="baseline", expected=None):
        return pair.prepare(self.sources[variant], variant, self.policy, self.patch, self.root,
                            expected or self.heads[variant])

    def test_distinct_variants_share_exact_android_bytes(self):
        for variant in self.sources:
            self.assertEqual(self.apply(variant), self.new[variant])
            self.assertEqual((self.sources[variant] / pair.GPU).read_bytes(), self.new[variant])
            self.assertEqual(pair.parents(self.sources[variant], self.heads[variant]),
                             self.policy["variants"][variant]["parents"])
        self.assertNotEqual(self.new["baseline"], self.new["loom"])
        self.assertEqual(self.policy["android_block_sha256"], pair.sha(self.added))

    def test_shallow_boundary_raw_parent_guard(self):
        (self.sources["baseline"] / ".git/shallow").write_text(self.heads["baseline"] + "\n")
        self.assertEqual(pair.git(self.sources["baseline"], "show", "-s", "--format=%P", "HEAD").strip(), b"")
        self.assertEqual(self.apply(), self.new["baseline"])

    def test_wrong_parent(self):
        self.policy["variants"]["baseline"]["parents"] = ["2"*40]
        with self.assertRaises(ValueError): self.apply()

    def test_wrong_parent_order(self):
        self.policy["variants"]["loom"]["parents"].reverse()
        with self.assertRaises(ValueError): self.apply("loom")

    def test_wrong_source(self):
        with self.assertRaises(ValueError): self.apply(expected="3"*40)

    def test_wrong_variant_checkout(self):
        with self.assertRaises(ValueError):
            pair.prepare(self.sources["baseline"], "loom", self.policy, self.patch,
                         self.root, self.heads["baseline"])

    def test_patch_tamper(self):
        self.patch += b"tamper\n"
        with self.assertRaises(ValueError): self.apply()

    def test_extra_path_even_rehashed(self):
        self.patch += b"diff --git a/other b/other\n"
        self.policy["patch_sha256"] = pair.sha(self.patch)
        with self.assertRaises(ValueError): self.apply()

    def test_result_mismatch_no_source_write(self):
        self.policy["variants"]["baseline"]["result_sha256"] = "4"*64
        with self.assertRaises(ValueError): self.apply()
        self.assertEqual((self.sources["baseline"] / pair.GPU).read_bytes(), self.old["baseline"])

    def test_original_mismatch(self):
        self.policy["variants"]["loom"]["original_blob"] = "5"*40
        with self.assertRaises(ValueError): self.apply("loom")

    def test_dirty_source(self):
        (self.sources["baseline"] / pair.GPU).write_bytes(b"tampered")
        with self.assertRaises(ValueError): self.apply()

    def test_block_mismatch(self):
        self.policy["android_block_sha256"] = "6"*64
        with self.assertRaises(ValueError): self.apply()

    def test_outside_hunk_change(self):
        with self.assertRaises(ValueError):
            pair.validate_result(self.old["loom"], self.new["loom"] + b"changed tuning",
                                 self.patch, self.policy, "loom")

    def test_duplicate_context(self):
        with self.assertRaises(ValueError):
            pair.insertion(self.patch, self.old["loom"] * 2, self.policy)

    def test_unknown_schema_key(self):
        self.policy["wildcard"] = True
        with self.assertRaises(ValueError): self.apply()

    def test_duplicate_json_key(self):
        with self.assertRaises(ValueError): pair.strict_json('{"x":1,"x":2}')

    def test_receipt_separates_original_and_harness(self):
        raw = json.dumps(self.policy).encode()
        receipt = pair.receipt(self.policy, raw, "loom", "7"*40, b"helper fixture")
        self.assertEqual(receipt["source_sha"], self.heads["loom"])
        self.assertEqual(receipt["harness_sha"], "7"*40)
        self.assertNotEqual(receipt["source_sha"], receipt["harness_sha"])
        self.assertTrue(all(isinstance(value, str) for value in receipt.values()))

    def test_wrong_external_harness_fails_before_child_boundary(self):
        raw = json.dumps(self.policy).encode()
        with patch.object(pair, "git", return_value=b"8"*40+b"\n"), patch.object(
                pair, "validate_child", side_effect=AssertionError("must not reach child")):
            with self.assertRaises(ValueError):
                pair.provenance(self.root, "7"*40, raw, self.patch, b"child")

    def test_exact_apk_metro_receipts(self):
        raw = json.dumps(self.policy).encode()
        expected = pair.receipt(self.policy, raw, "loom", "7"*40, b"helper fixture")
        build = dict(source_sha=self.heads["loom"], harness_sha="7"*40)
        build.update({"android_pair_" + key: value for key, value in expected.items()})
        pair.validate_receipts(expected.copy(), build, expected, self.heads["loom"], "7"*40)
        for key in ("harness_sha", "android_pair_gpu_result_sha256",
                    "android_pair_source_sha", "android_pair_child_attestation_sha256"):
            bad = dict(build)
            bad[key] = "wrong"
            with self.assertRaises(ValueError):
                pair.validate_receipts(expected.copy(), bad, expected, self.heads["loom"], "7"*40)
        bad = dict(build, android_pair_unknown="unexpected")
        with self.assertRaises(ValueError):
            pair.validate_receipts(expected.copy(), bad, expected, self.heads["loom"], "7"*40)
        bad_receipt = dict(expected, harness_sha="8"*40)
        with self.assertRaises(ValueError):
            pair.validate_receipts(bad_receipt, build, expected, self.heads["loom"], "7"*40)

    def test_child_attestation_tamper(self):
        with self.assertRaises(ValueError):
            pair.validate_child(self.root, b"tampered", self.policy)



class ResourceHookTests(unittest.TestCase):
    def run_hook(self, values):
        source = (ROOT / "scripts/loom-benchmark/build.sh").read_text()
        block = source.split("# Validate resource hooks", 1)[1].split("# End bounded resource hooks.", 1)[0]
        env = {k: v for k, v in os.environ.items() if not k.startswith("KINESYNC_GRADLE_")
               and k not in ("KINESYNC_CARGO_BUILD_JOBS", "CARGO_BUILD_JOBS", "KINESYNC_NATIVE_JOB_POOL_SIZE")}
        env.update(values)
        return subprocess.run(["bash", "-c", "set -eu\n# Validate resource hooks" + block +
            '\nprintf "%s|%s|%s|%s|%s|%s" "$gradle_heap" "$gradle_meta" "$gradle_workers" "${CARGO_BUILD_JOBS-unset}" "$kotlin_strategy" "$wrapper_heap"'],
            env=env, capture_output=True, text=True)

    def test_defaults_and_profile(self):
        self.assertEqual(self.run_hook({}).stdout, "5g|1g|2|unset|default|default")
        self.assertEqual(self.run_hook({"CARGO_BUILD_JOBS": "7"}).stdout,
                         "5g|1g|2|7|default|default")
        profile = dict(KINESYNC_GRADLE_HEAP_MB="1536", KINESYNC_GRADLE_METASPACE_MB="384",
                       KINESYNC_GRADLE_WORKERS="1", KINESYNC_CARGO_BUILD_JOBS="1")
        self.assertEqual(self.run_hook(profile).stdout, "1536m|384m|1|1|in-process|1536m")

    def test_bounds_and_bad_values(self):
        for key, low, high in (("KINESYNC_GRADLE_HEAP_MB",512,5120),
                               ("KINESYNC_GRADLE_METASPACE_MB",128,1024),
                               ("KINESYNC_GRADLE_WORKERS",1,2),
                               ("KINESYNC_CARGO_BUILD_JOBS",1,2)):
            for value in (str(low), str(high)):
                self.assertEqual(self.run_hook({key:value}).returncode, 0)
            for value in ("", "0", "-1", "+1", "01", " 1", "1 ", "1.0", "１",
                          "$(touch /tmp/forbidden)", "9"*100, str(low-1), str(high+1)):
                self.assertNotEqual(self.run_hook({key:value}).returncode, 0, (key,value))

    def test_native_shared_pool_hook(self):
        self.assertEqual(self.run_hook({}).returncode, 0)
        self.assertEqual(self.run_hook({"KINESYNC_NATIVE_JOB_POOL_SIZE":"1"}).returncode, 0)
        for value in ("", "0", "2", "01", "+1", "-1", " 1", "1 ", "1.0", "１", "1;exit 0", "9"*100):
            self.assertNotEqual(self.run_hook({"KINESYNC_NATIVE_JOB_POOL_SIZE":value}).returncode, 0)
        source = (ROOT/"scripts/loom-benchmark/build.sh").read_text()
        for arg in ("-DCMAKE_JOB_POOLS=kinesync_native=1",
                    "-DCMAKE_JOB_POOL_COMPILE=kinesync_native",
                    "-DCMAKE_JOB_POOL_LINK=kinesync_native"):
            self.assertEqual(source.count(arg), 1)
        self.assertIn("if (nativePool != null)", source)
        self.assertIn("Conflicting native pool arguments", source)
        self.assertIn("native_shared_pool=%s", source)

    def test_native_graph_gate(self):
        source = (ROOT/"scripts/loom-benchmark/build.sh").read_text()
        code = source.split("<<'NATIVE_POOL_PY'",1)[1].split("\n",1)[1].split("\nNATIVE_POOL_PY\n",1)[0]
        root = Path(tempfile.mkdtemp(prefix="native-graph-", dir=RETAIN_ROOT))
        graph = root/"custom-staging/hash/x86_64/build.ninja"
        graph.parent.mkdir(parents=True)
        rules = ("pool kinesync_native\n  depth = 1\n"
                 "rule CXX_COMPILER__app\n  command = cc\n"
                 "rule CXX_SHARED_LIBRARY_LINKER__app\n  command = ld\n"
                 "rule CUSTOM_COMMAND\n  command = gen\n")
        edges = ("build out.o: CXX_COMPILER__app src.cpp\n  pool = kinesync_native\n"
                 "build out.so: CXX_SHARED_LIBRARY_LINKER__app out.o\n  pool = kinesync_native\n"
                 "build generate: CUSTOM_COMMAND input\n")
        original = rules + edges
        def check(text):
            graph.write_text(text)
            return subprocess.run(["python3","-",str(graph),":ReactAndroid:buildCMakeDebug","debug","x86_64"],
                                  input=code, text=True, capture_output=True)
        result = check(original)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('"pooled_compile_edges": 1', result.stdout)
        self.assertIn('"pooled_link_edges": 1', result.stdout)
        self.assertIn('"rule": "CUSTOM_COMMAND"', result.stdout)
        for text in (original.replace("depth = 1","depth = 2"),
                     original.replace("depth = 1","depth = 1\n  depth = 2"),
                     original.replace("depth = 1","depth = 1\n  depth = 1"),
                     original.replace("pool = kinesync_native","pool = kinesync_native\n  pool = other",1),
                     original.replace("pool = kinesync_native","pool = kinesync_native\n  pool = kinesync_native",1),
                     original.replace("pool = kinesync_native","pool = other",1),
                     original.replace("  pool = kinesync_native\n","",1),
                     original+"pool kinesync_native\n  depth = 1\n",
                     rules+edges.split("build out.so:",1)[0],
                     rules+"build out.so:"+edges.split("build out.so:",1)[1],
                     "build out: phony input\n",
                     original+"include missing.ninja\n",
                     original+"include $dynamic\n",
                     original+"include ../escape.ninja\n"):
            self.assertNotEqual(check(text).returncode, 0, text)
        included = graph.parent/"CMakeFiles/rules.ninja"
        included.parent.mkdir()
        included.write_text(rules)
        # Only reachable includes count, unrelated files must not repair bad graphs.
        (graph.parent/"unrelated.ninja").write_text(original)
        self.assertEqual(check("include CMakeFiles/rules.ninja\n"+edges).returncode, 0)
        self.assertEqual(check("subninja CMakeFiles/rules.ninja\n"+edges).returncode, 0)
        self.assertNotEqual(check(edges).returncode, 0)
        included.write_text(rules.replace("depth = 1","depth = 2"))
        self.assertNotEqual(check("include CMakeFiles/rules.ninja\n"+edges).returncode, 0)
        self.assertIn("project.tasks.withType(taskType).configureEach", source)
        self.assertIn("getNinjaBuildFile", source)
        self.assertNotIn("new File(project.projectDir, '.cxx')", source)

    def test_native_dsl_production_boundary(self):
        # Execute the actual generated finalizeDsl pool block on injected DSL objects.
        # This is not a Gradle/native execution or runtime graph proof.
        groovy_jar = os.environ.get("KINESYNC_TEST_GROOVY_JAR")
        if not groovy_jar:
            self.skipTest("set KINESYNC_TEST_GROOVY_JAR for executable production DSL boundary")
        source = (ROOT/"scripts/loom-benchmark/build.sh").read_text()
        block = source.split("components.finalizeDsl { android ->",1)[1].split("        if (android.compileSdk",1)[0]
        root = Path(tempfile.mkdtemp(prefix="native-dsl-", dir=RETAIN_ROOT))
        script = root/"boundary.groovy"
        script.write_text("""
class GradleException extends RuntimeException { GradleException(String s) { super(s) } }
def makeLayer = { name, arguments -> [name:name, externalNativeBuild:[cmake:[arguments:arguments]]] }
def runCase = { enabled, hasCmake, conflict ->
  def nativePool = enabled ? '1' : null
  def android = [externalNativeBuild:[cmake:[path:hasCmake ? new File('CMakeLists.txt') : null]],
    defaultConfig:makeLayer('default', []), buildTypes:[makeLayer('debug',[])], productFlavors:[makeLayer('free',[])]]
  if (conflict >= 0) {
    [android.defaultConfig, android.buildTypes[0], android.productFlavors[0]][conflict].externalNativeBuild.cmake.arguments.add('-DCMAKE_JOB_POOL_LINK:STRING=other')
  }
  def project = [path:':ReactAndroid']
  def logger = [lifecycle:{ s -> }]
  boolean rejected = false
  try {
""" + block + """
  } catch (GradleException e) { rejected = true }
  assert rejected == (enabled && hasCmake && conflict >= 0)
  if (!rejected) assert android.defaultConfig.externalNativeBuild.cmake.arguments.size() ==
    ((enabled && hasCmake) ? 3 : (conflict == 0 ? 1 : 0))
}
[false,true].each { enabled -> [false,true].each { hasCmake ->
  [-1,0,1,2].each { conflict -> runCase(enabled,hasCmake,conflict) }
}}
println 'production DSL boundary PASS'
""")
        result = subprocess.run(["java","-cp",groovy_jar,"groovy.ui.GroovyMain",str(script)],
                                capture_output=True,text=True)
        self.assertEqual(result.returncode,0,result.stderr+result.stdout)

    def test_resource_wiring(self):
        source = (ROOT/"scripts/loom-benchmark/build.sh").read_text()
        self.assertIn('--max-workers="$gradle_workers"', source)
        self.assertIn('-Xmx$gradle_heap -XX:MaxMetaspaceSize=$gradle_meta', source)
        self.assertIn('"${kotlin_args[@]}" -Pandroid.builder.sdkDownload=false', source)
        self.assertIn('unset JAVA_OPTS GRADLE_OPTS JDK_JAVA_OPTIONS _JAVA_OPTIONS', source)
        options = source.split('export JAVA_TOOL_OPTIONS=',1)[1].split('export NODE_OPTIONS=',1)[0]
        for heap, expected in (("default", ""), ("1536m", " -Xmx1536m")):
            result = subprocess.run(["bash","-c",
                'set -eu; private="/fresh private"; wrapper_heap='+heap+
                '; export JAVA_TOOL_OPTIONS='+options+'printf "%s" "$JAVA_TOOL_OPTIONS"'],
                capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(result.stdout, '-Djava.io.tmpdir="/fresh private/tmp"'+expected)
        for key in ("gradle_heap", "gradle_metaspace", "gradle_workers",
                    "cargo_build_jobs", "kotlin_strategy", "wrapper_heap"):
            self.assertIn(key+"=%s", source)

    def test_invalid_production_invocation_no_output(self):
        base = Path(tempfile.mkdtemp(prefix="resource-invalid-", dir=RETAIN_ROOT))
        env = dict(os.environ, KINESYNC_GRADLE_HEAP_MB="1;exit 0")
        result = subprocess.run(["bash", str(ROOT/"scripts/loom-benchmark/build.sh"),
                                 "build", "baseline", str(base), str(base/"output")],
                                env=env, capture_output=True)
        self.assertEqual(result.returncode, 2)
        self.assertFalse((base/"output").exists())


class PlatformMetadataTests(unittest.TestCase):
    def fixture(self):
        base = Path(tempfile.mkdtemp(prefix="sdk-metadata-", dir=RETAIN_ROOT))
        specs = [("platforms/android-37.0", "platforms;android-37.0", None, ["android.jar"]),
                 ("build-tools/37.0.0", "build-tools;37.0.0", "37.0.0", ["aapt2","zipalign"]),
                 ("ndk/27.1.12297006", "ndk;27.1.12297006", "27.1.12297006",
                  ["build/cmake/android.toolchain.cmake"]),
                 ("cmake/3.30.5", "cmake;3.30.5", "3.30.5", ["bin/cmake","bin/ninja"])]
        for relative, package, revision, files in specs:
            directory = base/relative
            directory.mkdir(parents=True)
            props = ("AndroidVersion.ApiLevel=37.0\nAndroidVersion.CodeName=\n"
                     "AndroidVersion.PreviewSdkInt=0\nAndroidVersion.ExtensionLevel=22\n"
                     "AndroidVersion.IsBaseSdk=true\nAndroidVersion.BetaVersion=\n"
                     if revision is None else "Pkg.Revision = "+revision+"\n")
            if relative.startswith("build-tools/"):
                props = "Pkg.UserSrc=false\nPkg.Revision=37.0.0\n"
            elif relative.startswith("ndk/"):
                props = ("Pkg.Desc = Android NDK\nPkg.Revision = 27.1.12297006\n"
                         "Pkg.BaseRevision = 27.1.12297006\nPkg.ReleaseName = r27b\n")
            elif relative.startswith("cmake/"):
                props = "Pkg.Revision = 3.30.5\nPkg.Path = cmake;3.30.5\nPkg.Desc = CMake 3.30.5\n"
            (directory/"source.properties").write_text(props)
            fields = ("<api-level>37</api-level><extension-level>22</extension-level>"
                      "<base-extension>true</base-extension>" if revision is None else "")
            (directory/"package.xml").write_text(
                '<r xmlns="urn:test"><localPackage path="'+package+'"><type-details>'+
                fields+'</type-details></localPackage></r>')
            for name in files:
                path = directory/name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(b"fixture")
        return base

    def validate(self, base):
        source = (ROOT/"scripts/loom-benchmark/build.sh").read_text()
        code = source.split("<<'SDK'",1)[1].split("\n",1)[1].split("\nSDK\n",1)[0]
        return subprocess.run(["python3","-",str(base),"37","37.0.0","27.1.12297006","3.30.5"],
                              input=code, text=True, capture_output=True)

    def test_stable_and_malformed_properties(self):
        base = self.fixture()
        props = base/"platforms/android-37.0/source.properties"
        original = props.read_text()
        self.assertEqual(self.validate(base).returncode, 0)
        props.write_text(original.replace("ApiLevel=37.0","ApiLevel=37").replace("CodeName=\n","CodeName=REL\n"))
        self.assertEqual(self.validate(base).returncode, 0)
        cases = []
        for key, values in {
            "AndroidVersion.ApiLevel": ["37.1","37.00","37e0","37.0.0"," 37","37 ","38", "37.0\x85", "37.0\v", "37.0\u2028", "37.0\u2029", "37.0\r", "37.0\f"],
            "AndroidVersion.CodeName": ["Beta"," REL","REL "],
            "AndroidVersion.PreviewSdkInt": ["1","-1","00"," 0","0 ","","junk"],
            "AndroidVersion.ExtensionLevel": ["01","-1","22.0"," 22","22 "],
            "AndroidVersion.IsBaseSdk": ["True"," true","false "],
            "AndroidVersion.BetaVersion": ["1","beta"],
        }.items():
            for value in values:
                lines = original.splitlines()
                cases.append(("\n".join(key+"="+value if line.startswith(key+"=") else line
                                         for line in lines)+"\n", (key,value)))
        cases += [(original+"AndroidVersion.ApiLevel=37\n","duplicate"),
                  (original+"AndroidVersion.IsPreview=true\n","preview")]
        for content, label in cases:
            props.write_text(content)
            self.assertNotEqual(self.validate(base).returncode, 0, label)
        props.write_text(original)

    def test_nonplatform_revision_format_and_rejection(self):
        base = self.fixture()
        self.assertEqual(self.validate(base).returncode, 0)
        for relative, revision in (("build-tools/37.0.0", "37.0.0"),
                                   ("ndk/27.1.12297006", "27.1.12297006"),
                                   ("cmake/3.30.5", "3.30.5")):
            props = base/relative/"source.properties"
            original = props.read_text()
            props.write_text("Pkg.Revision = \t"+revision+"\t \n")
            self.assertEqual(self.validate(base).returncode, 0)
            for value in (revision+"suffix", revision+".0", "wrong",
                          "\u00a0"+revision, revision+"\u00a0", "\v"+revision, revision+"\x85", revision+"\v",
                          revision+"\u2028", revision+"\u2029", revision+"\r", revision+"\f") :
                props.write_text("Pkg.Revision="+value+"\n")
                self.assertNotEqual(self.validate(base).returncode, 0, value)
            props.write_text(original+"Pkg.Revision="+revision+"\n")
            self.assertNotEqual(self.validate(base).returncode, 0)
            props.write_text(original)

    def test_xml_and_other_packages(self):
        base = self.fixture()
        xml = base/"platforms/android-37.0/package.xml"
        original = xml.read_text()
        for old, new in (("<api-level>37</api-level>","<api-level>37.1</api-level>"),
                         ("<api-level>37</api-level>","<api-level> 37</api-level>"),
                         ("<api-level>37</api-level>","<api-level>37 </api-level>"),
                         ("<extension-level>22</extension-level>","<extension-level>23</extension-level>"),
                         ("</type-details>","<codename>Beta</codename></type-details>"),
                         ("</type-details>","<preview-sdk-int>1</preview-sdk-int></type-details>"),
                         ("</type-details>","<api-level>37</api-level></type-details>"),
                         ("platforms;android-37.0","platforms;android-38")):
            xml.write_text(original.replace(old,new))
            self.assertNotEqual(self.validate(base).returncode, 0, new)
        xml.write_text(original)
        other = base/"build-tools/37.0.0/source.properties"
        other.write_text("Pkg.Revision=36.0.0\n")
        self.assertNotEqual(self.validate(base).returncode, 0)
        other.write_text("Pkg.Revision=37.0.0\n")
        (base/"cmake/3.30.5/bin/ninja").write_bytes(b"")
        self.assertNotEqual(self.validate(base).returncode, 0)


if __name__ == "__main__":
    unittest.main()

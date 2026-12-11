"""Retained Linux fixtures for the exact cooperative Node guard and shell modes."""
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

def retained_root():
    value = os.environ.get("KINESYNC_TEST_RETAIN_ROOT")
    if not value:
        raise RuntimeError("KINESYNC_TEST_RETAIN_ROOT is required")
    root = Path(value)
    if not root.is_absolute():
        raise RuntimeError("KINESYNC_TEST_RETAIN_ROOT must be absolute")
    root.mkdir(parents=True, exist_ok=True)
    return root


RETAIN_ROOT = retained_root()

ROOT = Path(__file__).resolve().parents[2]
GUARD = ROOT / "scripts/loom-benchmark/retain-node-cleanup.cjs"


class RetentionTests(unittest.TestCase):
    def test_node_boundaries(self):
        base = Path(tempfile.mkdtemp(prefix="pair-retention-fixture-", dir=RETAIN_ROOT))
        private = base / "private"
        private.mkdir()
        sentinel = base / "sentinel"
        sentinel.write_text("outside")
        print("retained fixture", base)
        script = r"""
const fs=require('node:fs'),p=require('node:path'),assert=require('node:assert/strict');
const root=process.env.KINESYNC_PRIVATE_ROOT;
const file=n=>p.join(root,n);
(async()=>{
 for(const n of ['sync','callback','promise','esm','child']) fs.writeFileSync(file(n),n);
 fs.unlinkSync(file('sync'));
 await new Promise((resolve,reject)=>fs.unlink(file('callback'),e=>e?reject(e):resolve()));
 await fs.promises.rm(file('promise'));
 const esm=await import('node:fs');
 esm.unlinkSync(file('esm'));
 require('node:child_process').execFileSync(process.execPath,['-e',"require('node:fs').unlinkSync(process.argv[1])",file('child')],{env:process.env});
 assert.throws(()=>fs.unlinkSync(process.env.SENTINEL),/outside/);
 fs.symlinkSync(p.dirname(process.env.SENTINEL),file('escape'));
 assert.throws(()=>fs.unlinkSync(file('escape/sentinel')),/symlink/);
 fs.mkdirSync(file('dir'));fs.writeFileSync(file('dir/a'),'nested');
 fs.rmSync(file('dir'),{recursive:true});
 assert.equal(fs.readFileSync(process.env.SENTINEL,'utf8'),'outside');
 const keep=file('retained-instead-of-deleted');
 const retained=fs.readdirSync(keep);
 for(const n of ['sync','callback','promise','esm','child'])
   assert(retained.some(x=>x.endsWith('-'+n)));
 assert(retained.some(x=>x.endsWith('-dir')));
})().catch(e=>{console.error(e);process.exitCode=1});
"""
        env = dict(os.environ, KINESYNC_PRIVATE_ROOT=str(private), SENTINEL=str(sentinel),
                   NODE_OPTIONS="--require=" + str(GUARD))
        subprocess.run(["node", "-e", script], env=env, check=True)
        self.assertEqual(sentinel.read_text(), "outside")

    def test_foojay_existing_destination_refused(self):
        base = Path(tempfile.mkdtemp(prefix="pair-foojay-fixture-", dir=RETAIN_ROOT))
        target = base / "org/gradle/toolchains/foojay-resolver/1.0.0/foojay-resolver-1.0.0.jar"
        target.parent.mkdir(parents=True)
        target.write_bytes(b"sentinel")
        result = subprocess.run(["bash", str(ROOT / "scripts/loom-benchmark/prepare-foojay.sh"), str(base)],
                                env=dict(os.environ, KINESYNC_BENCHMARK_RETAIN_OUTPUTS="1"),
                                capture_output=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(target.read_bytes(), b"sentinel")
        print("retained fixture", base)


if __name__ == "__main__":
    unittest.main()

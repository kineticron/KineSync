'use strict';
// Cooperative retention for this fresh benchmark workspace, not a filesystem sandbox.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {fileURLToPath} = require('node:url');
const {syncBuiltinESMExports} = require('node:module');
if (!process.env.KINESYNC_PRIVATE_ROOT) throw new Error('KINESYNC_PRIVATE_ROOT required');
const requested = path.resolve(process.env.KINESYNC_PRIVATE_ROOT);
const raw = Object.fromEntries(['lstatSync','realpathSync','renameSync','mkdirSync','writeFileSync','readdirSync'].map(k => [k, fs[k].bind(fs)]));
function noLinks(p) {
  for (let q = p; ; q = path.dirname(q)) {
    if (raw.lstatSync(q).isSymbolicLink()) throw new Error('Refusing reparse/symlink ancestry ' + q);
    if (q === path.dirname(q)) break;
  }
}
noLinks(requested);
const root = raw.realpathSync(requested);
const retained = path.join(root, 'retained-instead-of-deleted');
try { raw.mkdirSync(retained); } catch(e) { if (e.code !== 'EEXIST') throw e; }
noLinks(retained);
if (!raw.lstatSync(retained).isDirectory() || raw.realpathSync(retained) !== retained) throw new Error('Untrusted retention directory');
function error(code, p) { const e = new Error(code + ' ' + p); e.code = code; return e; }
function preserve(input, options, kind) {
  if (options === undefined) options = {};
  if (!options || typeof options !== 'object') throw new TypeError('options must be an object');
  for (const key of ['recursive','force']) if (options[key] !== undefined && typeof options[key] !== 'boolean') throw new TypeError(key + ' must be boolean');
  for (const key of ['maxRetries','retryDelay']) if (options[key] !== undefined && (!Number.isInteger(options[key]) || options[key] < 0)) throw new TypeError(key + ' must be a nonnegative integer');
  const from = path.resolve(input instanceof URL ? fileURLToPath(input) : Buffer.isBuffer(input) ? input.toString() : input);
  if (!from.startsWith(requested + path.sep) || from === retained || from.startsWith(retained + path.sep)) throw new Error('Refusing removal outside working trees ' + from);
  let stat;
  try { stat = raw.lstatSync(from); } catch (e) { if (e.code === 'ENOENT' && kind === 'rm' && options.force) return; throw e; }
  const parent = path.dirname(from);
  noLinks(parent);
  const canonicalParent = raw.realpathSync(parent);
  if (!(canonicalParent === root || canonicalParent.startsWith(root + path.sep))) throw new Error('Parent escaped workspace');
  const source = path.join(canonicalParent, path.basename(from));
  if (kind === 'unlink' && stat.isDirectory() && !stat.isSymbolicLink()) throw error('EPERM', source);
  if (kind === 'rmdir') {
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw error(process.platform === 'win32' ? 'ENOENT' : 'ENOTDIR', source);
    if (!options.recursive && raw.readdirSync(source).length) throw error('ENOTEMPTY', source);
  }
  if (kind === 'rm' && stat.isDirectory() && !stat.isSymbolicLink() && !options.recursive) throw error('ERR_FS_EISDIR', source);
  noLinks(retained);
  if (raw.realpathSync(retained) !== retained) throw new Error('Retention moved');
  const id = crypto.randomUUID();
  const target = path.join(retained, id + '-' + path.basename(source).slice(0,70));
  // A receipt is written exclusively before moving anything. Concurrent writers use distinct names.
  raw.writeFileSync(path.join(retained,id+'.json'), JSON.stringify({pid:process.pid,source,retained:target,state:'planned-retention'}), {flag:'wx'});
  for (let attempt = 0; ; attempt++) {
    try { raw.renameSync(source, target); break; } catch(e) {
      if (!['EBUSY','EPERM','EACCES','ENOTEMPTY'].includes(e.code) || attempt >= (options.maxRetries || 0)) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, (attempt + 1) * (options.retryDelay === undefined ? 100 : options.retryDelay));
    }
  }
  try { raw.writeFileSync(path.join(retained,id+'.completed.json'), JSON.stringify({source,retained:target,state:'retained'}), {flag:'wx'}); }
  catch(e) { process.stderr.write('RETENTION_COMPLETION_RECEIPT_FAILED ' + target + ' ' + e.message + '\\n'); }
}
for (const kind of ['rm','rmdir','unlink']) {
  fs[kind+'Sync'] = (p,o) => preserve(p,o,kind);
  fs[kind] = (p,o,cb) => {
    if (typeof o === 'function') { cb=o;o=undefined; }
    if (typeof cb !== 'function') throw new TypeError('callback required');
    try { preserve(p,o,kind); queueMicrotask(() => cb(null)); } catch(e) { queueMicrotask(() => cb(e)); }
  };
  fs.promises[kind] = async (p,o) => preserve(p,o,kind);
}
syncBuiltinESMExports();

// Run-time read tracer for the vitest result cache. Installed by tools/gate-cache/trace-setup.mjs into each test file's worker.
// It records what a test file touches so a cached pass is reused only while all of it is unchanged:
//   * repo files read / stat'ed / listed (content id = git blob id; directory = hash of its listing; absent = recorded as absent),
//   * client dat files read (size + head/tail stamp, see datStamp),
//   * anything the cache cannot vouch for becomes a FLAG, and a flagged file is never cached:
//       spawn (child processes: their reads are invisible here), worker, net (non-loopback), write-in-repo, recursive-readdir,
//       git (reads under .git), external:<dir> (reads outside the repo, the dat folder and the temp dir),
//       env:<NAME> (an environment variable outside ENV_ALLOW), large-read-set, big-file.
// A flag is not an error: the test still runs and still counts toward the verdict; it just always reruns.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { blobSha, datStamp, envFlagged, listingHash, LISTING_EXCLUDED } from './gate-cache.mjs';

const require = createRequire(import.meta.url);
const MAX_READS = 2000;
const MAX_FILE = 256 * 1024 * 1024;

const READ_SYNC = ['readFileSync', 'existsSync', 'statSync', 'lstatSync', 'accessSync', 'openSync', 'readlinkSync', 'realpathSync', 'createReadStream', 'opendirSync', 'readdirSync', 'cpSync'];
const READ_CB = ['readFile', 'exists', 'stat', 'lstat', 'access', 'open', 'readlink', 'realpath', 'opendir', 'readdir', 'cp'];
const WRITE_SYNC = ['writeFileSync', 'appendFileSync', 'mkdirSync', 'rmSync', 'rmdirSync', 'unlinkSync', 'renameSync', 'copyFileSync', 'createWriteStream', 'symlinkSync', 'truncateSync', 'linkSync', 'chmodSync', 'utimesSync'];
const WRITE_CB = ['writeFile', 'appendFile', 'mkdir', 'rm', 'rmdir', 'unlink', 'rename', 'copyFile', 'symlink', 'truncate', 'link', 'chmod', 'utimes'];
const DIR_READS = new Set(['readdirSync', 'readdir', 'opendirSync', 'opendir']);

function toPath(p) {
  if (typeof p === 'string') return p;
  if (p instanceof URL) { try { return require('node:url').fileURLToPath(p); } catch { return null; } }
  if (Buffer.isBuffer(p)) return p.toString('utf8');
  return null;
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1', '0.0.0.0', '']);

/**
 * Start tracing the current process. Returns { finish(testRel), stop() }.
 * `stop()` restores every patched function, so a unit test can install the tracer in a child process and leave it clean.
 */
export function startTrace({ root, datDir = null, env = process.env }) {
  root = path.resolve(root);
  const tmp = os.tmpdir();
  const real = {
    readFileSync: fs.readFileSync, writeFileSync: fs.writeFileSync, readdirSync: fs.readdirSync, statSync: fs.statSync,
    mkdirSync: fs.mkdirSync, openSync: fs.openSync, closeSync: fs.closeSync, readSync: fs.readSync, fstatSync: fs.fstatSync,
  };
  const reads = new Map(); // abs path -> Set('f'|'d'|'x')
  const flags = new Set();
  const envReads = new Set();
  const restores = [];
  let inside = false; // re-entrancy guard: our own bookkeeping must not be traced

  const note = (p, kind) => {
    if (inside) return;
    const s = toPath(p);
    if (!s) return;
    const abs = path.resolve(s);
    if (!reads.has(abs)) reads.set(abs, new Set());
    reads.get(abs).add(kind);
  };
  const noteWrite = (p) => {
    if (inside) return;
    const s = toPath(p);
    if (!s) return;
    const abs = path.resolve(s);
    if (abs.startsWith(tmp + path.sep) || abs.startsWith('/dev/') || abs.startsWith('/proc/')) return;
    if (abs === root || abs.startsWith(root + path.sep)) {
      const rel = path.relative(root, abs);
      if (rel.startsWith(`node_modules${path.sep}`) || rel.startsWith(`.gate-cache-out${path.sep}`) || rel.startsWith(`.vite`) || rel.startsWith(`.vitest`)) return;
      flags.add('write-in-repo');
    }
  };

  const patch = (obj, name, wrapperFor) => {
    const orig = obj[name];
    if (typeof orig !== 'function') return;
    const wrapped = wrapperFor(orig);
    // keep util.promisify.custom and similar symbols working
    for (const k of Object.getOwnPropertyNames(orig)) { try { if (!(k in wrapped) || k === 'name') Object.defineProperty(wrapped, k, { value: orig[k] }); } catch { /* ignore */ } }
    for (const sym of Object.getOwnPropertySymbols(orig)) { try { wrapped[sym] = orig[sym]; } catch { /* ignore */ } }
    obj[name] = wrapped;
    restores.push(() => { obj[name] = orig; });
  };

  const fsp = fs.promises;
  for (const n of READ_SYNC.concat(READ_CB)) {
    for (const obj of [fs, fsp]) {
      if (typeof obj[n] !== 'function') continue;
      patch(obj, n, (orig) => function (...a) {
        const kind = DIR_READS.has(n) ? 'd' : (/^(exists|existsSync|stat|statSync|lstat|lstatSync|access|accessSync|realpath|realpathSync|readlink|readlinkSync)$/.test(n) ? 'x' : 'f');
        note(a[0], kind);
        if (kind === 'd' && a[1] && typeof a[1] === 'object' && a[1].recursive) flags.add('recursive-readdir');
        return orig.apply(this, a);
      });
    }
  }
  // fs.glob / fs.globSync / fs.promises.glob (Node 22) enumerate directories without going through readdir: not traceable, so uncacheable
  for (const n of ['glob', 'globSync']) {
    for (const obj of [fs, fsp]) {
      if (typeof obj[n] !== 'function') continue;
      patch(obj, n, (orig) => function (...a) { flags.add('recursive-readdir'); return orig.apply(this, a); });
    }
  }
  for (const n of WRITE_SYNC.concat(WRITE_CB)) {
    for (const obj of [fs, fsp]) {
      if (typeof obj[n] !== 'function') continue;
      patch(obj, n, (orig) => function (...a) { noteWrite(a[0]); if (n === 'renameSync' || n === 'rename' || n === 'copyFileSync' || n === 'copyFile') noteWrite(a[1]); return orig.apply(this, a); });
    }
  }

  for (const modName of ['node:child_process', 'node:worker_threads', 'node:net']) {
    let mod;
    try { mod = require(modName); } catch { continue; }
    if (modName === 'node:child_process') {
      for (const n of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) patch(mod, n, (orig) => function (...a) { flags.add('spawn'); return orig.apply(this, a); });
    } else if (modName === 'node:worker_threads') {
      const Orig = mod.Worker;
      if (Orig) { mod.Worker = function (...a) { flags.add('worker'); return new Orig(...a); }; mod.Worker.prototype = Orig.prototype; restores.push(() => { mod.Worker = Orig; }); }
    } else {
      const proto = mod.Socket && mod.Socket.prototype;
      if (proto && proto.connect) {
        const orig = proto.connect;
        proto.connect = function (...a) {
          const o = a[0];
          const host = o && typeof o === 'object' ? (o.host ?? '') : (typeof a[1] === 'string' ? a[1] : '');
          if (!(o && typeof o === 'object' && o.path) && typeof o !== 'string' && !LOOPBACK.has(String(host))) flags.add('net');
          return orig.apply(this, a);
        };
        restores.push(() => { proto.connect = orig; });
      }
    }
  }
  if (typeof globalThis.fetch === 'function') {
    const of = globalThis.fetch;
    globalThis.fetch = function (input, ...rest) {
      try {
        const u = new URL(typeof input === 'string' ? input : (input && input.url) || String(input), 'http://localhost');
        if (!LOOPBACK.has(u.hostname) && !u.hostname.startsWith('[::1')) flags.add('net');
      } catch { flags.add('net'); }
      return of.call(this, input, ...rest);
    };
    restores.push(() => { globalThis.fetch = of; });
  }

  const realEnv = process.env;
  try {
    // Every trap acts on the real environment object directly: the default set/define traps pass the proxy as the receiver, and
    // process.env rejects that ("only accepts a configurable, writable, and enumerable data descriptor").
    process.env = new Proxy(realEnv, {
      get(t, k) { if (typeof k === 'string' && !inside) envReads.add(k); return t[k]; },
      has(t, k) { if (typeof k === 'string' && !inside) envReads.add(k); return k in t; },
      set(t, k, v) { t[k] = v; return true; },
      deleteProperty(t, k) { delete t[k]; return true; },
      defineProperty(t, k, d) { Object.defineProperty(t, k, d); return true; },
    });
    restores.push(() => { process.env = realEnv; });
  } catch { /* process.env not replaceable: env reads stay untraced, so the test is flagged instead */ flags.add('env:untraceable'); }

  syncBuiltinESMExports();

  const stop = () => { while (restores.length) restores.pop()(); syncBuiltinESMExports(); };

  const finish = (testRel) => {
    inside = true;
    try {
      const out = { v: 1, test: testRel, node: Number(process.versions.node.split('.')[0]), reads: [], dats: [], flags: [], envReads: [] };
      const fl = new Set(flags);
      for (const name of envReads) if (envFlagged(name)) fl.add(`env:${name}`);
      out.envReads = [...envReads].filter((n) => envFlagged(n)).sort();
      let repoReads = 0;
      const dat = datDir ? path.resolve(datDir) : null;
      for (const [abs, kinds] of [...reads].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
        if (abs.includes(`${path.sep}node_modules${path.sep}`) || abs.startsWith('/proc/') || abs.startsWith('/dev/') || abs.startsWith('/sys/')) continue;
        if (abs === tmp || abs.startsWith(tmp + path.sep)) continue;
        if (dat && (abs === dat || abs.startsWith(dat + path.sep))) {
          let st;
          try { st = real.statSync(abs); } catch { continue; }
          if (st.isFile()) { try { const s = datStamp(abs); out.dats.push({ p: path.relative(dat, abs), size: s.size, h: s.h }); } catch { fl.add('external:dat-unreadable'); } }
          continue;
        }
        if (!(abs === root || abs.startsWith(root + path.sep))) {
          if (abs.startsWith('/usr/') || abs.startsWith('/lib') || abs.startsWith('/etc/')) continue;
          fl.add(`external:${path.dirname(abs).split(path.sep).slice(0, 4).join('/')}`);
          continue;
        }
        const rel = path.relative(root, abs).split(path.sep).join('/');
        if (rel === '') { out.reads.push({ t: 'd', p: '', h: listingHash(real.readdirSync(abs)) }); repoReads++; continue; }
        const top = rel.split('/')[0];
        if (top === '.git') { fl.add('git'); continue; }
        if (LISTING_EXCLUDED.has(top) || top === '.gate-closure-out') continue;
        let st = null;
        try { st = real.statSync(abs); } catch { st = null; }
        repoReads++;
        if (!st) { out.reads.push({ t: 'a', p: rel }); continue; }
        if (st.isDirectory()) {
          if (kinds.has('d')) out.reads.push({ t: 'd', p: rel, h: listingHash(real.readdirSync(abs)) });
          else out.reads.push({ t: 'e', p: rel });
        } else if (st.isFile()) {
          if (st.size > MAX_FILE) { fl.add('big-file'); continue; }
          out.reads.push({ t: 'f', p: rel, h: blobSha(real.readFileSync(abs)) });
        }
      }
      if (repoReads > MAX_READS) fl.add('large-read-set');
      out.flags = [...fl].sort();
      return out;
    } finally { inside = false; }
  };

  void real.openSync; void real.closeSync; void real.readSync; void real.fstatSync; void real.mkdirSync; void real.writeFileSync; void real.readFileSync;
  return { finish, stop, reads, flags };
}

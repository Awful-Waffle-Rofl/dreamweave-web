/**
 * tools/acgl2-live-twin.sh (the live acgl2 check, reused by the M1-8 measurement). It parses, never kills by pattern, bounds every wait, and
 * (run against stubs: a node file standing in for vite, a stub npm) kills its Vite by PID however it ends, passes the tool's exit code through,
 * and exits 6 (not the tool's 4) when npm ci fails.
 */
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const SCRIPT = resolve('tools/acgl2-live-twin.sh');
const text = readFileSync(SCRIPT, 'utf8');
/** The script without its comment lines: the header may use any words. */
const code = text.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');

describe('tools/acgl2-live-twin.sh (text)', () => {
  it('is valid bash', () => {
    const r = spawnSync('bash', ['-n', SCRIPT], { encoding: 'utf8' });
    expect(r.status, r.stderr).toBe(0);
  });

  it('stops Vite by PID, never by a pattern, traps EXIT / INT / TERM, bounds the readiness wait and each curl', () => {
    expect(code).toContain('kill "$VP"');
    expect(code).not.toMatch(/pkill|killall/);
    expect(code).toMatch(/trap cleanup EXIT/);
    expect(code).toMatch(/trap 'exit 143' INT TERM/);
    expect(code).toMatch(/for _ in \$\(seq 1 \d+\)/);
    expect(code).not.toMatch(/while true|until /);
    expect(code).toMatch(/curl -sf --max-time \d+/);
  });

  it('keeps its logs in a mktemp directory, not at fixed /tmp names two jobs would share', () => {
    expect(code).toContain('mktemp -d');
    expect(text).not.toContain('/tmp/acgl2-live-twin-');
  });

  it('its default run asks for the acgl2 arm on a scenario that has a file, in a runs dir the job can pull', () => {
    const m = /--scenario (\S+)/.exec(code);
    expect(m).not.toBeNull();
    expect(existsSync(resolve('perf-lab', 'scenarios', `${m![1]}.json`))).toBe(true);
    expect(code).toContain('--runs-dir runs-acgl2');
  });

  it('runs perf-pixel-twin for -- arguments and any other command as given, both with AC_BASE set', () => {
    expect(code).toContain('if [ "${1#--}" != "$1" ]; then set -- npx tsx tools/perf-pixel-twin.ts "$@"; fi');
    expect(code).toContain('AC_BASE="http://localhost:$PORT/" "$@" &');
  });
});

// ---- the script against stubs ------------------------------------------------------------------------------------------------------------

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) {
    // A stub Vite the script failed to stop must not outlive the test (the test has already failed by then).
    try { process.kill(Number(readFileSync(join(d, 'vite.pid'), 'utf8')), 'SIGKILL'); } catch { /* already gone, or never started */ }
    rmSync(d, { recursive: true, force: true });
  }
});

/** A scratch tree with the script at tools/ and a stub node_modules/.bin/vite (a node file that serves HTTP and records its pid). */
function scratch(opts: { vite: boolean }): { dir: string; script: string; pidFile: string; env: NodeJS.ProcessEnv } {
  const dir = mkdtempSync(join(tmpdir(), 'acgl2-twin-test-'));
  dirs.push(dir);
  mkdirSync(join(dir, 'tools'));
  const script = join(dir, 'tools', 'acgl2-live-twin.sh');
  copyFileSync(SCRIPT, script);
  const pidFile = join(dir, 'vite.pid');
  if (opts.vite) {
    mkdirSync(join(dir, 'node_modules', '.bin'), { recursive: true });
    const vite = join(dir, 'node_modules', '.bin', 'vite');
    writeFileSync(vite, `const http = require('http'); const fs = require('fs');
const port = Number(process.argv[process.argv.indexOf('--port') + 1]);
http.createServer((q, r) => r.end('ok')).listen(port, () => fs.writeFileSync(process.env.PIDFILE, String(process.pid)));
`);
    chmodSync(vite, 0o755);
  }
  const bin = join(dir, 'bin'); // a stub npm that always fails
  mkdirSync(bin);
  writeFileSync(join(bin, 'npm'), '#!/bin/bash\necho "npm stub: ci failed" >&2\nexit 1\n');
  chmodSync(join(bin, 'npm'), 0o755);
  return { dir, script, pidFile, env: { ...process.env, PIDFILE: pidFile, TMPDIR: dir, PATH: `${bin}:${process.env.PATH}` } };
}

const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
const until = async (cond: () => boolean, ms: number): Promise<boolean> => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (cond()) return true; await new Promise((r) => setTimeout(r, 100)); } return cond(); };

function run(sc: ReturnType<typeof scratch>, args: string[], detached = false): { out: () => string; done: Promise<number | null>; kill: (sig: NodeJS.Signals) => void; killGroup: (sig: NodeJS.Signals) => void } {
  let out = '';
  const child = spawn('bash', [sc.script, ...args], { env: sc.env, stdio: ['ignore', 'pipe', 'pipe'], detached });
  child.stdout.on('data', (d) => { out += String(d); });
  child.stderr.on('data', (d) => { out += String(d); });
  const done = new Promise<number | null>((res) => child.on('close', (code) => res(code)));
  return { out: () => out, done, kill: (sig) => { child.kill(sig); }, killGroup: (sig) => { process.kill(-child.pid!, sig); } };
}

describe('tools/acgl2-live-twin.sh (against stubs)', () => {
  it('passes the tool\'s exit code through and has killed Vite by the time it returns', async () => {
    const sc = scratch({ vite: true });
    const r = run(sc, ['bash', '-c', 'exit 4']);
    expect(await r.done).toBe(4);
    expect(r.out()).toContain('LIVE_EXIT=4');
    const pid = Number(readFileSync(sc.pidFile, 'utf8'));
    expect(await until(() => !alive(pid), 3000)).toBe(true);
  }, 30000);

  it('a SIGTERM to the script (a sim budget or cancel) kills Vite and the running tool', async () => {
    const sc = scratch({ vite: true });
    const r = run(sc, ['sleep', '120']);
    expect(await until(() => r.out().includes('serving this worktree'), 20000)).toBe(true);
    const pid = Number(readFileSync(sc.pidFile, 'utf8'));
    expect(alive(pid)).toBe(true);
    r.kill('SIGTERM');
    expect(await r.done).toBe(143);
    expect(await until(() => !alive(pid), 3000)).toBe(true);
  }, 40000);

  it('a cancelled job (the whole group signalled) waits for its tool to clean up, with the dev server still serving', async () => {
    const sc = scratch({ vite: true });
    // A tool that cleans up on SIGTERM: it takes a moment, then asks the dev server it was given.
    const tool = join(sc.dir, 'tool.cjs');
    const marker = join(sc.dir, 'cleaned');
    writeFileSync(tool, `const fs = require('fs'); const http = require('http');
let taken = false;
process.on('SIGTERM', () => taken || (taken = true) && setTimeout(() => http.get(process.env.AC_BASE, (r) => { fs.writeFileSync(${JSON.stringify(marker)}, String(r.statusCode)); process.exit(0); })
  .on('error', () => { fs.writeFileSync(${JSON.stringify(marker)}, 'no server'); process.exit(1); }), 1500));
console.log('tool ready'); setInterval(() => {}, 1000);`);
    const r = run(sc, [process.execPath, tool], true);
    expect(await until(() => r.out().includes('tool ready'), 20000)).toBe(true);
    // As the queue and `timeout` do it: every process of the group gets the signal, then the script signals its tool too.
    r.killGroup('SIGTERM');
    expect(await r.done).toBe(143);
    expect(existsSync(marker) ? readFileSync(marker, 'utf8') : 'not written').toBe('200');
  }, 40000);

  it('exits 6 when npm ci fails (4 stays the tool\'s own code), and starts no Vite', async () => {
    const sc = scratch({ vite: false });
    const r = run(sc, ['bash', '-c', 'exit 0']);
    expect(await r.done).toBe(6);
    expect(r.out()).toContain('npm stub: ci failed');
    expect(existsSync(sc.pidFile)).toBe(false);
  }, 30000);
});

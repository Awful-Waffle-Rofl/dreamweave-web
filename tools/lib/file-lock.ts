/**
 * A small advisory lock for perf-lab files and builds: `mkdir` is atomic, so the directory IS the lock, with an owner.json naming the holder's pid.
 * A lock whose owner pid is dead, or that has no owner file for over 30 s, is reclaimed (the same protocol as tests/_harness/suite-guard.ts and
 * perf-preflight's vitest lock). Works across processes and inside one process (two awaited callers serialise on it). Used for the per-sha build lock
 * (tools/lib/build-cache.ts) and the --aa floor read-modify-write (tools/lib/perf-floor.ts).
 */
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export interface DirLockOpts {
  /** Give up after this long (default 30 min: a cold build is minutes). */
  waitMs?: number;
  pollMs?: number;
  holder?: string;
}

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
}

/** Try once: true when the lock was taken now. Reclaims a dead or ownerless lock. */
export function tryTakeDirLock(dir: string, holder = 'perf-lab'): boolean {
  mkdirSync(dirname(dir), { recursive: true });
  try { mkdirSync(dir); } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    let o: { pid: number } | null = null;
    try { o = JSON.parse(readFileSync(`${dir}/owner.json`, 'utf8')) as { pid: number }; } catch { /* none yet */ }
    let age = 0;
    try { age = Date.now() - statSync(dir).mtimeMs; } catch { /* gone: retry */ }
    // An owner that is OUR OWN pid is a live holder (another awaited caller in this process), never reclaimed.
    if ((o && !pidAlive(o.pid)) || (!o && age > 30_000)) { rmSync(dir, { recursive: true, force: true }); return tryTakeDirLock(dir, holder); }
    return false;
  }
  writeFileSync(`${dir}/owner.json`, JSON.stringify({ pid: process.pid, holder, started: new Date().toISOString() }));
  return true;
}

export function releaseDirLock(dir: string): void {
  try { if ((JSON.parse(readFileSync(`${dir}/owner.json`, 'utf8')) as { pid: number }).pid === process.pid) rmSync(dir, { recursive: true, force: true }); } catch { /* not ours */ }
}

/** Run `fn` holding the lock `dir`; waits up to waitMs for another holder. */
export async function withDirLock<T>(dir: string, fn: () => Promise<T>, opts: DirLockOpts = {}): Promise<T> {
  const deadline = Date.now() + (opts.waitMs ?? 30 * 60_000);
  while (!tryTakeDirLock(dir, opts.holder)) {
    if (Date.now() > deadline) throw new Error(`could not take the lock ${dir} within ${Math.round((opts.waitMs ?? 30 * 60_000) / 1000)} s`);
    await new Promise((r) => setTimeout(r, opts.pollMs ?? 200));
  }
  try { return await fn(); } finally { releaseDirLock(dir); }
}

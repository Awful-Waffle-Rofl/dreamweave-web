/**
 * The life of the script that runs the real Rynth (`run-rynth.sh --origin <origin>`): it prints one `READY ...` line
 * when a page can connect, or exits non-zero with a reason on stderr. It runs in its own process group, so nothing it
 * started outlives the run, and what it prints is not kept: only its own refusal is.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { withoutSecrets } from './rynthlink-live-lib.ts';

/** Whether nothing listens on 127.0.0.1:`port`. */
export function portFree(port: number): Promise<boolean> {
  return new Promise((done) => {
    const server = createServer();
    server.once('error', () => done(false));
    server.listen(port, '127.0.0.1', () => server.close(() => done(true)));
  });
}

async function freedWithin(port: number, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  for (;;) {
    if (await portFree(port)) return true;
    if (Date.now() >= end) return false;
    await new Promise((r) => setTimeout(r, 200));
  }
}

export class RynthProcess {
  private child: ChildProcess | null = null;
  private exited: Promise<void> = Promise.resolve();
  private lastError = '';
  private closed = false;

  constructor(private readonly script: string, private readonly port: number) {
    // However this process ends, the group goes with it.
    process.once('exit', () => this.killGroup('SIGKILL'));
  }

  get running(): boolean { return !!this.child && this.child.exitCode === null && this.child.signalCode === null; }

  /** Starts the script for `origin` and waits for READY. */
  async start(origin: string, readyMs = 70_000): Promise<{ ok: boolean; reason: string; seconds: number }> {
    if (this.closed) return { ok: false, reason: 'closed: nothing is started after the last stop', seconds: 0 };
    if (this.running) return { ok: false, reason: 'already running', seconds: 0 };
    if (!(await portFree(this.port))) return { ok: false, reason: `port ${this.port} is already in use`, seconds: 0 };
    const from = Date.now();
    const child = spawn('bash', [this.script, '--origin', origin], { detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    this.child = child;
    this.lastError = '';
    this.exited = new Promise((done) => { child.once('exit', () => done()); child.once('error', () => done()); });
    child.stderr!.on('data', (d) => { this.lastError = (this.lastError + String(d)).slice(-400); });
    let out = '';
    const ready = await new Promise<boolean>((done) => {
      const timer = setTimeout(() => done(false), readyMs);
      const finish = (v: boolean): void => { clearTimeout(timer); done(v); };
      child.stdout!.on('data', (d) => {
        out = (out + String(d)).slice(-2000);
        if (/^READY /m.test(out)) finish(true);
      });
      child.once('exit', () => finish(false));
      child.once('error', () => finish(false));
    });
    const seconds = Math.round((Date.now() - from) / 100) / 10;
    if (ready) return { ok: true, reason: '', seconds };
    const code = child.exitCode;
    await this.stop();
    const why = withoutSecrets(this.lastError.trim().split('\n').at(-1) ?? '').slice(0, 200);
    return { ok: false, reason: code === null ? `no READY line within ${readyMs / 1000} s` : `exit ${code}: ${why}`, seconds };
  }

  private killGroup(signal: NodeJS.Signals): void {
    const pid = this.child?.pid;
    if (!pid) return;
    try { process.kill(-pid, signal); } catch { /* the group is gone */ }
  }

  /** The last stop: no later start runs, not even one already on its way. */
  async close(graceMs?: number): Promise<boolean> {
    this.closed = true;
    return this.stop(graceMs);
  }

  /** SIGTERM, then SIGKILL after `graceMs`: whether the port is free afterwards. */
  async stop(graceMs = 15_000): Promise<boolean> {
    if (this.running) {
      this.killGroup('SIGTERM');
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([this.exited, new Promise<void>((r) => { timer = setTimeout(r, graceMs); })]);
      clearTimeout(timer);
    }
    this.killGroup('SIGKILL');
    return freedWithin(this.port, 5000);
  }

  /**
   * Rynth dying under the player: the script alone is killed with SIGKILL, and what it started should go with it.
   * `alone` says whether it did; if the port stays taken the rest of the group is killed too.
   */
  async crash(waitMs = 10_000): Promise<{ alone: boolean; free: boolean }> {
    if (this.child?.pid && this.running) process.kill(this.child.pid, 'SIGKILL');
    await this.exited;
    const alone = await freedWithin(this.port, waitMs);
    if (alone) return { alone, free: true };
    this.killGroup('SIGKILL');
    return { alone, free: await freedWithin(this.port, 5000) };
  }
}

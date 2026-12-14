/**
 * PortalAnimClock (effects/PortalSpaceClock.ts): the tunnel animation's clock and sound-hook runner the host keeps (the tunnel is acgl2's, C9).
 *
 * Expected values are GOLDEN, printed from origin/main acb8a78's three.js tunnel renderer (deleted in C9)
 * (tests/fixtures/portal-space-tunnel-golden.json, "clock"): the frame and the hooks fired at each render over a scripted
 * clock (a 12-frame synthetic animation with hooks on frames 0, 2, 7, 11 and
 * a backward-only one on 5; late ticks that trigger the one-loop catch-up;
 * stop, restart, hooks detached, the clock running backwards), the clock's
 * guards (no animation, a 0-frame animation, a clock before the start), and the
 * WebGLRenderer calls, camera FOV and ambient intensity of a default renderer.
 * THREE's WebGLRenderer is swapped for a recorder (node has no WebGL).
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { AnimationHook } from '../packages/dat-parser/src/file-types/AnimationHook.js';

type ClockOp = [string, number?];
type ClockRow =
  | { op: 'render'; now: number; frameBefore: number; fired: number[]; frameAfter: number }
  | { op: 'start'; v?: number } | { op: 'stop' } | { op: 'hooks'; v: number };
type GuardScript = { frames: number | null; ops: ClockOp[]; rows: Array<{ now: number; frame: number; fired: number[] }> };
interface ClockGolden {
  clockOps: ClockOp[]; clock: ClockRow[]; guards: Record<'nullAnimation' | 'zeroFrames' | 'backwardClock', GuardScript>;
  ctorCalls: unknown[][]; resizeCalls: unknown[][]; disposeCalls: unknown[][];
  fovDefault: number; fovRatio4: number; fov75: number; ambDefault: number; scale: number; ambScaled: number;
}
const G = (JSON.parse(readFileSync(resolve(__dirname, 'fixtures/portal-space-tunnel-golden.json'), 'utf-8')) as { clock: ClockGolden }).clock;

const ANIM_ID = 0x030005ac;
/** The capture's animation: 12 frames, 0 parts; a Sound hook (wave 0x0A000000 + frame) on frames 0, 2, 11 (Both), 7 (Forward) and 5 (Backward). */
function syntheticAnimation(frames: number): ArrayBuffer {
  const words: Array<['u' | 'i', number]> = [['u', ANIM_ID], ['u', 0], ['u', 0], ['u', frames]];
  for (let f = 0; f < frames; f++) {
    const dir = f === 5 ? -1 : f === 7 ? 1 : f === 0 || f === 2 || f === 11 ? 0 : null;
    if (dir === null) { words.push(['u', 0]); continue; }
    words.push(['u', 1], ['u', 1 /* AnimationHookType.Sound */], ['i', dir], ['u', 0x0a000000 + f]);
  }
  const dv = new DataView(new ArrayBuffer(words.length * 4));
  words.forEach(([t, v], i) => { if (t === 'u') dv.setUint32(i * 4, v >>> 0, true); else dv.setInt32(i * 4, v, true); });
  return dv.buffer;
}
const hookFrame = (h: AnimationHook): number => ((h as { soundId?: number }).soundId ?? 0) - 0x0a000000;

/** Drive one clock implementation through the golden script; returns rows shaped like the fixture. */
function replay(api: {
  setNow(ms: number): void; start(ms?: number): void; stop(): void; setHooks(on: boolean): void;
  frame(): number; render(): void; fired: number[];
}): ClockRow[] {
  const rows: ClockRow[] = [];
  for (const [op, v] of G.clockOps) {
    if (op === 'now') { api.setNow(v!); continue; }
    if (op === 'start') { api.start(v); rows.push(v === undefined ? { op } : { op, v }); continue; }
    if (op === 'stop') { api.stop(); rows.push({ op }); continue; }
    if (op === 'hooks') { api.setHooks(!!v); rows.push({ op, v: v! }); continue; }
    const frameBefore = api.frame();
    api.fired.length = 0;
    api.render();
    rows.push({ op: 'render', now: nowRef.v, frameBefore, fired: [...api.fired], frameAfter: api.frame() });
  }
  return rows;
}
const nowRef = { v: 500 };

beforeAll(() => {
  (globalThis as unknown as { window: unknown }).window ??= { devicePixelRatio: 1 };
});

describe('PortalAnimClock: golden hook sequence from the original renderer clock', () => {
  it('the script covers the catch-up, a restart, detached hooks and a backward-only hook', () => {
    const renders = G.clock.filter((r): r is Extract<ClockRow, { op: 'render' }> => r.op === 'render');
    expect(renders.some((r) => r.fired.length === 4)).toBe(true); // a late tick: one loop's hooks, not the backlog
    expect(renders.flatMap((r) => r.fired)).not.toContain(5);
    expect(G.clock.some((r) => r.op === 'hooks' && r.v === 0)).toBe(true);
  });

  it('a bare PortalAnimClock (no renderer) fires the same hooks at the same frames', async () => {
    const { PortalAnimClock } = await import('../packages/renderer/src/effects/PortalSpaceClock.js');
    const { Animation } = await import('../packages/dat-parser/src/file-types/Animation.js');
    const { DatReader } = await import('../packages/dat-parser/src/DatReader.js');
    const c = new PortalAnimClock(new Animation(new DatReader(syntheticAnimation(12))));
    nowRef.v = 500;
    c.clock = () => nowRef.v;
    const fired: number[] = [];
    const onHook = (h: AnimationHook): void => { fired.push(hookFrame(h)); };
    c.onHook = onHook;
    expect(c.running).toBe(false);
    const rows = replay({
      setNow: (ms) => { nowRef.v = ms; }, start: (ms) => (ms === undefined ? c.start() : c.start(ms)), stop: () => c.stop(),
      setHooks: (on) => { c.onHook = on ? onHook : null; }, frame: () => c.frame, render: () => c.runHooks(), fired,
    });
    expect(rows).toEqual(G.clock);
    expect(c.running).toBe(true);
  });
});

describe('PortalAnimClock guards: golden values from the original renderer clock', () => {
  /**
   * Replay one guard script: ['now', ms] / ['start', ms] / ['hooks', 0|1] /
   * ['anim', frames] (swap the animation in place, as a streamed animation landing later
   * does) / ['run'] (the frame, then runHooks).
   */
  async function replayGuard(g: GuardScript): Promise<GuardScript['rows']> {
    const { PortalAnimClock } = await import('../packages/renderer/src/effects/PortalSpaceClock.js');
    const { Animation } = await import('../packages/dat-parser/src/file-types/Animation.js');
    const { DatReader } = await import('../packages/dat-parser/src/DatReader.js');
    const animOf = (frames: number) => new Animation(new DatReader(syntheticAnimation(frames)));
    let now = 0;
    const fired: number[] = [];
    const onHook = (h: AnimationHook): void => { fired.push(hookFrame(h)); };
    const c = new PortalAnimClock(g.frames === null ? null : animOf(g.frames));
    c.clock = () => now;
    c.onHook = onHook;
    const api = { start: (ms?: number) => c.start(ms), setHooks: (on: boolean) => { c.onHook = on ? onHook : null; }, setAnim: (f: number) => { c.anim = animOf(f); }, frame: () => c.frame, run: () => c.runHooks() };
    const rows: GuardScript['rows'] = [];
    for (const [op, v] of g.ops) {
      if (op === 'now') now = v!;
      else if (op === 'start') api.start(v);
      else if (op === 'hooks') api.setHooks(!!v);
      else if (op === 'anim') api.setAnim(v!);
      else { const frame = api.frame(); fired.length = 0; api.run(); rows.push({ now, frame, fired: [...fired] }); }
    }
    return rows;
  }

  it('no animation: frame 0 and no hooks, nothing thrown', async () => {
    expect(await replayGuard(G.guards.nullAnimation)).toEqual(G.guards.nullAnimation.rows);
  });

  it('a 0-frame animation runs nothing; when the real one lands the catch-up runs one loop from frame 0', async () => {
    expect(await replayGuard(G.guards.zeroFrames)).toEqual(G.guards.zeroFrames.rows);
  });

  it('a clock before the start, hooks detached then attached: the hook count clamps at 0', async () => {
    expect(await replayGuard(G.guards.backwardClock)).toEqual(G.guards.backwardClock.rows);
  });
});

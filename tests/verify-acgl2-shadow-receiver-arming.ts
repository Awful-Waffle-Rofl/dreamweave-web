/**
 * The sun-shadow receiver reaches EVERY program that samples the map (packages/acgl2/src/draw/ShadowPass.ts `armProgram`, called by `Executor.programHook`), not only the ones the pass lists by name.
 *
 * The bug class (2026-12-21, found live on the Eastham town square at High): the Enhanced water terrain programs `landWater` / `landWater2` live in sets of their own and are swapped into the land
 * slot of the pipeline table per frame, so a name list of receivers never wrote the receiver uniforms to them; `u_shA.x` stayed at the GL default 0 and the terrain drew with no shadow of any
 * building, tree or character while the water effect was on. The water sets were added to the name list on main (#745); this file pins the rule that makes the list unnecessary. On the fake GL:
 *   1. the real frame path (a regression pin, true with the name list too): with water drawing the land, the program the executor binds for the land slot gets `u_shA.x = 1` and the frame's
 *      values, and a frame with no receiver leaves it at 0 (the receiver follows the frame, never stays on from an earlier one);
 *   2. the rule itself (fails without `Executor.programHook`): a program the pass has never heard of, bound through a pipeline slot, is armed by what it HAS (a `u_shA` uniform), and a
 *      program without one is left alone;
 *   3. the span (fails without the `live` flag and the per-program state compare): a program is armed ON only between `enter` and `leave`, OFF outside it and after `shadowOff()`, and `invalidate()`'s
 *      epoch bump makes the next bind write again.
 */
import { describe, expect, it } from 'vitest';
import { PIPE_LAND, PIPE_MESH_OPAQUE, type ExecPipeline, type FrameInput } from '../packages/acgl2/src/index.js';
import { frame, rig, type Rig } from './_harness/acgl2WorldRig.ts';

const MAP = new Float64Array([0.01, 0, 0, 0, 0, 0.01, 0, 0, 0, 0, 0.01, 0, 0, 0, 0, 1]);
const TARGET = { framebuffer: null, width: 64, height: 64 };
const RECEIVER = { map: MAP, sun: [0, 1, 0], strength: 0.7, offset: 0.1, bias: 0.002 };
const water = (): NonNullable<FrameInput['water']> => ({ level: 1, time: 3, loadRadius: 5, skyH: [0.7, 0.8, 0.9], skyZ: [0.1, 0.2, 0.9] });

type Loc = { program: unknown; name: string };
/** Every u_shA write to `program` after log index `from`, as the 4 floats written. */
function shAWrites(r: Rig, program: unknown, from = 0): number[][] {
  return r.fake.since(from)
    .filter((c) => c.name === 'uniform4fv' && (c.args[0] as Loc | null)?.name === 'u_shA' && (c.args[0] as Loc).program === program)
    .map((c) => Array.from(c.args[1] as ArrayLike<number>));
}

/**
 * Run `drawOpaque`, and in the middle of it (the table now carries what the frame swapped in) bind the land slot's program the way the executor does for a record: `applyPipeline`, which is the
 * executor's own binding path, programHook included. Answers the program the land slot held at that moment.
 */
function drawBindingLand(r: Rig): { handle: unknown; from: number } {
  let seen: ExecPipeline | null = null;
  const from = r.fake.log.length; // the whole draw: the pass may arm a program when it enters the world draw or when the executor binds it, and either is the receiver reaching it
  const exec = r.a.executor.execute.bind(r.a.executor);
  r.a.executor.execute = ((list: Int32Array, count: number, ctx: { pipelines: readonly ExecPipeline[] }, ...rest: unknown[]) => {
    if (seen === null) { seen = ctx.pipelines[PIPE_LAND]; r.a.executor.applyPipeline(seen); }
    return (exec as (...a: unknown[]) => unknown)(list, count, ctx, ...rest);
  }) as typeof r.a.executor.execute;
  try { r.a.drawOpaque(TARGET); } finally { r.a.executor.execute = exec as typeof r.a.executor.execute; }
  expect(seen).not.toBeNull();
  return { handle: (seen as unknown as ExecPipeline).program.handle, from };
}

describe('the receiver reaches the water land program (real frame path)', () => {
  function waterRig(): Rig {
    const r = rig();
    r.a.beginFrame({ ...frame([50, 50, -30]), water: water() }); // compiles landWater
    r.a.beginFrame({ ...frame([50, 50, -30]), water: water() }); // links it: the land slot draws through it
    expect(r.a.waterDrawing).toBe(true);
    return r;
  }

  it('a frame with a receiver writes u_shA.x = 1 and the frame values to the program bound for the land slot, and that program is the water one', () => {
    const r = waterRig();
    const plainLand = r.a.standardPipelines()![PIPE_LAND].program.handle;
    r.a.setShadowReceiver(RECEIVER);
    const { handle, from } = drawBindingLand(r);
    expect(handle).not.toBe(plainLand); // the water program, swapped in after the pass's own enterWorld
    const writes = shAWrites(r, handle, from);
    expect(writes.length).toBeGreaterThan(0);
    const last = writes[writes.length - 1];
    expect(last[0]).toBe(1);
    expect(last[1]).toBeCloseTo(0.7, 5);
    expect(last[2]).toBeCloseTo(0.1, 5);
    expect(last[3]).toBeCloseTo(0.002, 5);
    expect(r.fake.since(from).some((c) => c.name === 'uniformMatrix4fv' && (c.args[0] as Loc | null)?.name === 'u_shMat' && (c.args[0] as Loc).program === handle)).toBe(true);
  });

  it('the next frame, with no receiver, leaves u_shA.x at 0 on the water program (it is never left on from the frame before)', () => {
    const r = waterRig();
    r.a.setShadowReceiver(RECEIVER);
    const first = drawBindingLand(r);
    expect(shAWrites(r, first.handle, first.from).pop()![0]).toBe(1);
    r.a.beginFrame({ ...frame([50, 50, -30]), water: water() }); // a frame that sets no receiver: shadows off
    const second = drawBindingLand(r);
    expect(second.handle).toBe(first.handle);
    expect(shAWrites(r, second.handle, second.from).pop()![0]).toBe(0);
  });

  it('a receiver frame after an off frame writes it on again (the flip works both ways)', () => {
    const r = waterRig();
    drawBindingLand(r); // off
    r.a.beginFrame({ ...frame([50, 50, -30]), water: water() });
    r.a.setShadowReceiver(RECEIVER);
    const on = drawBindingLand(r);
    expect(shAWrites(r, on.handle, on.from).pop()![0]).toBe(1);
  });
});

describe('the receiver is armed by what a program has, for any program bound through any slot', () => {
  /** A program the pass has no name for, declaring the receiver uniforms (or not), linked on the rig's fake GL. */
  function makeProgram(r: Rig, declares: boolean): ExecPipeline['program'] {
    const gl = r.fake.gl;
    const sh = gl.createShader(gl.FRAGMENT_SHADER)!;
    gl.shaderSource(sh, declares
      ? '#version 300 es\nuniform vec4 u_shA; uniform mat4 u_shMat; uniform vec3 u_shSun;\nout vec4 o; void main(){ o = vec4(u_shA.x) + u_shMat[0] + vec4(u_shSun, 0.0); }'
      : '#version 300 es\nout vec4 o; void main(){ o = vec4(1.0); }');
    gl.compileShader(sh);
    const handle = gl.createProgram()!;
    gl.attachShader(handle, sh);
    gl.linkProgram(handle);
    return { name: declares ? 'swappedIn' : 'plain', handle, uDraw: null, uMultiPart: null, uPass: null };
  }
  const slotWith = (r: Rig, program: ExecPipeline['program']): ExecPipeline => ({ ...r.a.standardPipelines()![PIPE_MESH_OPAQUE], program });

  /** `drawOpaque`, binding `p` through a pipeline slot once the world draw has entered (the executor binds a record's program in the middle of the pass, between `enter` and `leave`). Answers the log slice [from, to) around that one bind. */
  function bindDuringPass(r: Rig, p: ExecPipeline['program']): { from: number; to: number } {
    const at = { from: 0, to: 0 };
    const exec = r.a.executor.execute.bind(r.a.executor);
    let bound = false;
    r.a.executor.execute = ((...args: unknown[]) => {
      if (!bound) { bound = true; at.from = r.fake.log.length; r.a.executor.applyPipeline(slotWith(r, p)); at.to = r.fake.log.length; }
      return (exec as (...a: unknown[]) => unknown)(...args);
    }) as typeof r.a.executor.execute;
    try { r.a.drawOpaque(TARGET); } finally { r.a.executor.execute = exec as typeof r.a.executor.execute; }
    expect(bound).toBe(true);
    return at;
  }
  const onFrame = (r: Rig): void => { r.a.beginFrame(frame([50, 50, -30])); r.a.setShadowReceiver(RECEIVER); };
  /** The pass's mutable state, reached the way the facade reaches it: `invalidate()` has no public trigger of its own besides the table rebuilds. */
  const passOf = (r: Rig): { invalidate(): void } => (r.a as unknown as { shadowPass: { invalidate(): void } }).shadowPass;

  it('a program swapped into a pipeline slot that the pass never named gets the frame\'s receiver when it is bound', () => {
    const r = rig();
    const p = makeProgram(r, true);
    onFrame(r);
    const { from } = bindDuringPass(r, p);
    const w = shAWrites(r, p.handle, from);
    expect(w.length).toBe(1);
    expect(w[0][0]).toBe(1);
    expect(w[0][1]).toBeCloseTo(0.7, 5);
  });

  it('it is armed once per state: bound again in the same or the next same-mode pass it costs no write, and after the receiver goes away it is written again', () => {
    const r = rig();
    const p = makeProgram(r, true);
    onFrame(r);
    bindDuringPass(r, p); // ON
    // The next pass of the same mode (no beginFrame between): enter() returns early, the program already holds ON, so two binds cost nothing.
    const from = r.fake.log.length;
    const exec = r.a.executor.execute.bind(r.a.executor);
    r.a.executor.execute = ((...args: unknown[]) => { r.a.executor.applyPipeline(slotWith(r, p)); r.a.executor.applyPipeline(slotWith(r, p)); return (exec as (...a: unknown[]) => unknown)(...args); }) as typeof r.a.executor.execute;
    try { r.a.drawOpaque(TARGET); } finally { r.a.executor.execute = exec as typeof r.a.executor.execute; }
    expect(shAWrites(r, p.handle, from)).toEqual([]);
    r.a.beginFrame(frame([50, 50, -30])); // no receiver this frame
    const { from: from2 } = bindDuringPass(r, p);
    expect(shAWrites(r, p.handle, from2).pop()![0]).toBe(0);
  });

  it('a program armed OFF outside a pass is armed ON again by the next same-mode pass, with no beginFrame between (enter() returns early and bumps nothing)', () => {
    const r = rig();
    const p = makeProgram(r, true);
    onFrame(r);
    r.a.drawOpaque(TARGET); // ON pass, left: the mode stays ON
    r.a.executor.applyPipeline(slotWith(r, p)); // outside the pass: armed OFF
    const { from } = bindDuringPass(r, p); // the same mode again
    expect(shAWrites(r, p.handle, from).pop()![0]).toBe(1);
  });

  it('a program with no u_shA is left alone', () => {
    const r = rig();
    const p = makeProgram(r, false);
    onFrame(r);
    const { from, to } = bindDuringPass(r, p);
    expect(to).toBeGreaterThan(from); // the control: the bind itself did reach GL (useProgram), so an empty uniform list is not an empty slice
    expect(r.fake.since(from).slice(0, to - from).filter((c) => c.name.startsWith('uniform'))).toEqual([]);
  });

  it('after leave() an unarmed program is armed OFF: the sampler is unbound, so ON would sample a map that is gone', () => {
    const r = rig();
    const p = makeProgram(r, true);
    onFrame(r);
    r.a.drawOpaque(TARGET); // enters ON and leaves: the mode `applied` is still ON
    const from = r.fake.log.length;
    r.a.executor.applyPipeline(slotWith(r, p));
    const w = shAWrites(r, p.handle, from);
    expect(w.length).toBe(1);
    expect(w[0][0]).toBe(0);
  });

  it('a program armed ON inside the pass is written again after leave(): its ON state does not outlive the bound sampler', () => {
    const r = rig();
    const p = makeProgram(r, true);
    onFrame(r);
    const inPass = bindDuringPass(r, p).from;
    expect(shAWrites(r, p.handle, inPass).pop()![0]).toBe(1); // ON inside the pass
    const from = r.fake.log.length;
    r.a.executor.applyPipeline(slotWith(r, p)); // the pass has left
    expect(shAWrites(r, p.handle, from).pop()![0]).toBe(0);
  });

  it('shadowOff() after an ON pass: a generic program binds with x = 0, and the next ON pass arms it ON again', () => {
    const r = rig();
    const p = makeProgram(r, true);
    onFrame(r);
    bindDuringPass(r, p);
    r.a.shadowOff(); // a viewport or an unshadowed list: the pass enters OFF
    const from = r.fake.log.length;
    r.a.executor.applyPipeline(slotWith(r, p));
    const off = shAWrites(r, p.handle, from);
    expect(off.length).toBe(1);
    expect(off[0][0]).toBe(0);
    onFrame(r);
    const { from: from2 } = bindDuringPass(r, p);
    expect(shAWrites(r, p.handle, from2).pop()![0]).toBe(1);
  });

  it('invalidate() bumps the epoch: a program armed before it is written again at its next bind', () => {
    const r = rig();
    const p = makeProgram(r, true);
    onFrame(r);
    bindDuringPass(r, p);
    r.a.shadowOff(); // enter OFF: a fresh epoch with `live` set, so the program is armed here, then left alone
    r.a.executor.applyPipeline(slotWith(r, p));
    const from = r.fake.log.length;
    r.a.executor.applyPipeline(slotWith(r, p));
    expect(shAWrites(r, p.handle, from)).toEqual([]); // the control: same epoch, no write
    passOf(r).invalidate();
    const from2 = r.fake.log.length;
    r.a.executor.applyPipeline(slotWith(r, p));
    expect(shAWrites(r, p.handle, from2).length).toBe(1);
  });
});

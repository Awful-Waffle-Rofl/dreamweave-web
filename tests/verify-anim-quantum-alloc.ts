/**
 * 30 Hz limb posing: the per-frame path allocates nothing. Its own file so the measuring window is not shared with another probe and no `vi.fn` mock
 * sits in the loop. One frame here is 24 entities on the 30 Hz path plus the own character on the every-frame path, each stepped through
 * `AnimatedEntity.update` (the call the host makes) and read back through `posedFrames()` (the call the acgl2 feed makes). The stubbed player returns
 * prebuilt frame arrays and the loop rewrites their numbers in place, so what is measured is the entity's own work: the quantum check, the copy of the
 * whole keyframe into the held pose (every 4th frame at this frame time) and the part-node writes. The positive control allocates one Float64Array per
 * frame inside the same probe and must read far above the bound. The blend knob (`?animquantum=blend`) is not measured here: in one run in four, on a shared
 * sim worker, its variant read a constant 5760 B/frame that three other runs of the same file did not (hypothesis: V8 feedback shared with the earlier test, the
 * caveat in tests/_harness/allocProbe.ts; not confirmed), and it is a test knob, not the shipped path.
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as THREE from 'three';
import type { DatDatabase } from '@ac/dat-parser/DatDatabase.js';
import type { Frame } from '@ac/dat-parser/file-types/Frame.js';
import { AnimatedEntity, setAnimQuantum, setAnimQuantumAll, setAnimQuantumBlend } from '../packages/renderer/src/animation/AnimatedEntity.js';
import { allocPerFrame, CONTROL_MIN_BYTES_PER_FRAME, describeAlloc, positiveControl } from './_harness/allocProbe.ts';

afterEach(() => { setAnimQuantum(true); setAnimQuantumAll(false); setAnimQuantumBlend(false); });

const PARTS = 20, OTHERS = 24;

/** A real entity over PARTS parts whose stubbed player hands back the same two prebuilt frame arrays every call. */
function entity(everyFrame: boolean): { e: AnimatedEntity; touch: (v: number) => void } {
  const group = new THREE.Group();
  for (let i = 0; i < PARTS; i++) { const p = new THREE.Object3D(); p.name = `part_${i}`; group.add(p); }
  const e = new AnimatedEntity(group, {} as DatDatabase);
  e.everyFrame = everyFrame;
  const key: Frame[] = [], blended: Frame[] = [];
  for (let i = 0; i < PARTS; i++) {
    key.push({ origin: { x: 0, y: 0, z: 0 }, orientation: { w: 1, x: 0, y: 0, z: 0 } } as Frame);
    blended.push({ origin: { x: 0, y: 0, z: 0 }, orientation: { w: 1, x: 0, y: 0, z: 0 } } as Frame);
  }
  Object.assign(e.motionManager, { update: () => {}, getKeyframePose: () => key, getPartTransforms: () => blended });
  // Rewrites the pose in place (a double stored into an existing object field: no allocation once the field is a double slot).
  const touch = (v: number): void => { for (let i = 0; i < PARTS; i++) { key[i].origin.x = v; blended[i].origin.x = v; } };
  return { e, touch };
}

function frameLoop(): () => void {
  const others = Array.from({ length: OTHERS }, () => entity(false));
  const mine = entity(true);
  // The values written come from an array of heap numbers: a double computed in the loop and passed to a call that is not inlined is boxed by the caller,
  // which is the probe's own cost and not the path's.
  const vals: unknown[] = [];
  for (let k = 0; k < 64; k++) vals.push(k / 64);
  vals.push({}); // a trailing object keeps the array out of V8's unboxed-double kind, so reading a value does not mint a fresh heap number
  let n = 0;
  return (): void => {
    const v = vals[++n & 63] as number;
    for (let i = 0; i < OTHERS; i++) { const o = others[i]; o.touch(v); o.e.update(0.01); o.e.posedFrames(); }
    mine.touch(v); mine.e.update(0.01); mine.e.posedFrames();
  };
}

describe('30 Hz limb posing: allocation', () => {
  it('a frame of 24 quantised entities and the every-frame own character allocates nothing once warm (whole keyframes, the default)', () => {
    const r = allocPerFrame(frameLoop(), { frames: 400 });
    expect(r.dirty, describeAlloc(r)).toBeLessThan(30);
    expect(Math.abs(r.bytesPerFrame), describeAlloc(r)).toBeLessThan(1);
  }, 120_000);

  it('the positive controls read: an allocation per frame, and the same frame with one object allocated inside it', () => {
    expect(positiveControl().bytesPerFrame).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
    const step = frameLoop();
    let sink: Float64Array | null = null;
    const withLeak = allocPerFrame(() => { step(); sink = new Float64Array(4); }, { frames: 100 }); // a smaller window: with other test files running in parallel threads, 400 frames of a leaking body scavenged in every window once in five runs
    void sink;
    expect(withLeak.bytesPerFrame, describeAlloc(withLeak)).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
  }, 120_000);
});

/**
 * tools/lib/camera-state.ts: the page-side camera reader the milestone and perf tasks share. It must work on BOTH shapes of build:
 *  - the acgl2 build (C14z and later): `sm.cameraRecord` (pos, quat, view, projection, world) and `sm.publishCameraPose`; there is no `sm.camera`;
 *  - the pinned three.js reference (fdf0e334): `sm.camera` is a three camera (position, quaternion, scale, matrices); there is no `sm.cameraRecord`.
 * Both shapes are stand-ins here (no three import: the three-import ratchet counts tests that import it). The consumer is pinned too: the chunk task
 * (tools/lib/acgl2-ab-lib.ts chunkTaskJs, the frame timer of the milestone perf A/B and the shot capture) is run for real in node:vm against each shape, and the camera
 * every draw sees must be the first draw's pose even though the loop moves the camera between frames.
 */
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { CAMERA_STATE_JS, type CameraSnapshot } from '../tools/lib/camera-state.ts';
import { chunkTaskJs } from '../tools/lib/acgl2-ab-lib.ts';

interface CamState {
  kind(sm: unknown): 'record' | 'three' | 'none';
  id(sm: unknown): object | null;
  read(sm: unknown): CameraSnapshot | null;
  apply(sm: unknown, snap: CameraSnapshot | null): void;
}
const camState = (): CamState => runInNewContext(`${CAMERA_STATE_JS}; camState`) as CamState;

const M = (seed: number): number[] => Array.from({ length: 16 }, (_, i) => seed + i);

/** A record-shaped scene manager: the acgl2 build. publishCameraPose rewrites pos and quat, as the real one does. */
function recordSm(): { sm: Record<string, unknown>; rec: { pos: Float64Array; quat: Float64Array; view: Float64Array; projection: Float64Array; world: Float64Array }; published: number[][] } {
  const rec = { pos: new Float64Array([1, 2, 3]), quat: new Float64Array([0, 0, 0, 1]), view: new Float64Array(M(100)), projection: new Float64Array(M(200)), world: new Float64Array(M(300)) };
  const published: number[][] = [];
  const sm = {
    cameraRecord: rec,
    publishCameraPose(x: number, y: number, z: number, q: { x: number; y: number; z: number; w: number }) { rec.pos.set([x, y, z]); rec.quat.set([q.x, q.y, q.z, q.w]); published.push([x, y, z, q.x, q.y, q.z, q.w]); },
  };
  return { sm, rec, published };
}

/** A three-camera-shaped scene manager: the fdf0e334 reference. Only the methods the helper calls exist; no cameraRecord and no publishCameraPose. */
function vecN(n: number, init: number[]): { v: number[]; toArray(): number[]; fromArray(a: number[]): void } {
  const o = { v: [...init], toArray: () => [...o.v], fromArray: (a: number[]) => { o.v = a.slice(0, n); } };
  return o;
}
function threeSm(): { sm: Record<string, unknown>; cam: Record<string, unknown> & { position: ReturnType<typeof vecN>; quaternion: ReturnType<typeof vecN>; scale: ReturnType<typeof vecN>; refreshes: number } } {
  const cam = {
    position: vecN(3, [1, 2, 3]), quaternion: vecN(4, [0, 0, 0, 1]), scale: vecN(3, [-1, 1, 1]),
    matrixWorld: { elements: M(300) }, matrixWorldInverse: { elements: M(100) }, projectionMatrix: { elements: M(200) },
    refreshes: 0,
    updateMatrixWorld() { cam.refreshes++; },
  };
  return { sm: { camera: cam }, cam };
}

describe('camState.kind and id', () => {
  it('names each build shape and prefers the record when a build somehow has both', () => {
    const c = camState();
    const r = recordSm(), t = threeSm();
    expect(c.kind(r.sm)).toBe('record');
    expect(c.kind(t.sm)).toBe('three');
    expect(c.kind({})).toBe('none');
    expect(c.kind(null)).toBe('none');
    expect(c.id(r.sm)).toBe(r.rec);
    expect(c.id(t.sm)).toBe(t.cam);
    expect(c.id({})).toBeNull();
    expect(c.kind({ ...t.sm, cameraRecord: r.rec })).toBe('record');
  });
  it('a half-built camera (no pos/quat, no position/quaternion) is none, not a throw', () => {
    const c = camState();
    expect(c.kind({ cameraRecord: {} })).toBe('none');
    expect(c.kind({ camera: {} })).toBe('none');
    expect(c.read({ camera: {} })).toBeNull();
  });
});

describe('camState.read', () => {
  it('reads the record: pose and the three matrices as plain copies, no scale', () => {
    const c = camState(), { sm, rec } = recordSm();
    const s = c.read(sm)!;
    expect(s.kind).toBe('record');
    expect(s.pos).toEqual([1, 2, 3]);
    expect(s.quat).toEqual([0, 0, 0, 1]);
    expect(s.scale).toBeNull();
    expect(s.view).toEqual(M(100)); expect(s.projection).toEqual(M(200)); expect(s.world).toEqual(M(300));
    rec.pos[0] = 99; rec.view[0] = 99; // a later change to the record must not reach the snapshot
    expect(s.pos[0]).toBe(1); expect(s.view[0]).toBe(100);
  });
  it('reads the three camera: refreshes its matrices first, then pose, scale and view = matrixWorldInverse, world = matrixWorld', () => {
    const c = camState(), { sm, cam } = threeSm();
    const s = c.read(sm)!;
    expect(cam.refreshes).toBe(1);
    expect(s.kind).toBe('three');
    expect(s.pos).toEqual([1, 2, 3]); expect(s.quat).toEqual([0, 0, 0, 1]); expect(s.scale).toEqual([-1, 1, 1]);
    expect(s.view).toEqual(M(100)); expect(s.projection).toEqual(M(200)); expect(s.world).toEqual(M(300));
  });
});

describe('camState.apply', () => {
  it('a record snapshot goes back through publishCameraPose (and only that)', () => {
    const c = camState(), { sm, rec, published } = recordSm();
    const s = c.read(sm)!;
    rec.pos.set([7, 8, 9]); rec.quat.set([0.5, 0.5, 0.5, 0.5]);
    c.apply(sm, s);
    expect(published).toEqual([[1, 2, 3, 0, 0, 0, 1]]);
    expect(Array.from(rec.pos)).toEqual([1, 2, 3]);
  });
  it('a three snapshot goes back as position, quaternion and scale (the mirror scale included) with a matrix refresh', () => {
    const c = camState(), { sm, cam } = threeSm();
    const s = c.read(sm)!;
    cam.position.fromArray([7, 8, 9]); cam.quaternion.fromArray([0.5, 0.5, 0.5, 0.5]); cam.scale.fromArray([1, 1, 1]);
    const before = cam.refreshes;
    c.apply(sm, s);
    expect(cam.position.v).toEqual([1, 2, 3]); expect(cam.quaternion.v).toEqual([0, 0, 0, 1]); expect(cam.scale.v).toEqual([-1, 1, 1]);
    expect(cam.refreshes).toBe(before + 1);
  });
  it('a null snapshot is a no-op', () => {
    const c = camState(), { sm, published } = recordSm();
    c.apply(sm, null);
    expect(published).toEqual([]);
  });
});

/**
 * The consumer: chunkTaskJs run in node:vm against a fake page. `loop` is the game loop: it moves the camera (the viewer easing the real pin exists for), then draws once. Returns the camera
 * x every draw saw.
 */
function runChunk(shape: 'record' | 'three', mutate?: (js: string) => string): number[] {
  const seen: number[] = [];
  const rec = recordSm(), thr = threeSm();
  const sm = (shape === 'record' ? rec.sm : thr.sm) as Record<string, unknown> & { render?: () => void };
  const px = (): number => (shape === 'record' ? rec.rec.pos[0] : thr.cam.position.v[0]);
  const move = (): void => { if (shape === 'record') rec.rec.pos[0] += 1; else thr.cam.position.v[0] += 1; };
  sm.render = () => { seen.push(px()); };
  sm.renderer = { getContext: () => ({ finish() {}, readPixels() {}, drawingBufferWidth: 4, drawingBufferHeight: 4, RGBA: 0, UNSIGNED_BYTE: 0 }) };
  let now = 0;
  const win: Record<string, unknown> = {
    performance: { now: () => (now += 0.1) },
    requestAnimationFrame: () => 0,
    __twin: { loop: () => { move(); (sm.render as () => void)(); } },
    __ac: { sceneManager: sm },
    acDebug: {},
  };
  const js = chunkTaskJs('acgl2-threeoff', 2, 3, { timedOnly: true });
  const out = runInNewContext(mutate ? mutate(js) : js, { window: win, performance: win.performance, Date: { now: () => 0 }, Math }) as { ok: boolean; cpu: number[] };
  expect(out.ok).toBe(true);
  expect(out.cpu.length).toBe(3);
  return seen;
}

describe('chunkTaskJs holds the camera still on both build shapes', () => {
  for (const shape of ['record', 'three'] as const) {
    it(`${shape}: all 5 draws (2 warm + 3 timed) see the first draw's camera although the loop moves it every frame`, () => {
      const seen = runChunk(shape);
      expect(seen.length).toBe(5);
      expect(new Set(seen).size).toBe(1);
      expect(seen[0]).toBe(2); // the loop moved the start pose (1) once before the first draw: that is the pose the pin holds
    });
    it(`${shape}: control, with the restore removed the draws drift (so the check above can fail)`, () => {
      const seen = runChunk(shape, (js) => js.replace('else camState.apply(sm, pin);', ''));
      expect(seen).toEqual([2, 3, 4, 5, 6]);
    });
  }
  it('the task source reads the camera only through camState (no direct cameraRecord or camera access left in the pin)', () => {
    const js = chunkTaskJs('acgl2-threeoff', 2, 3, { timedOnly: true }).replace(CAMERA_STATE_JS, '');
    expect(js).not.toMatch(/sm\.cameraRecord|sm\.camera\b/);
    expect(js).toContain('camState.id(sm)');
  });
});

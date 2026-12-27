/**
 * DreamWeave perf (off camera): limb posing (`?offcamerapose=`) and the projectile throttle (`?offcameraprojectiles=`).
 */
import { afterEach, describe, expect, it } from 'vitest';
import { PhysicsState } from '@ac/shared';
import { ObjectRecord } from '@ac/world-geom/records/objectRecord.js';
import { ServerObjectManager } from '../packages/renderer/src/world/ServerObjectManager.js';
import { Acgl2ObjectFeed, type Acgl2ObjectTarget, type FeedObject } from '../packages/renderer/src/dreamweave/acgl2/objectFeed.ts';
import { objectKnobsFromSearch } from '../packages/renderer/src/dreamweave/acgl2/switch.ts';
import {
  OFF_CAMERA_MIN_SUN_Y, OFF_CAMERA_SHADOW_SLACK_M, offCameraPoseSource, setOffCameraPoseOverride,
} from '../packages/renderer/src/dreamweave/perf/offCameraPose.ts';
import { capsuleOutsideFrustum } from '../packages/renderer/src/dreamweave/perf/offCamera.ts';
import { OFF_CAMERA_STEP_S, ProjectileThrottle, setOffCameraProjectilesOverride, type MissileView, type OwedBody } from '../packages/renderer/src/dreamweave/perf/offCameraProjectiles.ts';
import { SHADOW_COVER_MIN_SUN_Y, SHADOW_COVER_SLACK_M } from '../packages/acgl2/src/draw/ShadowCoverage.ts';
import { ServerObjects } from '../packages/acgl2/src/world/ServerObjects.ts';

/** A frustum that is the half space nx*x + ny*y + nz*z + d >= 0 (the other five planes pass everything). */
const half = (nx: number, d = 0): Float64Array => new Float64Array([nx, 0, 0, d, ...Array.from({ length: 5 }, () => [0, 0, 0, 1]).flat()]);
const SEES_PLUS_X = half(1), SEES_MINUS_X = half(-1);

afterEach(() => { setOffCameraPoseOverride(null); setOffCameraProjectilesOverride(null); });

describe('the shared frustum test', () => {
  it('a capsule is outside only when both ends are further than its radius behind the same plane', () => {
    const c = (sx: number, ex: number, r: number): boolean => capsuleOutsideFrustum(SEES_PLUS_X, new Float64Array([sx, 0, 0, ex, 0, 0, r]));
    expect(c(-5, -5, 1)).toBe(true);
    expect(c(-5, -5, 6)).toBe(false);
    expect(c(-5, 3, 1)).toBe(false);
    expect(c(3, -5, 1)).toBe(false);
    expect(capsuleOutsideFrustum(new Float64Array(24), new Float64Array([-5, 0, 0, -5, 0, 0, 1]))).toBe(false); // no camera yet
  });
});

// ------------------------------------------------------------------------------------------------------------------ limb posing

/** A layer that records poses and hides; `lit` handles answer no bounds. */
class Layer {
  next = 1; poses: Array<{ h: number; x: number }> = []; hides: number[] = []; readonly filed = new Set<number>(); readonly lit = new Set<number>();
  create(): number { return this.next++; }
  setPose(h: number, entry: ArrayLike<number>): boolean { this.poses.push({ h, x: entry[12] }); this.filed.add(h); return true; }
  hide(h: number): boolean { this.hides.push(h); this.filed.delete(h); return true; }
  offCameraBounds(h: number, out: Float64Array): boolean { if (this.lit.has(h)) return false; out[0] = 3; out[1] = 3; return true; }
  isFiled(h: number): boolean { return this.filed.has(h); }
  attach(): boolean { return true; } detach(): boolean { return true; } remove(): boolean { return true; }
  setScale(): boolean { return true; } setPhysicsState(): boolean { return true; }
  setTranslucency(): boolean { return true; } setLuminosity(): boolean { return true; } setDiffuse(): boolean { return true; }
}

function body(x: number, cellId = 0): FeedObject {
  const record = Object.assign(new ObjectRecord(), { geometry: true, drawn: true, cellId });
  record.pos[0] = x;
  return { guid: 0x80000001, setupId: 0x02000001, itemType: 0x10, objectDescFlags: 0, record, physicsState: 0 } as unknown as FeedObject;
}

function feedRig(obj: FeedObject, map = new Float64Array(16), valid = false) {
  setOffCameraPoseOverride(true);
  const view = { frustum: SEES_PLUS_X as ArrayLike<number> };
  const layer = new Layer();
  const feed = new Acgl2ObjectFeed({
    objects: () => new Map([[obj.guid, obj]]), frames: () => null,
    offCamera: offCameraPoseSource(() => view.frustum, { valid, map }),
  });
  feed.attach(layer as unknown as Acgl2ObjectTarget);
  let frame = 0;
  const run = (n = 1): void => { for (let i = 0; i < n; i++) feed.update(++frame, objectKnobsFromSearch('')); };
  return { view, layer, feed, run, x: (v: number) => { obj.record!.pos[0] = v; } };
}

describe('off-camera limb posing', () => {
  it('poses on the first frame, then hides once and stops posing while off camera', () => {
    const r = feedRig(body(-50));
    r.run(1);
    expect(r.layer.poses.length).toBe(1);
    r.run(5);
    expect(r.layer.poses.length).toBe(1);
    expect(r.layer.hides.length).toBe(1);
    expect(r.feed.handleOf(0x80000001)).toBeGreaterThan(0);
  });

  it('a camera turn that reveals it poses it that same frame at its current place', () => {
    const r = feedRig(body(-50));
    r.run(2);
    r.x(-60); r.run(1); // it moved while unseen
    r.view.frustum = SEES_MINUS_X; r.run(1);
    expect(r.layer.poses.length).toBe(2);
    expect(r.layer.poses[1].x).toBe(-60);
    expect(r.layer.isFiled(1)).toBe(true);
  });

  it('a body that walks off screen is hidden, not left drawn at its last place', () => {
    const r = feedRig(body(50));
    r.run(2);
    r.x(-50); r.run(1);
    expect(r.layer.isFiled(1)).toBe(false);
  });

  it('a body whose shadow alone is on screen is posed', () => {
    const l = Math.hypot(1, 0.3), map = new Float64Array(16);
    map[2] = 1 / l; map[6] = -0.3 / l; // toward the sun: (-1, 0.3, 0), so the shadow runs toward +x
    const shadowed = feedRig(body(-10), map, true);
    shadowed.run(3);
    expect(shadowed.layer.poses.length).toBe(3);
    const none = feedRig(body(-10), map, false);
    none.run(3);
    expect(none.layer.poses.length).toBe(1);
  });

  it('never skips a lit body, an indoor one, or one whose state or scale changed this frame', () => {
    const lit = feedRig(body(-50)); lit.layer.lit.add(1); lit.run(3);
    expect(lit.layer.poses.length).toBe(3);
    const inside = feedRig(body(-50, 0xa9b40105 | 0)); inside.run(3);
    expect(inside.layer.poses.length).toBe(3);
    const obj = body(-50), changing = feedRig(obj);
    changing.run(2);
    (obj as { physicsState: number }).physicsState = PhysicsState.Ethereal; changing.run(1);
    expect(changing.layer.poses.length).toBe(2);
    changing.run(1);
    expect(changing.layer.poses.length).toBe(2);
    obj.record!.objScale = 2; changing.run(1);
    expect(changing.layer.poses.length).toBe(3);
  });

  it('switched off it poses every frame', () => {
    const r = feedRig(body(-50));
    setOffCameraPoseOverride(false);
    r.run(4);
    expect(r.layer.poses.length).toBe(4);
    expect(r.layer.hides.length).toBe(0);
  });

  it('the layer gives no bounds for a body with lights or glow, its own or a held item\'s', () => {
    const plain = { lightDefs: null, glow: null, held: [] as unknown[], scale: 2, h: 1 };
    const run = (o: unknown): number[] | null => {
      const out = new Float64Array(2);
      const self = { lookup: () => o, dyn: { objectBounds: (_h: number, b: Float64Array) => { b[0] = 3; b[1] = 4; return true; } } };
      return ServerObjects.prototype.offCameraBounds.call(self as never, 1, out) ? Array.from(out) : null;
    };
    expect(run(plain)).toEqual([6, 8]);
    expect(run({ ...plain, lightDefs: [1] })).toBeNull();
    expect(run({ ...plain, glow: new Float64Array(8) })).toBeNull();
    expect(run({ ...plain, held: [{ lightDefs: [1], glow: null }] })).toBeNull();
    expect(run({ ...plain, held: [{ lightDefs: null, glow: new Float64Array(8) }] })).toBeNull();
  });

  it('keeps the shadow pass\'s constants', () => {
    expect([OFF_CAMERA_SHADOW_SLACK_M, OFF_CAMERA_MIN_SUN_Y]).toEqual([SHADOW_COVER_SLACK_M, SHADOW_COVER_MIN_SUN_Y]);
  });
});

// ------------------------------------------------------------------------------------------------------------------ projectiles

const DT = 1 / 60;

function missileRig(xs: number[]) {
  setOffCameraProjectilesOverride(true);
  const som = new ServerObjectManager({} as never, {} as never);
  const view: MissileView & { frustum: ArrayLike<number> } = { pos: [0, 0, 0], frustum: SEES_PLUS_X };
  const throttle = new ProjectileThrottle(() => view);
  som.projectileThrottle = throttle;
  const objects = (som as unknown as { objects: Map<number, unknown> }).objects;
  const guids = xs.map((x, i) => {
    const guid = 0x80000100 + i;
    objects.set(guid, { guid, physicsState: PhysicsState.Missile, record: Object.assign(new ObjectRecord(), { geometry: true, drawn: true }), worldX: x, worldY: 0, worldZ: 0, cellId: 1 });
    som.applyVectorUpdate(guid, 0, 10, 0); // AC +y: along three.js +z, so it stays on its side of the plane
    return guid;
  });
  const step = (dt = DT): void => (som as unknown as { updateProjectiles(dt: number): void }).updateProjectiles(dt);
  const run = (n: number): void => { for (let i = 0; i < n; i++) step(); };
  const body = (i = 0) => som.getMissileBody(guids[i]) as OwedBody;
  const z = (i = 0): number => (objects.get(guids[i]) as { worldZ: number }).worldZ;
  return { som, view, guids, step, run, body, z };
}

describe('off-camera projectile throttle', () => {
  it('a: off camera it steps about 10 times a second and loses no time; on camera every frame', () => {
    const r = missileRig([-200]);
    let steps = 0, last = 0, maxOwed = 0;
    for (let i = 0; i < 120; i++) { r.step(); if (r.z() !== last) { steps++; last = r.z(); } maxOwed = Math.max(maxOwed, r.body().owed ?? 0); }
    expect(steps).toBeGreaterThanOrEqual(18);
    expect(steps).toBeLessThanOrEqual(23);
    expect(maxOwed).toBeLessThanOrEqual(OFF_CAMERA_STEP_S * 1.5);
    expect(r.z() + 10 * (r.body().owed ?? 0)).toBeCloseTo(20, 6);
    const on = missileRig([200]);
    on.run(1);
    expect(on.z()).toBeCloseTo(10 * DT, 8);
  });

  it('a: the sphere reaches past the plane by its radius and travel, and no view means on camera', () => {
    const near = missileRig([-1.5]);
    for (let i = 1; i <= 12; i++) { near.step(); expect(near.z()).toBeCloseTo(10 * i * DT, 8); }
    const blind = missileRig([-200]);
    blind.som.projectileThrottle = new ProjectileThrottle(() => null);
    blind.run(1);
    expect(blind.z()).toBeCloseTo(10 * DT, 8);
  });

  it('b: coming into view it is advanced by all it is owed before the draw', () => {
    const r = missileRig([-200]);
    r.run(33);
    expect(r.body().owed).toBeGreaterThan(0);
    r.view.frustum = SEES_MINUS_X;
    r.som.catchUpProjectiles();
    expect(r.z()).toBeCloseTo(10 * 33 * DT, 6);
    expect(r.body().owed).toBe(0);
  });

  it('b: and stays held while still off camera', () => {
    const r = missileRig([-200]);
    r.run(33);
    const before = r.z();
    r.som.catchUpProjectiles();
    expect(r.z()).toBe(before);
  });

  it('c: a server position drops the owed time', () => {
    const r = missileRig([-200]);
    r.run(33);
    expect(r.body().owed).toBeGreaterThan(0);
    (r.som as unknown as { applyPositionUpdate(...a: unknown[]): void }).applyPositionUpdate(r.guids[0], 0x00000001, 5, 7, 0, 1, 0, 0, 0, { contact: false });
    expect(r.body().owed).toBe(0);
    expect(r.body().pos).toEqual({ x: 5, y: 7, z: 0 });
  });

  it('c: a server velocity or state is applied after the owed time is flown under the old one', () => {
    for (const change of ['vector', 'state'] as const) {
      const r = missileRig([-200]);
      r.run(33);
      expect(r.body().owed).toBeGreaterThan(0);
      if (change === 'vector') r.som.applyVectorUpdate(r.guids[0], 0, 0, 0);
      else r.som.setPhysicsState(r.guids[0], PhysicsState.Missile);
      expect(r.body().owed).toBe(0);
      expect(r.z()).toBeCloseTo(10 * 33 * DT, 6);
    }
  });

  it('d: a contact and its default script happen at most one interval late', () => {
    const hitFrame = (throttled: boolean): number => {
      const r = missileRig([-200]);
      if (!throttled) r.som.projectileThrottle = null;
      let scripts = 0;
      r.body().radius = 0.1;
      r.body().state = PhysicsState.Missile | PhysicsState.ScriptedCollision | PhysicsState.ReportCollisions;
      r.som.missileEnvironmentSweep = (from, to) => (to.y >= 3 && from.y < 3 ? { t: (3 - from.y) / (to.y - from.y), normal: { x: 0, y: -1, z: 0 }, objectGuid: 0x50000001 } : null);
      r.som.onMissileDefaultScript = () => { scripts++; };
      for (let i = 1; i <= 60; i++) { r.step(); if (scripts > 0) return i; }
      return -1;
    };
    const every = hitFrame(false), held = hitFrame(true);
    expect(every).toBeGreaterThan(0);
    expect(held).toBeGreaterThanOrEqual(every);
    expect((held - every) * DT).toBeLessThanOrEqual(OFF_CAMERA_STEP_S * 1.5);
  });

  it('e: owed time plus a long frame is never discarded as over HUGE_QUANTUM', () => {
    const r = missileRig([-200]);
    r.run(33);
    const before = r.z(), owed = r.body().owed!;
    expect(owed).toBeGreaterThan(0.02);
    r.step(1.99);
    expect(r.z() - before).toBeGreaterThanOrEqual(10 * 1.99 - 1e-6);
  });

  it('f: off-camera steps are spread over frames', () => {
    const r = missileRig(Array.from({ length: 60 }, () => -200));
    r.run(12);
    let worst = 0;
    for (let f = 0; f < 30; f++) {
      const before = r.guids.map((_, i) => r.z(i));
      r.step();
      worst = Math.max(worst, r.guids.filter((_, i) => r.z(i) !== before[i]).length);
    }
    expect(worst).toBeLessThanOrEqual(20);
  });

  it('switched off it steps every frame, and pays what was owed once', () => {
    const r = missileRig([-200]);
    r.run(33);
    setOffCameraProjectilesOverride(false);
    r.run(2);
    expect(r.z()).toBeCloseTo(10 * 35 * DT, 6);
    expect(r.body().owed).toBe(0);
  });
});

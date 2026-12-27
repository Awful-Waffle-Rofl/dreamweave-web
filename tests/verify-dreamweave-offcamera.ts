/**
 * DreamWeave perf (off camera): limb posing (`?offcamerapose=`).
 */
import { afterEach, describe, expect, it } from 'vitest';
import { PhysicsState } from '@ac/shared';
import { ObjectRecord } from '@ac/world-geom/records/objectRecord.js';
import { Acgl2ObjectFeed, type Acgl2ObjectTarget, type FeedObject } from '../packages/renderer/src/dreamweave/acgl2/objectFeed.ts';
import { objectKnobsFromSearch } from '../packages/renderer/src/dreamweave/acgl2/switch.ts';
import {
  OFF_CAMERA_MIN_SUN_Y, OFF_CAMERA_SHADOW_SLACK_M, offCameraPoseSource, setOffCameraPoseOverride,
} from '../packages/renderer/src/dreamweave/perf/offCameraPose.ts';
import { capsuleOutsideFrustum } from '../packages/renderer/src/dreamweave/perf/offCamera.ts';
import { SHADOW_COVER_MIN_SUN_Y, SHADOW_COVER_SLACK_M } from '../packages/acgl2/src/draw/ShadowCoverage.ts';
import { ServerObjects } from '../packages/acgl2/src/world/ServerObjects.ts';

/** A frustum that is the half space nx*x + ny*y + nz*z + d >= 0 (the other five planes pass everything). */
const half = (nx: number, d = 0): Float64Array => new Float64Array([nx, 0, 0, d, ...Array.from({ length: 5 }, () => [0, 0, 0, 1]).flat()]);
const SEES_PLUS_X = half(1), SEES_MINUS_X = half(-1);

afterEach(() => { setOffCameraPoseOverride(null); });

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

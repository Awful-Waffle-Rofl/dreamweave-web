/**
 * The player ring (Enhanced High, `playerRing`): the switch, what the host writes into the marker record for a set of player / ground / camera inputs (hidden in first person,
 * absent with no player, faded in the air, tilted on a slope, indoors from the floor query), and that the key off writes nothing at all.
 *
 * The expected numbers are worked by hand in the comments (a new feature: no old code to take goldens from).
 */
import { describe, expect, it } from 'vitest';
import { NO_EFFECTS } from '../packages/renderer/src/dreamweave/gfx/contract.ts';
import { presetEffects } from '../packages/renderer/src/dreamweave/gfx/GfxSettings.ts';
import { GFX_FEATURES } from '../packages/renderer/src/dreamweave/gfx/install.ts';
import {
  PlayerRingHost, playerRingOn, installPlayerRing, GROUND_LIFT, RING_RADIUS_M, POOL_RADIUS_M, RING_TINT, POOL_TINT, SLOPE_STEP, QUERY_EPS, type PlayerRingEnv,
} from '../packages/renderer/src/dreamweave/acgl2/playerRingHost.ts';
import { BLEND_ADDITIVE, MarkerRecord } from '../packages/world-geom/src/records/markers.ts';
import { contactHeightFade } from '../packages/world-geom/src/records/contactShadow.ts';
import { ObjectRecord } from '../packages/world-geom/src/records/objectRecord.ts';
import { MarkerAdopter, type MarkerItemShape, type MarkerTarget } from '../packages/renderer/src/dreamweave/acgl2/markerAdopter.ts';
import { createGfxWorldEnv } from '../packages/renderer/src/dreamweave/gfx/env.ts';
import { cameraRecordOf } from './_harness/cameraRecordOf.ts';

interface Rig {
  host: PlayerRingHost;
  rec: MarkerRecord;
  self: ObjectRecord;
  state: { player: boolean; ground: ((x: number, z: number, fromY: number, indoor: boolean) => number | null) | null; cam: [number, number, number] | null };
  calls: Array<[number, number, number, boolean]>;
  env: PlayerRingEnv;
}

function rig(): Rig {
  const rec = new MarkerRecord();
  const self = new ObjectRecord();
  self.drawn = true; self.hidden = false; self.cellId = 0;
  self.pos[0] = 10; self.pos[1] = 5; self.pos[2] = 20;
  const calls: Rig['calls'] = [];
  const state: Rig['state'] = { player: true, ground: (_x, _z, _y, _in) => 5, cam: [10, 7, 25] };
  const subject = { record: self, setupId: 7 };
  const env: PlayerRingEnv = {
    markerRecord: () => rec,
    selfShadowSubject: () => (state.player ? subject : null),
    cameraRecord: () => (state.cam ? cameraRecordOf({ position: state.cam }) : null),
    groundHeight: (x, z, y, indoor) => { calls.push([x, z, y, indoor]); return state.ground ? state.ground(x, z, y, indoor) : null; },
  };
  return { host: new PlayerRingHost(), rec, self, state, calls, env };
}

const frameOf = (r: Rig): void => { r.rec.begin(); r.host.write(true, r.env); };

describe('the switch', () => {
  it('only High has it; Classic, Low and Medium do not', () => {
    expect(playerRingOn(NO_EFFECTS)).toBe(false);
    expect(playerRingOn(presetEffects('low'))).toBe(false);
    expect(playerRingOn(presetEffects('medium'))).toBe(false);
    expect(playerRingOn(presetEffects('high'))).toBe(true);
  });
  it('the installer is in the feature list', () => { expect(GFX_FEATURES).toContain(installPlayerRing); });
});

describe('key off writes nothing', () => {
  it('no item and no mesh defined, with a player on flat ground in view', () => {
    const r = rig();
    r.rec.begin();
    r.host.write(false, r.env);
    expect(r.rec.itemCount).toBe(0);
    expect(r.rec.meshDefs.length).toBe(0);
    expect(r.calls.length).toBe(0); // not even a ground query
    expect(r.host.written).toBe(0);
  });
});

describe('what a standing player gets', () => {
  it('a pool then a ring at the feet, GROUND_LIFT above flat ground, additive, scaled and tinted, one mesh each', () => {
    const r = rig();
    frameOf(r);
    expect(r.rec.itemCount).toBe(2);
    expect(r.rec.meshDefs.length).toBe(2);
    const [pool, ring] = [r.rec.items[0], r.rec.items[1]];
    expect(ring.mesh).not.toBe(pool.mesh);
    for (const it of [pool, ring]) {
      expect([it.x, it.y, it.z]).toEqual([10, 5 + GROUND_LIFT, 20]);
      expect(it.blend).toBe(BLEND_ADDITIVE);
    }
    expect([ring.sx, ring.sy, ring.sz]).toEqual([RING_RADIUS_M, RING_RADIUS_M, RING_RADIUS_M]);
    expect([pool.sx, pool.sy, pool.sz]).toEqual([POOL_RADIUS_M, POOL_RADIUS_M, POOL_RADIUS_M]);
    expect([ring.r, ring.g, ring.b]).toEqual([...RING_TINT]); // fade 1 at the ground
    expect([pool.r, pool.g, pool.b]).toEqual([...POOL_TINT]);
    expect(ring.r).toBeGreaterThan(pool.r * 1.5); // a bright ring, a faint pool
    expect(pool.r).toBeGreaterThan(pool.b * 2); // warm
    // The meshes the items name exist in the record, with vertex colours.
    const defs = new Map(r.rec.meshDefs.map((d) => [d.id, d]));
    expect(defs.get(ring.mesh)!.colors).not.toBeNull();
    expect(defs.get(pool.mesh)!.colors).not.toBeNull();
  });
  it('is drawn every frame (not combat-only) and defines the meshes once', () => {
    const r = rig();
    for (let i = 0; i < 5; i++) frameOf(r);
    expect(r.rec.itemCount).toBe(2);
    expect(r.rec.meshDefs.length).toBe(2);
    expect(r.rec.meshDefs.every((d) => d.version === 1)).toBe(true); // defined once, tilted once (the first frame)
  });
});

describe('hidden', () => {
  it('with no local player', () => { const r = rig(); r.state.player = false; frameOf(r); expect(r.rec.itemCount).toBe(0); });
  it('with the player hidden or not drawn', () => {
    const r = rig(); r.self.hidden = true; frameOf(r); expect(r.rec.itemCount).toBe(0);
    const q = rig(); q.self.drawn = false; frameOf(q); expect(q.rec.itemCount).toBe(0);
  });
  it('in first person: the camera at the head (feet + 1.5) or within 1.5 m of it; shown at 1.6 m', () => {
    const r = rig();
    r.state.cam = [10, 6.5, 20]; frameOf(r); expect(r.rec.itemCount).toBe(0); // exactly at the head
    r.state.cam = [10, 6.5, 21.4]; frameOf(r); expect(r.rec.itemCount).toBe(0); // 1.4 m behind the head
    r.state.cam = [10, 6.5, 21.6]; frameOf(r); expect(r.rec.itemCount).toBe(2); // 1.6 m
  });
  it('with no camera record the ring still shows (no first-person evidence)', () => { const r = rig(); r.state.cam = null; frameOf(r); expect(r.rec.itemCount).toBe(2); });
  it('with no marker record in the env', () => { const r = rig(); const env = { ...r.env, markerRecord: () => null }; r.rec.begin(); r.host.write(true, env); expect(r.rec.itemCount).toBe(0); });
});

describe('the ground', () => {
  it('null terrain under the player outdoors: nothing, and it asks again the next frame', () => {
    const r = rig(); r.state.ground = null; frameOf(r);
    expect(r.rec.itemCount).toBe(0);
    const before = r.calls.length;
    frameOf(r);
    expect(r.calls.length).toBeGreaterThan(before);
  });
  it('the ring sits on the terrain height, not the feet, when they differ by a small step', () => {
    const r = rig(); r.state.ground = () => 4.9; frameOf(r);
    expect(r.rec.items[1].y).toBeCloseTo(4.9 + GROUND_LIFT, 12);
  });
  it('lookups are reused while the player stays within QUERY_EPS, redone beyond it', () => {
    const r = rig(); frameOf(r);
    expect(r.host.lookups).toBe(1);
    r.self.pos[0] += QUERY_EPS / 2; frameOf(r);
    expect(r.host.lookups).toBe(0); expect(r.host.reused).toBe(1);
    r.self.pos[0] += QUERY_EPS; frameOf(r);
    expect(r.host.lookups).toBe(1);
  });
  it('indoors it uses groundHeight(.., true) from feet + 0.6, and falls back to the feet when no floor is found', () => {
    const r = rig(); r.self.cellId = 0x01d90102; r.state.ground = (_x, _z, _y, indoor) => (indoor ? 4.8 : null);
    frameOf(r);
    expect(r.calls).toEqual([[10, 20, 5.6, true]]); // one query, indoor, no slope reads
    expect(r.rec.items[1].y).toBeCloseTo(4.8 + GROUND_LIFT, 12);
    const q = rig(); q.self.cellId = 0x01d90102; q.state.ground = () => null; frameOf(q);
    expect(q.rec.items[1].y).toBeCloseTo(5 + GROUND_LIFT, 12);
    const c = rig(); c.self.cellId = 0x01d90102; c.state.ground = () => 9; frameOf(c); // a "floor" over the head is a ceiling's far side
    expect(c.rec.items[1].y).toBeCloseTo(5 + GROUND_LIFT, 12);
  });
});

describe('a reused lookup on a hill (review F2)', () => {
  const hill = (x: number, z: number): number => 5 + 0.7 * (x - 10) + 0.25 * (z - 20);
  it('moved 0.1 m uphill within QUERY_EPS: the lookup is reused and the ring still sits on the terrain under the player, not the old point', () => {
    const r = rig(); r.state.ground = hill; frameOf(r);
    expect(r.host.lookups).toBe(1);
    r.self.pos[0] += 0.1; r.self.pos[1] = hill(r.self.pos[0], r.self.pos[2]); frameOf(r);
    expect(r.host.lookups).toBe(0); expect(r.host.reused).toBe(1);
    expect(r.rec.items[1].y).toBeCloseTo(hill(10.1, 20) + GROUND_LIFT, 6); // 5.07 + 0.04; the old ground would give 5.04
    expect(r.rec.items[0].y).toBeCloseTo(hill(10.1, 20) + GROUND_LIFT, 6);
  });
  it('the height fade is measured from the terrain under the player: standing on it is full strength after a reused lookup', () => {
    const r = rig(); r.state.ground = hill; frameOf(r);
    r.self.pos[0] += 0.14; r.self.pos[1] = hill(r.self.pos[0], r.self.pos[2]); frameOf(r);
    expect(r.host.reused).toBe(1);
    expect(r.rec.items[1].r).toBeCloseTo(RING_TINT[0], 12);
  });
});

describe('airborne', () => {
  it('fades with height above the ground, the same fade the contact shadow uses; gone at 2.5 m', () => {
    const r = rig();
    r.self.pos[1] = 5 + 1.425; frameOf(r); // the middle of the fade: 0.5
    expect(contactHeightFade(1.425)).toBeCloseTo(0.5, 12);
    expect(r.rec.items[1].r).toBeCloseTo(RING_TINT[0] * 0.5, 12);
    expect(r.rec.items[0].g).toBeCloseTo(POOL_TINT[1] * 0.5, 12);
    expect(r.rec.items[1].y).toBeCloseTo(5 + GROUND_LIFT, 12); // it stays on the ground
    r.self.pos[1] = 5 + 2.5; frameOf(r);
    expect(r.rec.itemCount).toBe(0);
    r.self.pos[1] = 5; frameOf(r);
    expect(r.rec.itemCount).toBe(2);
  });
});

describe('slope', () => {
  // Terrain h = 5 + 0.5 x' + 0.25 z' about the player: gx 0.5, gz 0.25.
  const hill = (x: number, z: number): number => 5 + 0.5 * (x - 10) + 0.25 * (z - 20);
  it('reads two more heights SLOPE_STEP away and lays both meshes in the plane y = gx x + gz z', () => {
    const r = rig(); r.state.ground = hill; frameOf(r);
    expect(r.calls.map((c) => [c[0], c[1]])).toEqual([[10, 20], [10 + SLOPE_STEP, 20], [10, 20 + SLOPE_STEP]]);
    for (const it of r.rec.items.slice(0, 2)) {
      const d = r.rec.meshDefs.find((m) => m.id === it.mesh)!;
      const p = d.positions;
      let checked = 0;
      for (let i = 0; i < p.length; i += 3) {
        expect(p[i + 1]).toBeCloseTo(0.5 * p[i] + 0.25 * p[i + 2], 5);
        checked++;
      }
      expect(checked).toBeGreaterThan(40);
      expect(d.version).toBe(1); // touched once for the tilt
    }
    expect(r.host.slope()).toEqual([0.5, 0.25]); // what the page's debug info reports
  });
  it('flat ground restores flat vertices, and an unchanged slope does not re-upload', () => {
    const r = rig(); r.state.ground = hill; frameOf(r);
    frameOf(r); expect(r.host.touches).toBe(0);
    r.state.ground = () => 5; r.self.pos[0] += 1; frameOf(r);
    expect(r.host.touches).toBe(2);
    for (const d of r.rec.meshDefs) for (let i = 1; i < d.positions.length; i += 3) expect(d.positions[i]).toBe(0);
  });
  it('a neighbour block not loaded: flat this frame, asked again next frame', () => {
    const r = rig();
    r.state.ground = (x) => (x > 10.2 ? null : 5);
    frameOf(r);
    expect(r.rec.itemCount).toBe(2);
    const n = r.calls.length;
    frameOf(r);
    expect(r.calls.length).toBeGreaterThan(n);
  });
});

describe('the real env hands the host the host marker record', () => {
  const base = { skybox: {}, setupModels: { loadSetupModel: () => null }, serverObjects: () => null, equipment: () => null } as never;
  it('createGfxWorldEnv({ markerRecord }).markerRecord() is that record; without one the field is absent (a lost pass-through would read as "no marker host")', () => {
    const rec = new MarkerRecord();
    expect(createGfxWorldEnv({ ...(base as object), markerRecord: () => rec } as never).markerRecord?.()).toBe(rec);
    expect(createGfxWorldEnv(base).markerRecord).toBeUndefined();
  });
});

// The real caller path: the installed hook, the effect switch, the record cleared by its owner each frame, and the real adopter copying into a target (review F1, F3).
describe('the installed hook through the real MarkerAdopter', () => {
  interface Hook { id: string; before: (ctx: unknown) => void; after?: () => void }
  function fakeTarget(): MarkerTarget & { meshes: Set<number>; removed: number; defines: number; queued: number } {
    const t = {
      active: false, meshes: new Set<number>(), removed: 0, defines: 0, queued: 0,
      defineMesh(id: number): boolean { t.meshes.add(id); t.defines++; return true; },
      removeMesh(id: number): boolean { t.removed++; return t.meshes.delete(id); },
      defineTexture(): boolean { return true; }, removeTexture(): boolean { return true; },
      begin(): void { t.queued = 0; },
      next(): MarkerItemShape { t.queued++; return {} as MarkerItemShape; },
    };
    return t as never;
  }
  function setup() {
    const r = rig();
    const hooks: Hook[] = [];
    let info: (() => unknown) | null = null;
    installPlayerRing({ pipeline: { addFrameHook: (h: Hook) => { hooks.push(h); return () => {}; } }, debugInfo: (_n: string, f: () => unknown) => { info = f; } } as never);
    expect(hooks).toHaveLength(1); expect(hooks[0].id).toBe('playerRing');
    const adopter = new MarkerAdopter(r.rec);
    const target = fakeTarget();
    const run = (on: boolean): number => {
      r.rec.begin(); // the frame loop's own clear
      hooks[0].before({ effects: { ...NO_EFFECTS, playerRing: on }, env: r.env });
      hooks[0].after?.();
      return adopter.frame(target);
    };
    return { r, run, target, adopter, info: () => info!() as { on: boolean; written: number } };
  }
  it('on, off, on: the target gets 2, 0, 2 items, no ground query on the off frame, and a repeated on frame is 2 again (not 4)', () => {
    const { r, run, target, info } = setup();
    expect(run(true)).toBe(2); expect(target.queued).toBe(2);
    expect(info().on).toBe(true); expect(info().written).toBe(2);
    expect(run(true)).toBe(2); expect(run(true)).toBe(2);
    const q = r.calls.length;
    expect(run(false)).toBe(0); expect(target.queued).toBe(0);
    expect(r.calls.length).toBe(q); // no ground query with the key off
    expect(info().on).toBe(false); expect(info().written).toBe(0);
    expect(run(false)).toBe(0);
    expect(run(true)).toBe(2);
  });
  it('the effect the hook reads is playerRing: another key on does nothing', () => {
    const { r, adopter, target } = setup();
    const hooks: Hook[] = [];
    installPlayerRing({ pipeline: { addFrameHook: (h: Hook) => { hooks.push(h); return () => {}; } }, debugInfo: () => {} } as never);
    r.rec.begin();
    hooks[0].before({ effects: { ...NO_EFFECTS, shadows: true, hemi: true }, env: r.env });
    expect(adopter.frame(target)).toBe(0);
  });
  it('the meshes are defined once, again only after a slope change, and removed from the target when the key goes off', () => {
    const { r, run, target } = setup();
    run(true); run(true); run(true);
    expect(target.meshes.size).toBe(2);
    expect(target.defines).toBe(2); // each mesh copied once (the first tilt happened before the first copy)
    r.state.ground = (x, z) => 5 + 0.5 * (x - 10) + 0.25 * (z - 20); r.self.pos[0] += 1; run(true);
    expect(target.defines).toBe(4); // a slope change re-copies both
    run(false);
    expect(r.rec.meshDefs.length).toBe(0);
    expect(target.meshes.size).toBe(0);
    expect(target.removed).toBe(2);
    run(false); expect(target.removed).toBe(2); // once
    r.state.ground = () => 5; run(true);
    expect(target.meshes.size).toBe(2); // and they come back
  });
});

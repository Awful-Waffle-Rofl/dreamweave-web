/**
 * C13c: the script anchors of a DAT static and of the local player are RECORDS, and nothing else (the transform-only three nodes they were are gone). What the script player does
 * on them is pinned against GOLDENS captured from the PRE-change tree (origin/acgl2-c1b-3f-5 head 1ed8ce55: the same scenarios run on three nodes, the node's world matrix read
 * through `updateWorldMatrix`/`decompose`, the cell flags through `setCellLighting` and `LAND_CELL_KEY`): the emitters' frames and cell flags, the sound's place, the Scale and SetOmega
 * writes, the NoDraw hide, a cell group's visibility. The values are the ones the old code printed, not ones this tree computes.
 *
 * Consumers pinned (not just the records): the frame the particle system RECEIVES (spawn point, followed frame, cell flags), the position the sound plays at, the visibility the
 * driver hands the script player's emitters. This file imports no three.
 */
import { describe, expect, it, vi } from 'vitest';
import { PhysicsScriptPlayer } from '@ac/renderer/effects/PhysicsScriptPlayer.js';
import { StaticAnchorRecords, type AnchorGroup } from '@ac/renderer/world/StaticAnchorRecords.js';
import { StaticScriptDriver } from '@ac/renderer/world/StaticScriptDriver.js';
import { ObjectRecordStore } from '@ac/world-geom/records/objectRecord.js';
import { AnimationHookType } from '@ac/dat-parser';
import type { PhysicsScript, ParticleEmitterInfo } from '@ac/dat-parser';

const EMITTER: Partial<ParticleEmitterInfo> = {
  id: 0x32000020, emitterType: 1, particleType: 9, gfxObjId: 0, hwGfxObjId: 0x0100162D,
  birthrate: 0.1, maxParticles: 8, initialParticles: 4, totalParticles: 0, totalSeconds: 0, lifespan: 1, lifespanRand: 0,
};
const r6 = (v: number): number => Math.round(v * 1e6) / 1e6 + 0;
const near = (got: number[], want: number[], what: string): void => {
  expect(got, what).toHaveLength(want.length);
  got.forEach((v, i) => expect(Math.abs(v - want[i]), `${what}[${i}] ${v} vs ${want[i]}`).toBeLessThan(2e-6));
};

interface Spawn { start: number[]; pos: number[]; quat: number[]; offset: number[]; inCell: boolean; ownerCell: number; inLandCell: boolean; handle: { visible: boolean } }

/** A script player whose particle spawns record what the system RECEIVES: its spawn point, the frame it follows, the flags it reads; and the places sounds play at. */
function rig(setNoDraw?: (rec: never, on: boolean) => boolean) {
  const spawns: Spawn[] = [];
  const sounds: number[][] = [];
  const spawnParticleEffect = vi.fn((_info: unknown, start: { x: number; y: number; z: number }, _c: unknown, _s: unknown, opts: { frameSource?: any }) => {
    const fs = opts.frameSource!;
    const pos = { x: 0, y: 0, z: 0 }, quat = { x: 0, y: 0, z: 0, w: 1 };
    expect(fs.getFrame(pos, quat)).toBe(true);
    const handle = { visible: true };
    spawns.push({
      start: [start.x, start.y, start.z].map(r6), pos: [pos.x, pos.y, pos.z].map(r6), quat: [quat.x, quat.y, quat.z, quat.w].map(r6), offset: [fs.offset.x, fs.offset.y, fs.offset.z].map(r6),
      inCell: fs.inCell?.() === true, ownerCell: fs.ownerCell?.() ?? -1, inLandCell: fs.inLandCell?.() === true, handle,
    });
    return { stop() {}, isStopped: false, isDone: false, isDisposed: false, handle, rebindParent() {} } as never;
  });
  const player = new PhysicsScriptPlayer({
    spellEffects: { spawnParticleEffect, removeParticleSystem: vi.fn() } as never,
    soundPlayer: { playPositionalSound: vi.fn((_id: number, p: { x: number; y: number; z: number }) => { sounds.push([r6(p.x), r6(p.y), r6(p.z)]); return Promise.resolve(); }) } as never,
    loadEmitterInfo: () => EMITTER as never,
    getListenerPos: () => ({ x: 0, y: 0, z: 0 }),
    resolveEmitterSprite: () => ({ map: { isTexture: true }, additive: true, sizeScale: 1 }) as never,
    ...(setNoDraw ? { setNoDraw } : {}),
  } as never);
  return { player, spawns, sounds };
}

const identity = { origin: { x: 0, y: 0, z: 0 }, orientation: { w: 1, x: 0, y: 0, z: 0 } };
const createOn = (partIndex: number, x: number, y: number, z: number) => ({
  startTime: 0,
  hook: { hookType: AnimationHookType.CreateParticle, direction: 0, emitterInfoId: EMITTER.id, partIndex, emitterId: 0,
    offset: { origin: { x, y, z }, orientation: { w: 1, x: 0, y: 0, z: 0 } } },
});
const hookStep = (h: Record<string, unknown>) => ({ startTime: 0, hook: { direction: 0, ...h } });
const scriptOf = (steps: unknown[]) => ({ id: 0x33000001, steps }) as unknown as PhysicsScript;
const c = Math.SQRT1_2;
const setup = {
  parts: [0x01000001, 0x01000002], parentIndex: [] as number[],
  defaultScale: [{ x: 1, y: 1, z: 1 }, { x: 2, y: 3, z: 4 }],
  placementFrames: new Map([[0x65, { frames: [
    { origin: { x: 0.5, y: 0, z: 1 }, orientation: { w: c, x: 0, y: 0, z: c } },
    { origin: { x: 0, y: 2, z: 0 }, orientation: { w: 1, x: 0, y: 0, z: 0 } },
  ] }], [0, { frames: [identity, identity] }]]),
} as never;
const ABOUT_Y_HALF = [0, Math.sin(0.25), 0, Math.cos(0.25)]; // three-frame quaternion: 0.5 rad about up

describe('a static anchor record: what the script player does on it equals the old node anchor (goldens from the pre-change tree)', () => {
  it('S1: a turned, scaled pose: sound place, root emitter and both part emitters', () => {
    const { player, spawns, sounds } = rig();
    const records = new StaticAnchorRecords();
    const a = records.make({ name: 'static_script_t', setupId: 0x02000b50, scriptId: 0x33000001, setup, pose: [10, 20, 30, ...ABOUT_Y_HALF, 1.5] });
    player.playInternal(scriptOf([
      hookStep({ hookType: AnimationHookType.Sound, soundId: 0x0a000001 }),
      createOn(0xffffffff, 0, 0, 0.5), createOn(0, 1, 0, 0), createOn(1, 0, 0, 1),
    ]), a.rec);
    expect(sounds).toEqual([[10, 20, 30]]);
    expect(spawns).toHaveLength(3);
    const want = [
      { start: [10, 20.5, 30], pos: [10, 20, 30], quat: [0, 0.247404, 0, 0.968912], offset: [0, 0, 0.5] },
      { start: [11.137612, 21.5, 30.518013], pos: [10.658187, 21.5, 29.640431], quat: [0, -0.510184, 0, 0.860066], offset: [1, 0, 0] },
      { start: [11.438277, 21, 32.632748], pos: [11.438277, 20, 32.632748], quat: [0, 0.247404, 0, 0.968912], offset: [0, 0, 1] },
    ];
    want.forEach((w, i) => {
      near(spawns[i].start, w.start, `spawn ${i} start`);
      near(spawns[i].pos, w.pos, `spawn ${i} frame pos`);
      near(spawns[i].quat, w.quat, `spawn ${i} frame quat`);
      near(spawns[i].offset, w.offset, `spawn ${i} offset`);
      // a static anchor was never in a cell and never a land cell, whatever the record says (the node carried no LAND_CELL_KEY)
      expect([spawns[i].inCell, spawns[i].ownerCell, spawns[i].inLandCell], `spawn ${i} flags`).toEqual([false, 0, false]);
    });
    near(Array.from(a.rec.pos), [10, 20, 30], 'rec pos');
    near(Array.from(a.rec.quat), [0, 0.247404, 0, 0.968912], 'rec quat');
    expect(a.rec.objScale).toBe(1.5);
    near(Array.from(a.rec.partPos).slice(0, 6), [0.5, 1, 0, 0, 0, 2], 'rec part pos');
  });

  it('S2: a Scale hook and a SetOmega spin write the record; a NoDraw hook hides the anchor and the driver hides its emitters', () => {
    const records = new StaticAnchorRecords();
    const { player, spawns } = rig((rec, on) => records.setNoDraw(rec, on));
    const a = records.make({ name: 'static_script_t', setupId: 0x02000b50, scriptId: 0x33000001, setup, pose: [4, 5, 6, 0, 0, 0, 1, 1] });
    const visibility: boolean[] = [];
    const driver = new StaticScriptDriver({
      play: () => {
        player.playInternal(scriptOf([
          createOn(0xffffffff, 0, 0, 0),
          hookStep({ hookType: AnimationHookType.Scale, end: 2, time: 0 }),
          hookStep({ hookType: AnimationHookType.SetOmega, axis: { x: 0, y: 0, z: 2 } }),
        ]), a.rec);
      },
      stop: (x) => player.stopForAnchor(x.rec),
      setParticlesVisible: (x, v) => { visibility.push(v); player.setAnchorParticlesVisible(x.rec, v); },
    });
    driver.attach(a);
    driver.sync();
    player.update(0.25);
    near(Array.from(a.rec.quat), [0, 0.247404, 0, 0.968912], 'spun 2 rad/s for 0.25 s about AC z (three y)');
    expect(a.rec.objScale).toBe(2);
    near(Array.from(a.rec.pos), [4, 5, 6], 'pos');
    player.playInternal(scriptOf([hookStep({ hookType: AnimationHookType.NoDraw, noDraw: 1 })]), a.rec);
    driver.sync();
    expect(visibility).toEqual([false]);
    expect(spawns).toHaveLength(1);
    expect(spawns[0].handle.visible).toBe(false);
  });

  it('S3: an anchor under a hidden cell group starts hidden, follows the group\'s visibility, and the script starts once', () => {
    const records = new StaticAnchorRecords();
    const group: AnchorGroup = { visible: false, cellId: 0x33000001, anchors: [] };
    const a = records.make({ name: 'static_script_t', setupId: 0x02000b50, scriptId: 0x33000001, setup: null, pose: [0, 0, 0, 0, 0, 0, 1, 1] });
    a.group = group; group.anchors.push(a);
    const vis: boolean[] = [];
    const started: number[] = [];
    const driver = new StaticScriptDriver({ play: (id) => { started.push(id); }, stop: () => {}, setParticlesVisible: (_a, v) => { vis.push(v); } });
    driver.attach(group);
    driver.sync();
    group.visible = true;
    driver.sync();
    group.visible = false;
    driver.sync();
    expect(started).toEqual([0x33000001]);
    expect(vis).toEqual([false, true, false]);
  });
});

describe('the own player\'s script anchor is the self record (golden S4 from the pre-change tree)', () => {
  it('sound place, root emitter frame and the cell flags (inCell follows the record, never a land cell)', () => {
    const { player, spawns, sounds } = rig();
    const store = new ObjectRecordStore();
    const self = store.self;
    self.pos[0] = 7; self.pos[1] = 8; self.pos[2] = 9;
    self.quat[0] = 0; self.quat[1] = Math.sin(0.25); self.quat[2] = 0; self.quat[3] = Math.cos(0.25);
    self.inCell = true;
    player.playInternal(scriptOf([hookStep({ hookType: AnimationHookType.Sound, soundId: 0x0a000001 }), createOn(0xffffffff, 0, 0, 1)]), self);
    self.inCell = false;
    player.playInternal(scriptOf([createOn(0xffffffff, 0, 0, 1)]), self);
    expect(sounds).toEqual([[7, 8, 9]]);
    expect(spawns).toHaveLength(2);
    for (const s of spawns) {
      near(s.start, [7, 9, 9], 'start'); near(s.pos, [7, 8, 9], 'pos'); near(s.quat, [0, 0.247404, 0, 0.968912], 'quat'); near(s.offset, [0, 0, 1], 'offset');
      expect([s.ownerCell, s.inLandCell]).toEqual([0, false]);
    }
    expect(spawns.map((s) => s.inCell)).toEqual([true, false]);
  });
});

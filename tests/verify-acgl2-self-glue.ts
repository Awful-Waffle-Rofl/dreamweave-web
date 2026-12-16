/**
 * acgl2 host: the local player's host glue (A4.7b), the part of main.ts that decides what the player source and the selection blink read and do.
 * Lifted into dreamweave/acgl2/selfGlue.ts so these tests reach it: deleting the call that tells acgl2 about the blink, reading the latest ObjDesc instead of
 * the look the model wears, or filing a player of a dungeon with no env cell id outdoors each fails here.
 */
import { ObjectRecord } from '@ac/world-geom/records/objectRecord.js';
import { describe, expect, it } from 'vitest';
import { createSelectionApplier, createSelfSourceDeps, selfCell, type SelfHost } from '../packages/renderer/src/dreamweave/acgl2/selfGlue.ts';
import { SelfFeedSource, type SelfHeldVisual } from '../packages/renderer/src/dreamweave/acgl2/selfSource.ts';
import { Acgl2ObjectFeed, type Acgl2ObjectTarget, type FeedFrame, type FeedObject } from '../packages/renderer/src/dreamweave/acgl2/objectFeed.ts';
import type { Acgl2ObjectKnobs } from '../packages/renderer/src/dreamweave/acgl2/switch.ts';
import { LIGHT_HIGH, LIGHT_LOW } from '../packages/renderer/src/world/SelectionLighting.ts';

const KNOBS: Acgl2ObjectKnobs = { off: false, skipPlayer: false, skipCreature: false, skipItem: false, skipHeld: false, skipSelf: false, recolour: true };

interface App { basePalette: number; subPalettes: Array<{ paletteId: number; offset: number; length: number }>; textureChanges: Array<{ partIndex: number; oldTexture: number; newTexture: number }>; animPartChanges: Array<{ partIndex: number; partId: number }> }
const APP_A: App = { basePalette: 0, subPalettes: [], textureChanges: [], animPartChanges: [] };

/** A host whose variables the test moves. */
function host() {
  const st = {
    guid: 0x50000001 as number | null, built: true, setup: 0x02000001, latest: { ...APP_A, animPartChanges: [{ partIndex: 1, partId: 0x01000001 }] } as App, drawn: APP_A as App | null,
    placement: undefined as number | undefined, ps: 0, animated: null as { motionManager: { getPartTransforms(): FeedFrame[] } } | null,
    inDungeon: false, dungeonCell: 0, surfaceCell: 0, equipment: [] as Array<{ id: number; visualDesc?: SelfHeldVisual }>,
  };
  const h: SelfHost = {
    aceCharGuid: () => st.guid, playerBuilt: () => st.built, playerSetupId: () => st.setup, playerAppearanceDrawn: () => st.drawn, playerPlacement: () => st.placement,
    playerPhysicsState: () => st.ps, playerAnimated: () => st.animated, playerInDungeon: () => st.inDungeon, dungeonLandblockId: () => st.dungeonCell,
    currentSurfaceCellId: () => st.surfaceCell, equipment: () => st.equipment,
  };
  return { h, st };
}

describe('selfCell: the env cell of the player', () => {
  it('outdoors is 0 (a stale surface land cell included), a building or dungeon cell is itself as an int32, a dungeon with no env cell id is -1', () => {
    expect(selfCell(false, 0, 0)).toBe(0);
    expect(selfCell(false, 0xa9b40155, 0)).toBe(0); // a stale dungeon id does not matter outdoors
    expect(selfCell(false, 0, 0xa9b40155)).toBe(0xa9b40155 | 0);
    expect(selfCell(false, 0, 0xa9b40012)).toBe(0); // a land cell is outdoors
    expect(selfCell(true, 0x7d640105, 0)).toBe(0x7d640105 | 0);
    expect(selfCell(true, 0x0007ffff, 0)).toBe(-1); // landblock form
    expect(selfCell(true, 0, 0xa9b40155)).toBe(-1); // in a dungeon the surface cell is not the player's
    expect(selfCell(true, 0xa9b40012, 0)).toBe(-1);
  });
});

describe('the player source reads what the host holds', () => {
  it('guid, whether the model is built, setup, placement and physics state through the host getters; the cell follows playerInDungeon; the frames are the animation player\'s own array', () => {
    const { h, st } = host();
    const frames: FeedFrame[] = [{ origin: { x: 1, y: 2, z: 3 }, orientation: { x: 0, y: 0, z: 0, w: 1 } }];
    const rec = new ObjectRecord();
    const src = new SelfFeedSource(rec, createSelfSourceDeps(h));
    st.placement = 3; st.ps = 0x400c08; st.surfaceCell = 0xa9b40155; st.dungeonCell = 0x7d640105;
    let p = src.read()!;
    expect(p.guid).toBe(0x50000001);
    expect(p.obj.setupId).toBe(0x02000001);
    expect(p.obj.placement).toBe(3);
    expect(p.obj.physicsState).toBe(0x400c08);
    expect(p.frames).toBeNull(); // no animation player yet: rest pose
    expect(rec.cellId).toBe(0xa9b40155 | 0); // in a building, not in a dungeon (the player's record carries the cell)
    expect(rec.drawn).toBe(true);
    st.animated = { motionManager: { getPartTransforms: () => frames } };
    st.inDungeon = true;
    p = src.read()!;
    expect(p.frames).toBe(frames);
    expect(rec.cellId).toBe(0x7d640105 | 0);
    st.inDungeon = false; st.surfaceCell = 0;
    src.read(); expect(rec.cellId).toBe(0);
    st.guid = null;
    expect(src.read()).toBeNull();
    st.guid = 0x50000001; st.built = false; // no model yet (before the build, or after logout cleared the self record's parts): there is no player to file
    expect(src.read()).toBeNull();
    expect(rec.drawn).toBe(false);
    st.built = true;
    expect(src.read()).not.toBeNull();
  });

  it('a held item\'s desc is found in the equipment by guid', () => {
    const { h, st } = host();
    const visual: SelfHeldVisual = { setupId: 0x02000011, objScale: 1, basePalette: 0, subPalettes: [], textureChanges: [], animPartChanges: [] };
    st.equipment = [{ id: 7 }, { id: 0x80000011, visualDesc: visual }];
    const src = new SelfFeedSource(new ObjectRecord(), createSelfSourceDeps(h));
    const p = src.read()!;
    expect(p.heldItem(0x80000011)!.setupId).toBe(0x02000011);
    expect(p.heldItem(7)).toBeUndefined(); // equipped, but no desc
    expect(p.heldItem(9)).toBeUndefined();
  });

  it('the look is the one the MODEL wears: a new ObjDesc the host is still holding back does not rebuild acgl2\'s player until the model has it', () => {
    const { h, st } = host();
    const src = new SelfFeedSource(new ObjectRecord(), createSelfSourceDeps(h));
    let creates = 0, removes = 0;
    const layer: Acgl2ObjectTarget = {
      create: () => { creates++; return creates; }, setPose: () => true, attach: () => true, detach: () => true, hide: () => true, remove: () => { removes++; return true; },
      isFiled: () => true, setScale: () => true, setPhysicsState: () => true, setTranslucency: () => true, setLuminosity: () => true, setDiffuse: () => true,
    };
    const feed = new Acgl2ObjectFeed({ objects: () => new Map<number, FeedObject>(), frames: () => null, player: src.read }, () => {});
    feed.attach(layer);
    for (let i = 1; i <= 3; i++) feed.update(i, KNOBS);
    expect(creates).toBe(1);
    // the server's ObjDescEvent arrived (`latest`), the figure's files are not resident yet: three still shows APP_A, so does acgl2
    for (let i = 4; i <= 8; i++) feed.update(i, KNOBS);
    expect(creates).toBe(1);
    expect(removes).toBe(0);
    st.drawn = st.latest; // the hold released: the model wears it
    for (let i = 9; i <= 11; i++) feed.update(i, KNOBS);
    expect(creates).toBe(2);
    expect(removes).toBe(1);
    st.drawn = null; // no look yet (before the first build)
    feed.update(12, KNOBS);
    expect(removes).toBe(2);
  });

  it('a player in a dungeon whose cell id is not an env cell is never filed outdoors: it stays on three', () => {
    const { h, st } = host();
    const src = new SelfFeedSource(new ObjectRecord(), createSelfSourceDeps(h));
    const posed: number[][] = [];
    const filed = new Set<number>();
    const layer: Acgl2ObjectTarget = {
      create: () => 1, setPose: (_h, _e, _f, cells, n) => { posed.push(cells ? Array.from(cells).slice(0, n ?? 0) : []); filed.add(1); return true; }, attach: () => true, detach: () => true,
      hide: () => { filed.delete(1); return true; }, remove: () => true, isFiled: () => filed.has(1), setScale: () => true, setPhysicsState: () => true,
      setTranslucency: () => true, setLuminosity: () => true, setDiffuse: () => true,
    };
    const feed = new Acgl2ObjectFeed({ objects: () => new Map<number, FeedObject>(), frames: () => null, player: src.read }, () => {});
    feed.attach(layer);
    st.inDungeon = true; st.dungeonCell = 0x0007ffff;
    feed.update(1, KNOBS); feed.update(2, KNOBS);
    expect(posed).toEqual([]);
    expect(feed.isDrawn(0x50000001)).toBe(false);
    expect(feed.counts.drawn).toBe(0);
    st.dungeonCell = 0x7d640105; feed.update(3, KNOBS);
    expect(posed).toEqual([[0x7d640105 | 0]]);
    expect(feed.isDrawn(0x50000001)).toBe(true);
  });
});

describe('the selection blink (SelectionLighting\'s applyLighting)', () => {
  function sel(opts: { self?: boolean; holds?: boolean; worldObjects?: boolean } = {}) {
    const { h: shost, st } = host();
    const src = opts.self === false ? null : new SelfFeedSource(new ObjectRecord(), createSelfSourceDeps(shost));
    const worldCalls: Array<[number, unknown]> = [];
    const apply = createSelectionApplier({
      myPlayerGuid: () => 0x50000001,
      holdsOwn: (g) => opts.holds !== false && g === 0x80000011,
      self: () => src,
      setWorldLighting: (g, lv) => { worldCalls.push([g, lv]); return opts.worldObjects !== false; },
    });
    return { apply, src, st, worldCalls };
  }

  it('selecting yourself tells acgl2 the levels (the constants, by reference), and restore clears them; the player is no world object', () => {
    const { apply, src, worldCalls } = sel();
    const p = src!.read()!;
    apply(0x50000001, 'high');
    expect(p.obj.lightLevels).toBe(LIGHT_HIGH);
    apply(0x50000001, 'low');
    expect(p.obj.lightLevels).toBe(LIGHT_LOW);
    apply(0x50000001, 'restore');
    expect(p.obj.lightLevels).toBeUndefined();
    expect(worldCalls).toEqual([]);
  });

  it('selecting an item in your own hand blinks its acgl2 object, not the player; restore clears it', () => {
    const { apply, src, st, worldCalls } = sel();
    st.equipment = [{ id: 0x80000011, visualDesc: { setupId: 0x02000011, objScale: 1, basePalette: 0, subPalettes: [], textureChanges: [], animPartChanges: [] } }];
    const p = src!.read()!;
    apply(0x80000011, 'high');
    expect(p.obj.lightLevels).toBeUndefined(); // the player itself did not blink
    expect(p.heldItem(0x80000011)!.lightLevels).toBe(LIGHT_HIGH);
    apply(0x80000011, 'low');
    expect(p.heldItem(0x80000011)!.lightLevels).toBe(LIGHT_LOW);
    apply(0x80000011, 'restore');
    expect(p.heldItem(0x80000011)!.lightLevels).toBeUndefined();
    expect(worldCalls).toEqual([]);
  });

  it('an item the player does not hold (another holder\'s, a ground item) is a world object: levels, or null for restore', () => {
    const { apply, worldCalls } = sel({ holds: false });
    apply(0x80000011, 'high'); apply(0x80000011, 'restore');
    apply(0x80000099, 'high'); apply(0x80000099, 'restore');
    expect(worldCalls).toEqual([[0x80000011, LIGHT_HIGH], [0x80000011, null], [0x80000099, LIGHT_HIGH], [0x80000099, null]]);
  });

  it('a page without acgl2 (no source) blinks nothing for the player and does not throw', () => {
    const g = sel({ self: false });
    expect(() => { g.apply(0x50000001, 'high'); g.apply(0x80000011, 'high'); }).not.toThrow();
    expect(g.worldCalls).toEqual([]);
  });

  it('guid 0 is nobody (the player is not selected by it)', () => {
    const { apply, src, worldCalls } = sel();
    const p = src!.read()!;
    apply(0, 'high');
    expect(p.obj.lightLevels).toBeUndefined();
    expect(worldCalls.length).toBe(1);
  });
});

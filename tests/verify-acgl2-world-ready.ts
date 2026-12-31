/**
 * C0w: the acgl2 world-ready signal that gates the portal tunnel (replaces the three renderer warm-up's hold).
 *
 *  - the upload-debt counters on the real MeshArena, TextureArrays and RowTexture (against the fake GL): debt before a flush, 0 after;
 *  - `Acgl2.readiness()` / `settleUploads()` on a stub world, and the predicate `isWorldReady`;
 *  - the host gate (dreamweave/acgl2/worldReady.ts): the hold releases when acgl2 reports ready, when the cap expires, when acgl2 is not
 *    drawing (a failed acgl2 never holds the tunnel), stays released until the next arrival, and `tick` settles the uploads only while owed.
 */
import { describe, expect, it } from 'vitest';
import { GlStateCache } from '../packages/acgl2/src/gl/GlStateCache.js';
import { MeshArena, type MeshGeometryInput } from '../packages/acgl2/src/gl/MeshArena.js';
import { TextureArrays } from '../packages/acgl2/src/gl/TextureArrays.js';
import { PartMatrices, SurfaceRecords } from '../packages/acgl2/src/gl/DataTextures.js';
import { Acgl2 } from '../packages/acgl2/src/index.js';
import { WorldLoader } from '../packages/acgl2/src/world/WorldLoader.js';
import { CellLayerTexture } from '../packages/acgl2/src/world/Terrain.js';
import { isWorldReady, type WorldReadiness } from '../packages/acgl2/src/world/Readiness.js';
import { WORLD_READY_CAP_MS, createWorldReadyGate, type WorldReadySource } from '../packages/renderer/src/dreamweave/acgl2/worldReady.js';
import { milestones } from '../tools/lib/acgl2-hop-milestones.ts';
import { FAKE_MINIMUMS, createFakeGl } from './_harness/acgl2FakeGl.ts';

const ID16 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

function quad(): MeshGeometryInput {
  return {
    positions: new Float32Array(12), normals: new Float32Array(12), uvs: new Float32Array(8),
    indices: new Uint16Array([0, 1, 2, 0, 2, 3]), surfaceIndices: [1, 1], doubleSided: [false, false],
  };
}

describe('upload-debt counters (the real classes, the fake GL)', () => {
  it('CellLayerTexture.pendingRows: the missing GL texture is debt, a written row is debt, flush() clears it', () => {
    const fake = createFakeGl({ limits: FAKE_MINIMUMS });
    const cells = new CellLayerTexture(fake.gl, new GlStateCache(fake.gl));
    expect(cells.pendingRows).toBe(1);
    cells.flush();
    expect(cells.pendingRows).toBe(0);
    cells.clearRow(0);
    expect(cells.pendingRows).toBe(1);
    cells.flush();
    expect(cells.pendingRows).toBe(0);
  });

  it('MeshArena.pendingUploads: a staged mesh and the missing GL buffers are debt; upload() clears it; a second mesh is debt again', () => {
    const fake = createFakeGl();
    const cache = new GlStateCache(fake.gl);
    const arena = new MeshArena(fake.gl);
    expect(arena.pendingUploads).toBeGreaterThan(0); // no GL buffer yet
    arena.upload(cache);
    expect(arena.pendingUploads).toBe(0);
    arena.add(quad(), () => ({ slot: 1, list: 'opaque' }));
    expect(arena.pendingUploads).toBe(1);
    arena.upload(cache);
    expect(arena.pendingUploads).toBe(0);
  });

  it('TextureArrays.pendingLayers: an acquired layer is debt (and its bucket texture); flush() clears it; another layer is one more', () => {
    const fake = createFakeGl({ limits: FAKE_MINIMUMS });
    const arrays = new TextureArrays(fake.gl, new GlStateCache(fake.gl), fake.limits);
    expect(arrays.pendingLayers).toBe(0);
    arrays.acquire('a', { width: 8, height: 8 }, new Uint8Array(8 * 8 * 4).fill(10));
    expect(arrays.pendingLayers).toBeGreaterThan(0);
    arrays.flush();
    expect(arrays.pendingLayers).toBe(0);
    arrays.acquire('b', { width: 8, height: 8 }, new Uint8Array(8 * 8 * 4).fill(20));
    expect(arrays.pendingLayers).toBe(1);
    arrays.flush();
    expect(arrays.pendingLayers).toBe(0);
  });

  it('RowTexture.pendingRows (parts and surfaces): a written row is debt, flush() clears it', () => {
    const fake = createFakeGl({ limits: FAKE_MINIMUMS });
    const cache = new GlStateCache(fake.gl);
    const parts = new PartMatrices(fake.gl, cache, fake.limits);
    const surfaces = new SurfaceRecords(fake.gl, cache, fake.limits);
    expect(parts.tex.pendingRows).toBe(1); // no GL texture yet: one whole upload
    parts.flush();
    expect(parts.tex.pendingRows).toBe(0);
    parts.set(3, ID16, [0, 0, 0], 2);
    expect(parts.tex.pendingRows).toBeGreaterThan(0);
    parts.flush();
    expect(parts.tex.pendingRows).toBe(0);
    surfaces.flush();
    expect(surfaces.tex.pendingRows).toBe(0);
  });
});

/** A stub with only what `Acgl2.readiness` / `settleUploads` read. `order` records the flush order. */
function stubWorld(o: { programsReady?: boolean; arena?: number; layers?: number; partRows?: number; uvRows?: number; surfaceRows?: number; waiting?: number; ok?: boolean; detail?: boolean; far?: number; terrain?: { terr: number; alpha: number; cells: number } }) {
  const order: string[] = [];
  const debt = { arena: o.arena ?? 0, layers: o.layers ?? 0, partRows: o.partRows ?? 0, uvRows: o.uvRows ?? 0, surfaceRows: o.surfaceRows ?? 0, terr: o.terrain?.terr ?? 0, alpha: o.terrain?.alpha ?? 0, cells: o.terrain?.cells ?? 0, far: o.far ?? 0 };
  const stub = {
    healthState: { ok: o.ok ?? true },
    cache: {},
    programsReady: () => o.programsReady ?? true,
    arena: { get pendingUploads() { return debt.arena; }, upload: () => { order.push('arena'); debt.arena = 0; } },
    textures: { get pendingLayers() { return debt.layers; }, flush: () => { order.push('textures'); debt.layers = 0; } },
    parts: { tex: { get pendingRows() { return debt.partRows; } }, uv: { get pendingRows() { return debt.uvRows; } }, flush: () => { order.push('parts'); debt.partRows = 0; debt.uvRows = 0; } },
    surfaces: { tex: { get pendingRows() { return debt.surfaceRows; } }, flush: () => { order.push('surfaces'); debt.surfaceRows = 0; } },
    detail: o.detail ? { flush: () => { order.push('detail'); } } : null,
    world: o.terrain ? { cellTex: { get pendingRows() { return debt.cells; }, flush: () => { order.push('cells'); debt.cells = 0; } } } : null,
    terrainArrays: o.terrain ? {
      terr: { get pendingLayers() { return debt.terr; }, flush: () => { order.push('terr'); debt.terr = 0; } },
      alpha: { get pendingLayers() { return debt.alpha; }, flush: () => { order.push('alpha'); debt.alpha = 0; } },
    } : null,
    loader: { waitingBlocks: o.waiting ?? 0 },
    farOwed: () => debt.far, farSetUp: () => { order.push('far'); debt.far--; },
    readiness(): WorldReadiness { return Acgl2.prototype.readiness.call(this as never); },
  };
  return { stub, order, debt };
}

describe('Acgl2.readiness / settleUploads on a stub world', () => {
  it('readiness sums the four debts and carries programs and waiting blocks', () => {
    const { stub } = stubWorld({ arena: 2, layers: 3, partRows: 4, surfaceRows: 1, waiting: 5, programsReady: false });
    expect(Acgl2.prototype.readiness.call(stub as never)).toEqual({ programsReady: false, uploadDebt: 10, waitingBlocks: 5 });
  });

  it('the per-part scroll velocity rows count as debt on their own, and settleUploads clears them with the parts', () => {
    const { stub } = stubWorld({ uvRows: 3 });
    expect(Acgl2.prototype.readiness.call(stub as never)).toEqual({ programsReady: true, uploadDebt: 3, waitingBlocks: 0 });
    expect(Acgl2.prototype.settleUploads.call(stub as never)).toBe(0);
  });

  it('settleUploads issues the draw prelude in its order (arena, textures, parts, surfaces, detail) and returns the debt left (0)', () => {
    const { stub, order } = stubWorld({ arena: 1, layers: 1, partRows: 1, surfaceRows: 1, detail: true });
    expect(Acgl2.prototype.settleUploads.call(stub as never)).toBe(0);
    expect(order).toEqual(['arena', 'textures', 'parts', 'surfaces', 'detail']);
  });

  it('settleUploads does nothing on an unhealthy core', () => {
    const { stub, order } = stubWorld({ arena: 1, ok: false });
    expect(Acgl2.prototype.settleUploads.call(stub as never)).toBe(0);
    expect(order).toEqual([]);
  });

  it('the landscape textures count as debt and are settled after the detail textures, as the draw prelude orders them (terrain array, alpha array, cell rows)', () => {
    const { stub, order } = stubWorld({ arena: 1, terrain: { terr: 2, alpha: 3, cells: 4 } });
    expect(Acgl2.prototype.readiness.call(stub as never)).toEqual({ programsReady: true, uploadDebt: 1 + 2 + 3 + 4, waitingBlocks: 0 });
    expect(Acgl2.prototype.settleUploads.call(stub as never)).toBe(0);
    expect(order).toEqual(['arena', 'textures', 'parts', 'surfaces', 'terr', 'alpha', 'cells']);
  });

  it('the far scenery\'s set-up counts as debt and is paid one piece a call, last', () => {
    const { stub, order } = stubWorld({ arena: 1, far: 2 });
    expect(Acgl2.prototype.readiness.call(stub as never)).toEqual({ programsReady: true, uploadDebt: 3, waitingBlocks: 0 });
    expect(Acgl2.prototype.settleUploads.call(stub as never)).toBe(1);
    expect(Acgl2.prototype.settleUploads.call(stub as never)).toBe(0);
    expect(order.filter((x) => x === 'far')).toHaveLength(2);
    expect(order.at(-1)).toBe('far');
  });

  it('a world without its terrain arrays settles and counts nothing for the landscape', () => {
    const { stub, order } = stubWorld({ arena: 1 });
    expect(Acgl2.prototype.settleUploads.call(stub as never)).toBe(0);
    expect(order).toEqual(['arena', 'textures', 'parts', 'surfaces']);
  });

  it('WorldLoader.waitingBlocks is pendingBlocks + incompleteBlocks (0 with neither)', () => {
    const loader = Object.create(WorldLoader.prototype) as { waitingBlocks: number; pendingBlocks: Map<number, unknown>; incompleteBlocks: Map<number, unknown> };
    loader.pendingBlocks = new Map(); loader.incompleteBlocks = new Map();
    expect(loader.waitingBlocks).toBe(0);
    loader.pendingBlocks.set(1, {}); loader.pendingBlocks.set(2, {}); loader.incompleteBlocks.set(3, {});
    expect(loader.waitingBlocks).toBe(3);
  });

  it('a world with no loader, arena or textures reads as debt-free and unwaiting (before attachDats)', () => {
    const bare = { programsReady: () => true, arena: null, textures: null, parts: null, surfaces: null, loader: null, farOwed: () => 0 };
    expect(Acgl2.prototype.readiness.call(bare as never)).toEqual({ programsReady: true, uploadDebt: 0, waitingBlocks: 0 });
  });
});

describe('isWorldReady', () => {
  const ready: WorldReadiness = { programsReady: true, uploadDebt: 0, waitingBlocks: 0 };
  it('is true only when programs are linked, no upload is owed and no block waits for a file', () => {
    expect(isWorldReady(ready)).toBe(true);
    expect(isWorldReady({ ...ready, programsReady: false })).toBe(false);
    expect(isWorldReady({ ...ready, uploadDebt: 1 })).toBe(false);
    expect(isWorldReady({ ...ready, waitingBlocks: 1 })).toBe(false);
  });
});

/** A source whose readiness is whatever `state.r` says; `settle` clears the debt like acgl2 does. */
function fakeSource(r: WorldReadiness | null) {
  const state = { r, settles: 0 };
  const src: WorldReadySource = {
    readiness: () => (state.r ? { ...state.r } : null),
    settle: () => { state.settles++; if (state.r) state.r.uploadDebt = 0; },
  };
  return { state, src };
}

describe('the tunnel gate (worldReady.ts)', () => {
  it('does not hold before an arrival arms it', () => {
    const { src } = fakeSource({ programsReady: true, uploadDebt: 9, waitingBlocks: 9 });
    const g = createWorldReadyGate(() => src);
    expect(g.hold(0)).toBe(false);
    expect(g.armed).toBe(false);
  });

  it('holds while acgl2 is not ready and releases the moment it reports ready; stays released (never refills) until the next arrival', () => {
    const { state, src } = fakeSource({ programsReady: true, uploadDebt: 0, waitingBlocks: 2 });
    const g = createWorldReadyGate(() => src);
    g.arm(1000);
    g.tick(1050);
    expect(g.hold(1100)).toBe(true);
    expect(g.hold(2000)).toBe(true);
    state.r!.waitingBlocks = 0;
    expect(g.hold(2100)).toBe(false);
    state.r!.waitingBlocks = 3; // later streaming must not re-hold the tunnel
    expect(g.hold(2200)).toBe(false);
    expect(g.armed).toBe(false);
    g.arm(3000); // the next arrival holds again
    expect(g.hold(3100)).toBe(true);
  });

  it('releases at the cap when acgl2 never reports ready (a file that never arrives cannot hold the tunnel forever)', () => {
    const { src } = fakeSource({ programsReady: true, uploadDebt: 0, waitingBlocks: 1 });
    const g = createWorldReadyGate(() => src);
    g.arm(5000);
    expect(g.hold(5000 + WORLD_READY_CAP_MS - 1)).toBe(true);
    expect(g.hold(5000 + WORLD_READY_CAP_MS)).toBe(false);
    expect(g.hold(5000 + WORLD_READY_CAP_MS + 1)).toBe(false);
  });

  it('honours a custom cap, and re-arming restarts it', () => {
    const { src } = fakeSource({ programsReady: false, uploadDebt: 0, waitingBlocks: 0 });
    const g = createWorldReadyGate(() => src, 100);
    g.arm(0);
    expect(g.hold(99)).toBe(true);
    g.arm(90);
    expect(g.hold(150)).toBe(true);
    expect(g.hold(190)).toBe(false);
  });

  it('does not hold when acgl2 is not drawing (no source, or a source answering null): a failed acgl2 is a blank world, never a held tunnel', () => {
    const none = createWorldReadyGate(() => null);
    none.arm(0);
    expect(none.hold(1)).toBe(false);
    const { src } = fakeSource(null);
    const off = createWorldReadyGate(() => src);
    off.arm(0);
    expect(off.hold(1)).toBe(false);
  });

  it('tick settles the uploads while they are owed, once the debt is cleared it stops, and it never settles an unarmed or expired gate', () => {
    const { state, src } = fakeSource({ programsReady: true, uploadDebt: 4, waitingBlocks: 0 });
    const g = createWorldReadyGate(() => src, 1000);
    g.tick(0);
    expect(state.settles).toBe(0); // unarmed
    g.arm(0);
    expect(g.hold(1)).toBe(true); // the debt holds the tunnel
    g.tick(10);
    expect(state.settles).toBe(1);
    g.tick(20);
    expect(state.settles).toBe(1); // debt is 0 now: nothing to issue
    expect(g.hold(30)).toBe(false);
    const again = fakeSource({ programsReady: true, uploadDebt: 4, waitingBlocks: 0 });
    const g2 = createWorldReadyGate(() => again.src, 1000);
    g2.arm(0);
    g2.tick(1000);
    expect(again.state.settles).toBe(0); // past the cap
  });

  it('a reading of ready taken before the first tick since the arrival does not release the gate (nothing had been fed yet); one tick does', () => {
    const { src } = fakeSource({ programsReady: true, uploadDebt: 0, waitingBlocks: 0 });
    const g = createWorldReadyGate(() => src);
    g.arm(0);
    expect(g.hold(1)).toBe(true);
    expect(g.hold(2)).toBe(true);
    g.tick(3);
    expect(g.hold(4)).toBe(false);
    g.arm(10); // a new arrival needs its own tick
    expect(g.hold(11)).toBe(true);
  });

  it('a tick with no live acgl2 does not count as the looking-at: only the cap or a null source releases', () => {
    let src: WorldReadySource | null = null;
    const g = createWorldReadyGate(() => src, 100);
    g.arm(0);
    g.tick(1);
    src = fakeSource({ programsReady: true, uploadDebt: 0, waitingBlocks: 0 }).src;
    expect(g.hold(2)).toBe(true);
  });

  it('tick releases the gate at the cap, so it cannot stay armed after a tunnel that never asked again', () => {
    const { state, src } = fakeSource({ programsReady: true, uploadDebt: 4, waitingBlocks: 0 });
    const g = createWorldReadyGate(() => src, 1000);
    g.arm(0);
    g.tick(999);
    expect(g.armed).toBe(true);
    g.tick(1000);
    expect(g.armed).toBe(false);
    expect(state.settles).toBe(1); // the one settle before the cap; none after
    g.tick(1100);
    expect(state.settles).toBe(1);
  });

  it('a gate over a source that appears later (acgl2 is built lazily) reads the source per call', () => {
    let src: WorldReadySource | null = null;
    const g = createWorldReadyGate(() => src);
    g.arm(0);
    expect(g.hold(1)).toBe(false); // no source yet: released, as for an acgl2 that is not drawing
    g.arm(2);
    src = fakeSource({ programsReady: true, uploadDebt: 0, waitingBlocks: 1 }).src;
    expect(g.hold(3)).toBe(true);
  });
});

describe('the portal-hop probe reads its milestones from the sampler rows', () => {
  const row = (t: number, cover: boolean, armed: boolean, ready: { p: boolean; d: number; w: number } | null) => ({ t, state: 0, cover, hidden: cover, armed, ready });
  it('up, armed, ready and down are the first rows showing each; the hold is down minus armed', () => {
    const rows = [
      row(0, false, false, null),
      row(10, true, true, { p: true, d: 5, w: 0 }),
      row(20, true, true, { p: true, d: 0, w: 1 }),
      row(30, true, true, { p: true, d: 0, w: 0 }),
      row(40, false, false, { p: true, d: 0, w: 0 }),
    ];
    expect(milestones(rows)).toEqual({ upAt: 10, downAt: 40, armedAt: 10, readyAt: 30, heldAfterArmMs: 30 });
  });
  it('no tunnel and no arm give nulls, never a made-up number', () => {
    expect(milestones([row(0, false, false, null), row(5, false, false, null)])).toEqual({ upAt: null, downAt: null, armedAt: null, readyAt: null, heldAfterArmMs: null });
  });
});

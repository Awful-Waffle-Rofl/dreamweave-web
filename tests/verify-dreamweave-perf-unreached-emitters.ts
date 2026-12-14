/**
 * DreamWeave perf (perf/cull-unreached-emitters, `?unreachedemitters=`, dreamweave/perf/unreachedEmitters.ts): a particle emitter whose parent object stands
 * in an env cell the frame does not draw is left out of the world draw. Retail draws a particle object with the cell it is in (PView::DrawCells @ 005a4840 ->
 * DrawObjCell @ 005a1a40, only for the cells the portal walk reached); here the emitter's draw node is a scene-level child outside its object's root, so the
 * rules that already hid the OBJECT (PVS `_culledByCell`, the camera flood in offscreenObjects) never reached it: a swirling portal behind a wall kept drawing.
 *
 * Each test pins what the draw RECEIVES, driving the shipped classes with no source reading: a real SpellEffects with real ParticleSystems riding real
 * makeEmitterFrameSource parents, the real UnreachedFlood over a synthetic portal graph (cellPortalGraph is the real builder), and a render callback that
 * counts, at render time, the emitter nodes and instanced draws the renderer would be handed. The real-DAT block at the end counts the same at the Drift
 * hub (landblock 0x0007 cell 0x0133, the perf-lab `drift-hub-wall` pose) with one emitter per PVS cell, when the DATs are present.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import * as THREE from 'three';
import { ServerObjectManager } from '../packages/renderer/src/world/ServerObjectManager.js';
import { SpellEffects } from '../packages/renderer/src/effects/SpellEffects.js';
import { ParticleSystem, type ParticleView } from '../packages/renderer/src/effects/ParticleSystem.js';
import { fallbackParticleGfx } from '../packages/renderer/src/effects/ParticleGfx.js';
import { makeEmitterFrameSource } from '../packages/renderer/src/effects/PhysicsScriptPlayer.js';
import { setVisibleQuiet } from '../packages/renderer/src/scene/HiddenSubtreeMatrixSkip.js';
import { UnreachedFlood, setUnreachedObjectsOverride } from '../packages/renderer/src/dreamweave/perf/unreachedCells.js';
import { setParticleDrawCullOverride } from '../packages/renderer/src/dreamweave/perf/particleCull.js';
import { cellDrawnWithFlood } from '../packages/renderer/src/dreamweave/perf/dungeonCellFlood.js';
import {
  UnreachedEmitters, emitterCellHidden, setUnreachedEmittersOverride, unreachedEmittersOn,
} from '../packages/renderer/src/dreamweave/perf/unreachedEmitters.js';
import type { CellPortalData } from '../packages/renderer/src/scene/IndoorView.js';
import { CellCameraArrays } from '../packages/renderer/src/dreamweave/acgl2/frameInput.js';
import type { CellCamera } from '@ac/world-geom/records/cellVisibility.js';

/** The camera arrays of a three camera (the conversion the page uses); one shared instance, overwritten by each call. */
const camArrays = new CellCameraArrays();
const arr = (c: THREE.Camera): CellCamera => camArrays.write(c);
import type { ParticleEmitterInfo } from '../packages/dat-parser/src/file-types/ParticleEmitterInfo.js';
import { DAT_PATHS, openDat } from './_harness/dat.ts';

function emitterInfo(over: Partial<ParticleEmitterInfo> = {}): ParticleEmitterInfo {
  return {
    id: 0x32000001, emitterType: 1, particleType: 1, gfxObjId: 0, hwGfxObjId: 0x01000001,
    birthrate: 0.1, maxParticles: 20, initialParticles: 4, totalParticles: 0, totalSeconds: 0,
    lifespan: 1, lifespanRand: 0, offsetDir: { x: 0, y: 0, z: 0 }, minOffset: 0, maxOffset: 0,
    a: { x: 0, y: 0, z: 0 }, minA: 0, maxA: 0, b: { x: 0, y: 0, z: 0 }, minB: 0, maxB: 0,
    c: { x: 0, y: 0, z: 0 }, minC: 0, maxC: 0, startScale: 1, finalScale: 1, scaleRand: 0,
    startTrans: 0, finalTrans: 0, transRand: 0, isParentLocal: 0,
    ...over,
  } as ParticleEmitterInfo;
}
/** A HW GfxObj without a degrade chain: degrade distance 100 m. */
const sprite = () => ({ gfx: { ...fallbackParticleGfx(1), degrades: [] } });

/** The synthetic rooms sit in landblock 0x0000 (cellPortalGraph offsets a cell's portals by its landblock id). */
const PREFIX = 0;

/** A world of emitters: a scene, a real SpellEffects, one owner object per emitter carrying the cell ObjectManager.updateInteriorVisibility stamps. */
function world(viewer: THREE.Vector3) {
  const scene = new THREE.Scene();
  const effects = new SpellEffects(scene);
  const view: ParticleView = { viewer: viewer.clone() };
  effects.setParticleView(view);
  const owners: THREE.Object3D[] = [];
  /** One emitter riding an owner at `at` (three coordinates) whose stamped cell is `cell` (a full id; omit for an owner with no cell). */
  const add = (at: THREE.Vector3, cell?: number, part = false): { owner: THREE.Object3D; system: ParticleSystem } => {
    const owner = new THREE.Object3D();
    owner.position.copy(at);
    if (cell !== undefined) owner.userData.emitterCellId = cell;
    scene.add(owner);
    owner.updateMatrixWorld(true);
    let parent: THREE.Object3D = owner;
    if (part) { parent = new THREE.Object3D(); parent.name = 'part_0'; owner.add(parent); parent.updateMatrixWorld(true); }
    const system = effects.spawnParticleEffect(emitterInfo(), at, 0xffffff, sprite(), undefined, { frameSource: makeEmitterFrameSource(parent, { x: 0, y: 0, z: 0 }) });
    owners.push(owner);
    return { owner, system };
  };
  effects.update(0.016);
  return { scene, effects, add, owners };
}

/**
 * What the renderer is handed for the emitters: at render time, the emitter nodes whose whole parent chain is visible (`nodes`), the instanced draws under them
 * with at least one instance (`draws`), and of those the ones the draw-time frustum cull (particleCull.ts) would not skip for `camera` (`inView`: what is actually submitted).
 */
function drawCensus(scene: THREE.Scene, camera?: THREE.Camera): { nodes: number; draws: number; inView: number } {
  let nodes = 0, draws = 0, inView = 0;
  const frustum = new THREE.Frustum();
  scene.updateMatrixWorld(true); // the draw-time cull sphere is carried by each mesh's matrixWorld
  if (camera) {
    camera.updateMatrixWorld(true);
    frustum.setFromProjectionMatrix(new THREE.Matrix4().multiplyMatrices((camera as THREE.PerspectiveCamera).projectionMatrix, camera.matrixWorldInverse));
  }
  for (const c of scene.children) {
    if (!c.name.startsWith('particles_') || !c.visible) continue;
    nodes++;
    c.traverse((o) => {
      const m = o as THREE.InstancedMesh & { intersectsFrustum?: (f: THREE.Frustum) => boolean };
      if (m.isInstancedMesh && m.count > 0) {
        let chain = true;
        for (let p: THREE.Object3D | null = m; p && chain; p = p.parent) if (!p.visible) chain = false;
        if (!chain) return;
        draws++;
        if (!camera || !m.frustumCulled || !m.intersectsFrustum || m.intersectsFrustum(frustum)) inView++;
      }
    });
  }
  return { nodes, draws, inView };
}

/** The census taken inside the draw callback `gate.draw` wraps. */
function censusDuring(gate: UnreachedEmitters, scene: THREE.Scene, camera: THREE.Camera, indoorView = false): { nodes: number; draws: number; inView: number } {
  let seen = { nodes: -1, draws: -1, inView: -1 };
  gate.draw(camera, indoorView, () => { seen = drawCensus(scene, camera); });
  return seen;
}

// ---------------------------------------------------------------------------------------------------------------
// Fixture: three cells in a row along AC +x, each portal a 2 x 2 quad: A (0x100) | x=10 | B (0x101) | x=20 | C (0x102). The B-to-C doorway is placed far off to the
// side (AC y 20..22), so a camera in A looking along +x reaches B and never C although C's emitter stands straight ahead, inside the frustum, behind B's far wall.

const A = 0x100, B = 0x101, C = 0x102;
const quad = (x: number, yOff: number): { x: number; y: number; z: number }[] => [{ x, y: yOff - 1, z: 0 }, { x, y: yOff + 1, z: 0 }, { x, y: yOff + 1, z: 2 }, { x, y: yOff - 1, z: 2 }];
const PORTALS: Record<number, { x: number; yOff: number; flags: number; other: number }[]> = {
  [A]: [{ x: 10, yOff: 0, flags: 0, other: B }],
  [B]: [{ x: 10, yOff: 0, flags: 2, other: A }, { x: 20, yOff: 21, flags: 0, other: C }],
  [C]: [{ x: 20, yOff: 21, flags: 2, other: B }],
};
function cellData(cellId: number): CellPortalData | null {
  const ps = PORTALS[cellId & 0xffff];
  if (!ps) return null;
  const vertices = new Map<number, { origin: { x: number; y: number; z: number } }>();
  const polygons = new Map<number, { vertexIndices: number[] }>();
  const cellPortals: { flags: number; polygonId: number; otherCellId: number }[] = [];
  let vi = 0;
  ps.forEach((p, i) => {
    const idx: number[] = [];
    for (const v of quad(p.x, p.yOff)) { vertices.set(vi, { origin: v }); idx.push(vi++); }
    polygons.set(i, { vertexIndices: idx });
    cellPortals.push({ flags: p.flags, polygonId: i, otherCellId: p.other });
  });
  return { cellStruct: { vertexArray: { vertices }, polygons }, position: { origin: { x: 0, y: 0, z: 0 }, orientation: { w: 1, x: 0, y: 0, z: 0 } }, outsidePortalPolygonIds: [], cellPortals } as unknown as CellPortalData;
}
function camera(): THREE.PerspectiveCamera {
  const cam = new THREE.PerspectiveCamera(65, 16 / 9, 0.1, 500);
  cam.position.set(5, 1, 0);
  cam.lookAt(50, 1, 0);
  cam.updateMatrixWorld();
  return cam;
}
function flood(): UnreachedFlood {
  return new UnreachedFlood({ cameraCell: () => PREFIX | A, visibleCells: () => [B, C], cellData });
}

/** The emitters of the three rooms, each straight ahead of the camera (three (x, 1, 0)), all inside its frustum. */
function threeRooms() {
  const w = world(new THREE.Vector3(5, 1, 0));
  const a = w.add(new THREE.Vector3(7, 1, 0), PREFIX | A);
  const b = w.add(new THREE.Vector3(15, 1, 0), PREFIX | B);
  const c = w.add(new THREE.Vector3(25, 1, 0), PREFIX | C);
  return { ...w, a, b, c };
}

interface GateOpts { flood?: UnreachedFlood | null; cellDrawn?: (cellId: number) => boolean | undefined; playerCell?: number }
function gateFor(w: { effects: SpellEffects }, o: GateOpts = {}): UnreachedEmitters {
  const f = o.flood === undefined ? flood() : o.flood;
  return new UnreachedEmitters({
    emitters: () => w.effects,
    floodCells: (cam) => (f ? f.reachedCells(arr(cam)) : null),
    cellDrawn: o.cellDrawn ?? (() => undefined),
    playerCell: () => o.playerCell ?? 0,
    setVisibleQuiet,
  });
}

beforeEach(() => {
  setUnreachedObjectsOverride(true);
  setUnreachedEmittersOverride(true);
  setParticleDrawCullOverride(true); // the DreamWeave page default: the renderer skips a draw whose sphere is outside the frustum
});
afterEach(() => {
  setUnreachedObjectsOverride(null);
  setUnreachedEmittersOverride(null);
  setParticleDrawCullOverride(null);
});

describe('emitterCellHidden (the rule)', () => {
  const flooded = new Set([A, B]);
  it('hides an env-cell emitter whose cell the flood does not reach, keeps a reached one', () => {
    expect(emitterCellHidden(PREFIX | C, flooded, null, 0)).toBe(true);
    expect(emitterCellHidden(PREFIX | B, flooded, null, 0)).toBe(false);
  });
  it('hides a cell the PVS says is not drawn, with or without a flood answer', () => {
    const notDrawn = (id: number): boolean | undefined => ((id & 0xffff) === B ? false : undefined);
    expect(emitterCellHidden(PREFIX | B, null, notDrawn, 0)).toBe(true);
    expect(emitterCellHidden(PREFIX | B, flooded, notDrawn, 0)).toBe(true);
    expect(emitterCellHidden(PREFIX | A, null, notDrawn, 0)).toBe(false);
  });
  it('never judges an unknown or outdoor owner cell, and never the player\'s own cell by the flood', () => {
    expect(emitterCellHidden(0, flooded, () => false, 0)).toBe(false);
    expect(emitterCellHidden(PREFIX | 0x3f, flooded, () => false, 0)).toBe(false);
    expect(emitterCellHidden(PREFIX | C, flooded, null, PREFIX | C)).toBe(false);
    expect(emitterCellHidden(PREFIX | C, flooded, null, C)).toBe(false);
    // the player's cell exemption is the flood's only: a PVS-undrawn cell stays hidden
    expect(emitterCellHidden(PREFIX | C, flooded, () => false, PREFIX | C)).toBe(true);
  });
  it('a cell the PVS drew but the flood misses is hidden; no flood answer and no PVS verdict is "draw"', () => {
    expect(emitterCellHidden(PREFIX | C, flooded, () => true, 0)).toBe(true);
    expect(emitterCellHidden(PREFIX | C, null, () => true, 0)).toBe(false);
    expect(emitterCellHidden(PREFIX | C, null, null, 0)).toBe(false);
  });
  it('a cell the PVS hid that last frame\'s flood reached draws (cellDrawnWithFlood), as for the objects', () => {
    const drawn = (id: number): boolean | undefined => cellDrawnWithFlood(false, (id & 0xffff) === B);
    expect(emitterCellHidden(PREFIX | B, null, drawn, 0)).toBe(false);
    expect(emitterCellHidden(PREFIX | C, null, drawn, 0)).toBe(true);
  });
});

describe('the draw census with a camera inside a cell (case a)', () => {
  it('switch off: all three rooms\' emitters are handed to the renderer; on: the room behind the wall is not', () => {
    const w = threeRooms();
    const cam = camera();
    setUnreachedEmittersOverride(false);
    const before = censusDuring(gateFor(w), w.scene, cam);
    setUnreachedEmittersOverride(true);
    const gate = gateFor(w);
    const after = censusDuring(gate, w.scene, cam);
    expect(before).toMatchObject({ nodes: 3, draws: 3 });
    expect(after).toMatchObject({ nodes: 2, draws: 2 });
    expect(gate.stats.hiddenLast).toBe(1);
    expect(gate.stats.examinedLast).toBe(3);
  });

  it('puts the node back after the draw: nothing outside it ever reads the emitter as hidden', () => {
    const w = threeRooms();
    const gate = gateFor(w);
    censusDuring(gate, w.scene, camera());
    expect(w.c.system.object3D.visible).toBe(true);
    expect(drawCensus(w.scene)).toMatchObject({ nodes: 3, draws: 3 });
  });

  it('restores even when the render throws', () => {
    const w = threeRooms();
    const gate = gateFor(w);
    expect(() => gate.draw(camera(), false, () => { throw new Error('draw failed'); })).toThrow('draw failed');
    expect(w.c.system.object3D.visible).toBe(true);
  });

  it('the same emitter is hidden facing away from its room\'s doorway and drawn again the frame the camera turns to it (one flood, the view changes)', () => {
    const w = world(new THREE.Vector3(5, 1, 0));
    w.add(new THREE.Vector3(12, 1, 0), PREFIX | B); // in room B
    const gate = gateFor(w);
    const toward = camera();
    const away = camera();
    away.lookAt(-50, 1, 0);
    away.updateMatrixWorld();
    expect(censusDuring(gate, w.scene, toward).nodes).toBe(1);
    expect(censusDuring(gate, w.scene, away).nodes).toBe(0);
    expect(censusDuring(gate, w.scene, toward).nodes).toBe(1);
  });

  it('the player\'s own cell is never hidden by the flood (the boom behind a wall still draws the player\'s room)', () => {
    const w = threeRooms();
    const gate = gateFor(w, { playerCell: PREFIX | C });
    expect(censusDuring(gate, w.scene, camera())).toMatchObject({ nodes: 3, draws: 3 });
  });

  it('an emitter riding a part of its owner follows the owner\'s cell', () => {
    const w = world(new THREE.Vector3(5, 1, 0));
    w.add(new THREE.Vector3(7, 1, 0), PREFIX | A, true);
    w.add(new THREE.Vector3(25, 1, 0), PREFIX | C, true);
    expect(censusDuring(gateFor(w), w.scene, camera())).toMatchObject({ nodes: 1, draws: 1 });
  });

  it('an emitter with no stamped cell (the player, a static) and an outdoor one are never hidden', () => {
    const w = world(new THREE.Vector3(5, 1, 0));
    w.add(new THREE.Vector3(25, 1, 0)); // no emitterCellId
    w.add(new THREE.Vector3(26, 1, 0), 0x00070000 | 0x3f); // an outdoor land cell
    w.add(new THREE.Vector3(27, 1, 0), 0); // stamped, none
    expect(censusDuring(gateFor(w), w.scene, camera())).toMatchObject({ nodes: 3, draws: 3 });
  });

  it('an emitter node somebody else already hid stays hidden after the draw', () => {
    const w = threeRooms();
    w.c.system.object3D.visible = false;
    w.a.system.object3D.visible = false;
    const gate = gateFor(w);
    expect(censusDuring(gate, w.scene, camera()).nodes).toBe(1); // only B
    expect(w.c.system.object3D.visible).toBe(false);
    expect(w.a.system.object3D.visible).toBe(false);
    expect(gate.stats.hiddenLast).toBe(0);
  });
});

describe('a projectile\'s emitter (a bolt in flight)', () => {
  const GUID = 0x50000001;
  /** A real ServerObjectManager holding one object with a mesh in unreached room C, optionally a missile; its emitter rides the mesh. */
  function somWith(missile: boolean) {
    const w = world(new THREE.Vector3(5, 1, 0));
    const som = new ServerObjectManager({} as never, {} as never, { add: () => {}, remove: () => {} } as never);
    const mesh = new THREE.Group();
    mesh.position.set(25, 1, 0);
    w.scene.add(mesh);
    mesh.updateMatrixWorld(true);
    (som as unknown as { objects: Map<number, unknown> }).objects.set(GUID, { guid: GUID, mesh, objCellId: C, physicsState: 0, cellId: C });
    if (missile) (som as unknown as { projectiles: Map<number, unknown> }).projectiles.set(GUID, {});
    w.effects.spawnParticleEffect(emitterInfo(), mesh.position, 0xffffff, sprite(), undefined, { frameSource: makeEmitterFrameSource(mesh, { x: 0, y: 0, z: 0 }) });
    som.updateInteriorVisibility(() => undefined);
    return { ...w, som, mesh };
  }

  it('ServerObjectManager stamps a missile with cell 0 for its emitters and leaves the object\'s own cell alone', () => {
    const m = somWith(true);
    expect(m.mesh.userData.emitterCellId).toBe(0);
    expect(m.mesh.userData.objCellId).toBe(C);
    const o = somWith(false);
    expect(o.mesh.userData.emitterCellId).toBe(C);
  });

  it('the bolt\'s emitter is drawn although its launch cell is unreached; a non-missile emitter in the same cell is hidden', () => {
    const bolt = somWith(true);
    expect(censusDuring(gateFor(bolt), bolt.scene, camera()).nodes).toBe(1);
    const prop = somWith(false);
    expect(censusDuring(gateFor(prop), prop.scene, camera()).nodes).toBe(0);
  });

  it('an owner stamped emitterCellId 0 is never judged whatever its objCellId says', () => {
    const w = world(new THREE.Vector3(5, 1, 0));
    const { owner } = w.add(new THREE.Vector3(25, 1, 0), 0);
    owner.userData.objCellId = C;
    expect(censusDuring(gateFor(w), w.scene, camera()).nodes).toBe(1);
  });
});

describe('the draw census with the camera in a wall gap (case b)', () => {
  it('no flood answer (the camera cell lost for longer than its hold): the PVS rule still drops the emitters of cells the frame does not draw', () => {
    const w = threeRooms();
    const cam = camera();
    const notDrawn = (id: number): boolean | undefined => ((id & 0xffff) === C ? false : true);
    setUnreachedEmittersOverride(false);
    const before = censusDuring(gateFor(w, { flood: null, cellDrawn: notDrawn }), w.scene, cam);
    setUnreachedEmittersOverride(true);
    const after = censusDuring(gateFor(w, { flood: null, cellDrawn: notDrawn }), w.scene, cam);
    expect(before.nodes).toBe(3);
    expect(after.nodes).toBe(2);
  });

  it('no flood answer and no PVS verdict draws everything, as before (the frustum alone)', () => {
    const w = threeRooms();
    expect(censusDuring(gateFor(w, { flood: null }), w.scene, camera())).toMatchObject({ nodes: 3, draws: 3 });
  });
});

describe('inputs that must change nothing', () => {
  it('the switch off', () => {
    setUnreachedEmittersOverride(false);
    expect(unreachedEmittersOn()).toBe(false);
    const w = threeRooms();
    expect(censusDuring(gateFor(w), w.scene, camera()).nodes).toBe(3);
  });
  it('the surface indoor view up (it toggles top-level children itself)', () => {
    const w = threeRooms();
    expect(censusDuring(gateFor(w), w.scene, camera(), true).nodes).toBe(3);
  });
  it('a gate with no emitters yet', () => {
    const gate = new UnreachedEmitters({ emitters: () => null, floodCells: () => null, cellDrawn: () => undefined, playerCell: () => 0 });
    let ran = false;
    gate.draw(camera(), false, () => { ran = true; });
    expect(ran).toBe(true);
  });
  it('a throw while gating puts back what it hid', () => {
    const w = threeRooms();
    let n = 0;
    const gate = new UnreachedEmitters({
      emitters: () => w.effects,
      floodCells: () => new Set([A]),
      cellDrawn: () => { if (++n === 3) throw new Error('boom'); return undefined; },
      playerCell: () => 0,
      setVisibleQuiet,
    });
    expect(() => gate.draw(camera(), false, () => {})).toThrow('boom');
    expect(drawCensus(w.scene).nodes).toBe(3);
  });
});

describe('the emitter keeps simulating while its draw is left out', () => {
  it('particles age and respawn as before, so the emitter is in step the frame its cell is reached', () => {
    const w = threeRooms();
    const gate = gateFor(w);
    const live = (): number => (w.c.system as unknown as { sim: { particles: unknown[] } }).sim.particles.length;
    let inside = -1;
    for (let i = 0; i < 12; i++) {
      gate.draw(camera(), false, () => { inside = drawCensus(w.scene).nodes; });
      w.effects.update(0.1);
    }
    expect(inside).toBe(2);
    expect(live()).toBeGreaterThan(0);
    expect(w.c.system.object3D.visible).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The Drift hub with the real cell data: one emitter in every cell of the camera cell's PVS (what the PVS-only draw submitted before), the real flood.

const datPresent = existsSync(DAT_PATHS.portal) && existsSync(DAT_PATHS.cell);
const HUB_BLOCK = 0x0007;
const HUB_CELL = 0x0133;
/** perf-lab/scenarios/drift-hub-wall.json: `@teleloc 0x00070133 [64.105 -67.114 0]`, camera at the eye (first person). */
const HUB_POS = { x: 64.105, y: -67.114, z: 0 };
const EYE = 1.6;

describe.skipIf(!datPresent)('Drift hub 0x0007 cell 0x0133, real cell data: emitters handed to the renderer, switch off vs on', () => {
  it('the same pose at eight headings: the gate drops the emitters of cells the flood does not reach, and keeps every reached one', async () => {
    const { EnvCellRenderer } = await import('../packages/renderer/src/world/EnvCellRenderer.js');
    const { SetupModelRenderer } = await import('../packages/renderer/src/models/SetupModelRenderer.js');
    const { ModelRenderer } = await import('../packages/renderer/src/models/ModelRenderer.js');
    const { MaterialFactory } = await import('../packages/renderer/src/models/MaterialFactory.js');
    const { TextureManager } = await import('../packages/renderer/src/models/TextureManager.js');
    const portal = openDat(DAT_PATHS.portal), cell = openDat(DAT_PATHS.cell);
    const mf = new MaterialFactory(portal, new TextureManager(portal));
    const mr = new ModelRenderer(portal, mf);
    const env = new EnvCellRenderer(portal, cell, mf, new SetupModelRenderer(portal, mr), mr);
    const full = (c: number): number => ((HUB_BLOCK << 16) | c) >>> 0;
    const me = env.loadEnvCell(full(HUB_CELL));
    expect(me, 'the hub cell must be in the cell dat').toBeTruthy();
    const pvs = [HUB_CELL, ...me!.visibleCells.filter((c: number) => c !== HUB_CELL)];

    // The landblock id's high byte is x, the next y (0x0007: x 0, y 7); its world offset is 192 m per block.
    const bx = (HUB_BLOCK >> 8) & 0xff, by = HUB_BLOCK & 0xff;
    const cellOrigin = (c: number): THREE.Vector3 | null => {
      const d = env.getCellCollisionData(full(c));
      if (!d) return null;
      const o = d.position.origin;
      // AC (x, y, z) -> three (x, z, y), at the landblock's world offset
      return new THREE.Vector3(bx * 192 + o.x, o.z + 1, by * 192 + o.y);
    };
    const eye = new THREE.Vector3(bx * 192 + HUB_POS.x, HUB_POS.z + EYE, by * 192 + HUB_POS.y);
    const w = world(eye);
    const placed: number[] = [];
    for (const c of pvs) {
      const at = cellOrigin(c);
      if (!at) continue;
      w.add(at, full(c));
      placed.push(c);
    }
    const f = new UnreachedFlood({
      cameraCell: () => full(HUB_CELL),
      visibleCells: (id) => env.loadEnvCell(id)?.visibleCells ?? null,
      cellData: (id) => env.getCellCollisionData(id),
    });
    const rows: string[] = [];
    let anyDropped = false;
    for (let h = 0; h < 8; h++) {
      const cam = new THREE.PerspectiveCamera(65, 16 / 9, 0.1, 500);
      cam.position.copy(eye);
      // AC heading 0 = north (+y = three +z), 90 = east (+x)
      const rad = (h * 45 * Math.PI) / 180;
      cam.lookAt(eye.x + Math.sin(rad) * 50, eye.y, eye.z + Math.cos(rad) * 50);
      cam.updateMatrixWorld(true);
      const reached = f.reachedCells(arr(cam));
      expect(reached, 'the flood must answer inside the hub').not.toBeNull();
      expect(reached!.has(HUB_CELL)).toBe(true);
      setUnreachedEmittersOverride(false);
      const before = censusDuring(gateFor(w, { flood: f, playerCell: full(HUB_CELL) }), w.scene, cam);
      setUnreachedEmittersOverride(true);
      const after = censusDuring(gateFor(w, { flood: f, playerCell: full(HUB_CELL) }), w.scene, cam);
      const expected = placed.filter((c) => reached!.has(c) || c === HUB_CELL).length;
      expect(before.nodes).toBe(placed.length);
      expect(after.nodes).toBe(expected);
      expect(after.draws).toBeLessThanOrEqual(before.draws);
      if (after.nodes < before.nodes) anyDropped = true;
      rows.push(`heading ${h * 45}: emitter nodes ${before.nodes} -> ${after.nodes}, instanced draws ${before.draws} -> ${after.draws}, of which in the frustum (submitted) ${before.inView} -> ${after.inView}; flood cells ${reached!.size}`);
      expect(after.inView).toBeLessThanOrEqual(before.inView);
    }
    expect(anyDropped, 'at least one heading must have unreached PVS cells').toBe(true);
    console.log(`[census] Drift hub cell 0x${HUB_CELL.toString(16)}, one emitter per PVS cell (${placed.length} of ${pvs.length} PVS cells have data)\n${rows.join('\n')}`);
  }, 120_000);
});

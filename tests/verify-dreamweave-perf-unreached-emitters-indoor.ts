/**
 * DreamWeave perf (perf/cull-unreached-emitters, dreamweave/perf/unreachedEmitters.ts): the emitter gate in the SURFACE INDOOR VIEW.
 *
 * Owner report 2026-12-19: with the camera inside a building, the particle emitters of a neighbouring building's interior (an underground portal's swirl, a lamp) drew over
 * the outdoor scene seen through the door; from outside they did not. The gate stood down for the whole indoor view, so an emitter of a cell the frame does not draw went to the
 * late pass. Retail draws an emitter only with the cell its parent is in (PView::DrawCells -> DrawObjCell), and a cell the frame does not draw does not draw its emitters.
 *
 * These tests run the real gate (`UnreachedEmitters`) over the real frame sources (`makeRecordEmitterFrameSource`: a server object's `emitterCell`, a cell stab's anchor `passCell`)
 * and the page's real cell-drawn answer (`objectCellDrawn` over a surface-cell registry), and read what the world draw sees: which emitter nodes are visible while `render` runs.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { ObjectRecord } from '@ac/world-geom/records/objectRecord.js';
import { objectCellDrawn } from '@ac/world-geom/buildingGates.js';
import type { CameraRecord } from '@ac/world-geom/records/camera.js';
import { NO_PART, makeRecordEmitterFrameSource } from '../packages/renderer/src/effects/RecordEmitterFrame.js';
import { ParticleNode } from '../packages/renderer/src/effects/ParticleSystem.js';
import {
  UnreachedEmitters, emitterCellHidden, judgedEmitterCell, setUnreachedEmittersOverride, type EmitterSource,
} from '../packages/renderer/src/dreamweave/perf/unreachedEmitters.js';

afterEach(() => setUnreachedEmittersOverride(null));

const CAMERA = {} as CameraRecord;
const BLOCK = 0xa9b4;
const VIEWER_CELL = 0xa9b40101, PLAYER_CELL = 0xa9b40102;
const DRAWN_OTHER = 0xa9b40103; // another building of the viewer's block, drawn this frame (acgl2 draws it with the landscape)
const UNDRAWN_BUILT = 0xa9b40104; // a built cell slot the frame does not show
const UNBUILT = 0xa9b40105; // a cell in a registered block with no slot at all (an under-terrain complex no building leads into: PERF.3 builds none of it)
const LAND_CELL = 0xa9b40010; // an outdoor land cell: never judged
const UNREGISTERED = 0xa9b60104; // a block the registry does not hold: no answer, so nothing is hidden

type Registry = Map<number, { meshes: Map<number, { visible: boolean }>; stabSet: Set<number> }>;

/** The surface registry the page reads (`surfaceCellRecord.blocks`): block 0xa9b4 holds the viewer's, the player's, a drawn other and an undrawn built cell. */
function registry(): Registry {
  const meshes = new Map<number, { visible: boolean }>([
    [VIEWER_CELL & 0xffff, { visible: true }], [PLAYER_CELL & 0xffff, { visible: true }], [DRAWN_OTHER & 0xffff, { visible: true }], [UNDRAWN_BUILT & 0xffff, { visible: false }],
  ]);
  return new Map([[BLOCK, { meshes, stabSet: new Set<number>() }]]);
}

interface Fake { system: { readonly ownerCellId: number; readonly passCellId: number }; node: ParticleNode }
/** A server object's emitter: the record's `emitterCell` is both its judged owner cell and its pass cell (a projectile stamps 0). */
function serverObject(cell: number): Fake {
  const rec = new ObjectRecord();
  rec.emitterCell = cell >>> 0;
  return fake(makeRecordEmitterFrameSource(rec, { x: 0, y: 0, z: 0 }, NO_PART));
}
/** A cell stab's script anchor: no judged owner cell, a pass cell (`ObjectRecord.passCell`, set by EnvCellRenderer.createCellAnchors). */
function stabAnchor(cell: number): Fake {
  const rec = new ObjectRecord();
  rec.passCell = cell >>> 0;
  return fake(makeRecordEmitterFrameSource(rec, { x: 0, y: 0, z: 0 }, NO_PART, false));
}
function fake(src: ReturnType<typeof makeRecordEmitterFrameSource>): Fake {
  // the same two getters `ParticleSystem` has, over the real frame source
  return { system: { get ownerCellId() { return src.ownerCell?.() ?? 0; }, get passCellId() { return src.passCell?.() ?? 0; } }, node: new ParticleNode() };
}

interface Run { gate: UnreachedEmitters; seen: Map<ParticleNode, boolean>; floodAsked: number; playerAsked: number }
function gateOver(emitters: Fake[], opts: { flood?: ReadonlySet<number> | null; reg?: Registry; playerCell?: number } = {}): Run {
  const reg = opts.reg ?? registry();
  const run: Run = { gate: null as never, seen: new Map(), floodAsked: 0, playerAsked: 0 };
  const source: EmitterSource = { forEachSystem: (visit) => { for (const e of emitters) visit(e.system, e.node); } };
  run.gate = new UnreachedEmitters({
    emitters: () => source,
    floodCells: () => { run.floodAsked++; return opts.flood ?? null; },
    cellDrawn: (cellId) => objectCellDrawn(cellId, null, reg),
    playerCell: () => { run.playerAsked++; return opts.playerCell ?? 0; },
  });
  return run;
}
/** Draw once and record each emitter node's `visible` as the world draw sees it. */
function drawSeen(run: Run, emitters: Fake[], indoorView: boolean): boolean[] {
  setUnreachedEmittersOverride(true);
  let seen: boolean[] = [];
  run.gate.draw(CAMERA, indoorView, () => { seen = emitters.map((e) => e.node.visible); });
  return seen;
}

describe('the surface indoor view hides the emitters of cells the frame does not draw', () => {
  it('a server object\'s emitter (the portal) in a cell with no slot, and one in a built but undrawn cell, is hidden for the draw', () => {
    const es = [serverObject(UNBUILT), serverObject(UNDRAWN_BUILT)];
    expect(drawSeen(gateOver(es), es, true)).toEqual([false, false]);
  });

  it('a stab anchor\'s emitter (the lamp) in an undrawn cell is hidden for the draw', () => {
    const es = [stabAnchor(UNDRAWN_BUILT), stabAnchor(UNBUILT)];
    expect(drawSeen(gateOver(es), es, true)).toEqual([false, false]);
  });

  it('the emitters of every cell the frame draws stay: the viewer\'s, the player\'s, and another building\'s drawn cell (acgl2 draws it with the landscape)', () => {
    const es = [serverObject(VIEWER_CELL), serverObject(PLAYER_CELL), serverObject(DRAWN_OTHER), stabAnchor(VIEWER_CELL), stabAnchor(PLAYER_CELL), stabAnchor(DRAWN_OTHER)];
    expect(drawSeen(gateOver(es, { playerCell: PLAYER_CELL }), es, true)).toEqual([true, true, true, true, true, true]);
  });

  it('an emitter with no cell, in an outdoor land cell, or in a block the registry does not hold is never hidden', () => {
    const es = [serverObject(0), stabAnchor(0), serverObject(LAND_CELL), serverObject(UNREGISTERED), stabAnchor(UNREGISTERED)];
    expect(drawSeen(gateOver(es), es, true)).toEqual([true, true, true, true, true]);
  });

  it('a mixed frame: only the emitters of the undrawn cells go, the rest stay', () => {
    const es = [serverObject(UNBUILT), serverObject(VIEWER_CELL), stabAnchor(UNDRAWN_BUILT), stabAnchor(DRAWN_OTHER), serverObject(DRAWN_OTHER), serverObject(UNDRAWN_BUILT)];
    expect(drawSeen(gateOver(es), es, true)).toEqual([false, true, false, true, true, false]);
  });

  it('the hide is for the draw only: every node is visible again afterwards, and a node its owner had hidden stays hidden', () => {
    const es = [serverObject(UNBUILT), serverObject(VIEWER_CELL), serverObject(DRAWN_OTHER)];
    es[2].node.visible = false; // the owner's own hide
    const run = gateOver(es);
    drawSeen(run, es, true);
    expect(es.map((e) => e.node.visible)).toEqual([true, true, false]);
    expect(run.gate.stats.hiddenLast).toBe(1);
  });

  it('a throwing draw still gives the nodes back', () => {
    const es = [serverObject(UNBUILT)];
    const run = gateOver(es);
    setUnreachedEmittersOverride(true);
    expect(() => run.gate.draw(CAMERA, true, () => { throw new Error('boom'); })).toThrow('boom');
    expect(es[0].node.visible).toBe(true);
  });

  it('a block the cell feed reads as drawn is a drawn cell: the same slots, so the gate and acgl2 agree (a slot made visible after the first frame draws)', () => {
    const reg = registry();
    const es = [serverObject(UNDRAWN_BUILT)];
    const run = gateOver(es, { reg });
    expect(drawSeen(run, es, true)).toEqual([false]);
    reg.get(BLOCK)!.meshes.get(UNDRAWN_BUILT & 0xffff)!.visible = true;
    expect(drawSeen(run, es, true)).toEqual([true]);
  });

  it('the dungeon rules are not applied to the indoor view: the flood and the player\'s cell are not even asked, and a flood that excludes a drawn cell hides nothing there', () => {
    const es = [serverObject(DRAWN_OTHER)];
    const run = gateOver(es, { flood: new Set<number>([0x999]), playerCell: PLAYER_CELL });
    expect(drawSeen(run, es, true)).toEqual([true]);
    expect(run.floodAsked).toBe(0);
    expect(run.playerAsked).toBe(0);
  });

  it('the page switch off (`?unreachedemitters=0`) leaves the indoor view alone', () => {
    const es = [serverObject(UNBUILT)];
    const run = gateOver(es);
    setUnreachedEmittersOverride(false);
    let seen = true;
    run.gate.draw(CAMERA, true, () => { seen = es[0].node.visible; });
    expect(seen).toBe(true);
  });
});

describe('outdoor frames and dungeons judge as they did', () => {
  it('outdoors a server object in an undrawn cell is hidden, and a stab anchor (owner cell 0) is never judged', () => {
    const es = [serverObject(UNDRAWN_BUILT), serverObject(DRAWN_OTHER), stabAnchor(UNDRAWN_BUILT)];
    expect(drawSeen(gateOver(es), es, false)).toEqual([false, true, true]);
  });

  it('outside the indoor view the flood and the player\'s cell are asked, and the flood decides a cell the registry holds no answer for', () => {
    const reached = 0xa9b60201, unreached = 0xa9b60202; // a block the registry does not hold: only the flood judges these
    const es = [serverObject(reached), serverObject(unreached)];
    const run = gateOver(es, { flood: new Set<number>([0x201]), playerCell: 0 });
    expect(drawSeen(run, es, false)).toEqual([true, false]);
    expect(run.floodAsked).toBe(1);
    expect(run.playerAsked).toBe(1);
    // the same emitters in the indoor view: the flood is not consulted, so neither is hidden
    expect(drawSeen(gateOver(es, { flood: new Set<number>([0x201]) }), es, true)).toEqual([true, true]);
  });

  it('the judged cell: the owner cell outdoors, the pass cell in the indoor view', () => {
    const owner = { ownerCellId: 0, passCellId: UNDRAWN_BUILT };
    expect(judgedEmitterCell(false, owner)).toBe(0);
    expect(judgedEmitterCell(true, owner)).toBe(UNDRAWN_BUILT);
    expect(judgedEmitterCell(false, { ownerCellId: VIEWER_CELL, passCellId: VIEWER_CELL })).toBe(VIEWER_CELL);
  });

  it('emitterCellHidden with no flood: an undrawn interior cell hides, a land cell and cell 0 never', () => {
    const drawn = (c: number): boolean | undefined => (c === VIEWER_CELL ? true : c === UNDRAWN_BUILT ? false : undefined);
    expect(emitterCellHidden(UNDRAWN_BUILT, null, drawn, 0)).toBe(true);
    expect(emitterCellHidden(VIEWER_CELL, null, drawn, 0)).toBe(false);
    expect(emitterCellHidden(LAND_CELL, null, drawn, 0)).toBe(false);
    expect(emitterCellHidden(0, null, drawn, 0)).toBe(false);
  });
});

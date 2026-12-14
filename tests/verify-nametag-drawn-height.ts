/**
 * C1b-3f-2 - the nametag's drawn height from the figure itself (scene/NametagHeight.ts: figureBoundsAc with `drawnOnly`), three-free.
 *
 * It replaces `Box3.setFromObject` over the live three mesh. Three halves. (1) The synthetic half pins the rule on hand-made Setups: only the drawn parts count (a dormant
 * placeholder adds nothing, an anchored part is never dormant), the placement key stands in for missing frames, the 0.3 floor, 0 while nothing is readable, and the first-sight
 * keeping per guid. (2) The golden half compares the new height with the P1c goldens (tests/fixtures/nametag-height-golden.json, frozen from the old Box3 path over real dats at a
 * recorded sha: the 18 rest-frame setups, the non-zero placement, the bare control and the two held-item cases) within 1e-5. (3) The held items: each copy on the object's record
 * adds its item's parts at the composed pose, as the live mesh's held children did (the two held goldens rise above the head and must match; without them they equal the control).
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { DatDatabase } from '../packages/dat-parser/src/DatDatabase.js';
import { noteDatMiss } from '../packages/dat-parser/src/streaming/DatMiss.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { GfxObj } from '../packages/dat-parser/src/file-types/GfxObj.js';
import { GfxObjDegradeInfo } from '../packages/dat-parser/src/file-types/GfxObjDegradeInfo.js';
import { SetupModel } from '../packages/dat-parser/src/file-types/SetupModel.js';
import { Surface, SurfaceType } from '../packages/dat-parser/src/file-types/Surface.js';
import { figureBoundsAc, gfxObjLocalBox, type FigureDegrade, type FigureHeld, type GfxObjBoxLookup } from '../packages/world-geom/src/figureBounds.js';
import { PLACEMENT_RESTING } from '../packages/world-geom/src/SetupModelGroup.js';
import { chainNeverDraws } from '../packages/world-geom/src/degrade.js';
import { buildGfxObjGeometry } from '../packages/world-geom/src/GfxObjMesh.js';
import { ObjectRecord } from '../packages/world-geom/src/records/objectRecord.js';
import { holdCopyRecord, dropHeldRecordsOf } from '../packages/renderer/src/models/HeldRecords.js';
import { createFigureBoundsSource, type FigureBoundsSource } from '../packages/renderer/src/ui/ExamineFigureBounds.js';
import { ExamineFigurePoser } from '../packages/renderer/src/ui/ExamineFigurePose.js';
import { NametagHeights, NAMETAG_MIN_DRAWN_HEIGHT, heldFiguresOf, nametagDegrade } from '../packages/renderer/src/scene/NametagHeight.js';
import { nametagObjectHeight } from '../packages/renderer/src/scene/Nametags.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';

const Q0 = { x: 0, y: 0, z: 0, w: 1 };
const frame = (x: number, y: number, z: number) => ({ origin: { x, y, z }, orientation: Q0 });

/** A Setup of `parts` (GfxObj ids) with placement frames per key (AC axes) and optional holding locations. */
function setupOf(parts: number[], placements: Record<number, Array<ReturnType<typeof frame>>>, holding: Array<[number, number]> = []) {
  return {
    parts, placementFrames: new Map(Object.entries(placements).map(([k, v]) => [Number(k), { frames: v }])), defaultScale: [], parentIndex: [],
    holdingLocations: new Map(holding.map(([loc, partId]) => [loc, { partId, frame: frame(0, 0, 0) }])), connectionPoints: new Map(),
  } as never;
}

describe('NametagHeights (synthetic)', () => {
  // Geometry boxes [minX, minY, minZ, maxX, maxY, maxZ] in the geometry's own axes: y is AC z (up).
  const BODY = 0x01000001, HEAD = 0x01000002, PLACEHOLDER = 0x01000003;
  const table: Record<number, number[]> = { [BODY]: [-0.5, 0, -0.25, 0.5, 1.5, 0.25], [HEAD]: [-0.2, 0, -0.2, 0.2, 0.4, 0.2], [PLACEHOLDER]: [0, 0, 0, 0.05, 3, 0.05] };
  const gfxBox: GfxObjBoxLookup = (id, o) => { const b = table[id]; if (!b) return false; for (let i = 0; i < 6; i++) o[i] = b[i]; return true; };
  const degrade: FigureDegrade = { chainFor: () => null, neverDrawn: (id) => id === PLACEHOLDER };
  // placement PLACEMENT_RESTING (Resting): body at the origin, head 1.5 up, a placeholder 3 tall at the origin. placement 0: the body 1 m up (so the key picks the pose).
  const setup = setupOf([BODY, HEAD, PLACEHOLDER], { [PLACEMENT_RESTING]: [frame(0, 0, 0), frame(0, 0, 1.5), frame(0, 0, 0)], 0: [frame(0, 0, 1), frame(0, 0, 2.5), frame(0, 0, 1)] });
  const source = (s = setup, g: FigureDegrade | null = degrade): FigureBoundsSource => createFigureBoundsSource({ loadSetup: () => s, geometryOf: (id) => { const b = table[id]; return b ? { positions: [b[0], b[1], b[2], b[3], b[4], b[5]], indices: [0, 1, 0] } : null; }, degrade: g });
  const heights = (s = setup, g: FigureDegrade | null = degrade) => new NametagHeights(source(s, g));

  it('the top of the drawn parts above the origin: the head part on the body (1.5 + 0.4)', () => {
    expect(heights().measure(1, 1, null, null, PLACEMENT_RESTING)).toBeCloseTo(1.9, 9);
  });
  it('a dormant placeholder part adds nothing (its 3 m would be the top); without drawnOnly semantics (no neverDrawn) it counts', () => {
    expect(heights().measure(1, 1, null, null, PLACEMENT_RESTING)).toBeLessThan(2);
    expect(heights(setup, { chainFor: () => null }).measure(1, 1, null, null, PLACEMENT_RESTING)).toBeCloseTo(3, 9);
  });
  it('an anchored part (a holding location sits on it) is never dormant', () => {
    const anchored = setupOf([BODY, HEAD, PLACEHOLDER], { [PLACEMENT_RESTING]: [frame(0, 0, 0), frame(0, 0, 1.5), frame(0, 0, 0)] }, [[1, 2]]);
    expect(heights(anchored).measure(1, 1, null, null, PLACEMENT_RESTING)).toBeCloseTo(3, 9);
  });
  it('an ObjDesc part change swaps the part: the placeholder made the head, the head made a placeholder', () => {
    const swapped = new Map([[1, PLACEHOLDER], [2, HEAD]]);
    const desc = { animPartChanges: Array.from(swapped, ([partIndex, partId]) => ({ partIndex, partId })) };
    // part 1 is now the placeholder (dormant), part 2 the head at the origin: top 0.4, above the 0.3 floor
    expect(heights().measure(1, 1, desc, null, PLACEMENT_RESTING)).toBeCloseTo(1.5, 9); // the body's 1.5 is still the top
  });
  it('the placement key stands where the frames do not; a missing key falls back to Default (0)', () => {
    expect(heights().measure(1, 1, null, null, 0)).toBeCloseTo(2.9, 9);
    expect(heights().measure(1, 1, null, null, 7)).toBeCloseTo(2.9, 9);
  });
  it('live part frames win over the placement', () => {
    const frames = [frame(0, 0, 0.5), frame(0, 0, 0.5), frame(0, 0, 0)];
    expect(heights().measure(1, 1, null, frames, PLACEMENT_RESTING)).toBeCloseTo(2.0, 9); // body 0.5 + 1.5 = 2.0; the head 0.5 + 0.4 = 0.9
  });
  it('ObjScale scales the height; the floor is 0.3; the object is never below its origin', () => {
    expect(heights().measure(1, 2, null, null, PLACEMENT_RESTING)).toBeCloseTo(3.8, 9);
    const low = setupOf([HEAD], { [PLACEMENT_RESTING]: [frame(0, 0, -5)] });
    expect(heights(low).measure(1, 1, null, null, PLACEMENT_RESTING)).toBe(NAMETAG_MIN_DRAWN_HEIGHT);
  });
  it('0 while nothing is drawn or a GfxObj is not readable yet; the caller measures again', () => {
    const nothing = setupOf([PLACEHOLDER], { [PLACEMENT_RESTING]: [frame(0, 0, 0)] });
    expect(heights(nothing).measure(1, 1, null, null, PLACEMENT_RESTING)).toBe(0);
    const unreadable = createFigureBoundsSource({ loadSetup: () => setup, geometryOf: () => null, degrade });
    expect(new NametagHeights(unreadable).measure(1, 1, null, null, PLACEMENT_RESTING)).toBe(0);
    expect(new NametagHeights(createFigureBoundsSource({ loadSetup: () => null, geometryOf: () => null, degrade })).measure(1, 1, null, null, PLACEMENT_RESTING)).toBe(0);
  });
  it('the first non-empty height per guid is kept whatever the pose becomes; an empty one is not kept', () => {
    const h = heights();
    let frames: unknown = null;
    let reads = 0;
    const of = (guid: number, placement: number) => h.heightOf(guid, 1, 1, null, () => { reads++; return frames as never; }, placement);
    expect(of(5, PLACEMENT_RESTING)).toBeCloseTo(1.9, 9);
    frames = [frame(0, 0, 9), frame(0, 0, 9), frame(0, 0, 0)];
    expect(of(5, 0)).toBeCloseTo(1.9, 9);
    expect(reads).toBe(1); // the second call never reads the frames
    expect(of(6, PLACEMENT_RESTING)).toBeCloseTo(10.5, 9); // another guid measures its own, at the frames it has now (body 9 + 1.5)
    const none = new NametagHeights(createFigureBoundsSource({ loadSetup: () => null, geometryOf: () => null, degrade }));
    expect(none.heightOf(9, 1, 1, null, () => null, PLACEMENT_RESTING)).toBe(0);
    expect(none.heightOf(9, 1, 1, null, () => null, PLACEMENT_RESTING)).toBe(0);
  });
  it('a held item adds its parts at the holding location: a 2 m staff held at the hand rises above the head; the holder\'s ObjScale scales the hold; none, or an unknown location, adds nothing', () => {
    const STAFF = 0x01000004;
    table[STAFF] = [-0.05, 0, -0.05, 0.05, 2, 0.05];
    const holder = setupOf([BODY, HEAD, PLACEHOLDER], { [PLACEMENT_RESTING]: [frame(0, 0, 0), frame(0, 0, 1.5), frame(0, 0, 0)] }, [[1, 0]]); // location 1 on the body part
    const item = setupOf([STAFF], { [PLACEMENT_RESTING]: [frame(0, 0, 0)] });
    const staff = (loc: number, objScale = 1): FigureHeld => ({ setup: item, objScale, placement: PLACEMENT_RESTING, loc });
    const h = heights(holder);
    expect(h.measure(1, 1, null, null, PLACEMENT_RESTING)).toBeCloseTo(1.9, 9);
    expect(h.measure(1, 1, null, null, PLACEMENT_RESTING, () => [staff(1)])).toBeCloseTo(2, 9); // the staff stands on the body part's origin: 2.0
    expect(h.measure(1, 1, null, null, PLACEMENT_RESTING, () => [staff(1, 2)])).toBeCloseTo(4, 9); // the item's own scale
    expect(h.measure(1, 2, null, null, PLACEMENT_RESTING, () => [staff(1)])).toBeCloseTo(3.8, 9); // the holder's scale carries the hold; the item is not scaled by it (its offset and scale are divided back)
    expect(h.measure(1, 1, null, null, PLACEMENT_RESTING, () => [staff(7)])).toBeCloseTo(1.9, 9); // a location the holder does not have
    expect(h.measure(1, 1, null, null, PLACEMENT_RESTING, () => [])).toBeCloseTo(1.9, 9);
  });
  it('heldFiguresOf reads the copies on a record: their Setup, ObjScale, placement (Resting when none) and location; a copy with no readable Setup or no info is left out', () => {
    const item = setupOf([BODY], { [PLACEMENT_RESTING]: [frame(0, 0, 0)] });
    const holder = new ObjectRecord();
    expect(heldFiguresOf(holder, () => item)).toBeUndefined();
    holdCopyRecord(holder, {}, 11, 3, NaN, { setupId: 0x02000011, objScale: 1.5 });
    holdCopyRecord(holder, {}, 12, 4, 0x41, { setupId: 0x02000012, objScale: 1 });
    holdCopyRecord(holder, {}, 13, 5, NaN); // filed without info
    const got = heldFiguresOf(holder, (id) => (id === 0x02000011 || id === 0x02000012 ? item : null))!;
    expect(got.map((g) => [g.loc, g.objScale, g.placement])).toEqual([[3, 1.5, PLACEMENT_RESTING], [4, 1, 0x41]]);
    expect(heldFiguresOf(holder, () => null)).toBeUndefined();
    expect(heldFiguresOf(null, () => item)).toBeUndefined();
    dropHeldRecordsOf(holder);
  });
  it('drawnOnly follows the elision switch: with part elision off the world mesh builds the placeholder, so it counts (nametagDegrade)', () => {
    expect(heights(setup, nametagDegrade(degrade, () => true)).measure(1, 1, null, null, PLACEMENT_RESTING)).toBeCloseTo(1.9, 9);
    expect(heights(setup, nametagDegrade(degrade, () => false)).measure(1, 1, null, null, PLACEMENT_RESTING)).toBeCloseTo(3, 9);
    let on = false;
    const live = heights(setup, nametagDegrade(degrade, () => on)); // read at each measure, not once
    expect(live.measure(1, 1, null, null, PLACEMENT_RESTING)).toBeCloseTo(3, 9);
    on = true;
    expect(live.measure(1, 1, null, null, PLACEMENT_RESTING)).toBeCloseTo(1.9, 9);
  });
  it('a streamed file that misses while the box is read leaves the height unfinished: 0, not kept, measured again (a degrade chain, a held item\'s Setup)', () => {
    let miss = true;
    const chainMiss: FigureDegrade = { chainFor: () => { if (miss) noteDatMiss(); return null; }, neverDrawn: degrade.neverDrawn };
    const h = heights(setup, chainMiss);
    expect(h.heightOf(1, 1, 1, null, () => null, PLACEMENT_RESTING)).toBe(0);
    miss = false;
    expect(h.heightOf(1, 1, 1, null, () => null, PLACEMENT_RESTING)).toBeCloseTo(1.9, 9); // measured again, then kept
    miss = true;
    expect(h.heightOf(1, 1, 1, null, () => null, PLACEMENT_RESTING)).toBeCloseTo(1.9, 9); // kept: no measure, no miss
    // a miss while the held list is built (heldFiguresOf asks for the item's Setup)
    const h2 = heights();
    const held = () => { noteDatMiss(); return undefined; };
    expect(h2.measure(1, 1, null, null, PLACEMENT_RESTING, held)).toBe(0);
    expect(h2.heightOf(2, 1, 1, null, () => null, PLACEMENT_RESTING, held)).toBe(0);
    expect(h2.heightOf(2, 1, 1, null, () => null, PLACEMENT_RESTING)).toBeCloseTo(1.9, 9); // nothing was kept for guid 2
  });
  it('feeds the nametag rule: the taller of the drawn height and the physics height', () => {
    expect(nametagObjectHeight(1.0, heights().measure(1, 1, null, null, PLACEMENT_RESTING))).toBeCloseTo(1.9, 9);
    expect(nametagObjectHeight(2.5, heights().measure(1, 1, null, null, PLACEMENT_RESTING))).toBe(2.5);
  });
  it('the options are the nametag\'s alone: the examine call (no options) still counts the placeholder at the resting placement', () => {
    const out = new Float64Array(6);
    expect(source()({ setupId: 1, objScale: 1 }, null, 0, out)).toBe(true);
    expect(out[5]).toBeCloseTo(3, 9);
    figureBoundsAc(setup, null, null, 1, 0, gfxBox, degrade, out, { drawnOnly: true });
    expect(out[5]).toBeCloseTo(1.9, 9);
  });
});

interface GoldenCase { label: string; setupId: number; objScale: number; partChanges: Array<[number, number]>; motionTableId: number | null; frames: boolean; placement?: number; held?: unknown; empty: boolean; height: number }
const golden = JSON.parse(readFileSync(resolve(__dirname, 'fixtures/nametag-height-golden.json'), 'utf8')) as { cases: GoldenCase[]; generationSha: string; source: string };

describe('the P1c nametag goldens are frozen data (their generator is gone)', () => {
  it('records the sha they were generated at, where the deleted generator can be run to regenerate them', () => {
    // C1b-3f-2 deleted tools/wg-nametag-golden-gen.ts and the Box3 half of tests/_harness/p1ThreeGoldenSources.ts: the old three path lives only in git history. To regenerate or audit the
    // goldens, check out `generationSha` and run `npx tsx tools/wg-nametag-golden-gen.ts --sha=<it> --check` there; this branch cannot.
    expect(golden.generationSha).toMatch(/^[0-9a-f]{40}$/);
    expect(golden.source).toContain(golden.generationSha);
    expect(golden.source).toContain('tools/wg-nametag-golden-gen.ts');
  });
});

describe.skipIf(!existsSync(DAT_PATHS.portal))('the drawn height against the P1c goldens (the old Box3 path, real portal dat)', () => {
  let portal: DatDatabase;
  let poser: ExamineFigurePoser;
  const setups = new Map<number, SetupModel>();
  const geoms = new Map<number, ReturnType<typeof buildGfxObjGeometry> | null>();
  const chains = new Map<number, { levelIds: number[]; degrades: Array<{ gfxObjId: number; minDist: number; idealDist: number; maxDist: number }> } | null>();
  const never = new Map<number, boolean>();

  const geometryOf = (id: number) => {
    if (geoms.has(id)) return geoms.get(id)!;
    const data = portal.getFileData(id);
    const g = data ? buildGfxObjGeometry(new GfxObj(new DatReader(data))) : null;
    geoms.set(id, g);
    return g;
  };
  const chainOf = (id: number) => {
    if (chains.has(id)) return chains.get(id)!;
    let chain: { levelIds: number[]; degrades: Array<{ gfxObjId: number; minDist: number; idealDist: number; maxDist: number }> } | null = null;
    const data = portal.getFileData(id);
    if (data) {
      const gfx = new GfxObj(new DatReader(data));
      const info = gfx.didDegrade ? portal.getFileData(gfx.didDegrade) : null;
      if (info) {
        const parsed = GfxObjDegradeInfo.read(new DatReader(info));
        if (parsed.degrades.length > 0) chain = { levelIds: parsed.degrades.map((l) => (l.gfxObjId === 0xffffffff ? 0 : l.gfxObjId)), degrades: parsed.degrades };
      }
    }
    chains.set(id, chain);
    return chain;
  };
  /** Every surface of the GfxObj is fully translucent (DegradeLod.drawsNothing). */
  const drawsNothing = (id: number): boolean => {
    const data = portal.getFileData(id);
    if (!data) return false;
    const gfx = new GfxObj(new DatReader(data));
    if (gfx.surfaces.length === 0) return false;
    for (const sid of gfx.surfaces) {
      const sd = portal.getFileData(sid);
      if (!sd) return false;
      const s = Surface.read(new DatReader(sd));
      if ((s.type & SurfaceType.Translucent) === 0 || s.translucency < 1) return false;
    }
    return true;
  };
  /** DegradeLod.neverDrawn, three-free: a chain the distance walk never reaches and whose levels all draw nothing. */
  const degrade: FigureDegrade = {
    chainFor: chainOf,
    neverDrawn: (id) => {
      let k = never.get(id);
      if (k === undefined) {
        const c = chainOf(id);
        k = !!c && chainNeverDraws(c.degrades as never) && c.levelIds.every((l) => l === 0 || drawsNothing(l));
        never.set(id, k);
      }
      return k;
    },
  };
  const loadSetup = (id: number) => {
    let s = setups.get(id);
    if (!s) { s = new SetupModel(new DatReader(portal.getFileData(id)!)); setups.set(id, s); }
    return s;
  };

  beforeAll(() => { portal = openDat(DAT_PATHS.portal); poser = new ExamineFigurePoser(portal); });

  /** The held list the host builds from the record's copy: the golden's item at the holder's lowest holding location, built at Resting. */
  const heldOf = (c: GoldenCase): FigureHeld[] | undefined => {
    const h = c.held as { itemSetupId: number; itemObjScale: number } | undefined;
    if (!h) return undefined;
    return [{ setup: loadSetup(h.itemSetupId), objScale: h.itemObjScale, placement: PLACEMENT_RESTING, loc: Math.min(...loadSetup(c.setupId).holdingLocations.keys()) }];
  };
  const heightOf = (c: GoldenCase, drawnOnlySource = createFigureBoundsSource({ loadSetup, geometryOf, degrade }), withHeld = true): number => {
    const frames = c.frames && c.motionTableId ? poser.restFrames(c.motionTableId) : null;
    expect(!!frames, `${c.label}: the rest frames exist exactly when the golden had them`).toBe(c.frames);
    const desc = { animPartChanges: c.partChanges.map(([partIndex, partId]) => ({ partIndex, partId })) };
    return new NametagHeights(drawnOnlySource).measure(c.setupId, c.objScale, desc, frames, c.placement ?? PLACEMENT_RESTING, withHeld ? () => heldOf(c) : undefined);
  };
  const isHeld = (c: GoldenCase) => c.held !== undefined;

  it('the corpus is the whole fixture: 22 cases, 2 of them held-item cases', () => {
    expect(golden.cases.length).toBe(22);
    expect(golden.cases.filter(isHeld).length).toBe(2);
    expect(golden.cases.some((c) => c.placement !== undefined && c.placement !== PLACEMENT_RESTING)).toBe(true);
  });

  for (const c of golden.cases) {
    it(`${c.label}: the figure's drawn height matches the old Box3 height within 1e-5`, () => {
      const got = heightOf(c);
      expect(Math.abs(got - c.height), `${c.label}: got ${got} want ${c.height}`).toBeLessThan(1e-5);
    });
  }

  it('the held-item goldens rise above the head (the control is lower), and the figure without its held copies is the control: dropping the copies cannot pass', () => {
    const control = golden.cases.find((c) => c.label.startsWith('control: human female'))!;
    expect(golden.cases.filter(isHeld).length).toBe(2);
    for (const c of golden.cases.filter(isHeld)) {
      expect(c.height, `${c.label}: the golden rises above the control`).toBeGreaterThan(control.height + 0.5);
      expect(Math.abs(heightOf(c, undefined, false) - control.height), `${c.label} without its copy`).toBeLessThan(1e-5);
      expect(Math.abs(heightOf(c) - c.height), c.label).toBeLessThan(1e-5);
    }
  });

  it('positive control: counting the dormant placeholder parts (no neverDrawn) moves some case off its golden', () => {
    const counting = createFigureBoundsSource({ loadSetup, geometryOf, degrade: { chainFor: chainOf } });
    let worst = 0;
    for (const c of golden.cases.filter((x) => !isHeld(x))) worst = Math.max(worst, Math.abs(heightOf(c, counting) - c.height));
    expect(worst).toBeGreaterThan(1e-3);
  });

  it('every golden case with a drawn part has a height of at least 0.3 here as there', () => {
    for (const c of golden.cases.filter((x) => !x.empty)) expect(heightOf(c)).toBeGreaterThanOrEqual(NAMETAG_MIN_DRAWN_HEIGHT);
  });

  it('gfxObjLocalBox is the box the heights read (a GfxObj with no triangles draws nothing)', () => {
    const lookup: GfxObjBoxLookup = (id, o) => { const g = geometryOf(id); return !!g && gfxObjLocalBox(g, o); };
    expect(lookup(0x010001ec, new Float64Array(6))).toBe(true);
  });
});

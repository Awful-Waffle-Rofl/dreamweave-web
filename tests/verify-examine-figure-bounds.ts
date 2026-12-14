/**
 * C1b-2b - the examine portrait's framing box from the figure itself (world-geom figureBounds.ts, ui/ExamineFigureBounds.ts), three-free.
 *
 * Two halves. The synthetic half pins the rule on hand-made Setups: the heading and ObjScale about the origin, the seed at the origin, AC axes, the frame / placement
 * fallback, an ObjDesc part change, a GfxObj that draws nothing (its part and its level 0 add nothing), the degrade level-0 GfxObj counted beside the part's own. The dat half
 * compares against goldens frozen from the OLD path (a clone of the live mesh boxed with Box3.setFromObject, tests/fixtures/examine-figure-box-golden.json) over the real portal
 * dat, within 1e-5, for humans, creatures, ObjScale != 1, an ObjDesc part change, alternate setups and the setups whose never-drawn parts the old clone had to restore.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { DatDatabase } from '../packages/dat-parser/src/DatDatabase.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { GfxObj } from '../packages/dat-parser/src/file-types/GfxObj.js';
import { GfxObjDegradeInfo } from '../packages/dat-parser/src/file-types/GfxObjDegradeInfo.js';
import { SetupModel } from '../packages/dat-parser/src/file-types/SetupModel.js';
import { figureBoundsAc, gfxObjLocalBox, type FigureDegrade, type GfxObjBoxLookup } from '../packages/world-geom/src/figureBounds.js';
import { buildGfxObjGeometry } from '../packages/world-geom/src/GfxObjMesh.js';
import { createFigureBoundsSource } from '../packages/renderer/src/ui/ExamineFigureBounds.js';
import { ExamineFigurePoser } from '../packages/renderer/src/ui/ExamineFigurePose.js';
import { EXAMINE_HEADING_DEG, examineCameraPosition } from '../packages/renderer/src/ui/CreatureViewCamera.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';

const ID = { x: 0, y: 0, z: 0 };
const Q0 = { x: 0, y: 0, z: 0, w: 1 };
const frame = (x: number, y: number, z: number, q = Q0) => ({ origin: { x, y, z }, orientation: q });

/** A Setup of `parts` (GfxObj ids) at the placement frames `rest` (AC axes), with optional per-part scale. */
function setupOf(parts: number[], rest: Array<ReturnType<typeof frame>>, scales: Array<{ x: number; y: number; z: number }> = []) {
  return {
    parts, placementFrames: new Map([[0x65, { frames: rest }]]), defaultScale: scales, parentIndex: [],
    holdingLocations: new Map(), connectionPoints: new Map(),
  } as never;
}

/** A GfxObj box lookup over [minX, minY, minZ, maxX, maxY, maxZ] in the geometry's own axes (AC x, z, y). */
function boxes(table: Record<number, number[]>): GfxObjBoxLookup {
  return (id, out) => {
    const b = table[id];
    if (!b) return false;
    for (let i = 0; i < 6; i++) out[i] = b[i];
    return true;
  };
}

const run = (setup: never, pc: Map<number, number> | null, frames: unknown, scale: number, heading: number, lookup: GfxObjBoxLookup, degrade: FigureDegrade | null = null) => {
  const out = new Float64Array(6);
  const any = figureBoundsAc(setup, pc, frames as never, scale, heading, lookup, degrade, out);
  return { out: Array.from(out), any };
};
const near = (got: number[], want: number[], eps = 1e-7) => got.forEach((v, i) => expect(Math.abs(v - want[i]), `[${i}] ${got} vs ${want}`).toBeLessThan(eps));

describe('figureBoundsAc (synthetic)', () => {
  // One body part: 1 wide (x), 0.5 deep (AC y = geometry z), 2 tall (AC z = geometry y), standing on the origin.
  const BODY = 0x01000001;
  const body = boxes({ [BODY]: [-0.5, 0, -0.25, 0.5, 2, 0.25] });
  const one = setupOf([BODY], [frame(0, 0, 0)]);

  it('heading 0, scale 1: the part box in AC axes (geometry y is AC z, geometry z is AC y)', () => {
    near(run(one, null, null, 1, 0, body).out, [-0.5, -0.25, 0, 0.5, 0.25, 2]);
  });

  it('heading 180 turns the box about the vertical (x and AC y flip, z unchanged); a part off-centre moves with it', () => {
    const off = setupOf([BODY], [frame(0, 1, 0)]); // the part stands 1 m along AC +y: its y extent is 0.75..1.25, seeded down to the origin
    near(run(off, null, null, 1, 0, body).out, [-0.5, 0, 0, 0.5, 1.25, 2]);
    near(run(off, null, null, 1, 180, body).out, [-0.5, -1.25, 0, 0.5, 0, 2]);
  });

  it('a heading of 90 degrees turns x into AC y with the box widened accordingly (corners, not vertices)', () => {
    const r = run(one, null, null, 1, 90, body).out;
    // three rotates by +90 about y: x -> -z (AC y -> -y), z -> x.
    near(r, [-0.25, -0.5, 0, 0.25, 0.5, 2], 1e-12);
  });

  it('ObjScale scales the box about the origin, after the part frame', () => {
    const off = setupOf([BODY], [frame(0.2, 0.4, 0.1)]);
    const a = run(off, null, null, 1, 0, body).out, b = run(off, null, null, 1.5, 0, body).out;
    near(b, a.map((v) => v * 1.5), 1e-12);
  });

  it('the box is seeded at the origin: a figure wholly above and in front still reaches it', () => {
    const far = setupOf([BODY], [frame(3, 4, 5)]);
    const r = run(far, null, null, 1, 0, body).out;
    expect(r.slice(0, 3)).toEqual([0, 0, 0]);
    near(r.slice(3), [3.5, 4.25, 7]);
  });

  it('a part frame replaces the placement; a null or missing frame leaves the part at its placement', () => {
    const two = setupOf([BODY, BODY], [frame(0, 0, 0), frame(10, 0, 0)]);
    near(run(two, null, [frame(0, 0, 0), null] as never, 1, 0, body).out, [-0.5, -0.25, 0, 10.5, 0.25, 2]);
    near(run(two, null, [frame(0, 0, 0), frame(-10, 0, 0)] as never, 1, 0, body).out, [-10.5, -0.25, 0, 0.5, 0.25, 2]);
    near(run(two, null, [frame(0, 0, 0)] as never, 1, 0, body).out, [-0.5, -0.25, 0, 10.5, 0.25, 2]); // a short frame array
  });

  it('a part frame orientation turns the part (a quarter turn about AC z swaps its x and y extents)', () => {
    const s = Math.SQRT1_2;
    const turned = [frame(0, 0, 0, { x: 0, y: 0, z: s, w: s })];
    near(run(one, null, turned as never, 1, 0, body).out, [-0.25, -0.5, 0, 0.25, 0.5, 2], 1e-12);
  });

  it('an ObjDesc part change swaps the GfxObj the part uses', () => {
    const TALL = 0x01000002;
    const lookup = boxes({ [BODY]: [-0.5, 0, -0.25, 0.5, 2, 0.25], [TALL]: [-0.1, 0, -0.1, 0.1, 5, 0.1] });
    near(run(one, new Map([[0, TALL]]), null, 1, 0, lookup).out, [-0.1, -0.1, 0, 0.1, 0.1, 5]);
  });

  it('a part GfxObj that draws nothing adds nothing, and neither does its level 0; a figure with no geometry is false and the origin point', () => {
    const NONE = 0x01000003, LVL = 0x01000004;
    const lookup = boxes({ [BODY]: [-0.5, 0, -0.25, 0.5, 2, 0.25], [LVL]: [-9, 0, -9, 9, 9, 9] });
    const degrade: FigureDegrade = { chainFor: (id) => (id === NONE ? { levelIds: [LVL] } : null) };
    const r = run(setupOf([BODY, NONE], [frame(0, 0, 0), frame(0, 0, 0)]), null, null, 1, 0, lookup, degrade);
    near(r.out, [-0.5, -0.25, 0, 0.5, 0.25, 2]);
    const none = run(setupOf([NONE], [frame(1, 1, 1)]), null, null, 1, 0, lookup, degrade);
    expect(none).toEqual({ out: [0, 0, 0, 0, 0, 0], any: false });
  });

  it('the degrade chain\'s level 0 is counted beside the part\'s own GfxObj, only when it is another GfxObj and is not INVALID (0)', () => {
    const LVL = 0x01000005;
    const lookup = boxes({ [BODY]: [-0.5, 0, -0.25, 0.5, 2, 0.25], [LVL]: [-0.2, 0, -0.2, 0.2, 3, 0.2] });
    const own: FigureDegrade = { chainFor: () => ({ levelIds: [BODY, LVL] }) };
    const other: FigureDegrade = { chainFor: () => ({ levelIds: [LVL, BODY] }) };
    const invalid: FigureDegrade = { chainFor: () => ({ levelIds: [0, LVL] }) };
    near(run(one, null, null, 1, 0, lookup, null).out, [-0.5, -0.25, 0, 0.5, 0.25, 2]);
    near(run(one, null, null, 1, 0, lookup, own).out, [-0.5, -0.25, 0, 0.5, 0.25, 2]); // level 0 is the part's own: nothing more, and levels below 0 never count
    near(run(one, null, null, 1, 0, lookup, other).out, [-0.5, -0.25, 0, 0.5, 0.25, 3]);
    near(run(one, null, null, 1, 0, lookup, invalid).out, [-0.5, -0.25, 0, 0.5, 0.25, 2]);
  });

  it('gfxObjLocalBox: the box of every position, and false for a GfxObj with no triangle', () => {
    const out = new Float64Array(6);
    const positions = Float32Array.from([1, 2, 3, -1, 5, 0.5, 0, 0, 9]);
    expect(gfxObjLocalBox({ positions, indices: [0, 1, 2] }, out)).toBe(true);
    expect(Array.from(out)).toEqual([-1, 0, 0.5, 1, 5, 9]);
    out.fill(7);
    expect(gfxObjLocalBox({ positions, indices: [] }, out)).toBe(false);
    expect(Array.from(out)).toEqual([7, 7, 7, 7, 7, 7]);
  });

  it('the camera takes the box as the old clone gave it (examineCameraPosition of the AC-axes box)', () => {
    const r = run(one, null, null, 1, EXAMINE_HEADING_DEG, body).out;
    const cam = examineCameraPosition([r[0], r[1], r[2]], [r[3], r[4], r[5]], 120, 140);
    expect(cam[2]).toBeCloseTo(1, 9); // the box centre height
    expect(cam[1]).toBeLessThan(-2); // back far enough to fit a 2 m figure
  });
});

describe('createFigureBoundsSource (the host seam)', () => {
  const BODY = 0x01000001, TALL = 0x01000002;
  const table: Record<number, number[]> = { [BODY]: [-0.5, 0, -0.25, 0.5, 2, 0.25], [TALL]: [-0.1, 0, -0.1, 0.1, 5, 0.1] };
  let geometryReads = 0;
  const make = () => {
    geometryReads = 0;
    return createFigureBoundsSource({
      loadSetup: (id) => (id === 0x02000001 ? setupOf([BODY], [frame(0, 0, 0)]) : null),
      geometryOf: (id) => {
        geometryReads++;
        const b = table[id];
        // a two-vertex "geometry" whose swizzled box is b: (x, y, z) = geometry axes
        return b ? { positions: Float32Array.from([b[0], b[1], b[2], b[3], b[4], b[5]]), indices: [0, 1, 0] } : null;
      },
      degrade: null,
    });
  };
  const out = new Float64Array(6);

  it('boxes the figure from its Setup, ObjScale and the ObjDesc part changes; the GfxObj box is read once', () => {
    const src = make();
    expect(src({ setupId: 0x02000001, objScale: 2 }, null, 0, out)).toBe(true);
    near(Array.from(out), [-1, -0.5, 0, 1, 0.5, 4]);
    expect(src({ setupId: 0x02000001, objScale: 1, desc: { animPartChanges: [{ partIndex: 0, partId: TALL }] } }, null, 0, out)).toBe(true);
    near(Array.from(out), [-0.1, -0.1, 0, 0.1, 0.1, 5]);
    src({ setupId: 0x02000001 }, null, 0, out);
    expect(geometryReads).toBe(2); // BODY once, TALL once
  });

  it('no Setup, an unknown Setup, or no readable geometry is false (the view then stays empty)', () => {
    const src = make();
    expect(src({ setupId: 0 }, null, 0, out)).toBe(false);
    expect(src({ setupId: 0x02000999 }, null, 0, out)).toBe(false);
    expect(src({ setupId: 0x02000001, desc: { animPartChanges: [{ partIndex: 0, partId: 0x01009999 }] } }, null, 0, out)).toBe(false);
  });

  it('a GfxObj that was missing is read again on the next call (it is not kept)', () => {
    let have = false;
    const src = createFigureBoundsSource({
      loadSetup: () => setupOf([BODY], [frame(0, 0, 0)]),
      geometryOf: () => (have ? { positions: Float32Array.from([0, 0, 0, 1, 1, 1]), indices: [0, 1, 0] } : null),
      degrade: null,
    });
    expect(src({ setupId: 1 }, null, 0, out)).toBe(false);
    have = true;
    expect(src({ setupId: 1 }, null, 0, out)).toBe(true);
  });

  it('a 2-part Setup with one part not readable gives false (no smaller box), then true once it resolves; an empty GfxObj is not "not readable"', () => {
    const A = 0x01000a01, B = 0x01000a02, EMPTY = 0x01000a03;
    const resident = new Set<number>([A]);
    const geom = (id: number) => (id === A ? { positions: Float32Array.from([-1, 0, -1, 1, 2, 1]), indices: [0, 1, 0] }
      : id === B ? { positions: Float32Array.from([-3, 0, -3, 3, 4, 3]), indices: [0, 1, 0] }
      : id === EMPTY ? { positions: Float32Array.from([0, 0, 0, 9, 9, 9]), indices: [] } : null);
    const src = createFigureBoundsSource({
      loadSetup: () => setupOf([A, B, EMPTY], [frame(0, 0, 0), frame(0, 0, 0), frame(0, 0, 0)]),
      geometryOf: (id) => (id === EMPTY || resident.has(id) ? geom(id) : null),
      degrade: null,
    });
    expect(src({ setupId: 1 }, null, 0, out)).toBe(false); // B is not resident: the box of A alone would be wrong
    resident.add(B);
    expect(src({ setupId: 1 }, null, 0, out)).toBe(true); // EMPTY adds nothing and does not refuse the draw
    near(Array.from(out), [-3, -3, 0, 3, 3, 4]);
  });

  it('a degrade level-0 GfxObj that is not readable gives false too', () => {
    const P = 0x01000b01, L0 = 0x01000b02;
    let l0 = false;
    const src = createFigureBoundsSource({
      loadSetup: () => setupOf([P], [frame(0, 0, 0)]),
      geometryOf: (id) => (id === P || (id === L0 && l0) ? { positions: Float32Array.from([-1, 0, -1, 1, 2, 1]), indices: [0, 1, 0] } : null),
      degrade: { chainFor: (id) => (id === P ? { levelIds: [L0] } : null) },
    });
    expect(src({ setupId: 1 }, null, 0, out)).toBe(false);
    l0 = true;
    expect(src({ setupId: 1 }, null, 0, out)).toBe(true);
  });
});

interface GoldenCase { label: string; setupId: number; objScale: number; partChanges: Array<[number, number]>; motionTableId: number; frames: boolean; min: number[]; max: number[] }
const golden = JSON.parse(readFileSync(resolve(__dirname, 'fixtures/examine-figure-box-golden.json'), 'utf8')) as { headingDeg: number; cases: GoldenCase[] };

describe.skipIf(!existsSync(DAT_PATHS.portal))('figureBoundsAc against the old clone path\'s goldens (real portal dat)', () => {
  let portal: DatDatabase;
  let poser: ExamineFigurePoser;
  const setups = new Map<number, SetupModel>();
  const geoms = new Map<number, ReturnType<typeof buildGfxObjGeometry> | null>();
  const chains = new Map<number, { levelIds: number[] } | null>();

  const geometryOf = (id: number) => {
    if (geoms.has(id)) return geoms.get(id)!;
    const data = portal.getFileData(id);
    const g = data ? buildGfxObjGeometry(new GfxObj(new DatReader(data))) : null;
    geoms.set(id, g);
    return g;
  };
  /** DegradeLod.chainFor, three-free: the GfxObj's DIDDegrade info, its level ids with 0xffffffff as INVALID (0). */
  const degrade: FigureDegrade = {
    chainFor: (id) => {
      if (chains.has(id)) return chains.get(id)!;
      let chain: { levelIds: number[] } | null = null;
      const data = portal.getFileData(id);
      if (data) {
        const gfx = new GfxObj(new DatReader(data));
        const info = gfx.didDegrade ? portal.getFileData(gfx.didDegrade) : null;
        if (info) {
          const parsed = GfxObjDegradeInfo.read(new DatReader(info));
          if (parsed.degrades.length > 0) chain = { levelIds: parsed.degrades.map((l) => (l.gfxObjId === 0xffffffff ? 0 : l.gfxObjId)) };
        }
      }
      chains.set(id, chain);
      return chain;
    },
  };
  const loadSetup = (id: number) => {
    let s = setups.get(id);
    if (!s) { s = new SetupModel(new DatReader(portal.getFileData(id)!)); setups.set(id, s); }
    return s;
  };

  beforeAll(() => { portal = openDat(DAT_PATHS.portal); poser = new ExamineFigurePoser(portal); });

  it('the corpus covers humans, creatures, an ObjScale other than 1, a part change and the never-drawn-part setups', () => {
    const scales = new Set(golden.cases.map((c) => c.objScale));
    expect(scales.size).toBeGreaterThanOrEqual(4);
    expect(golden.cases.some((c) => c.partChanges.length > 0)).toBe(true);
    expect(golden.cases.some((c) => !c.frames)).toBe(true);
    expect(new Set(golden.cases.map((c) => c.setupId)).size).toBeGreaterThanOrEqual(11);
    expect(golden.headingDeg).toBe(EXAMINE_HEADING_DEG);
  });

  for (const c of golden.cases) {
    it(`${c.label}: figureBoundsAc and the host source match the old box within 1e-5`, () => {
      const setup = loadSetup(c.setupId);
      const frames = c.motionTableId ? poser.restFrames(c.motionTableId) : null;
      expect(!!frames, 'the rest frames exist exactly when the golden had them').toBe(c.frames);
      const pc = new Map<number, number>(c.partChanges);
      const lookup: GfxObjBoxLookup = (id, o) => { const g = geometryOf(id); return !!g && gfxObjLocalBox(g, o); };
      const out = new Float64Array(6);
      expect(figureBoundsAc(setup, pc, frames, c.objScale, golden.headingDeg, lookup, degrade, out)).toBe(true);
      const want = [...c.min, ...c.max];
      want.forEach((w, i) => expect(Math.abs(out[i] - w), `${c.label} [${i}] got ${out[i]} want ${w}`).toBeLessThan(1e-5));

      // the host seam: the same through createFigureBoundsSource (the box cache, the ObjDesc part-change list)
      const src = createFigureBoundsSource({ loadSetup, geometryOf, degrade });
      const host = new Float64Array(6);
      const desc = { animPartChanges: c.partChanges.map(([partIndex, partId]) => ({ partIndex, partId })) };
      expect(src({ setupId: c.setupId, objScale: c.objScale, desc }, frames, golden.headingDeg, host)).toBe(true);
      want.forEach((w, i) => expect(Math.abs(host[i] - w)).toBeLessThan(1e-5));
    });
  }

  it('the part-array rules the goldens settled: dropping the degrade level 0 or the never-drawn placeholder parts moves the box', () => {
    const lookup: GfxObjBoxLookup = (id, o) => { const g = geometryOf(id); return !!g && gfxObjLocalBox(g, o); };
    const c = golden.cases.find((x) => x.label === 'human female')!; // the one case whose level-0 GfxObj differs from the part's own and is larger
    const setup = loadSetup(c.setupId);
    const frames = poser.restFrames(c.motionTableId);
    const withLevel0 = new Float64Array(6), without = new Float64Array(6);
    figureBoundsAc(setup, null, frames, c.objScale, golden.headingDeg, lookup, degrade, withLevel0);
    figureBoundsAc(setup, null, frames, c.objScale, golden.headingDeg, lookup, null, without);
    const gap = Math.max(...Array.from(withLevel0).map((v, i) => Math.abs(v - without[i])));
    expect(gap).toBeGreaterThan(1e-3); // positive control: leaving the level 0 out is a visible miss against the golden above
    // The never-drawn placeholder part (GfxObj 0x010001ec) is the elided kind: the old clone restored it, so it counts. Leaving every one out moves some case's box.
    let worst = 0;
    for (const x of golden.cases) {
      const su = loadSetup(x.setupId);
      const fr = x.motionTableId ? poser.restFrames(x.motionTableId) : null;
      const noPlaceholder: GfxObjBoxLookup = (id, o) => (id === 0x010001ec ? false : lookup(id, o));
      const o = new Float64Array(6);
      figureBoundsAc(su, null, fr, x.objScale, golden.headingDeg, noPlaceholder, degrade, o);
      const full = [...x.min, ...x.max];
      worst = Math.max(worst, ...Array.from(o).map((v, i) => Math.abs(v - full[i])));
    }
    expect(worst).toBeGreaterThan(0.05);
  });
});

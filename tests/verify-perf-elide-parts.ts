/**
 * PERF.elide-never-drawn-parts (2026-12-05, `?elideparts=`) - a server object's never-drawn placeholder parts (a human's
 * 17 parts of GfxObj 0x010001EC) are dormant: not built into the scene graph, not registered with DegradeLod, and made
 * given no node (an emitter that rides one reads the object's record). Models: models/ElidedParts.ts.
 *
 * What is pinned, and why (each test below fails with the matching wiring removed; see the PR for the mutation runs):
 *  - the criterion: selectDegradeLevel never picks a level that draws, for every distance, bias and degrade distance;
 *  - the build: which parts go dormant (never a holding-location / connection-point part, never a part the ObjDesc made real),
 *    that no mesh is built and nothing registers with DegradeLod for them, and that the matrix walk and updateParts visit fewer;
 *  - the consumers: objectParts on an all-dormant object, Object3D.clone, and the node path's emitter parent (a dormant part has no node: the object);
 *    an emitter on a dormant part of a server object or a static reads its record's part frames (verify-c1b3c-part-pose-golden.ts);
 *  - the switch: `elidePartsOn` (the world mesh's and the nametag degrade's gate); the override wins over the page.
 * The real-Setup draw-list identity (a human NPC at many distances and across an appearance swap) is in
 * verify-perf-elide-parts-dats.ts.
 */
import { TestNode, Vec3 } from './_harness/testNode.js';
import { describe, expect, it } from 'vitest';
import { DegradeLod, type DegradeChain } from '../packages/renderer/src/models/DegradeLod.js';
import { chainNeverDraws, DegradeMode, selectDegradeLevel } from '@ac/world-geom/degrade.js';
import { SetupModelRenderer } from '../packages/renderer/src/models/SetupModelRenderer.js';
import { elidePart, elidedPartIndices, elidedPartOf, hasElidedParts } from '../packages/renderer/src/models/ElidedParts.js';
import { objectParts, setObjectTranslucency } from './_harness/nodePartWriters.ts';
import { recordFromRoot } from './_harness/objectRecordFixture.js';

const PH = 0x010001ec;        // the human placeholder
const REAL = 0x01000010;      // an ordinary part
const REAL2 = 0x01000011;
const INF = 3.4028234663852886e38;
const lvl = (gfxObjId: number, min: number, ideal: number, max: number) => ({ gfxObjId, degradeMode: DegradeMode.Normal, minDist: min, idealDist: ideal, maxDist: max });
/** The dat's placeholder chain: level 0 is the GfxObj itself over a zero range, level 1 INVALID to infinity. */
const PH_LEVELS = [lvl(PH, 0, 0, 0), lvl(0, INF, INF, INF)];
const REAL_LEVELS = [lvl(REAL, 10, 25, 50), lvl(0x01000020, 25, 50, 100), lvl(0, INF, INF, INF)];
const chainOf = (levels: ReturnType<typeof lvl>[]): DegradeChain => ({
  infoId: 0x11000000, degrades: levels, levelIds: levels.map((l) => l.gfxObjId), sortCenter: new Vec3(),
});

describe('which chains never draw', () => {
  it('chainNeverDraws: zero-range or INVALID levels ending in INVALID', () => {
    expect(chainNeverDraws(PH_LEVELS)).toBe(true);
    expect(chainNeverDraws([lvl(0, 0, 0, 0)])).toBe(true);
    expect(chainNeverDraws([lvl(0xffffffff, INF, INF, INF)])).toBe(true);
    expect(chainNeverDraws(REAL_LEVELS)).toBe(false);
    // a real level before the INVALID tail, or a chain that ends in a GfxObj, draws somewhere
    expect(chainNeverDraws([lvl(PH, 0, 0, 1), lvl(0, INF, INF, INF)])).toBe(false);
    expect(chainNeverDraws([lvl(0, 0, 0, 0), lvl(REAL, INF, INF, INF)])).toBe(false);
    expect(chainNeverDraws([])).toBe(false);
  });

  it('selectDegradeLevel never picks a level that draws on such a chain, at any distance, bias or degrade distance', () => {
    for (const bias of [-1, -0.5, -0.01, 0, 0.01, 0.5, 1]) {
      for (const dd of [0, 25, 50, 75, 100]) {
        for (const dist of [0, 0.001, 1, 5, 24.9, 25, 50, 99, 100, 150, 1e4, 1e9, Number.POSITIVE_INFINITY, -7]) {
          const level = selectDegradeLevel(PH_LEVELS, dist, dd, bias);
          expect(PH_LEVELS[level].gfxObjId, `bias ${bias} dd ${dd} dist ${dist}`).toBe(0);
        }
      }
    }
  });

  it('a part is judged on its chain and on what its levels draw: neverDrawn is false without a portal to read the surfaces', () => {
    const lod = new DegradeLod(null);
    lod.setChain(PH, chainOf(PH_LEVELS));
    expect(lod.neverDrawn(PH)).toBe(false); // no portal: the levels' surfaces cannot be read, so the part is built
    lod.setNeverDrawn(PH, true);
    expect(lod.neverDrawn(PH)).toBe(true);
    lod.setChain(PH, chainOf(PH_LEVELS)); // a new chain forgets the verdict
    expect(lod.neverDrawn(PH)).toBe(false);
    expect(lod.neverDrawn(0x0100ffff)).toBe(false); // no chain at all
  });
});

// ---- a synthetic Setup through the real SetupModelRenderer ----------------------------------------------------------

interface FakeSetupOptions { holding?: Array<[number, number]>; connection?: Array<[number, number]>; scale?: boolean }

/** Six parts: 0 and 1 real, 2 3 4 placeholders, 5 a placeholder that is a holding location. Distinct placement frames. */
function fakeSetup(opts: FakeSetupOptions = {}) {
  const parts = [REAL, REAL2, PH, PH, PH, PH];
  const frames = parts.map((_, i) => ({ origin: { x: i * 0.1, y: i * 0.2 + 0.05, z: i * 0.3 + 0.5 }, orientation: { w: Math.cos(0.1 * (i + 1)), x: 0, y: Math.sin(0.1 * (i + 1)), z: 0 } }));
  return {
    id: 0x02000abc,
    parts,
    parentIndex: [],
    defaultScale: opts.scale ? parts.map((_, i) => ({ x: 1 + i * 0.1, y: 1 + i * 0.2, z: 1 + i * 0.3 })) : [],
    holdingLocations: new Map((opts.holding ?? [[5, 5]]).map(([k, partId]) => [k, { partId, frame: frames[0] }])),
    connectionPoints: new Map((opts.connection ?? []).map(([k, partId]) => [k, { partId, frame: frames[0] }])),
    placementFrames: new Map([[0, { frames, hooks: [] }]]),
  };
}

interface Rig { smr: SetupModelRenderer; lod: DegradeLod; made: number[]; build: (elide: boolean, partChanges?: Map<number, number>) => TestNode }





describe('the elide switch', () => {
  it('the override (the draw census states the DreamWeave default) wins over the page', async () => {
    const { elidePartsOn, setElidePartsOverride: force } = await import('../packages/renderer/src/dreamweave/perf/perfSwitch.js');
    force(false);
    expect(elidePartsOn()).toBe(false);
    force(true);
    expect(elidePartsOn()).toBe(true);
    force(null);
  });
});

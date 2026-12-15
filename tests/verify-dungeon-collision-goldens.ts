/**
 * DungeonCollision takes plain {x, y, z} positions (C9-dc, three.js goes away): every public query that takes a position gives
 * the answer the three.js-vector build gave, bit for bit.
 *
 * The expected digests in _harness/dungeonCollisionGoldenValues.ts came from tools/dc-golden-gen.ts running the code BEFORE
 * the move (GENERATED_FROM there). Each pose folds in getCameraDistance, viewerSphereContact, sweepSphere (t, point, normal),
 * getAdjustedMovement (with lastStepUp and collisionNormal) and getFloorHeight; see _harness/dungeonCollisionGolden.ts.
 * The synthetic worlds run everywhere; the real ones (Holtburg A9B4, the Facility Hub, dungeon-1's landblock 0x8602 and the
 * Drift hub's 0x0007) need the end-of-retail dats (ACJS_DAT_DIR) and are skipped without them.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { DAT_PATHS } from './_harness/dat.js';
import { buildRealDungeon, buildRealHoltburg, buildSyntheticDungeon, buildSyntheticSurface, type BoomWorld } from './_harness/worldGeomBoomScene.js';
import { buildRealLandblockDungeon, dcAnswers, type DcWorldGolden } from './_harness/dungeonCollisionGolden.js';
import { GENERATED_FROM, REAL_DC_GOLDEN, SYNTH_DC_GOLDEN } from './_harness/dungeonCollisionGoldenValues.js';

function checkWorld(w: BoomWorld, golden: DcWorldGolden): void {
  const got = dcAnswers(w);
  expect(got.cases).toBe(golden.cases);
  expect(Object.keys(golden.digests).length).toBe(w.cases.length);
  const bad: string[] = [];
  for (const c of w.cases) if (got.digests[c.name] !== golden.digests[c.name]) bad.push(c.name);
  expect(bad.slice(0, 8), 'poses whose answers moved (first 8)').toEqual([]);
  expect(got.hits).toEqual(golden.hits);
}

describe('DungeonCollision plain positions - synthetic worlds against the pre-move answers', () => {
  it('names the commit the goldens came from', () => {
    expect(GENERATED_FROM).toMatch(/^[0-9a-f]{40}$/);
  });

  it('surface world: every pose answers as recorded', { timeout: 300000 }, () => {
    checkWorld(buildSyntheticSurface(), SYNTH_DC_GOLDEN.surface);
  });

  it('dungeon world: every pose answers as recorded', { timeout: 300000 }, () => {
    checkWorld(buildSyntheticDungeon(), SYNTH_DC_GOLDEN.dungeon);
  });

  it('positive controls: the poses meet walls, lift steps, sweeps and floors, so the digests are not over empty answers', () => {
    for (const g of [SYNTH_DC_GOLDEN.surface, SYNTH_DC_GOLDEN.dungeon]) {
      expect(g.cases).toBeGreaterThanOrEqual(400);
      expect(g.hits.cam).toBeGreaterThanOrEqual(g.cases * 0.2);
      expect(g.hits.vsc).toBeGreaterThanOrEqual(20);
      expect(g.hits.sweep).toBeGreaterThanOrEqual(20);
      expect(g.hits.adj).toBeGreaterThanOrEqual(20);
      expect(g.hits.floor).toBeGreaterThanOrEqual(10);
    }
  });
});

describe.skipIf(!existsSync(DAT_PATHS.portal) || !existsSync(DAT_PATHS.cell))('DungeonCollision plain positions - real worlds (end-of-retail DATs) against the pre-move answers', () => {
  const worlds: Record<'holtburg' | 'hub' | 'dungeon1' | 'drift', BoomWorld> = {} as never;
  beforeAll(async () => {
    worlds.holtburg = await buildRealHoltburg(DAT_PATHS.portal, DAT_PATHS.cell);
    worlds.hub = await buildRealDungeon(DAT_PATHS.portal, DAT_PATHS.cell);
    worlds.dungeon1 = await buildRealLandblockDungeon(DAT_PATHS.portal, DAT_PATHS.cell, 0x8602, 'dungeon1', 0x8602);
    worlds.drift = await buildRealLandblockDungeon(DAT_PATHS.portal, DAT_PATHS.cell, 0x0007, 'drift', 0x0007);
  }, 300_000);

  for (const key of ['holtburg', 'hub', 'dungeon1', 'drift'] as const) {
    it(`${key}: every pose answers as recorded`, { timeout: 600000 }, () => {
      expect(REAL_DC_GOLDEN).not.toBeNull();
      const g = REAL_DC_GOLDEN![key];
      expect(g.cases, `${key} has poses`).toBeGreaterThanOrEqual(20);
      expect(g.hits.vsc + g.hits.sweep, `${key} meets geometry`).toBeGreaterThan(0);
      checkWorld(worlds[key], g);
    });
  }
});

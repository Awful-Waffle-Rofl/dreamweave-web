/**
 * DungeonCollision's render-part fallbacks (acgl2 C8a): the wall slide (getAdjustedMovement) and the floor height (getFloorHeight) answer from the camera ray's
 * parts when no BSP cell, cylinder or sphere is loaded. The pinned answers in tests/_harness/collisionFallbackGoldenValues.ts were recorded from the ORIGINAL
 * three.js Raycaster path (origin/acgl2 5962d0e2, before the Raycaster was removed) over the same meshes; the parts path must give them, digit for digit.
 */
import { describe, it, expect } from 'vitest';
import { DungeonCollision } from '../packages/renderer/src/world/DungeonCollision.js';
import { fallbackAnswer, fallbackQueries, fallbackRoots, loadCollisionMeshes } from './_harness/worldGeomBoomScene.js';
import { FALLBACK_GOLDEN } from './_harness/collisionFallbackGoldenValues.js';

describe('DungeonCollision render-part fallbacks vs the recorded three.js Raycaster answers', () => {
  const dc = new DungeonCollision();
  loadCollisionMeshes(dc, fallbackRoots());
  const queries = fallbackQueries();

  it('every movement and floor query gives the recorded answer', () => {
    const bad: string[] = [];
    for (const q of queries) {
      const a = fallbackAnswer(dc, q);
      if (a !== FALLBACK_GOLDEN[q.name]) bad.push(`${q.name}: ${a} != ${FALLBACK_GOLDEN[q.name]}`);
    }
    expect(Object.keys(FALLBACK_GOLDEN).length).toBe(queries.length);
    expect(bad.slice(0, 6)).toEqual([]);
  });

  it('positive controls: the queries meet walls (the move is deflected or stopped), floors, and miss them', () => {
    const lines = Object.values(FALLBACK_GOLDEN);
    const deflected = queries.filter((q) => {
      const m = /m:(\S+),(\S+) /.exec(FALLBACK_GOLDEN[q.name])!;
      return Number(m[1]) !== q.dx || Number(m[2]) !== q.dz;
    }).length;
    expect(deflected).toBeGreaterThanOrEqual(30);
    expect(lines.filter((l) => /g:null/.test(l)).length).toBeGreaterThan(20);
    expect(new Set(lines.map((l) => /f:(\S+)/.exec(l)![1])).size).toBeGreaterThanOrEqual(3);
  });

  it('with no parts loaded the fallbacks pass the move through and find no floor', () => {
    const empty = new DungeonCollision();
    expect(empty.getFloorHeight(100, 100, 42)).toBeNull();
    const [x, z] = empty.getAdjustedMovement({ x: 100, y: 43, z: 100 } as never, 0.5, 0.25);
    expect([x, z]).toEqual([0.5, 0.25]);
  });
});

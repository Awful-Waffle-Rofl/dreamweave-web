/**
 * PERF.p1-warm-timeline (comparison base) - FirstDrawUploads: the frames whose renderer.info.memory counters moved over the
 * world's render, with created (a lower bound) and signed net counts.
 */
import { describe, it, expect } from 'vitest';
import { FirstDrawUploads } from '../packages/renderer/src/telemetry/FirstDrawUploads.js';

describe('PERF.p1-warm-timeline - first-draw uploads', () => {
  it('keeps the frames whose counters moved, with created (lower bound) and signed net', () => {
    const u = new FirstDrawUploads(2);
    u.frame(1, 0, false, { textures: 5, geometries: 3 }, { textures: 5, geometries: 3 }, 1);
    u.frame(2, 0, false, { textures: 5, geometries: 3 }, { textures: 9, geometries: 4 }, 7);
    u.frame(3, 0, false, { textures: 9, geometries: 4 }, { textures: 10, geometries: 4 }, 2);
    u.frame(4, 0, false, { textures: 10, geometries: 4 }, { textures: 8, geometries: 6 }, 3);
    expect(u.frames.map(f => f.t)).toEqual([3, 4]);
    expect(u.frames[1]).toMatchObject({ textures: 0, netTextures: -2, geometries: 2, netGeometries: 2 });
    expect(u.totals).toEqual({ frames: 3, textures: 5, geometries: 3, netTextures: 3, netGeometries: 3, renderMs: 12 });
    u.frame(5, 0, false, { textures: 8, geometries: 6 }, { textures: 7, geometries: 6 }, 4);
    expect(u.frames.map(f => f.netTextures)).toEqual([-2, -1]);
  });
});

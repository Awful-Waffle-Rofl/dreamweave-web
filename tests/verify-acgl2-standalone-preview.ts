/**
 * A viewport-only acgl2 instance (C11b design evidence): what a host with ONE canvas, a resident portal source and no landscape needs to give acgl2.
 * The front door character preview runs before login: it holds a portal-only resident file map (the character-creation set; it cannot hold the Region
 * 0x13 file or any cell file: chargenSet/format.ts), so this pins that `attachDats` needs neither: a stub region with no terrain texture merge and no sky
 * groups, and a cell source that has no files. With a dynamic band the instance then has viewports.
 */
import { describe, expect, it } from 'vitest';
import { Acgl2, RECOMMENDED_DYNAMIC_PARTS, type Acgl2Dats } from '../packages/acgl2/src/index.js';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';

/** The smallest region `attachDats` and a viewport-only host touch: `terrainInfo.landSurfaces.texMerge` (absent: no terrain textures) and `skyInfo` (absent: no sky groups). */
const STUB_REGION = { terrainInfo: { landSurfaces: { texMerge: null } }, skyInfo: null } as unknown as Acgl2Dats['region'];

function standalone(): { a: Acgl2; reads: number[] } {
  const reads: number[] = [];
  const fake = createFakeGl();
  const a = new Acgl2({ gl: fake.gl, dynamicParts: RECOMMENDED_DYNAMIC_PARTS });
  expect(a.finishPrograms()).toBeNull();
  const portal = { getFileData: (id: number): ArrayBuffer | null => { reads.push(id); return null; }, hasFile: () => false };
  const cell = { getFileData: (id: number): ArrayBuffer | null => { reads.push(id); return null; } };
  a.attachDats({ portal, cell, region: STUB_REGION } as unknown as Acgl2Dats);
  return { a, reads };
}

describe('a viewport-only acgl2 instance (no landscape, no cell dat, no region file)', () => {
  it('attaches over a portal source that holds nothing yet, a cell source with no files and a region with no terrain textures or sky', () => {
    const { a, reads } = standalone();
    expect(a.health.ok).toBe(true);
    expect(a.viewports).not.toBeNull();
    expect(reads).toEqual([]); // attaching reads no file: everything arrives on demand
  });

  it('makes a viewport on it', () => {
    const { a } = standalone();
    const vp = a.viewports!.create({ rect: { x: 0, y: 0, width: 64, height: 64 }, clearColor: [0, 0, 0, 0], outputSrgb: true });
    expect(vp).toBeTruthy();
    vp.dispose();
  });
});

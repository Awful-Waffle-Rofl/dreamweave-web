/**
 * The P1 goldens (acgl2 cutover prep) parse and hold the cases the later slices expect. They are DATA frozen from the old three code at a
 * recorded sha; (a) the held-copy matrices is consumed by tests/verify-world-geom-held-item.ts now, (b) the buildMesh palette / texture
 * overrides (consumer: the rewrite of tests/verify-acgl2-appearance-of.ts in 3f-5) and (c) the nametag height (consumer: 3f-2) are consumed by
 * their slices. This file only proves the files are intact: the generation sha is recorded, the case counts are the ones the generators
 * wrote, and every case carries the fields its consumer will read.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { HELD_GOLDEN_SHA, HELD_REAL_GOLDEN, HELD_SYNTHETIC_GOLDEN } from './_harness/worldGeomHeldGoldenValues.js';

const fixture = (name: string): Record<string, unknown> & { cases: Array<Record<string, unknown>>; generationSha: string; source: string } =>
  JSON.parse(readFileSync(resolve(__dirname, 'fixtures', name), 'utf8'));
const SHA = /^[0-9a-f]{40}$/;
const finite = (a: readonly number[], n: number): boolean => a.length === n && a.every((v) => Number.isFinite(v));

describe('P1a held-copy matrix goldens', () => {
  it('records its generation sha and holds the expected case counts', () => {
    expect(HELD_GOLDEN_SHA).toMatch(SHA);
    expect(Object.keys(HELD_SYNTHETIC_GOLDEN).length).toBe(92);
    expect(Object.keys(HELD_REAL_GOLDEN).length).toBe(REAL_CASE_COUNT);
  });
  it('every case is a finite 4x4 for the holder part, the held root and each item part', () => {
    for (const g of [...Object.values(HELD_SYNTHETIC_GOLDEN), ...Object.values(HELD_REAL_GOLDEN)]) {
      expect(finite(g[0], 16) && finite(g[1], 16) && g[2].length > 0 && g[2].every((m) => finite(m, 16))).toBe(true);
    }
  });
});

describe('P1b SOM.buildMesh override goldens', () => {
  const g = fixture('som-buildmesh-overrides-golden.json');
  it('records its generation sha and holds the 11 cases', () => {
    expect(g.generationSha).toMatch(SHA);
    expect(g.source).toContain(g.generationSha);
    expect(g.cases.length).toBe(11);
  });
  it('every case carries its input, the part changes, the texture map and the palette (null = none)', () => {
    for (const c of g.cases) {
      for (const k of ['label', 'data', 'setupId', 'placement', 'partChanges', 'textures', 'palette', 'argCount', 'arg6', 'oneProg', 'elide']) expect(c, String(c.label)).toHaveProperty(k);
      expect(c.argCount, String(c.label)).toBe(8);
      expect(c.arg6, String(c.label)).toBe(false);
    }
    // The overrides the old code produced for the in-range case, and the documented in-bounds-part case.
    const palettes = g.cases.filter((c) => Array.isArray(c.palette));
    expect(palettes.length).toBeGreaterThanOrEqual(7);
    expect(g.cases.some((c) => c.palette === null && c.textures === null && c.partChanges === null)).toBe(true);
  });
});

describe('P1c nametag height goldens', () => {
  const g = fixture('nametag-height-golden.json');
  it('records its generation sha and holds the 18 setups of the examine-figure box golden plus 3 placement / held-child cases', () => {
    expect(g.generationSha).toMatch(SHA);
    expect(g.source).toContain(g.generationSha);
    expect(g.cases.length).toBe(21);
  });
  it('every case has a finite height of at least 0.3, or 0 when the box is empty', () => {
    for (const c of g.cases) {
      const h = c.height as number;
      expect(Number.isFinite(h), String(c.label)).toBe(true);
      expect(c.empty ? h === 0 : h >= 0.3, String(c.label)).toBe(true);
      for (const k of ['setupId', 'objScale', 'partChanges', 'motionTableId', 'frames', 'minY', 'maxY']) expect(c, String(c.label)).toHaveProperty(k);
    }
  });
});

/** The number of real-Setup held cases the generator wrote (9 locations x 5 roots x 4 items, 9 x 4 scaled, and the four holders' own locations). */
const REAL_CASE_COUNT = 232;

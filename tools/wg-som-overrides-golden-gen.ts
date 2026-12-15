/**
 * PROVENANCE ONLY (C1b-3f-5 deleted buildMesh): this tool no longer runs. It generated tests/fixtures/som-buildmesh-overrides-golden.json at the sha the fixture
 * names, where ServerObjectManager.buildMesh still existed; the consumer is tests/verify-acgl2-appearance-of.ts. To regenerate, check out that sha. Kept so the
 * fixture's origin can be read and reproduced.
 *
 * Golden-value generator for ServerObjectManager.buildMesh's palette and texture overrides (acgl2 cutover prep P1b).
 *
 * Calls the REAL ServerObjectManager.prototype.buildMesh with a stub `this` (a palette loader over synthetic palettes and a setup renderer that
 * captures what createSetupMeshWithOverrides receives), the way tests/verify-acgl2-appearance-of.ts does, for its cases (:54-84) plus the
 * neighbours that pin the same code (overlapping sub-palettes, a 256-colour 1999 palette, an unloadable sub-palette, part changes alone).
 * Writes tests/fixtures/som-buildmesh-overrides-golden.json: per case the input ObjDesc data and the captured partChanges / per-part texture
 * map / composite palette. No dats are read. One-time provenance tool: at any commit that still has buildMesh, `--check` proves nothing moved.
 *
 *   npx tsx tools/wg-som-overrides-golden-gen.ts --sha=<generation sha> [--check]
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ServerObjectManager } from '../packages/renderer/src/world/ServerObjectManager.js';
import { setEdition } from '../packages/renderer/src/dreamweave/edition.js';
import { oneProgOn, elidePartsOn, setElidePartsOverride } from '../packages/renderer/src/dreamweave/perf/perfSwitch.js';

// Pin the generator to what the DreamWeave edition ships (a node run is no edition, so pagePerfSwitch would read off): ONE_PROG_DREAMWEAVE_DEFAULT
// (perfSwitch.ts:75) and ELIDE_PARTS_DREAMWEAVE_DEFAULT. Before anything reads a switch (each is cached on first read).
setEdition({ edition: 'dreamweave', features: { automation: false } });
setElidePartsOverride(true);
if (!oneProgOn() || !elidePartsOn()) { console.error('perf switches are not at the DreamWeave defaults'); process.exit(5); }
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(REPO, 'tests/fixtures/som-buildmesh-overrides-golden.json');
const check = process.argv.includes('--check');
const sha = (process.argv.find((a) => a.startsWith('--sha=')) ?? '').slice(6);
if (!/^[0-9a-f]{40}$/.test(sha)) { console.error('usage: --sha=<40-hex generation sha> [--check]'); process.exit(2); }

interface Data {
  setupId: number;
  basePalette: number;
  subPalettes: Array<{ paletteId: number; offset: number; length: number }>;
  textureChanges: Array<{ partIndex: number; oldTexture: number; newTexture: number }>;
  animPartChanges: Array<{ partIndex: number; partId: number }>;
  placement?: number;
}

/** The palettes the stub loads: entry i of palette P is `fill + i` (three 64-colour palettes as in the test, and one 256-colour). Palette 0x04000009 is not loadable. */
const PALETTES = new Map<number, { fill: number; length: number }>([
  [0x04000001, { fill: 0xff000000, length: 64 }],
  [0x04000002, { fill: 0xff00ff00, length: 64 }],
  [0x04000003, { fill: 0xffff0000, length: 64 }],
  [0x04000010, { fill: 0xff102030, length: 256 }],
  [0x04000011, { fill: 0xff405060, length: 256 }],
]);
const colours = (id: number): number[] | undefined => {
  const p = PALETTES.get(id);
  return p ? Array.from({ length: p.length }, (_, i) => p.fill + i) : undefined;
};

const base = (over: Partial<Data>): Data => ({ setupId: 0x02000001, basePalette: 0x04000001, subPalettes: [], textureChanges: [], animPartChanges: [], ...over });

const CASES: Array<{ label: string; data: Data }> = [
  { label: 'in-range sub-palettes and texture changes (last change of a part/old pair wins)', data: base({
    subPalettes: [{ paletteId: 0x04000002, offset: 8, length: 8 }, { paletteId: 0x04000003, offset: 40, length: 4 }],
    textureChanges: [{ partIndex: 0, oldTexture: 0x05000001, newTexture: 0x05000002 }, { partIndex: 3, oldTexture: 0x05000001, newTexture: 0x05000009 }, { partIndex: 0, oldTexture: 0x05000001, newTexture: 0x05000004 }],
  }) },
  { label: 'nothing to change', data: base({}) },
  { label: 'texture change only', data: base({ textureChanges: [{ partIndex: 1, oldTexture: 1, newTexture: 2 }] }) },
  { label: 'sub-palettes with no base palette', data: base({ basePalette: 0, subPalettes: [{ paletteId: 0x04000002, offset: 0, length: 4 }] }) },
  { label: 'sub-palette range past the end of the palette (buildMesh applies the in-bounds part)', data: base({ subPalettes: [{ paletteId: 0x04000002, offset: 60, length: 8 }] }) },
  { label: 'two overlapping sub-palettes (the later one wins)', data: base({ subPalettes: [{ paletteId: 0x04000002, offset: 10, length: 10 }, { paletteId: 0x04000003, offset: 15, length: 10 }] }) },
  { label: 'a sub-palette that cannot load is skipped', data: base({ subPalettes: [{ paletteId: 0x04000009, offset: 4, length: 4 }, { paletteId: 0x04000003, offset: 20, length: 2 }] }) },
  { label: 'base palette cannot load: no palette', data: base({ basePalette: 0x04000009, subPalettes: [{ paletteId: 0x04000002, offset: 0, length: 4 }] }) },
  { label: '1999 256-colour palette: sub-palette offsets and lengths scaled by 256/2048', data: base({ basePalette: 0x04000010, subPalettes: [{ paletteId: 0x04000011, offset: 80, length: 16 }] }) },
  { label: 'data.placement set (3): the placement argument follows it', data: base({ placement: 3, subPalettes: [{ paletteId: 0x04000002, offset: 2, length: 2 }] }) },
  { label: 'part changes and a sub-palette together', data: base({
    animPartChanges: [{ partIndex: 18, partId: 0x0100004e }, { partIndex: 2, partId: 0x010001ec }],
    subPalettes: [{ paletteId: 0x04000003, offset: 0, length: 4 }],
  }) },
];

const proto = ServerObjectManager.prototype as unknown as { buildMesh(d: Data): unknown };
const plain = (m: Map<number, Map<number, number>> | undefined): Array<[number, Array<[number, number]>]> | null =>
  m === undefined ? null : [...m.entries()].map(([part, inner]) => [part, [...inner.entries()]]);

const cases = CASES.map((c) => {
  const captured: Array<{ argCount: number; arg6: unknown; oneProg: unknown; elide: unknown; setupId: number; placement: number; partChanges: Map<number, number> | undefined; textures: Map<number, Map<number, number>> | undefined; palette: number[] | undefined }> = [];
  const self = {
    appearanceManager: { loadPaletteColors: colours },
    setupModelRenderer: {
      createSetupMeshWithOverrides: (...a: unknown[]) => {
        const [setupId, placement, partChanges, textures, palette] = a as [number, number, Map<number, number> | undefined, Map<number, Map<number, number>> | undefined, number[] | undefined];
        captured.push({ argCount: a.length, arg6: a[5], oneProg: a[6], elide: a[7], setupId, placement, partChanges, textures, palette });
        return null;
      },
    },
  };
  proto.buildMesh.call(self, c.data);
  if (captured.length !== 1) throw new Error(`${c.label}: createSetupMeshWithOverrides called ${captured.length} times`);
  const g = captured[0];
  return {
    label: c.label,
    data: c.data,
    argCount: g.argCount,
    arg6: g.arg6,
    oneProg: g.oneProg,
    elide: g.elide,
    setupId: g.setupId,
    placement: g.placement,
    partChanges: g.partChanges === undefined ? null : [...g.partChanges.entries()],
    textures: plain(g.textures),
    palette: g.palette ?? null,
  };
});

const text = JSON.stringify({
  source: `GENERATED by tools/wg-som-overrides-golden-gen.ts at generation sha ${sha} (origin/acgl2, before buildMesh is deleted). Do not edit. What ServerObjectManager.buildMesh hands createSetupMeshWithOverrides for each ObjDesc case: partChanges [partIndex, partId], textures [partIndex, [[oldTexture, newTexture]]], argCount = arguments.length (8); arg6 = the 6th argument (false), oneProg and elide = the 7th and 8th (oneProgOn(), elidePartsOn() with the generator pinned to the DreamWeave edition's defaults: true, true); palette = the composite colours (null = none passed). The stub palette loader: palette P has entry i = fill + i (see palettes); an id not listed does not load.`,
  generationSha: sha,
  palettes: [...PALETTES.entries()].map(([id, p]) => ({ id, fill: p.fill, length: p.length })),
  cases,
}) .replace(/\},\{"label"/g, '},\n{"label"') + '\n';

if (check) {
  if (readFileSync(OUT, 'utf8').replace(/\r\n/g, '\n') !== text) { console.error('som-buildmesh-overrides-golden.json differs from the regenerated text'); process.exit(1); }
  console.log('buildMesh override goldens: unchanged');
} else {
  writeFileSync(OUT, text);
  console.log(`wrote ${OUT}: ${cases.length} cases`);
}

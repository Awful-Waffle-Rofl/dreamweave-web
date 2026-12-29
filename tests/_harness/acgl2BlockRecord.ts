/**
 * What an acgl2 world holds of one landblock, independent of the order it was built in (part rows and library slots are not), and a digest of
 * several. Reads only fields the loader on main had before covered loading, so the digest of a world built there can be recorded and compared
 * (`MAIN_DIGEST` in tests/verify-acgl2-cover-load.ts).
 */
import { createHash } from 'node:crypto';
import type { Acgl2 } from '../../packages/acgl2/src/index.js';

export function blockRecord(a: Acgl2, fileId: number): unknown {
  const info = a.loader!.blocks.get(fileId);
  if (!info) return null;
  const w = a.world! as unknown as {
    blockPartHead: Int32Array; nextInBlock: Int32Array; chainOf: Int32Array; flags: Uint8Array; punchOf: Int32Array;
    cx: Float64Array; cy: Float64Array; cz: Float64Array; rad: Float64Array; objRad: Float32Array; objH: Float32Array; casterFlags: Uint8Array;
    partGate: Map<number, number>; partShell: Map<number, number>; grassBuildingCells: ArrayLike<number>;
    terrain: Array<{ src: { heights: ArrayLike<number>; terrain: ArrayLike<number> } } | null>;
    blockMinY: Float32Array; blockMaxY: Float32Array; parts: { tex: { item(i: number): Float32Array }; uv: { item(i: number): Float32Array } };
  };
  const fixed = (v: ArrayLike<number>, n: number): string => Array.from({ length: n }, (_, k) => v[k].toFixed(4)).join(',');
  const parts: string[] = [];
  for (let i = w.blockPartHead[info.slot]; i >= 0; i = w.nextInBlock[i]) {
    const gfx = a.lib!.chains[w.chainOf[i]].gfxId;
    parts.push([gfx, w.flags[i], w.punchOf[i] >= 0, w.cx[i], w.cy[i], w.cz[i], w.rad[i], w.objRad[i], w.objH[i], w.casterFlags[i],
      w.partGate.get(i) ?? '-', w.partShell.get(i) ?? '-', fixed(w.parts.tex.item(i), 12), fixed(w.parts.uv.item(i), 4)].join('|'));
  }
  parts.sort();
  const t = w.terrain[info.slot];
  const glow = (a.glow as unknown as { blocks: Map<number, Float64Array> }).blocks.get(fileId);
  return {
    statics: info.statics, buildings: info.buildings, scenery: info.scenery, partCount: info.parts, parts,
    grass: Array.from({ length: 64 }, (_, k) => w.grassBuildingCells[info.slot * 64 + k]),
    glow: glow ? Array.from(glow) : null,
    terrain: t ? [Array.from(t.src.heights), Array.from(t.src.terrain), w.blockMinY[info.slot], w.blockMaxY[info.slot]] : null,
  };
}

export function worldDigest(a: Acgl2, fileIds: readonly number[]): string {
  return createHash('sha256').update(JSON.stringify(fileIds.map((i) => blockRecord(a, i)))).digest('hex');
}

/**
 * Bake DreamWeave's world map from local cell.dat and portal.dat: one 4080 x 4080
 * picture of the landscape plus a 1020 x 1020 overview, written as content-hashed
 * JPEGs and a pointer. Generated, lives outside git, is never committed. Format:
 * packages/renderer/src/dreamweave/map/worldMapFormat.ts; the bake itself:
 * packages/renderer/src/dreamweave/map/bake/worldMapBake.ts.
 *
 *   npm run world-map -- --dats <dir with client_cell_1.dat and client_portal.dat> --out <dir>
 *
 * Refuses unless both DATs' full SHA-256 equal DAT_PINS, and refuses an --out
 * inside a git work tree. Deterministic: two runs write identical bytes.
 * Deploying the output is owner-only.
 */
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import jpeg from 'jpeg-js';
import { DatDatabase } from '../packages/dat-parser/src/DatDatabase.ts';
import { FileDatBytes } from '../packages/dat-parser/src/node/FileDatBytes.ts';
import { DAT_PINS } from '../packages/renderer/src/dreamweave/files/pins.ts';
import { FULL_SIZE, OVERVIEW_SIZE, WORLD_MAP_ROOT, WORLD_MAP_VERSION, imagePath, pointerPath, serializeWorldMapPointer, type WorldMapImageRef } from '../packages/renderer/src/dreamweave/map/worldMapFormat.ts';
import { WORLD_MAP_BAKE_VERSION, bakeWorldMap, downscale } from '../packages/renderer/src/dreamweave/map/bake/worldMapBake.ts';
import { arg, insideGitWorktree, sha256File } from './lib/tool-safety.ts';
import { openWorldMapSource } from './lib/world-map-source.ts';

/** JPEG quality of both images. */
export const WORLD_MAP_JPEG_QUALITY = 82;

const sha256 = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex');

function encode(rgba: Uint8ClampedArray, size: number): Buffer {
  return jpeg.encode({ data: Buffer.from(rgba.buffer, rgba.byteOffset, rgba.byteLength), width: size, height: size }, WORLD_MAP_JPEG_QUALITY).data;
}

async function pinned(path: string, role: 'cell' | 'portal'): Promise<string> {
  const pin = DAT_PINS[role]!;
  if (!existsSync(path)) { console.error(`no such file ${path}`); process.exit(2); }
  const size = statSync(path).size;
  if (size !== pin.size) { console.error(`refusing ${path}: size ${size} is not DAT_PINS.${role} size ${pin.size} (wrong DATs)`); process.exit(2); }
  const sha = await sha256File(path);
  if (sha !== pin.sha256) { console.error(`refusing ${path}: sha256 ${sha} is not DAT_PINS.${role} ${pin.sha256}`); process.exit(2); }
  return sha;
}

async function main(): Promise<void> {
  const dats = arg('dats');
  const out = arg('out');
  if (!dats || !out) { console.error('usage: npm run world-map -- --dats <dir> --out <dir>'); process.exit(2); }
  const base = resolve(out);
  for (const p of [base, join(base, WORLD_MAP_ROOT)]) {
    const where = insideGitWorktree(p);
    if (where === 'inside') { console.error(`refusing --out ${out}: it is inside a git work tree (the generated map is never committed)`); process.exit(2); }
    if (where === 'unknown') { console.error(`refusing --out ${out}: cannot verify --out is outside a git work tree (is git installed?)`); process.exit(2); }
  }
  for (const p of [join(base, WORLD_MAP_ROOT.split('/')[0]), join(base, WORLD_MAP_ROOT)]) {
    if (existsSync(p) && lstatSync(p).isSymbolicLink()) { console.error(`refusing --out ${out}: ${p} is a symlink`); process.exit(2); }
  }
  const cellPath = join(dats, 'client_cell_1.dat');
  const portalPath = join(dats, 'client_portal.dat');
  const t0 = Date.now();
  const [cellSha, portalSha] = [await pinned(cellPath, 'cell'), await pinned(portalPath, 'portal')];
  const tHash = Date.now();

  const src = openWorldMapSource(new DatDatabase(new FileDatBytes(cellPath)), new DatDatabase(new FileDatBytes(portalPath)));
  const full = bakeWorldMap(src);
  const tBake = Date.now();
  const overview = downscale(full, FULL_SIZE, OVERVIEW_SIZE);
  const fullJpg = encode(full, FULL_SIZE);
  const overviewJpg = encode(overview, OVERVIEW_SIZE);
  const tEnc = Date.now();

  const ref = (bytes: Buffer, size: number): WorldMapImageRef => ({ hash: sha256(bytes), bytes: bytes.length, size });
  const fullRef = ref(fullJpg, FULL_SIZE), overviewRef = ref(overviewJpg, OVERVIEW_SIZE);
  const root = join(base, WORLD_MAP_ROOT);
  mkdirSync(root, { recursive: true });
  writeFileSync(join(base, imagePath(fullRef.hash)), fullJpg);
  writeFileSync(join(base, imagePath(overviewRef.hash)), overviewJpg);
  writeFileSync(join(base, pointerPath()), serializeWorldMapPointer({ v: WORLD_MAP_VERSION, cell: cellSha, portal: portalSha, bake: WORLD_MAP_BAKE_VERSION, full: fullRef, overview: overviewRef }));
  // the pointer is written last; only now drop stale images (a failed run never leaves a pointer to nothing)
  const keep = new Set([`${fullRef.hash}.jpg`, `${overviewRef.hash}.jpg`]);
  for (const f of readdirSync(root)) if (f.endsWith('.jpg') && !keep.has(f)) unlinkSync(join(root, f));

  const s = (a: number, b: number): string => `${((b - a) / 1000).toFixed(1)} s`;
  console.log(`dat hashing ${s(t0, tHash)}, bake ${s(tHash, tBake)}, downscale + encode ${s(tBake, tEnc)}, total ${s(t0, Date.now())}`);
  console.log(`full     ${FULL_SIZE}x${FULL_SIZE} ${fullRef.bytes} bytes sha256 ${fullRef.hash}`);
  console.log(`overview ${OVERVIEW_SIZE}x${OVERVIEW_SIZE} ${overviewRef.bytes} bytes sha256 ${overviewRef.hash}`);
  console.log(`wrote ${join(base, pointerPath())}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) void main();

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
import { createReadStream, existsSync, mkdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import jpeg from 'jpeg-js';
import { DatDatabase } from '../packages/dat-parser/src/DatDatabase.ts';
import { FileDatBytes } from '../packages/dat-parser/src/node/FileDatBytes.ts';
import { DAT_PINS } from '../packages/renderer/src/dreamweave/files/pins.ts';
import { FULL_SIZE, OVERVIEW_SIZE, WORLD_MAP_ROOT, WORLD_MAP_VERSION, imagePath, pointerPath, serializeWorldMapPointer, type WorldMapImageRef } from '../packages/renderer/src/dreamweave/map/worldMapFormat.ts';
import { bakeWorldMap, downscale } from '../packages/renderer/src/dreamweave/map/bake/worldMapBake.ts';
import { insideGitWorktree } from './build-chargen-set.ts';
import { openWorldMapSource } from './lib/world-map-source.ts';

/** Bumped on any visual change to the bake (any constant in worldMapBake.ts, the tone, the source decoding). */
export const WORLD_MAP_BAKE_VERSION = 1;
/** JPEG quality of both images. */
export const WORLD_MAP_JPEG_QUALITY = 82;

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function sha256File(path: string): Promise<string> {
  return new Promise((res, rej) => {
    const h = createHash('sha256');
    createReadStream(path).on('data', (c) => h.update(c)).on('error', rej).on('end', () => res(h.digest('hex')));
  });
}

const sha256 = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex');

function encode(rgba: Uint8ClampedArray, size: number): Buffer {
  return jpeg.encode({ data: Buffer.from(rgba.buffer, rgba.byteOffset, rgba.byteLength), width: size, height: size }, WORLD_MAP_JPEG_QUALITY).data;
}

async function pinned(path: string, role: 'cell' | 'portal'): Promise<string> {
  const pin = DAT_PINS[role]!;
  if (!existsSync(path)) { console.error(`no such file ${path}`); process.exit(2); }
  const sha = await sha256File(path);
  if (sha !== pin.sha256 || statSync(path).size !== pin.size) {
    console.error(`refusing ${path}: sha256 ${sha} is not DAT_PINS.${role} ${pin.sha256}`);
    process.exit(2);
  }
  return sha;
}

async function main(): Promise<void> {
  const dats = arg('dats');
  const out = arg('out');
  if (!dats || !out) { console.error('usage: npm run world-map -- --dats <dir> --out <dir>'); process.exit(2); }
  const where = insideGitWorktree(out);
  if (where === 'inside') { console.error(`refusing --out ${out}: it is inside a git work tree (the generated map is never committed)`); process.exit(2); }
  if (where === 'unknown') { console.error(`refusing --out ${out}: cannot verify --out is outside a git work tree (is git installed?)`); process.exit(2); }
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
  const base = resolve(out);
  rmSync(join(base, WORLD_MAP_ROOT), { recursive: true, force: true }); // a clean tree: stale images never linger
  mkdirSync(join(base, WORLD_MAP_ROOT), { recursive: true });
  writeFileSync(join(base, imagePath(fullRef.hash)), fullJpg);
  writeFileSync(join(base, imagePath(overviewRef.hash)), overviewJpg);
  writeFileSync(join(base, pointerPath()), serializeWorldMapPointer({ v: WORLD_MAP_VERSION, cell: cellSha, portal: portalSha, bake: WORLD_MAP_BAKE_VERSION, full: fullRef, overview: overviewRef }));

  const s = (a: number, b: number): string => `${((b - a) / 1000).toFixed(1)} s`;
  console.log(`dat hashing ${s(t0, tHash)}, bake ${s(tHash, tBake)}, downscale + encode ${s(tBake, tEnc)}, total ${s(t0, Date.now())}`);
  console.log(`full     ${FULL_SIZE}x${FULL_SIZE} ${fullRef.bytes} bytes sha256 ${fullRef.hash}`);
  console.log(`overview ${OVERVIEW_SIZE}x${OVERVIEW_SIZE} ${overviewRef.bytes} bytes sha256 ${overviewRef.hash}`);
  console.log(`wrote ${join(base, pointerPath())}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) void main();

/**
 * Real-GL smoke of the acgl2 HOST with the REAL world model: bundles tools/lib/acgl2-host-world-smoke-page.ts (installAcgl2, the feed
 * hub, the frame input, the frame itself, three's mirrored camera) and runs it in a headless browser (SwiftShader) on landblock 0xA9B4
 * (Holtburg; terrain for the 5x5 around it, objects for the 3x3). It compares the host frame with the world model alone (its documented
 * mirror-in-view convention), with three alone drawing the same terrain, and through the Enhanced scene targets (RGBA8 x4, HalfFloat),
 * and writes the frames and the A-vs-three diff as PNGs.
 *
 * Like tools/acgl2-world-smoke.ts the Node half runs the load under a FAKE context while RECORDING every dat file read, and embeds those
 * bytes in the page. Usage:
 *   timeout -k 30 900 npx tsx tools/acgl2-host-world-smoke.ts [--browser auto|playwright|windows] [--timeout-ms 400000] [--out-dir <dir>] [--json]
 * Dats: $ACJS_DAT_DIR, else ./dat, else /mnt/c/Turbine/Asheron's Call, else ~/ace-dats. Needs a browser, so it runs on the main PC.
 * Exit 0 all checks passed; 1 a check failed; 2 no browser, no dats, or the run failed.
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';
import { DatDatabase } from '../packages/dat-parser/src/DatDatabase.js';
import { FileDatBytes } from '../packages/dat-parser/src/node/FileDatBytes.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { RegionDesc } from '../packages/dat-parser/src/file-types/RegionDesc.js';
import { CellLandblock } from '../packages/dat-parser/src/file-types/CellLandblock.js';
import { Acgl2 } from '../packages/acgl2/src/index.js';
import { makeTerrainSampler } from '../packages/world-geom/src/index.js';
import { createFakeGl } from '../tests/_harness/acgl2FakeGl.ts';
import { chooseBrowser, type BrowserPreference } from './lib/glsl-check.ts';
import { isWsl, playwrightExecutable, runPage } from './glsl-compile-check.ts';

const CENTER = { bx: 0xa9, by: 0xb4 };

function findDatDir(): string | null {
  for (const d of [process.env.ACJS_DAT_DIR, resolve('dat'), "/mnt/c/Turbine/Asheron's Call", join(homedir(), 'ace-dats')]) {
    if (d && existsSync(join(d, 'client_portal.dat')) && existsSync(join(d, 'client_cell_1.dat'))) return d;
  }
  return null;
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const val = (flag: string): string | undefined => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };
  const prefer = (val('--browser') ?? 'auto') as BrowserPreference;
  const timeoutMs = Number(val('--timeout-ms') ?? 240000);
  const dir = findDatDir();
  if (!dir) { console.error('acgl2-host-world-smoke: no dats (set ACJS_DAT_DIR to the folder holding client_portal.dat and client_cell_1.dat)'); return 2; }
  const portalDb = new DatDatabase(new FileDatBytes(join(dir, 'client_portal.dat')));
  const cellDb = new DatDatabase(new FileDatBytes(join(dir, 'client_cell_1.dat')));
  const regionBytes = portalDb.getFileData(0x13000000)!;
  const region = new RegionDesc(new DatReader(regionBytes));

  // Record every file the load reads (both dats in one id space: portal ids and landblock ids never collide).
  const recorded = new Map<number, ArrayBuffer>();
  recorded.set(0x13000000, regionBytes);
  const rec = (db: DatDatabase) => ({
    getFileData: (id: number): ArrayBuffer | null => { const d = db.getFileData(id); if (d) recorded.set(id, d); return d; },
    hasFile: (id: number): boolean => db.hasFile(id),
  });
  const blocks: number[] = [];
  const objectBlocks: number[] = [];
  for (let dx = -2; dx <= 2; dx++) for (let dy = -2; dy <= 2; dy++) {
    const id = (((CENTER.bx + dx) << 24) | ((CENTER.by + dy) << 16) | 0xffff) >>> 0;
    blocks.push(id);
    if (Math.abs(dx) <= 1 && Math.abs(dy) <= 1) objectBlocks.push(id);
  }
  const fake = createFakeGl();
  const a = new Acgl2({ gl: fake.gl });
  a.finishPrograms();
  a.attachDats({ cell: rec(cellDb), portal: rec(portalDb) as never, region });
  const t0 = Date.now();
  for (const id of blocks) a.loadBlock(id, objectBlocks.includes(id));
  console.log(`node load: ${Date.now() - t0} ms, ${a.world!.liveParts} parts, ${a.lib!.meshes.length} meshes, ${recorded.size} dat files`);

  const lb = CellLandblock.read(new DatReader(cellDb.getFileData(((CENTER.bx << 24) | (CENTER.by << 16) | 0xffff) >>> 0)!));
  // Ground height under the eye (10 m west, 70 m south of the block centre) and under the look-at point (40 m north of it).
  const sampler = makeTerrainSampler(((CENTER.bx << 24) | (CENTER.by << 16) | 0xffff) >>> 0, lb, region);
  const eyeGround = sampler.sample(86, 26)?.z ?? 40;
  const centerGround = sampler.sample(96, 96)?.z ?? 40;
  const targetGround = sampler.sample(96, 136)?.z ?? 40;
  const markerGround = sampler.sample(88, 51)?.z ?? 40;
  const index: Array<[number, number, number]> = [];
  const parts: Buffer[] = [];
  let off = 0;
  for (const [id, buf] of recorded) { index.push([id, off, buf.byteLength]); parts.push(Buffer.from(buf)); off += buf.byteLength; }
  const b64 = Buffer.concat(parts).toString('base64');
  console.log(`embedded dat bytes: ${(off / 1048576).toFixed(1)} MiB (${(b64.length / 1048576).toFixed(1)} MiB base64)`);
  const worldData = { index, b64, blocks, objectBlocks, center: [CENTER.bx * 192 + 96, CENTER.by * 192 + 96], eyeGround, targetGround, centerGround, markerGround };

  const bundle = await build({
    entryPoints: ['tools/lib/acgl2-host-world-smoke-page.ts'], bundle: true, format: 'iife', platform: 'browser', target: 'es2020', write: false, logLevel: 'error',
  });
  const js = bundle.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
  const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>acgl2-host-world-smoke</title></head><body><pre id="glsl-check-result"></pre><script>window.__WORLD_DATA=${JSON.stringify(worldData)};</script><script>${js}</script></body></html>`;
  const choice = chooseBrowser({ prefer, playwrightExecutable: playwrightExecutable(), exists: existsSync, wsl: isWsl() });
  if (choice.kind === 'none') { console.error('acgl2-host-world-smoke: no browser available'); return 2; }
  let res: Record<string, unknown>;
  try { res = (await runPage(choice, html, timeoutMs)) as unknown as Record<string, unknown>; } catch (e) { console.error(`acgl2-host-world-smoke: browser run failed: ${e instanceof Error ? e.message : String(e)}`); return 2; }
  const outDir = val('--out-dir') ?? join(tmpdir(), 'acgl2-host-world-smoke');
  mkdirSync(outDir, { recursive: true });
  const save = (key: string, name: string): void => {
    const d = res[key] as string | undefined;
    delete res[key];
    if (d) { const p = join(outDir, name); writeFileSync(p, Buffer.from(d.replace(/^data:image\/png;base64,/, ''), 'base64')); console.log(`wrote ${p}`); }
  };
  save('png', 'A-host-frame.png'); save('pngWorldModelAlone', 'B-world-model-alone.png'); save('pngThreeTerrain', 'C-three-terrain-only.png');
  save('pngDiff', 'diff-A-vs-three-terrain.png'); save('pngOff', 'off-three-only.png');
  if (args.includes('--json')) { console.log(JSON.stringify(res, null, 2)); return res.allOk ? 0 : 1; }
  if (res.error) { console.error(`acgl2-host-world-smoke: page error: ${String(res.error)}`); return 1; }
  for (const k of ['renderer', 'buildMs', 'world', 'info', 'logs', 'matrixMaxAbsDiff', 'stats', 'hostFrame', 'hostVsWorldModelAlone', 'terrainVsThree', 'targets', 'offDecoyPixels', 'offAgainIdentical']) console.log(`${k}: ${JSON.stringify(res[k])}`);
  console.log('diff colours: green = both, red = three terrain but acgl2 shows sky, blue = acgl2 only (objects / beyond the reference)');
  for (const [k, v] of Object.entries((res.checks as Record<string, boolean>) ?? {})) console.log(`${v ? 'ok  ' : 'FAIL'}  ${k}`);
  console.log(`GL errors: ${(res.errors as string[]).length === 0 ? 'none' : (res.errors as string[]).join('; ')}`);
  console.log(res.allOk ? 'PASS' : 'FAIL');
  return res.allOk ? 0 : 1;
}

main().then((c) => process.exit(c), (e) => { console.error(e); process.exit(2); });

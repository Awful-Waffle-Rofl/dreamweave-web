/**
 * Real-GL smoke test of the acgl2 WORLD model: loads landblock 0xA9B4 (Holtburg: terrain for the 5x5 around it, statics, buildings and
 * scenery for the 3x3) into the real Acgl2 on a real WebGL2 context (headless Chrome, SwiftShader), draws three frames and fails on any
 * GL error. Also reports draws, calls per draw, the pixel coverage and writes the last frame as a PNG.
 *
 * Two halves. This Node half opens the client dats, runs the same load under a FAKE context while RECORDING every dat file the
 * load reads, and embeds those bytes in the page (the page needs no dat access). The browser half
 * (tools/lib/acgl2-world-smoke-page.ts, bundled by esbuild) then loads the world for real.
 *
 * Usage: timeout -k 30 600 npx tsx tools/acgl2-world-smoke.ts [--browser auto|playwright|windows] [--timeout-ms 240000] [--png <file>] [--json]
 * Dats: $ACJS_DAT_DIR, else ./dat, else /mnt/c/Turbine/Asheron's Call, else ~/ace-dats (the folder holding client_portal.dat).
 * Exit 0 all checks passed; 1 a check failed; 2 no browser, no dats, or the run failed.
 */
import { existsSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';
import { DatDatabase } from '../packages/dat-parser/src/DatDatabase.js';
import { FileDatBytes } from '../packages/dat-parser/src/node/FileDatBytes.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { RegionDesc } from '../packages/dat-parser/src/file-types/RegionDesc.js';
import { CellLandblock } from '../packages/dat-parser/src/file-types/CellLandblock.js';
import { Acgl2, RECOMMENDED_DYNAMIC_PARTS } from '../packages/acgl2/src/index.js';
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
  if (!dir) { console.error('acgl2-world-smoke: no dats (set ACJS_DAT_DIR to the folder holding client_portal.dat and client_cell_1.dat)'); return 2; }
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

  // A4.3: a second core WITH a dynamic band loads the 3x3 around 0x1035 (twelve real animated statics of Setup 0x0200186f) under the same recording, so the
  // animation files and the models are embedded for the page's animated-static check.
  const animBlocks: number[] = [];
  const bandFake = createFakeGl();
  const band = new Acgl2({ gl: bandFake.gl, dynamicParts: RECOMMENDED_DYNAMIC_PARTS });
  band.finishPrograms();
  band.attachDats({ cell: rec(cellDb), portal: rec(portalDb) as never, region });
  for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) { const id = (((0x10 + dx) << 24) | ((0x35 + dy) << 16) | 0xffff) >>> 0; animBlocks.push(id); band.loadBlock(id, true); }
  console.log(`node animated statics: ${JSON.stringify(band.statics?.stats)}`);

  const lb = CellLandblock.read(new DatReader(cellDb.getFileData(((CENTER.bx << 24) | (CENTER.by << 16) | 0xffff) >>> 0)!));
  // Ground height under the eye (10 m west, 70 m south of the block centre) and under the look-at point (40 m north of it).
  const sampler = makeTerrainSampler(((CENTER.bx << 24) | (CENTER.by << 16) | 0xffff) >>> 0, lb, region);
  const eyeGround = sampler.sample(86, 26)?.z ?? 40;
  const centerGround = sampler.sample(96, 96)?.z ?? 40;
  const targetGround = sampler.sample(96, 136)?.z ?? 40;
  const index: Array<[number, number, number]> = [];
  const parts: Buffer[] = [];
  let off = 0;
  for (const [id, buf] of recorded) { index.push([id, off, buf.byteLength]); parts.push(Buffer.from(buf)); off += buf.byteLength; }
  const b64 = Buffer.concat(parts).toString('base64');
  console.log(`embedded dat bytes: ${(off / 1048576).toFixed(1)} MiB (${(b64.length / 1048576).toFixed(1)} MiB base64)`);
  const worldData = { index, b64, blocks, objectBlocks, animBlocks, center: [CENTER.bx * 192 + 96, CENTER.by * 192 + 96], eyeGround, targetGround, centerGround };

  const bundle = await build({
    entryPoints: ['tools/lib/acgl2-world-smoke-page.ts'], bundle: true, format: 'iife', platform: 'browser', target: 'es2020', write: false, logLevel: 'error',
  });
  const js = bundle.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
  const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>acgl2-world-smoke</title></head><body><pre id="glsl-check-result"></pre><script>window.__WORLD_DATA=${JSON.stringify(worldData)};</script><script>${js}</script></body></html>`;
  const choice = chooseBrowser({ prefer, playwrightExecutable: playwrightExecutable(), exists: existsSync, wsl: isWsl() });
  if (choice.kind === 'none') { console.error('acgl2-world-smoke: no browser available'); return 2; }
  let res: Record<string, unknown>;
  try { res = (await runPage(choice, html, timeoutMs)) as unknown as Record<string, unknown>; } catch (e) { console.error(`acgl2-world-smoke: browser run failed: ${e instanceof Error ? e.message : String(e)}`); return 2; }
  const png = res.png as string | undefined;
  delete res.png;
  const over = res.overview as { png?: string; frames?: unknown[]; coverage?: unknown } | undefined;
  const overPng = over?.png;
  if (over) delete over.png;
  const fine = res.overviewFine as { png?: string } | undefined, coarse = res.overviewCoarse as { png?: string } | undefined;
  const finePng = fine?.png, coarsePng = coarse?.png;
  delete res.overviewFine; delete res.overviewCoarse;
  const tp = res.terrainPixel as { png?: string } | undefined;
  const tpPng = tp?.png;
  if (tp) delete tp.png;
  const pngPath = val('--png');
  const save = (data: string | undefined, path: string): void => { if (data) { writeFileSync(path, Buffer.from(data.replace(/^data:image\/png;base64,/, ''), 'base64')); console.log(`wrote ${path}`); } };
  if (pngPath) { save(png, pngPath); save(overPng, pngPath.replace(/\.png$/, '') + '.overview.png'); save(tpPng, pngPath.replace(/\.png$/, '') + '.terrain-diff.png'); save(finePng, pngPath.replace(/\.png$/, '') + '.overview-fine.png'); save(coarsePng, pngPath.replace(/\.png$/, '') + '.overview-coarse.png'); }
  if (args.includes('--json')) { console.log(JSON.stringify(res, null, 2)); return res.allOk ? 0 : 1; }
  if (res.error) { console.error(`acgl2-world-smoke: page error: ${String(res.error)}`); return 1; }
  console.log(`renderer: ${String(res.renderer)}  health: ${JSON.stringify(res.health)}  page load: ${String(res.loadMs)} ms`);
  console.log(`world: ${JSON.stringify(res.world)}`);
  for (const [i, f] of ((res.frames as unknown[]) ?? []).entries()) console.log(`frame ${i + 1}: ${JSON.stringify(f)}`);
  console.log(`coverage: ${JSON.stringify(res.coverage)}`);
  for (const [i, f] of (over?.frames ?? []).entries()) console.log(`overview frame ${i + 1}: ${JSON.stringify(f)}`);
  console.log(`overview coverage: ${JSON.stringify(over?.coverage)}`);
  console.log(`model facing (share of pixels that differ with culling off; right winding: ground < 0.05, overview < 0.01): ${JSON.stringify(res.modelFacing)}`);
  console.log(`terrain mip bias (mean abs channel difference of the ground rows, mipBias +4 against 0; the land program reads Frame.mipBias: > 4; with the land shader ignoring it the ground rows still differ by about 1 from the biased objects): ${res.terrainBiasDiff}`);
  console.log(`terrain pixel check: ${JSON.stringify(tp)}`);
  console.log(`animated static (A4.3; a held static drawn at two clocks differs, at one clock does not): ${JSON.stringify(res.animatedStatic)}`);
  console.log(`GL errors: ${(res.errors as string[]).length === 0 ? 'none' : (res.errors as string[]).join('; ')}`);
  console.log(res.allOk ? 'PASS' : 'FAIL');
  return res.allOk ? 0 : 1;
}

main().then((c) => process.exit(c), (e) => { console.error(e); process.exit(2); });

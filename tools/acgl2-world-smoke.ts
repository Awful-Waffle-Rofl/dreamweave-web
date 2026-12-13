/**
 * Real-GL smoke test of the acgl2 WORLD model: loads landblock 0xA9B4 (Holtburg: terrain for the 5x5 around it, statics, buildings and
 * scenery for the 3x3) into the real Acgl2 on a real WebGL2 context (headless Chrome, SwiftShader), draws three frames and fails on any
 * GL error. Also reports draws, calls per draw, the pixel coverage and writes the last frame as a PNG.
 *
 * Two halves. This Node half opens the client dats, runs the same load under a FAKE context while RECORDING every dat file the
 * load reads, and embeds those bytes in the page (the page needs no dat access). The browser half
 * (tools/lib/acgl2-world-smoke-page.ts, bundled by esbuild) then loads the world for real.
 *
 * Usage: timeout -k 30 600 npx tsx tools/acgl2-world-smoke.ts [--1999] [--browser auto|playwright|windows] [--timeout-ms 240000] [--png <file>] [--json]
 * --1999: the Oct-1999 retail dats (portal.dat iteration 102 + cell.dat iteration 67, see find1999DatDir) wearing ac1999PortalOverlay /
 * ac1999CellOverlay with an onError collector, drawn on landblocks 0x905C (Al-Arqas North) and 0xA9B4 (Holtburg). Fails on any overlay error, any
 * null read while loading blocks, any GL error or a bare frame; missing region detail images are reported as null reads. Exit 3: no 1999 dats.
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
import { ac1999CellOverlay, ac1999PortalOverlay } from '../packages/dat-parser/src/era1999/Ac1999Overlay.js';
import { Acgl2, RECOMMENDED_DYNAMIC_PARTS } from '../packages/acgl2/src/index.js';
import { makeTerrainSampler } from '../packages/world-geom/src/index.js';
import { createFakeGl } from '../tests/_harness/acgl2FakeGl.ts';
import { chooseBrowser, type BrowserPreference } from './lib/glsl-check.ts';
import { isWsl, playwrightExecutable, runPage } from './glsl-compile-check.ts';

/** The landblocks a run draws: Holtburg for the end-of-retail dats; Al-Arqas North and Holtburg for the 1999 dats. */
const CENTER_EOR = [{ bx: 0xa9, by: 0xb4 }];
const CENTERS_1999 = [{ bx: 0x90, by: 0x5c }, { bx: 0xa9, by: 0xb4 }];

/**
 * The 1999 dats (portal.dat 99.6 MB iteration 102, cell.dat 45.1 MB iteration 67; docs/ac1999-support.md "The 1999 DATs"): the first of
 * $AC1999_DAT_DIR, $AC_DW_FILES_DIR/ac1999-retail, ./dat-sets/ac1999-retail, ~/Games/AC1999, ~/ac1999-dats that holds portal.dat and cell.dat
 * and opens as a pre-ToD container. Never downloads.
 */
function find1999DatDir(): { dir: string | null; looked: string[] } {
  const filesDir = process.env.AC_DW_FILES_DIR;
  const cands = [process.env.AC1999_DAT_DIR, filesDir ? join(filesDir, 'ac1999-retail') : undefined, resolve('dat-sets', 'ac1999-retail'), join(homedir(), 'Games', 'AC1999'), join(homedir(), 'ac1999-dats')];
  const looked: string[] = [];
  for (const d of cands) {
    if (!d) continue;
    looked.push(d);
    if (existsSync(join(d, 'portal.dat')) && existsSync(join(d, 'cell.dat'))) return { dir: d, looked };
  }
  return { dir: null, looked };
}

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
  const is1999 = args.includes('--1999');
  let dir: string | null;
  if (is1999) {
    const r = find1999DatDir();
    if (!r.dir) { console.error(`acgl2-world-smoke --1999: no 1999 dats (portal.dat + cell.dat). Looked in: ${r.looked.join(', ')}. Set AC1999_DAT_DIR.`); return 3; }
    dir = r.dir;
  } else dir = findDatDir();
  if (!dir) { console.error('acgl2-world-smoke: no dats (set ACJS_DAT_DIR to the folder holding client_portal.dat and client_cell_1.dat)'); return 2; }
  const portalDb = new DatDatabase(new FileDatBytes(join(dir, is1999 ? 'portal.dat' : 'client_portal.dat')));
  const cellDb = new DatDatabase(new FileDatBytes(join(dir, is1999 ? 'cell.dat' : 'client_cell_1.dat')));
  const overlayErrors: string[] = [];
  if (is1999) {
    if (portalDb.container !== 'pre-tod' || cellDb.container !== 'pre-tod') { console.error(`acgl2-world-smoke --1999: ${dir} is not a pre-ToD pair (${portalDb.container} / ${cellDb.container})`); return 3; }
    const onError = (id: number, err: unknown): void => { overlayErrors.push(`0x${id.toString(16).padStart(8, '0')}: ${err instanceof Error ? err.message : String(err)}`); };
    portalDb.setOverlay(ac1999PortalOverlay({ onError }));
    cellDb.setOverlay(ac1999CellOverlay({ onError }));
    console.log(`1999 dats: portal iteration ${portalDb.totalIterations}, cell iteration ${cellDb.totalIterations}`);
  }
  let worst = 0;
  for (const center of is1999 ? CENTERS_1999 : CENTER_EOR) {
    console.log(`== landblock 0x${(((center.bx << 8) | center.by) >>> 0).toString(16).toUpperCase().padStart(4, '0')}${is1999 ? ' (1999 dats)' : ''}`);
    const code = await runScene({ args, val, prefer, timeoutMs, portalDb, cellDb, center, is1999, overlayErrors });
    worst = Math.max(worst, code);
  }
  if (is1999) { console.log(`overlay errors: ${overlayErrors.length}${overlayErrors.length ? ' ' + JSON.stringify(overlayErrors.slice(0, 20)) : ''}`); if (overlayErrors.length) worst = Math.max(worst, 1); }
  return worst;
}

interface Scene { args: string[]; val: (f: string) => string | undefined; prefer: BrowserPreference; timeoutMs: number; portalDb: DatDatabase; cellDb: DatDatabase; center: { bx: number; by: number }; is1999: boolean; overlayErrors: string[] }

async function runScene(sc: Scene): Promise<number> {
  const { args, val, prefer, timeoutMs, portalDb, cellDb, center: CENTER, is1999 } = sc;
  const regionBytes = portalDb.getFileData(0x13000000);
  if (!regionBytes) { console.error('acgl2-world-smoke: the portal has no region 0x13000000'); return is1999 ? 1 : 2; }
  const region = new RegionDesc(new DatReader(regionBytes));

  // Record every file the load reads (both dats in one id space: portal ids and landblock ids never collide).
  const recorded = new Map<number, ArrayBuffer>();
  recorded.set(0x13000000, regionBytes);
  // Reads that came back null. While the region is attached (A4.6 detail images) a null is reported, never fatal: the image just leaves its kind off.
  // Any null while loading blocks is a referenced file the dat did not serve (fatal in 1999 mode).
  let phase: 'attach' | 'load' = 'attach';
  const nullReads: Array<{ id: string; phase: string }> = [];
  const rec = (db: DatDatabase) => ({
    getFileData: (id: number): ArrayBuffer | null => {
      let d: ArrayBuffer | null = null;
      try { d = db.getFileData(id); } catch (e) { nullReads.push({ id: `0x${id.toString(16).padStart(8, '0')} threw: ${e instanceof Error ? e.message : String(e)}`, phase }); return null; }
      if (d) recorded.set(id, d); else nullReads.push({ id: `0x${id.toString(16).padStart(8, '0')}`, phase });
      return d;
    },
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
  phase = 'load';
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
  if (!is1999) for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) { const id = (((0x10 + dx) << 24) | ((0x35 + dy) << 16) | 0xffff) >>> 0; animBlocks.push(id); band.loadBlock(id, true); }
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
  const loadNulls = nullReads.filter((n) => n.phase === 'load'), attachNulls = nullReads.filter((n) => n.phase === 'attach');
  console.log(`null reads: ${attachNulls.length} while attaching the region (detail images and the like: reported, not fatal), ${loadNulls.length} while loading blocks${loadNulls.length ? ' ' + JSON.stringify([...new Set(loadNulls.map((n) => n.id))].slice(0, 30)) : ''}`);
  const worldData = { mode: is1999 ? '1999' : 'eor', index, b64, blocks, objectBlocks, animBlocks, center: [CENTER.bx * 192 + 96, CENTER.by * 192 + 96], eyeGround, targetGround, centerGround };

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
  const pngPath0 = val('--png');
  const pngPath = pngPath0 && is1999 ? pngPath0.replace(/\.png$/, '') + `.${CENTER.bx.toString(16)}${CENTER.by.toString(16)}.png` : pngPath0;
  const save = (data: string | undefined, path: string): void => { if (data) { writeFileSync(path, Buffer.from(data.replace(/^data:image\/png;base64,/, ''), 'base64')); console.log(`wrote ${path}`); } };
  if (pngPath) { save(png, pngPath); save(overPng, pngPath.replace(/\.png$/, '') + '.overview.png'); save(tpPng, pngPath.replace(/\.png$/, '') + '.terrain-diff.png'); save(finePng, pngPath.replace(/\.png$/, '') + '.overview-fine.png'); save(coarsePng, pngPath.replace(/\.png$/, '') + '.overview-coarse.png'); }
  const nullsOk = !is1999 || loadNulls.length === 0;
  res.allOk = Boolean(res.allOk) && nullsOk;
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

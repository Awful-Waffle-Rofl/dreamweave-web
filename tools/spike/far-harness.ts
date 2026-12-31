/** Spike: draw real landblocks with the real acgl2 core at a coordinate, in headless Chromium (software GL). npx tsx tools/spike/far-harness.ts <shots.json> <outdir> */
import { createServer } from 'node:http';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { DatDatabase } from '../../packages/dat-parser/src/DatDatabase.js';
import { FileDatBytes } from '../../packages/dat-parser/src/node/FileDatBytes.js';
const [shotsFile, out] = process.argv.slice(2);
const dir = process.env.ACJS_DAT_DIR ?? join(homedir(), 'ace-dats');
const db: Record<string, DatDatabase> = { portal: new DatDatabase(new FileDatBytes(join(dir, 'client_portal.dat'))), cell: new DatDatabase(new FileDatBytes(join(dir, 'client_cell_1.dat'))) };
const js = (await build({ entryPoints: ['tools/spike/far-harness-page.ts'], bundle: true, format: 'iife', platform: 'browser', target: 'es2020', write: false, logLevel: 'error', plugins: process.env.OLD_SHADERS ? [{ name: 'old', setup(b) { b.onLoad({ filter: /acgl2\/src\/shaders\/(water|land)\.ts$/ }, (q) => ({ loader: 'ts', contents: execFileSync('git', ['show', `${process.env.OLD_SHADERS}:${q.path.slice(q.path.indexOf('packages/acgl2'))}`], { encoding: 'utf8' }) })); } }] : [] })).outputFiles[0].text;
const srv = createServer((q, r) => {
  const m = /^\/f\/(portal|cell)\/(\d+)$/.exec(q.url ?? '');
  if (m) { const d = db[m[1]].getFileData(Number(m[2])); if (!d) { r.writeHead(204); r.end(); return; } r.writeHead(200); r.end(Buffer.from(d)); return; }
  if (q.url === '/p.js') { r.writeHead(200, { 'content-type': 'text/javascript' }); r.end(js); return; }
  r.writeHead(200, { 'content-type': 'text/html' }); r.end('<!doctype html><body><script src="/p.js"></script>');
});
await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
const port = (srv.address() as { port: number }).port;
mkdirSync(out, { recursive: true });
const b = await chromium.launch({ headless: true, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--mute-audio'] });
try {
  const p = await b.newPage(); p.on('console', (m) => console.log('[page]', m.text())); p.on('pageerror', (e) => console.log('[pageerror]', e.message));
  await p.goto(`http://127.0.0.1:${port}/`);
  const save = (f: string, d: string): void => { writeFileSync(join(out, f), Buffer.from(d.slice(d.indexOf(',') + 1), 'base64')); };
  for (const s of JSON.parse(readFileSync(shotsFile, 'utf8'))) {
    const t = Date.now();
    const r = (await p.evaluate((x) => (window as unknown as { shot: (x: unknown) => Promise<unknown> }).shot(x), s)) as Record<string, unknown> & { png?: string; atlas?: string[] };
    if (r.png) save(`${s.name}.png`, r.png); if (r.atlas) r.atlas.forEach((d, i) => save(`${s.name}-atlas${i}.png`, d));
    delete r.png; delete r.atlas; const st = r.stats as Record<string, number>; r.stats = { draws: st?.draws, triangles: st?.triangles };
    console.log(s.name, `${((Date.now() - t) / 1000).toFixed(1)}s`, JSON.stringify(r));
  }
} finally { await b.close(); srv.close(); }

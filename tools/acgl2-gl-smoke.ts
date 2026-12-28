/**
 * Real-GL smoke test for packages/acgl2: bundles tools/lib/acgl2-smoke-page.ts with esbuild and runs it in a headless browser
 * (SwiftShader), exactly like tools/glsl-compile-check.ts runs its compile page. The page constructs the real Acgl2 core on a
 * real WebGL2 context, draws synthetic lists and reads pixels back: part/surface/layer addressing, lighting, fog, output
 * encode, clip and alpha passes, land and punch, state three.js leaves behind, growth of the arena / texture array / data textures,
 * and that coalesce and multidraw leave the frame byte-identical.
 *
 * Usage: timeout -k 30 300 npx tsx tools/acgl2-gl-smoke.ts [--browser auto|playwright|windows] [--gpu] [--timeout-ms 120000] [--json]
 * --gpu runs the Windows browser (headless, muted, WSL interop) on the real graphics card through D3D11 instead of SwiftShader.
 * Exit 0 all checks passed; 1 a check failed or the core was unhealthy; 2 no browser, the run failed, or --gpu got a software renderer.
 */
import { existsSync } from 'node:fs';
import { build } from 'esbuild';
import { chooseBrowser, type BrowserPreference } from './lib/glsl-check.ts';
import { isWsl, playwrightExecutable, runPage } from './glsl-compile-check.ts';

const GPU_FLAGS: readonly string[] = ['--headless=new', '--mute-audio', '--use-angle=d3d11', '--ignore-gpu-blocklist'];

interface SmokeSample { name: string; x: number; y: number; got: number[]; want: number[]; ok: boolean }
interface SmokeResult {
  error?: string; renderer?: string; health?: { ok: boolean; reason?: string }; rawSelfCheck?: { ok: boolean; reason?: string };
  linkFailure?: string; multiDraw?: boolean; parallelCompile?: boolean; limits?: unknown; modeStats?: unknown; glError?: number; errors?: string[]; allOk?: boolean;
  results?: Array<{ name: string; ok: boolean; note?: string; samples: SmokeSample[] }>;
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const val = (flag: string): string | undefined => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };
  const gpu = args.includes('--gpu');
  const prefer = (gpu ? 'windows' : val('--browser') ?? 'auto') as BrowserPreference;
  const timeoutMs = Number(val('--timeout-ms') ?? 120000);
  const bundle = await build({
    entryPoints: ['tools/lib/acgl2-smoke-page.ts'], bundle: true, format: 'iife', platform: 'browser', target: 'es2020', write: false, logLevel: 'error',
  });
  const js = bundle.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
  const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>acgl2-smoke</title></head><body><pre id="glsl-check-result"></pre><script>${js}</script></body></html>`;
  const choice = chooseBrowser({ prefer, playwrightExecutable: playwrightExecutable(), exists: existsSync, wsl: isWsl() });
  if (choice.kind === 'none') { console.error('acgl2-smoke: no browser available'); return 2; }
  let res: SmokeResult;
  if (gpu && choice.kind !== 'windows') { console.error('acgl2-smoke: --gpu needs a Windows browser'); return 2; }
  try { res = (await runPage(choice, html, timeoutMs, gpu ? GPU_FLAGS : undefined)) as unknown as SmokeResult; } catch (e) { console.error(`acgl2-smoke: browser run failed: ${e instanceof Error ? e.message : String(e)}`); return 2; }
  if (args.includes('--json')) { console.log(JSON.stringify(res, null, 2)); return res.allOk ? 0 : 1; }
  if (res.error) { console.error(`acgl2-smoke: page error: ${res.error}`); return 1; }
  console.log(`renderer: ${res.renderer}`);
  if (gpu && /swiftshader|llvmpipe|basic render/i.test(res.renderer ?? '')) { console.error('acgl2-smoke: --gpu got a software renderer'); return 2; }
  console.log(`health: ${JSON.stringify(res.health)}  raw self-check: ${JSON.stringify(res.rawSelfCheck)}  multiDraw ext: ${res.multiDraw}  parallel compile: ${res.parallelCompile}`);
  if (res.linkFailure) { console.error(`LINK FAILURE: ${res.linkFailure}`); return 1; }
  for (const r of res.results ?? []) {
    console.log(`${r.ok ? 'ok  ' : 'FAIL'}  ${r.name}${r.note ? ` (${r.note})` : ''}`);
    if (!r.ok) for (const s of r.samples) console.log(`        ${s.name} at (${s.x},${s.y}): got [${s.got}] want [${s.want}] ${s.ok ? '' : '<-- MISMATCH'}`);
  }
  if (res.errors?.length) console.log(`GL errors: ${res.errors.join('; ')}`);
  console.log(`mode stats: ${JSON.stringify(res.modeStats)}  gl.getError: ${res.glError}`);
  const failed = (res.results ?? []).filter((r) => !r.ok).length;
  console.log(res.allOk ? `${(res.results ?? []).length}/${(res.results ?? []).length} passed` : `${failed} failed`);
  return res.allOk ? 0 : 1;
}

main().then((c) => process.exit(c), (e) => { console.error(e); process.exit(2); });

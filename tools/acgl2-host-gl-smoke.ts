/**
 * Real-GL smoke test for the acgl2 HOST bridge (packages/renderer/src/dreamweave/acgl2/frame.ts): bundles
 * tools/lib/acgl2-host-smoke-page.ts with esbuild and runs it in a headless browser (SwiftShader), like tools/acgl2-gl-smoke.ts.
 * The page runs the real three.js renderer and the real Acgl2 core on one context, with a stand-in for the world model that
 * stamps rectangles and then dirties the GL state, and reads pixels back: the frame order, that the target is re-set after every
 * resetState, that off restores three exactly, and that a multisampled scene target receives the alpha pass.
 *
 * Usage: timeout -k 30 300 npx tsx tools/acgl2-host-gl-smoke.ts [--browser auto|playwright|windows] [--timeout-ms 120000] [--json]
 * Exit 0 all checks passed; 1 a check failed or the core was unhealthy; 2 no browser or the run failed.
 * It needs a browser, so it runs on the main PC, not through the sim queue.
 */
import { existsSync } from 'node:fs';
import { build } from 'esbuild';
import { chooseBrowser, type BrowserPreference } from './lib/glsl-check.ts';
import { isWsl, playwrightExecutable, runPage } from './glsl-compile-check.ts';

interface Sample { name: string; x: number; y: number; got: number[]; want: number[]; ok: boolean }
interface SmokeResult {
  error?: string; renderer?: string; health?: { ok: boolean; reason?: string }; glError?: number; errors?: string[]; allOk?: boolean;
  results?: Array<{ name: string; ok: boolean; note?: string; samples: Sample[] }>;
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const val = (flag: string): string | undefined => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };
  const prefer = (val('--browser') ?? 'auto') as BrowserPreference;
  const timeoutMs = Number(val('--timeout-ms') ?? 120000);
  const bundle = await build({
    entryPoints: ['tools/lib/acgl2-host-smoke-page.ts'], bundle: true, format: 'iife', platform: 'browser', target: 'es2020', write: false, logLevel: 'error',
  });
  const js = bundle.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
  const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>acgl2-host-smoke</title></head><body><pre id="glsl-check-result"></pre><script>${js}</script></body></html>`;
  const choice = chooseBrowser({ prefer, playwrightExecutable: playwrightExecutable(), exists: existsSync, wsl: isWsl() });
  if (choice.kind === 'none') { console.error('acgl2-host-smoke: no browser available'); return 2; }
  let res: SmokeResult;
  try { res = (await runPage(choice, html, timeoutMs)) as unknown as SmokeResult; } catch (e) { console.error(`acgl2-host-smoke: browser run failed: ${e instanceof Error ? e.message : String(e)}`); return 2; }
  if (args.includes('--json')) { console.log(JSON.stringify(res, null, 2)); return res.allOk ? 0 : 1; }
  if (res.error) { console.error(`acgl2-host-smoke: page error: ${res.error}`); return 1; }
  console.log(`renderer: ${res.renderer}`);
  console.log(`health: ${JSON.stringify(res.health)}`);
  for (const r of res.results ?? []) {
    console.log(`${r.ok ? 'ok  ' : 'FAIL'}  ${r.name}${r.note ? ` (${r.note})` : ''}`);
    if (!r.ok) for (const s of r.samples) console.log(`        ${s.name} at (${s.x},${s.y}): got [${s.got}] want [${s.want}] ${s.ok ? '' : '<-- MISMATCH'}`);
  }
  if (res.errors?.length) console.log(`GL errors: ${res.errors.join('; ')}`);
  console.log(`gl.getError: ${res.glError}`);
  const failed = (res.results ?? []).filter((r) => !r.ok).length;
  console.log(res.allOk ? `${(res.results ?? []).length}/${(res.results ?? []).length} passed` : `${failed} failed`);
  return res.allOk ? 0 : 1;
}

main().then((c) => process.exit(c), (e) => { console.error(e); process.exit(2); });

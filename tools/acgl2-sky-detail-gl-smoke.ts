/**
 * Real-GL twin for the acgl2 sky detail (the baked moon and sun discs and the moon scale) (M6): bundles tools/lib/acgl2-sky-detail-smoke-page.ts with esbuild and runs it in a headless browser (SwiftShader).
 *  The page draws a moon and the sun with three (its real retail-lit sky material, the installer's own scale arithmetic and baked-map swap) and with acgl2 (the real SkyPass over a real ModelLib, fed by the real
 * SkyDetailAdopter) on one context, same camera, and compares the pixels (the moon, the sun, both with the effect off, positive controls).
 *
 * It needs a browser, so it runs on the main PC, not through the sim queue.
 */
import { existsSync } from 'node:fs';
import { build } from 'esbuild';
import { chooseBrowser, type BrowserPreference } from './lib/glsl-check.ts';
import { isWsl, playwrightExecutable, runPage } from './glsl-compile-check.ts';

interface SmokeResult {
  error?: string; renderer?: string; health?: { ok: boolean; reason?: string }; glError?: number; errors?: string[]; allOk?: boolean;
  results?: Array<{ name: string; ok: boolean; note?: string; metrics?: Record<string, number> }>;
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const val = (flag: string): string | undefined => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };
  const prefer = (val('--browser') ?? 'auto') as BrowserPreference;
  const timeoutMs = Number(val('--timeout-ms') ?? 120000);
  const bundle = await build({
    entryPoints: ['tools/lib/acgl2-sky-detail-smoke-page.ts'], bundle: true, format: 'iife', platform: 'browser', target: 'es2020', write: false, logLevel: 'error',
  });
  const js = bundle.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
  const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>acgl2-sky-detail-smoke</title></head><body><pre id="glsl-check-result"></pre><script>${js}</script></body></html>`;
  const choice = chooseBrowser({ prefer, playwrightExecutable: playwrightExecutable(), exists: existsSync, wsl: isWsl() });
  if (choice.kind === 'none') { console.error('acgl2-sky-detail-smoke: no browser available'); return 2; }
  let res: SmokeResult;
  try { res = (await runPage(choice, html, timeoutMs)) as unknown as SmokeResult; } catch (e) { console.error(`acgl2-sky-detail-smoke: browser run failed: ${e instanceof Error ? e.message : String(e)}`); return 2; }
  if (args.includes('--json')) { console.log(JSON.stringify(res, null, 2)); return res.allOk ? 0 : 1; }
  if (res.error) { console.error(`acgl2-sky-detail-smoke: page error: ${res.error}`); return 1; }
  console.log(`renderer: ${res.renderer}`);
  console.log(`health: ${JSON.stringify(res.health)}`);
  for (const r of res.results ?? []) {
    console.log(`${r.ok ? 'ok  ' : 'FAIL'}  ${r.name}${r.note ? ` (${r.note})` : ''}`);
    if (r.metrics) console.log(`        ${JSON.stringify(r.metrics)}`);
  }
  if (res.errors?.length) console.log(`GL errors: ${res.errors.join('; ')}`);
  console.log(`gl.getError: ${res.glError}`);
  const failed = (res.results ?? []).filter((r) => !r.ok).length;
  console.log(res.allOk ? `${(res.results ?? []).length}/${(res.results ?? []).length} passed` : `${failed} failed`);
  return res.allOk ? 0 : 1;
}

main().then((c) => process.exit(c), (e) => { console.error(e); process.exit(2); });

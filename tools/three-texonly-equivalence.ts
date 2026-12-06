/**
 * Equivalence harness for the three-texonly patch (tools/lib/three-texonly.ts) on a real WebGL2 context.
 *
 *   timeout -k 30 400 npx tsx tools/three-texonly-equivalence.ts [--browser auto|playwright|windows] [--timeout-ms 300000] [--cases <substring>[,...]] [--list] [--json]
 *
 * The same scenes are rendered four times in one headless browser (Playwright Chromium, else Windows Chrome or Edge through WSL interop, on SwiftShader; the
 * launcher is tools/glsl-compile-check.ts's): on UNPATCHED three (`pristine`), on the patched three with the flag off (`off`), on (`on`) and on with verify
 * mode (`verify`). At every draw call the page records the GL state the draw sees (program, every active uniform's value through gl.getUniform, the 2D and
 * cube binding of sixteen texture units, framebuffer, viewport) and after every render() the pixels. The patch is correct when all four runs record the SAME
 * sequence, and `on` took the texture-only path as often as each case says (tools/lib/three-texonly-equiv-cases.ts has the cases and the reasoning
 * behind every count). A case that never skips would prove nothing, so the counts are part of the verdict.
 *
 * Exit 0: every case passed. 1: a case failed (its problems are printed). 2: bad arguments, no browser, or the browser run failed or timed out.
 * Mutation proof: see docs/perf-lab.md section 6 (drop a term from the digest in tools/lib/three-texonly-runtime.js and this must exit 1).
 */
import { build } from 'esbuild';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chooseBrowser, type BrowserChoice } from './lib/glsl-check.ts';
import { isWsl, playwrightExecutable, runResultPage } from './glsl-compile-check.ts';
import { threeTexOnlyEsbuildPlugin } from './lib/three-texonly.ts';
import { ALL_CASES, judge, type CaseRun, type CaseVerdict, type Mode } from './lib/three-texonly-equiv-cases.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const RESULT_ID = 'three-texonly-result';
export const DEFAULT_TIMEOUT_MS = 300000;

export interface Args { list: boolean; json: boolean; browser: 'auto' | 'playwright' | 'windows'; timeoutMs: number; cases: string[] | null }

export function parseArgs(argv: readonly string[]): Args | { error: string } {
  const a: Args = { list: false, json: false, browser: 'auto', timeoutMs: DEFAULT_TIMEOUT_MS, cases: null };
  for (let i = 0; i < argv.length; i++) {
    const x = argv[i];
    const value = (): string | null => (i + 1 < argv.length && !argv[i + 1].startsWith('--') ? argv[++i] : null);
    if (x === '--list') a.list = true;
    else if (x === '--json') a.json = true;
    else if (x === '--browser') { const v = value(); if (v !== 'auto' && v !== 'playwright' && v !== 'windows') return { error: `--browser must be auto, playwright or windows (got ${v ?? 'nothing'})` }; a.browser = v; }
    else if (x === '--timeout-ms') { const v = Number(value()); if (!Number.isInteger(v) || v < 1000) return { error: '--timeout-ms needs an integer of at least 1000' }; a.timeoutMs = v; }
    else if (x === '--cases') { const v = value(); if (!v) return { error: '--cases needs a comma-separated list of name substrings' }; a.cases = v.split(',').filter(Boolean); }
    else return { error: `unknown argument ${x}` };
  }
  return a;
}

/** One self-contained page: both three bundles (patched through the same esbuild plugin the dev pre-bundle uses, and pristine), then the four modes. */
export async function buildPage(only: readonly string[] | null): Promise<string> {
  const entry = (name: string): string => `import * as T from 'three';\nimport { runAll } from './tools/lib/three-texonly-equiv-cases.ts';\nexport const run = (canvas, mode, only) => runAll(T, canvas, mode, only);\nexport const name = ${JSON.stringify(name)};\n`;
  const bundle = async (name: string, patched: boolean): Promise<string> => {
    const r = await build({
      stdin: { contents: entry(name), resolveDir: ROOT, sourcefile: `${name}.ts`, loader: 'ts' },
      bundle: true, write: false, format: 'iife', globalName: name, platform: 'browser', target: 'es2022', logLevel: 'silent',
      plugins: patched ? [threeTexOnlyEsbuildPlugin()] : [],
    });
    // A literal closing script tag in the bundle would end the inline script.
    return r.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
  };
  const [patched, pristine] = [await bundle('PatchedBundle', true), await bundle('PristineBundle', false)];
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>three-texonly-equivalence</title></head><body>
<pre id="${RESULT_ID}"></pre>
<script>${pristine}</script>
<script>${patched}</script>
<script>
(function () {
  var only = ${JSON.stringify(only)};
  var out = { renderer: null, runs: {}, error: null };
  try {
    var modes = ['pristine', 'off', 'on', 'verify'];
    for (var i = 0; i < modes.length; i++) {
      var canvas = document.createElement('canvas'); canvas.width = 64; canvas.height = 64;
      var bundle = modes[i] === 'pristine' ? PristineBundle : PatchedBundle;
      out.runs[modes[i]] = bundle.run(canvas, modes[i], only);
      if (out.renderer === null) { var g = canvas.getContext('webgl2'); var x = g.getExtension('WEBGL_debug_renderer_info'); out.renderer = String(g.getParameter(x ? x.UNMASKED_RENDERER_WEBGL : g.RENDERER)); }
    }
  } catch (e) { out.error = String(e && e.stack || e); }
  document.getElementById('${RESULT_ID}').textContent = JSON.stringify(out);
})();
</script></body></html>`;
}

export interface PageResult { renderer: string | null; runs: Record<Mode, Record<string, CaseRun>>; error: string | null }

/** Judge every case of a page result. Pure. */
export function verdicts(r: PageResult, only: readonly string[] | null): CaseVerdict[] {
  const out: CaseVerdict[] = [];
  for (const def of ALL_CASES) {
    if (only && !only.some((n) => def.name.includes(n))) continue;
    const runs: Partial<Record<Mode, CaseRun>> = {};
    for (const m of ['pristine', 'off', 'on', 'verify'] as const) if (r.runs[m]?.[def.name]) runs[m] = r.runs[m][def.name];
    if (!runs.off) { out.push({ name: def.name, ok: false, problems: ['the page returned no run for this case'], skipped: 0, draws: 0, lit: 0 }); continue; }
    out.push(judge(def, runs));
  }
  // The fuzz cases carry no count of their own; together they must have used the path, or the random scenes were too hostile to prove anything.
  const fuzz = out.filter((v) => v.name.startsWith('fuzz seed'));
  if (fuzz.length >= 8) {
    const total = fuzz.reduce((n, v) => n + v.skipped, 0);
    const need = fuzz.length * 5;
    out.push({ name: `fuzz coverage (${fuzz.length} seeds)`, ok: total >= need, problems: total >= need ? [] : [`the fuzz seeds made ${total} texture-only draws in total, need at least ${need}`], skipped: total, draws: 0, lit: 0 });
  }
  return out;
}

export function report(r: PageResult, vs: readonly CaseVerdict[]): string[] {
  const lines = [`renderer: ${r.renderer ?? 'none'}`];
  for (const v of vs) lines.push(`${v.ok ? 'ok  ' : 'FAIL'} ${v.name}  (draws ${v.draws}, texture-only ${v.skipped}, lit px ${v.lit})`);
  for (const v of vs) for (const p of v.problems) lines.push(`  ${v.name}: ${p}`);
  const bad = vs.filter((v) => !v.ok).length;
  lines.push(`${vs.length - bad}/${vs.length} cases passed, ${vs.reduce((n, v) => n + v.skipped, 0)} texture-only draws in total`);
  return lines;
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  if ('error' in args) { console.error(`three-texonly-equivalence: ${args.error}`); return 2; }
  if (args.list) { for (const c of ALL_CASES) console.log(c.name); return 0; }
  if (args.cases && !ALL_CASES.some((c) => args.cases!.some((n) => c.name.includes(n)))) { console.error('three-texonly-equivalence: --cases matches no case (use --list)'); return 2; }
  const choice: BrowserChoice = chooseBrowser({ prefer: args.browser, playwrightExecutable: playwrightExecutable(), exists: existsSync, wsl: isWsl() });
  if (choice.kind === 'none') { console.error(`three-texonly-equivalence: ${choice.reason}`); return 2; }
  const html = await buildPage(args.cases);
  let result: PageResult;
  try {
    result = JSON.parse(await runResultPage(choice, html, args.timeoutMs, RESULT_ID)) as PageResult;
  } catch (e) {
    console.error(`three-texonly-equivalence: the browser run failed: ${(e as Error).message}`);
    return 2;
  }
  if (result.error) { console.error(`three-texonly-equivalence: the page failed:\n${result.error}`); return 2; }
  if (args.json) console.log(JSON.stringify(result));
  const vs = verdicts(result, args.cases);
  for (const l of report(result, vs)) console.log(l);
  return vs.every((v) => v.ok) ? 0 : 1;
}

if (process.argv[1] && join(process.argv[1]).endsWith('three-texonly-equivalence.ts')) {
  main().then((c) => process.exit(c), (e) => { console.error(e); process.exit(2); });
}

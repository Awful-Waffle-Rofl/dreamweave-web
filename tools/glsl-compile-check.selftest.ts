/**
 * Self-test for tools/lib/glsl-check.ts (pure parts of tools/glsl-compile-check.ts; no browser, no GPU).
 * Usage: npx tsx tools/glsl-compile-check.selftest.ts   (exit 1 on a failed check)
 *
 * The compile page's own script is run in a vm against a fake document and a fake WebGL2 context, so its result shape,
 * its log joining and its escaping are checked without a browser; the real compile is the tool's own job.
 */
import { runInNewContext } from 'node:vm';
import {
  brokenControl, buildCompilePage, chooseBrowser, CONTROL_IDENTIFIER, parseDumpedDom, passed, RESULT_ELEMENT_ID,
  unescapeHtmlText, verdict, WINDOWS_BROWSERS, type GlslPageResult, type GlslProgram, type GlslProgramResult,
} from './lib/glsl-check.ts';

let fail = 0;
const eq = (name: string, got: unknown, want: unknown) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) { fail++; console.error(`FAIL ${name}: got ${JSON.stringify(got)} want ${JSON.stringify(want)}`); } else console.log(`ok   ${name}`);
};
const throws = (name: string, fn: () => unknown) => {
  try { fn(); fail++; console.error(`FAIL ${name}: did not throw`); } catch { console.log(`ok   ${name}`); }
};

const prog = (name: string, fragment = 'precision highp float;\nvoid main() {\n\tgl_FragColor = vec4( 1.0 );\n}\n'): GlslProgram =>
  ({ name, vertex: 'void main() { gl_Position = vec4( 0.0 ); }', fragment });

// --- the control ---
{
  const base = prog('water/a');
  const c = brokenControl(base);
  eq('control: expects failure, keeps the vertex, names its base', [c.expectFail, c.vertex === base.vertex, c.name.includes('water/a')], [true, true, true]);
  eq('control: reads the undeclared identifier just before main', c.fragment.indexOf(CONTROL_IDENTIFIER) < c.fragment.indexOf('void main() {'), true);
  eq('control: the base is otherwise unchanged', c.fragment.replace(/float dwGlslCheckBroken\(\) \{ return dwGlslCheckUndeclared; \}\n/, ''), base.fragment);
  throws('control: a fragment without main throws', () => brokenControl(prog('x', 'nothing here')));
}

// --- the page, run against a fake WebGL2 ---
function runPage(html: string, gl: unknown): string {
  const script = /<script>([\s\S]*)<\/script>/.exec(html)![1];
  const el = { textContent: '' };
  const document = {
    createElement: () => ({ getContext: (kind: string) => (kind === 'webgl2' ? gl : null) }),
    getElementById: (id: string) => (id === RESULT_ELEMENT_ID ? el : null),
  };
  runInNewContext(script, { document, JSON, String });
  return el.textContent;
}
/** A fake context: a shader fails to compile when its source contains `BAD`, a program fails to link when either did. */
function fakeGl() {
  const shaders: Array<{ src: string; ok: boolean }> = [];
  return {
    VERTEX_SHADER: 1, FRAGMENT_SHADER: 2, COMPILE_STATUS: 3, LINK_STATUS: 4, RENDERER: 5,
    getParameter: () => 'Fake GL',
    createShader: () => { const s = { src: '', ok: false }; shaders.push(s); return s; },
    shaderSource: (s: { src: string }, src: string) => { s.src = src; },
    compileShader: (s: { src: string; ok: boolean }) => { s.ok = !s.src.includes('BAD'); },
    getShaderParameter: (s: { ok: boolean }) => s.ok,
    getShaderInfoLog: (s: { ok: boolean; src: string }) => (s.ok ? '' : `ERROR: 0:1: 'BAD' : undeclared identifier <${s.src.length}>`),
    createProgram: () => ({ parts: [] as Array<{ ok: boolean }> }),
    attachShader: (p: { parts: Array<{ ok: boolean }> }, s: { ok: boolean }) => { p.parts.push(s); },
    linkProgram: () => {},
    getProgramParameter: (p: { parts: Array<{ ok: boolean }> }) => p.parts.every((s) => s.ok),
    getProgramInfoLog: () => 'link failed',
    deleteProgram: () => {}, deleteShader: () => {},
  };
}
{
  const programs = [prog('p/ok'), prog('p/bad', 'void main() { BAD; }'), { ...prog('p/control', 'void main() { BAD; }'), expectFail: true }];
  const html = buildCompilePage(programs);
  const text = runPage(html, fakeGl());
  const page = JSON.parse(text) as GlslPageResult;
  eq('page: renderer and one result per program, in order', [page.renderer, page.results.map((r) => r.name)], ['Fake GL', ['p/ok', 'p/bad', 'p/control']]);
  eq('page: statuses', page.results.map((r) => [r.vertexOk, r.fragmentOk, r.linkOk, r.expectFail]), [[true, true, true, false], [true, false, false, false], [true, false, false, true]]);
  eq('page: a failure carries the shader log and the link log', page.results[1].log.split('\n'), ["ERROR: 0:1: 'BAD' : undeclared identifier <20>", 'link failed']);
  eq('page: a source containing </script> cannot close the script element', buildCompilePage([prog('x', 'void main() { } // </script>')]).match(/<\/script>/g)?.length, 1);
  eq('page: no WebGL2 context reports renderer null', JSON.parse(runPage(html, null)), { renderer: null, results: [] });

  // A --dump-dom of that page: the text node is HTML-escaped.
  const dumped = `<html><body><pre id="${RESULT_ELEMENT_ID}">${text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</pre><script>...</script></body></html>`;
  eq('dump: parses back to the same result', parseDumpedDom(dumped), page);
  throws('dump: an empty result element throws', () => parseDumpedDom(`<pre id="${RESULT_ELEMENT_ID}"></pre>`));
  throws('dump: no result element throws', () => parseDumpedDom('<html></html>'));
  eq('unescape: entities, ampersand last', unescapeHtmlText('&lt;a&gt; &quot;b&quot; &amp;lt;'), '<a> "b" &lt;');
}

// --- the verdict ---
{
  const r = (name: string, ok: boolean, expectFail = false): GlslProgramResult => ({ name, vertexOk: true, fragmentOk: ok, linkOk: ok, log: ok ? '' : 'ERROR: x', expectFail });
  const asked = [prog('a'), prog('b'), { ...prog('c'), expectFail: true }];
  eq('passed: a good program, a broken control', [passed(r('a', true)), passed(r('c', false, true)), passed(r('c', true, true)), passed(r('a', false))], [true, true, false, false]);
  eq('verdict: all good is exit 0', verdict({ renderer: 'R', results: [r('a', true), r('b', true), r('c', false, true)] }, asked).exitCode, 0);
  eq('verdict: one failing program is exit 1', verdict({ renderer: 'R', results: [r('a', true), r('b', false), r('c', false, true)] }, asked).exitCode, 1);
  const compiled = verdict({ renderer: 'R', results: [r('a', true), r('b', true), r('c', true, true)] }, asked);
  eq('verdict: a control that compiled is exit 1 and says so', [compiled.exitCode, compiled.lines.some((l) => l.includes('CONTROL COMPILED'))], [1, true]);
  eq('verdict: a program missing from the page is a failure', verdict({ renderer: 'R', results: [r('a', true), r('c', false, true)] }, asked).failed, 1);
  eq('verdict: no WebGL2 is exit 1', verdict({ renderer: null, results: [] }, asked).exitCode, 1);
  eq('verdict: the failing program prints its log', verdict({ renderer: 'R', results: [r('a', true), r('b', false), r('c', false, true)] }, asked).lines.some((l) => l.trim() === 'ERROR: x'), true);
}

// --- the browser choice ---
{
  const pw = '/home/u/.cache/ms-playwright/chromium/chrome';
  const has = (...paths: string[]) => (p: string) => paths.includes(p);
  eq('browser: Playwright first when installed', chooseBrowser({ prefer: 'auto', playwrightExecutable: pw, exists: has(pw, WINDOWS_BROWSERS[0]), wsl: true }).kind, 'playwright');
  eq('browser: else Windows Chrome in WSL', chooseBrowser({ prefer: 'auto', playwrightExecutable: pw, exists: has(WINDOWS_BROWSERS[0]), wsl: true }), { kind: 'windows', executable: WINDOWS_BROWSERS[0] });
  eq('browser: Edge when Chrome is absent', chooseBrowser({ prefer: 'auto', playwrightExecutable: null, exists: has(WINDOWS_BROWSERS[3]), wsl: true }), { kind: 'windows', executable: WINDOWS_BROWSERS[3] });
  eq('browser: no Windows browsers outside WSL', chooseBrowser({ prefer: 'auto', playwrightExecutable: null, exists: has(WINDOWS_BROWSERS[0]), wsl: false }).kind, 'none');
  eq('browser: a forced kind that is missing is none', [
    chooseBrowser({ prefer: 'playwright', playwrightExecutable: pw, exists: has(WINDOWS_BROWSERS[0]), wsl: true }).kind,
    chooseBrowser({ prefer: 'windows', playwrightExecutable: pw, exists: has(pw), wsl: true }).kind,
  ], ['none', 'none']);
}

if (fail) { console.error(`${fail} check(s) failed`); process.exit(1); }
console.log('all checks passed');

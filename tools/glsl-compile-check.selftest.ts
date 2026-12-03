/**
 * Self-test for tools/lib/glsl-check.ts (pure parts of tools/glsl-compile-check.ts; no browser, no GPU).
 * Usage: npx tsx tools/glsl-compile-check.selftest.ts   (exit 1 on a failed check)
 *
 * The compile page's own script is run in a vm against a fake document and a fake WebGL2 context, so its result shape,
 * its log joining and its escaping are checked without a browser; the real compile is the tool's own job.
 */
import { runInNewContext } from 'node:vm';
import {
  brokenControl, buildCompilePage, chooseBrowser, CONTROL_IDENTIFIER, DEFAULT_TIMEOUT_MS, parseCliArgs, parseDumpedDom, passed,
  RESULT_ELEMENT_ID, runCheck, unescapeHtmlText, verdict, WINDOWS_BROWSERS,
  type BrowserChoice, type GlslPageResult, type GlslProgram, type GlslProgramProvider, type GlslProgramResult,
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
/**
 * A fake context: a shader fails to compile when its source contains `BAD` or the control's undeclared identifier (its
 * log names which), and a program fails to link when either shader did.
 */
function fakeGl() {
  const shaders: Array<{ src: string; ok: boolean }> = [];
  return {
    VERTEX_SHADER: 1, FRAGMENT_SHADER: 2, COMPILE_STATUS: 3, LINK_STATUS: 4, RENDERER: 5,
    getParameter: () => 'Fake GL',
    createShader: () => { const s = { src: '', ok: false }; shaders.push(s); return s; },
    shaderSource: (s: { src: string }, src: string) => { s.src = src; },
    compileShader: (s: { src: string; ok: boolean }) => { s.ok = !s.src.includes('BAD') && !s.src.includes(CONTROL_IDENTIFIER); },
    getShaderParameter: (s: { ok: boolean }) => s.ok,
    getShaderInfoLog: (s: { ok: boolean; src: string }) => (s.ok ? ''
      : `ERROR: 0:1: '${s.src.includes('BAD') ? 'BAD' : CONTROL_IDENTIFIER}' : undeclared identifier <${s.src.length}>`),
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
  const CONTROL_LOG = `ERROR: 0:9: '${CONTROL_IDENTIFIER}' : undeclared identifier`;
  const r = (name: string, ok: boolean, log = ok ? '' : 'ERROR: x', echoExpectFail = false): GlslProgramResult =>
    ({ name, vertexOk: true, fragmentOk: ok, linkOk: ok, log, expectFail: echoExpectFail });
  const asked = [prog('a'), prog('b'), { ...prog('c'), expectFail: true }];
  const good = (): GlslProgramResult[] => [r('a', true), r('b', true), r('c', false, CONTROL_LOG, true)];
  eq('passed: a good program; a broken program', [passed(r('a', true), false), passed(r('a', false), false)], [true, false]);
  eq('passed: the control passes only failing with its identifier in the log', [
    passed(r('c', false, CONTROL_LOG), true), passed(r('c', false, 'ERROR: something else'), true), passed(r('c', true), true),
  ], [true, false, false]);
  eq('verdict: all good is exit 0', verdict({ renderer: 'R', results: good() }, asked).exitCode, 0);
  eq('verdict: one failing program is exit 1', verdict({ renderer: 'R', results: [r('a', true), r('b', false), good()[2]] }, asked).exitCode, 1);
  const compiled = verdict({ renderer: 'R', results: [r('a', true), r('b', true), r('c', true, '', true)] }, asked);
  eq('verdict: a control that compiled is exit 1 and says so', [compiled.exitCode, compiled.lines.some((l) => l.includes('CONTROL COMPILED'))], [1, true]);
  const other = verdict({ renderer: 'R', results: [r('a', true), r('b', true), r('c', false, 'ERROR: base broken', true)] }, asked);
  eq('verdict: a control failing for another reason is exit 1 and says so', [other.exitCode, other.lines.some((l) => l.includes('ANOTHER REASON'))], [1, true]);
  // expectFail comes from what the run asked for: a page that echoes expectFail wrongly cannot flip a verdict.
  eq('verdict: a page claiming a real program is the control does not make its failure pass',
    verdict({ renderer: 'R', results: [r('a', false, CONTROL_LOG, true), r('b', true), good()[2]] }, asked).exitCode, 1);
  eq('verdict: a page denying the control is still judged as the control',
    verdict({ renderer: 'R', results: [r('a', true), r('b', true), r('c', false, CONTROL_LOG, false)] }, asked).exitCode, 0);
  eq('verdict: a program missing from the page is a failure', verdict({ renderer: 'R', results: [r('a', true), good()[2]] }, asked).failed, 1);
  eq('verdict: a result nobody asked for counts for nothing', verdict({ renderer: 'R', results: [...good(), r('zz', false)] }, asked).exitCode, 0);
  eq('verdict: no WebGL2 is exit 1', verdict({ renderer: null, results: [] }, asked).exitCode, 1);
  eq('verdict: the failing program prints its log', verdict({ renderer: 'R', results: [r('a', true), r('b', false), good()[2]] }, asked).lines.some((l) => l.trim() === 'ERROR: x'), true);
}

// --- the arguments ---
{
  eq('args: defaults', parseCliArgs([]), { list: false, provider: null, browser: 'auto', timeoutMs: DEFAULT_TIMEOUT_MS });
  eq('args: every flag', parseCliArgs(['--provider', 'water', '--browser', 'windows', '--timeout-ms', '400', '--list']), { list: true, provider: 'water', browser: 'windows', timeoutMs: 400 });
  for (const bad of [['--timeout-ms', 'abc'], ['--timeout-ms', '0'], ['--timeout-ms', '1.5'], ['--timeout-ms'], ['--browser', 'firefox'], ['--browser'], ['--provider'], ['--bogus']]) {
    eq(`args: ${bad.join(' ')} is an error`, 'error' in parseCliArgs(bad), true);
  }
}

// --- runCheck's exit codes, with injected providers and runners ---
async function runChecks(): Promise<void> {
  const provider = (id: string, programs: GlslProgram[]): GlslProgramProvider => ({ id, description: id, programs: () => programs });
  const water = provider('water', [prog('water/a'), prog('water/b')]);
  const win: BrowserChoice = { kind: 'windows', executable: 'chrome.exe' };
  /** A runner that compiles by the fake GL above (real page script), so the control fails for its reason. */
  const fakeRun = async (_c: unknown, html: string): Promise<GlslPageResult> => JSON.parse(runPage(html, fakeGl())) as GlslPageResult;
  const run = async (argv: string[], over: Partial<Parameters<typeof runCheck>[1]> = {}) => {
    const out: string[] = [];
    const code = await runCheck(argv, { providers: [water], choose: () => win, runPage: fakeRun, log: (l) => out.push(l), error: (l) => out.push(`E ${l}`), ...over });
    return { code, out };
  };
  eq('run: all programs compile and the control fails: exit 0', (await run([])).code, 0);
  eq('run: the summary counts the programs plus the control', (await run([])).out.at(-1), '3/3 passed');
  eq('run: a program that does not compile: exit 1', (await run([], { providers: [provider('water', [prog('water/a', 'void main() { BAD; }')])] })).code, 1);
  eq('run: a context where the control compiles: exit 1', (await run([], { runPage: async (_c, html) => JSON.parse(runPage(html, { ...fakeGl(), compileShader: (sh: { ok: boolean }) => { sh.ok = true; } })) })).code, 1);
  eq('run: no WebGL2: exit 1', (await run([], { runPage: async (_c, html) => JSON.parse(runPage(html, null)) })).code, 1);
  eq('run: bad arguments: exit 2', (await run(['--timeout-ms', 'NaN'])).code, 2);
  eq('run: unknown provider: exit 2', (await run(['--provider', 'nope'])).code, 2);
  eq('run: no browser: exit 2', (await run([], { choose: () => ({ kind: 'none', reason: 'none here' }) })).code, 2);
  eq('run: no programs: exit 2', (await run([], { providers: [provider('water', [])] })).code, 2);
  eq('run: the browser run throws (a timeout): exit 2', (await run([], { runPage: async () => { throw new Error('timed out after 400 ms'); } })).code, 2);
  eq('run: --list prints the providers and exits 0', [(await run(['--list'])).code, (await run(['--list'])).out], [0, ['water: water']]);
  let passedTimeout = 0;
  await run(['--timeout-ms', '1234'], { runPage: async (c, html, t) => { passedTimeout = t; return fakeRun(c, html); } });
  eq('run: the limit reaches the runner', passedTimeout, 1234);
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

runChecks().then(() => {
  if (fail) { console.error(`${fail} check(s) failed`); process.exit(1); }
  console.log('all checks passed');
}, (err) => { console.error(err); process.exit(1); });

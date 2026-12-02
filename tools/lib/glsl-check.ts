/**
 * The pure half of tools/glsl-compile-check.ts: program and provider types, the broken-control program, the
 * self-contained compile page, its result parsing, the verdict, and the browser choice. No browser, no three.js, no
 * file system writes here, so tools/glsl-compile-check.selftest.ts can check all of it without a GPU.
 *
 * A provider hands over finished shader sources (what three.js passes to gl.shaderSource, prefix included); the page
 * compiles and links each pair in a real WebGL2 context and reports both info logs.
 */

/** One vertex + fragment pair, as three.js would upload it. */
export interface GlslProgram {
  /** Unique, `provider/variant/...`. */
  readonly name: string;
  readonly vertex: string;
  readonly fragment: string;
  /** A self-check program that MUST fail to compile or link (the broken control). */
  readonly expectFail?: boolean;
}

/** A source of programs (one per Enhanced patch family). Add new ones to PROVIDERS in tools/glsl-compile-check.ts. */
export interface GlslProgramProvider {
  readonly id: string;
  readonly description: string;
  programs(): GlslProgram[] | Promise<GlslProgram[]>;
}

/** What the page reports per program. */
export interface GlslProgramResult {
  readonly name: string;
  readonly vertexOk: boolean;
  readonly fragmentOk: boolean;
  readonly linkOk: boolean;
  /** Vertex log, fragment log and (on a failed link) the program log, joined. */
  readonly log: string;
  readonly expectFail: boolean;
}

export interface GlslPageResult {
  /** gl.RENDERER, or null when the page got no WebGL2 context. */
  readonly renderer: string | null;
  readonly results: readonly GlslProgramResult[];
}

// ------------------------------------------------------------------------------------------------ control

export const CONTROL_ANCHOR = 'void main() {';
export const CONTROL_IDENTIFIER = 'dwGlslCheckUndeclared';

/**
 * The broken control: a copy of `base` whose fragment shader reads an undeclared identifier. If it compiles, the check
 * is not really compiling anything (a stubbed context, a swallowed error), and the run fails.
 */
export function brokenControl(base: GlslProgram): GlslProgram {
  const i = base.fragment.indexOf(CONTROL_ANCHOR);
  if (i < 0) throw new Error(`glsl-check: no '${CONTROL_ANCHOR}' in ${base.name} to build the control from`);
  const fragment = `${base.fragment.slice(0, i)}float dwGlslCheckBroken() { return ${CONTROL_IDENTIFIER}; }\n${base.fragment.slice(i)}`;
  return { name: `control/undeclared-identifier (from ${base.name})`, vertex: base.vertex, fragment, expectFail: true };
}

// ------------------------------------------------------------------------------------------------ page

export const RESULT_ELEMENT_ID = 'glsl-check-result';

/**
 * A self-contained HTML page that compiles every program on load and writes a JSON GlslPageResult into
 * `<pre id="glsl-check-result">`. Works with page.setContent (Playwright) and with a file:// URL plus --dump-dom.
 */
export function buildCompilePage(programs: readonly GlslProgram[]): string {
  // `<` escaped so no source text can close the script element.
  const data = JSON.stringify(programs.map((p) => ({ name: p.name, vertex: p.vertex, fragment: p.fragment, expectFail: p.expectFail === true })))
    .replace(/</g, '\\u003c');
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>glsl-check</title></head><body>
<pre id="${RESULT_ELEMENT_ID}"></pre>
<script>
(function () {
  var programs = ${data};
  var out = { renderer: null, results: [] };
  var gl = document.createElement('canvas').getContext('webgl2');
  if (gl) {
    out.renderer = String(gl.getParameter(gl.RENDERER));
    for (var k = 0; k < programs.length; k++) {
      var p = programs[k];
      var mk = function (type, src) {
        var s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s);
        return { s: s, ok: !!gl.getShaderParameter(s, gl.COMPILE_STATUS), log: gl.getShaderInfoLog(s) || '' };
      };
      var v = mk(gl.VERTEX_SHADER, p.vertex), f = mk(gl.FRAGMENT_SHADER, p.fragment);
      var prog = gl.createProgram(); gl.attachShader(prog, v.s); gl.attachShader(prog, f.s); gl.linkProgram(prog);
      var linkOk = !!gl.getProgramParameter(prog, gl.LINK_STATUS);
      var log = [v.log, f.log, linkOk ? '' : (gl.getProgramInfoLog(prog) || '')].filter(function (x) { return x; }).join('\\n');
      out.results.push({ name: p.name, vertexOk: v.ok, fragmentOk: f.ok, linkOk: linkOk, log: log, expectFail: p.expectFail });
      gl.deleteProgram(prog); gl.deleteShader(v.s); gl.deleteShader(f.s);
    }
  }
  document.getElementById('${RESULT_ELEMENT_ID}').textContent = JSON.stringify(out);
})();
</script></body></html>`;
}

/** Undo the HTML text escaping a DOM dump applies to a text node (&amp; &lt; &gt; and the quote forms). */
export function unescapeHtmlText(s: string): string {
  return s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
}

/** The GlslPageResult in a dumped DOM (`--dump-dom` output). Throws when the element is missing or empty. */
export function parseDumpedDom(dom: string): GlslPageResult {
  const m = new RegExp(`<pre id="${RESULT_ELEMENT_ID}">([\\s\\S]*?)</pre>`).exec(dom);
  if (!m || m[1].trim() === '') throw new Error('glsl-check: the page wrote no result (the script did not run, or the browser timed out)');
  return JSON.parse(unescapeHtmlText(m[1])) as GlslPageResult;
}

// ------------------------------------------------------------------------------------------------ verdict

/** A program passes when it compiled and linked, or, for the control, when it did NOT. */
export function passed(r: GlslProgramResult): boolean {
  const ok = r.vertexOk && r.fragmentOk && r.linkOk;
  return r.expectFail ? !ok : ok;
}

export interface GlslVerdict {
  readonly exitCode: 0 | 1;
  readonly lines: string[];
  readonly failed: number;
  readonly total: number;
}

/**
 * The report and exit code. Exit 1 when: no WebGL2 context, any program failed, the control compiled (the check is
 * not real), or a program the run asked for is missing from the page's results.
 */
export function verdict(page: GlslPageResult, asked: readonly GlslProgram[]): GlslVerdict {
  const lines: string[] = [];
  if (page.renderer === null) {
    return { exitCode: 1, lines: ['FAIL  no WebGL2 context in the browser'], failed: asked.length, total: asked.length };
  }
  lines.push(`renderer: ${page.renderer}`);
  let failed = 0;
  const seen = new Set<string>();
  for (const r of page.results) {
    seen.add(r.name);
    const ok = passed(r);
    if (!ok) failed++;
    const what = r.expectFail
      ? (ok ? 'control failed to compile, as it must' : 'CONTROL COMPILED: this check is not really compiling')
      : `vertex ${r.vertexOk ? 'ok' : 'FAIL'}, fragment ${r.fragmentOk ? 'ok' : 'FAIL'}, link ${r.linkOk ? 'ok' : 'FAIL'}`;
    lines.push(`${ok ? 'ok  ' : 'FAIL'}  ${r.name}: ${what}`);
    if (r.log && (!ok || r.expectFail)) for (const l of r.log.split('\n')) if (l.trim()) lines.push(`        ${l}`);
  }
  for (const p of asked) if (!seen.has(p.name)) { failed++; lines.push(`FAIL  ${p.name}: no result from the page`); }
  lines.push(`${asked.length - failed}/${asked.length} passed`);
  return { exitCode: failed === 0 ? 0 : 1, lines, failed, total: asked.length };
}

// ------------------------------------------------------------------------------------------------ browser choice

/** Windows browsers reachable through WSL interop, in preference order. */
export const WINDOWS_BROWSERS: readonly string[] = [
  '/mnt/c/Program Files/Google/Chrome/Application/chrome.exe',
  '/mnt/c/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  '/mnt/c/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/mnt/c/Program Files/Microsoft/Edge/Application/msedge.exe',
];

export type BrowserChoice =
  | { readonly kind: 'playwright'; readonly executable: string }
  | { readonly kind: 'windows'; readonly executable: string }
  | { readonly kind: 'none'; readonly reason: string };

/**
 * Pick a browser: Playwright's Chromium when its executable exists, else a Windows Chrome or Edge through WSL interop.
 * `prefer` forces one kind; `exists` is injected so the selftest needs no file system.
 */
export function chooseBrowser(opts: {
  prefer: 'auto' | 'playwright' | 'windows';
  playwrightExecutable: string | null;
  exists: (path: string) => boolean;
  wsl: boolean;
}): BrowserChoice {
  const pw = opts.playwrightExecutable && opts.exists(opts.playwrightExecutable) ? opts.playwrightExecutable : null;
  const win = opts.wsl ? WINDOWS_BROWSERS.find((p) => opts.exists(p)) ?? null : null;
  if (opts.prefer === 'playwright') return pw ? { kind: 'playwright', executable: pw } : { kind: 'none', reason: 'Playwright Chromium is not installed (npx playwright install chromium)' };
  if (opts.prefer === 'windows') return win ? { kind: 'windows', executable: win } : { kind: 'none', reason: opts.wsl ? 'no Windows Chrome or Edge found' : 'not a WSL session' };
  if (pw) return { kind: 'playwright', executable: pw };
  if (win) return { kind: 'windows', executable: win };
  return { kind: 'none', reason: 'no browser: install Playwright Chromium (npx playwright install chromium), or run in WSL with Windows Chrome or Edge' };
}

/** Flags every launch gets: a software WebGL2 that works headless, and no sound (an attached browser must be muted). */
export const BROWSER_FLAGS: readonly string[] = ['--headless=new', '--mute-audio', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'];

// Import closure of test files. esbuild PARSES every source file once (bundle:false, so TypeScript syntax and the real import list come
// from its parser, not a regex) and esbuild's own RESOLVER (tsconfig paths, extensions, index files, package.json "exports") resolves
// each specifier. (An earlier version bundled with splitting: ten entries took 140 s and the full set 13 minutes and then killed the
// esbuild service.) Regexes appear only to ADD edges (vi.importActual / vi.mock literals) or to FLAG a file as uncacheable; they never
// decide what a file imports.
//
// npm packages are external: their content is pinned by package-lock.json, which is part of every key. A bare specifier that
// cannot be resolved is treated as an npm package, EXCEPT a workspace package name (its source is ours), which makes the importer
// uncacheable. An unresolvable relative or aliased import makes every test that reaches it uncacheable.
import fs from 'node:fs';
import path from 'node:path';
import { builtinModules } from 'node:module';

const RISKY = [
  [/import\.meta\.glob|require\.context/, 'glob-import'],
];
const LITERAL_EDGE = /\b(?:vi|vitest)\.(?:importActual|importMock|doMock|mock)\s*(?:<[^>()]*>)?\(\s*(['"`])([^'"`$\n]+)\1\s*[,)]/g;
// importActual / importMock whose argument is not exactly one plain string literal (a concatenation, a variable, a template with ${})
const NONLITERAL_ACTUAL = /\b(?:vi|vitest)\.(?:importActual|importMock)\s*(?:<[^>()]*>)?\(\s*(?!(['"`])[^'"`$\n]+\1\s*[,)])/;
const SRC_RE = /\.(ts|mts|cts|tsx|js|mjs|cjs|jsx)$/;
// any import()/require() whose argument is not exactly one plain string literal ('a/' + 'b.js', a variable, a template with ${}):
// the closure cannot follow it and vite resolves it outside the worker tracer's sight
const COMPUTED_DYNAMIC = /\b(?:import|require)\s*\(\s*(?!(['"`])[^'"`$\n]+\1\s*[,)])/;
const TEMPLATE_DYNAMIC = /\b(?:import|require)\s*\(\s*`[^`]*\$\{/;

/**
 * @param {{ esbuild: any, root: string, entries: string[], workspaceNames: Set<string>, sources: string[], allowComputed?: Set<string> }} o
 *   `allowComputed` = files declared (tools/gate-cache/declared-inputs.json "computedImportOk") to import only npm packages by a computed name.
 *   `sources` = every tracked source file (relative, posix) that could be part of a closure.
 * @returns {Promise<Map<string, { files: string[], reasons: string[] }>>} per entry: tracked files of its closure and uncacheable reasons
 */
export async function computeClosures({ esbuild, root, entries, workspaceNames, sources, allowComputed = new Set() }) {
  const rel = (abs) => path.relative(root, abs).split(path.sep).join('/');
  const fileReasons = new Map();
  const addReason = (f, why) => { if (!fileReasons.has(f)) fileReasons.set(f, new Set()); fileReasons.get(f).add(why); };

  const T0 = Date.now();
  const dbg = (m) => { if (process.env.ACJS_GATE_DEBUG) console.error(`[closure ${Date.now() - T0}ms] ${m}`); };
  // 1. parse every source file once: its literal import specifiers
  const srcFiles = [...new Set(sources.filter((f) => SRC_RE.test(f)))];
  const srcSet = new Set(srcFiles);
  const specs = new Map(); // file -> Set(spec)
  for (const f of srcFiles) {
    const raw = fs.readFileSync(path.join(root, f), 'utf8');
    // full-line comments only: a flag hidden by a cleverer stripper would be the unsafe direction
    const text = raw.split('\n').filter((l) => { const t = l.trimStart(); return !(t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')); }).join('\n');
    const set = new Set();
    let m;
    LITERAL_EDGE.lastIndex = 0;
    while ((m = LITERAL_EDGE.exec(text)) !== null) set.add(m[2]);
    specs.set(f, set);
    for (const [re, why] of RISKY) if (re.test(text)) addReason(f, why);
    if (NONLITERAL_ACTUAL.test(text)) addReason(f, 'dynamic-importActual');
    if ((COMPUTED_DYNAMIC.test(text) || TEMPLATE_DYNAMIC.test(text)) && !allowComputed.has(f)) addReason(f, 'computed-dynamic-import');
  }
  dbg(`read ${srcFiles.length} sources`);
  let parsed = null;
  let toParse = srcFiles;
  for (let attempt = 0; attempt < 6 && !parsed; attempt++) {
    try {
      parsed = await esbuild.build({
        absWorkingDir: root, entryPoints: toParse, bundle: false, write: false, format: 'esm', outdir: '.gate-closure-out', metafile: true,
        logLevel: 'silent', jsx: 'automatic', sourcemap: false, minify: false, treeShaking: false,
      });
    } catch (err) {
      // a file esbuild cannot parse: it becomes uncacheable (and so does everything that reaches it); parse the rest again
      const bad = new Set(((err && err.errors) || []).map((e) => e.location && e.location.file).filter(Boolean).map((f) => f.split(path.sep).join('/')));
      if (bad.size === 0 || attempt === 5) {
        const msg = String(err && err.message ? err.message : err).split('\n')[0].slice(0, 160);
        return new Map(entries.map((e) => [e, { files: [e], reasons: [`esbuild-parse-failed:${msg}`] }]));
      }
      for (const b of bad) addReason(b, 'parse-failed');
      toParse = toParse.filter((f) => !bad.has(f));
    }
  }
  dbg('parsed');
  // esbuild resolves every local import while it parses and writes the TARGET into the output (relative to the output file, with the
  // output extension: x.ts -> x.js). Map those paths back to tracked source files. A bare name is an npm package (pinned by the lockfile)
  // unless it is a workspace package, which is our source and makes the importer uncacheable. Anything that maps to no tracked file is
  // an unresolved import.
  const OUT = '.gate-closure-out/';
  const tracked = new Set(sources);
  const SWAPS = { '.js': ['.ts', '.tsx', '.js', '.jsx'], '.mjs': ['.mts', '.mjs'], '.cjs': ['.cts', '.cjs'], '.jsx': ['.jsx'] };
  const edges = new Map(); // file -> Set(file)
  for (const f of srcFiles) edges.set(f, new Set());
  const EXTS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.json'];
  // A relative specifier maps to every tracked file it could name (file, file + extension, directory index, .js -> .ts swap). Taking
  // ALL of them over-approximates the closure, which only makes a key more sensitive, never less. No candidate = ask the real resolver.
  const mapRelative = (f, target, spec) => {
    const hits = new Set();
    if (tracked.has(target)) hits.add(target);
    for (const e of EXTS) { if (tracked.has(target + e)) hits.add(target + e); if (tracked.has(`${target}/index${e}`)) hits.add(`${target}/index${e}`); }
    const ext = path.posix.extname(target);
    if (SWAPS[ext]) {
      const base = target.slice(0, -ext.length);
      for (const e of SWAPS[ext]) if (tracked.has(base + e)) hits.add(base + e);
    }
    if (hits.size === 0) { specs.get(f).add(spec); return; }
    for (const h of hits) edges.get(f).add(h);
  };
  for (const [outKey, out] of Object.entries(parsed.metafile.outputs)) {
    const f = out.entryPoint;
    if (!f || !edges.has(f)) continue;
    const dir = path.posix.dirname(outKey);
    for (const imp of out.imports) {
      const spec = imp.path;
      if (spec.startsWith('node:') || imp.kind === 'url-token') continue;
      if (!spec.startsWith('.') && !spec.startsWith('/')) { specs.get(f).add(spec); continue; } // tsconfig path aliases and packages: the resolver below decides
      const [pathPart, query] = spec.split('?');
      const joined = path.posix.normalize(path.posix.join(dir, pathPart));
      if (!joined.startsWith(OUT)) { addReason(f, `unresolved-import:${spec}`); continue; }
      mapRelative(f, joined.slice(OUT.length), spec);
      if (query !== undefined) addReason(f, `asset-query:${pathPart}`);
    }
  }

  // Bare specifiers (tsconfig path aliases such as @ac/*, and npm packages) and vi.mock / vi.importActual literals are not resolved by the
  // parser pass: resolve them with esbuild's resolver and add the local ones as edges
  const pairs = new Map(); // "dir\0spec" -> { dir, spec, files }
  let npmNames = new Set();
  try { const pj = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')); npmNames = new Set([...Object.keys(pj.dependencies || {}), ...Object.keys(pj.devDependencies || {})]); } catch { /* none */ }
  const builtins = new Set(builtinModules);
  const pkgOf = (spec) => (spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0]);
  for (const [f, set] of specs) {
    const dir = path.posix.dirname(f);
    for (const spec of set) {
      const bare = !spec.startsWith('.') && !spec.startsWith('/');
      // npm packages and node builtins need no resolution: their content is pinned by the lockfile and the Node major, both in every key
      if (bare && !spec.startsWith('@ac/') && !workspaceNames.has(pkgOf(spec)) && (npmNames.has(pkgOf(spec)) || builtins.has(pkgOf(spec)))) continue;
      const key = `${dir}\0${spec}`;
      if (!pairs.has(key)) pairs.set(key, { dir, spec, files: new Set() });
      pairs.get(key).files.add(f);
    }
  }
  dbg(`resolving ${pairs.size} pairs`);
  if (pairs.size) {
    await esbuild.build({
      absWorkingDir: root, stdin: { contents: 'import "gc:go";', resolveDir: root, loader: 'js' }, bundle: true, write: false, logLevel: 'silent', platform: 'node',
      plugins: [{
        name: 'gate-cache-resolve-extras',
        setup(build) {
          build.onResolve({ filter: /^gc:go$/ }, async () => {
            const todo = [...pairs.values()];
            for (let i = 0; i < todo.length; i += Number(process.env.ACJS_GATE_BATCH || 128)) { dbg(`batch ${i}`); await Promise.all(todo.slice(i, i + Number(process.env.ACJS_GATE_BATCH || 128)).map(async ({ dir, spec, files }) => {
              const clean = spec.split('?')[0];
              if (process.env.ACJS_GATE_DEBUG2) console.error(`resolve ${dir} ${spec}`);
              const r = await build.resolve(clean, { resolveDir: path.join(root, dir), kind: 'import-statement' });
              if (process.env.ACJS_GATE_DEBUG2) console.error(`done ${dir} ${spec}`);
              const bare = !clean.startsWith('.') && !clean.startsWith('/');
              if (r.errors.length) {
                if (!(bare && !workspaceNames.has(pkgOf(clean)) && !clean.startsWith('@ac/'))) for (const f of files) addReason(f, `unresolved-import:${spec}`);
              } else if (!(r.external || path.relative(root, r.path).split(path.sep).includes('node_modules'))) {
                const rr = rel(r.path);
                for (const f of files) { if (tracked.has(rr)) edges.get(f).add(rr); else addReason(f, `unresolved-import:${spec}`); }
              }
            })); }
            return { path: 'gc:go', namespace: 'gc' };
          });
          build.onLoad({ filter: /.*/, namespace: 'gc' }, () => ({ contents: '', loader: 'js' }));
        },
      }],
    });
  }

  dbg('resolved');
  // closure per entry
  const result = new Map();
  for (const e of entries) {
    const seen = new Set([e]);
    const stack = [e];
    while (stack.length) {
      const cur = stack.pop();
      for (const nxt of edges.get(cur) ?? []) if (!seen.has(nxt)) { seen.add(nxt); stack.push(nxt); }
    }
    const reasons = new Set();
    for (const f of seen) for (const why of fileReasons.get(f) ?? []) reasons.add(why);
    if (!srcSet.has(e)) reasons.add('entry-not-in-sources');
    result.set(e, { files: [...seen].sort(), reasons: [...reasons].sort() });
  }
  return result;
}

/** Names of the workspace packages (packages/*, services/*): imports of these are our source, never npm. */
export function workspaceNamesOf(tree, readBlobText) {
  const names = new Set();
  for (const p of tree.keys()) {
    if (/^(packages|services)\/[^/]+\/package\.json$/.test(p)) {
      try { const n = JSON.parse(readBlobText(p)).name; if (n) names.add(n); } catch { /* ignore */ }
    }
  }
  return names;
}

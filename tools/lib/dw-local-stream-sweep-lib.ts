/**
 * dw-local-stream-sweep-lib - the pure parts of tools/dw-local-stream-sweep.ts: argument parsing, the route (stops), the page-side miss probe,
 * aggregation of what it returns, and the pass / fail rule. No browser, no network, no clock: everything here is unit-tested
 * (tests/verify-dw-local-stream-sweep.ts) and the tool's `--selftest` runs the same checks.
 *
 * WHAT A MISS IS. DreamWeave's local dat streaming (packages/renderer/src/dreamweave/localDats) answers a synchronous dat read from resident files
 * only. A read of a file that is not resident yet returns null, queues the file, and the owning system is meant to redraw when it lands
 * (DatMiss.onDatMissResolved). Two ways that goes wrong: the file never lands (a stuck miss), or it lands and nothing redraws (a wrong screen). The
 * store reports the first through its probe hook, `window.__missTrace` (one {key, at, stack} entry per miss, key = `<dat>:<8 hex digits>`; the same
 * hook the hosted DatStore has had since 2026-10-06, docs/dat-streaming.md section 6.10), and the second only through a screenshot.
 *
 * WHAT "UNRESOLVED" IS READ FROM, in order (the sample says which one answered, `UnresolvedSample.source`):
 *   fn           `window.__missUnresolved()` returning the keys still waiting (the clean contract; nothing defines it yet)
 *   private-set  `window.__datStream.store.missedKeys`, the store's own Set of numeric file keys (a TypeScript-private field, readable at runtime:
 *                fragile, so a rename of it drops this to `count`)
 *   count        `window.__datStream.store.stats.unresolvedMisses`, a number only: it says how many, never which
 *   none         nothing readable (the build exposes no `__datStream`, e.g. no `?diag=1`)
 * A run with the local store on that can only read `none` while misses were recorded is INCONCLUSIVE (exit 3), never a pass.
 */

export const EXIT_OK = 0;
export const EXIT_STUCK = 1;
export const EXIT_USAGE = 2;
export const EXIT_INCONCLUSIVE = 3;
export const EXIT_RUN_FAILED = 4;

// -- route --------------------------------------------------------------------------------------------------------------------------------

export type StopKind = 'here' | 'teleport' | 'panel';

export interface SweepStop {
  name: string;
  kind: StopKind;
  /** teleport: the admin command (`@telepoi <name>` or `@teleloc 0xLLLLCCCC [x y z] qw qx qy qz`). */
  cmd?: string;
  /** panel: page JS that opens / closes the panel idempotently (run in the page, `window.__ac.gameUI` is the GameUI). */
  open?: string;
  close?: string;
  /** How long to wait after arriving or opening before the first sample. */
  settleMs: number;
  /** teleport: also sample this long after the command (mid-transit: the portal tunnel is up), before the settle. */
  earlyMs?: number;
}

const panelJs = (visibleFlag: string, toggle: string): { open: string; close: string } => ({
  open: `(() => { const ui = window.__ac.gameUI; if (!ui.${visibleFlag}) ui.${toggle}(); return !!ui.${visibleFlag}; })()`,
  close: `(() => { const ui = window.__ac.gameUI; if (ui.${visibleFlag}) ui.${toggle}(); return !ui.${visibleFlag}; })()`,
});

/**
 * Every stop the tool knows by name. The coordinates come from files already in the repo, not from memory:
 *  - town: `@telepoi Holtburg` (tools/hitch-probe.ts uses `@telepoi <stop>`); landscape: perf-lab/scenarios/holtburg-away.json (open land north-west of
 *    Holtburg); dungeon-entry: the Holtburg Dungeon drop point 0x01F60289 (tools/capture-scenes.ts DUNGEON_STONE); dungeon-cell-b / -c: two cells of
 *    dungeon 0x8602 other tools park in (tools/capture-scenes.ts DUNGEON, tools/probe-draw-census.ts TELE). The depth of b and c below the entry is
 *    NOT measured: they are two further cells to read, not "two cells deep" by path.
 *  - portal-transit: a long hop to Shoushi (@telepoi Shoushi, tools/probe-stream-miss-sweep.ts), sampled mid-tunnel and again after arrival.
 *  - town-2: `@telepoi Arwic` (tools/hitch-probe.ts default stop). No stop is called "crowd": the repo's crowd spawner (tools/lib/crowd-spawn.ts) is
 *    local-only, ledger-bound and spawns server objects, so the sweep does not call it; Arwic is a second town, not a measured crowd.
 */
export const STOP_CATALOG: Readonly<Record<string, SweepStop>> = {
  arrival: { name: 'arrival', kind: 'here', settleMs: 15_000 },
  town: { name: 'town', kind: 'teleport', cmd: '@telepoi Holtburg', settleMs: 20_000 },
  inventory: { name: 'inventory', kind: 'panel', ...panelJs('inventoryVisible', 'toggleInventory'), settleMs: 5000 },
  spellbook: { name: 'spellbook', kind: 'panel', ...panelJs('magicVisible', 'toggleMagicPanel'), settleMs: 5000 },
  landscape: { name: 'landscape', kind: 'teleport', cmd: '@teleloc 0xA8B5000B [36 60 28] -0.9239 0 0 -0.3827', settleMs: 20_000 },
  'dungeon-entry': { name: 'dungeon-entry', kind: 'teleport', cmd: '@teleloc 0x01F60289 [96.7 -10 0] -0.719 0 0 -0.695', settleMs: 20_000 },
  'dungeon-cell-b': { name: 'dungeon-cell-b', kind: 'teleport', cmd: '@teleloc 0x86020115 [190 -240 -11.5] 1 0 0 0', settleMs: 20_000 },
  'dungeon-cell-c': { name: 'dungeon-cell-c', kind: 'teleport', cmd: '@teleloc 0x8602023A [60 -20 0.005] 1 0 0 0', settleMs: 20_000 },
  'portal-transit': { name: 'portal-transit', kind: 'teleport', cmd: '@telepoi Shoushi', earlyMs: 2000, settleMs: 25_000 },
  'town-2': { name: 'town-2', kind: 'teleport', cmd: '@telepoi Arwic', settleMs: 20_000 },
};

/** The default route, in order. Panels come early (the character carries the same items wherever it stands) and the long hops last. */
export const DEFAULT_STOP_NAMES: readonly string[] = ['arrival', 'town', 'inventory', 'spellbook', 'landscape', 'dungeon-entry', 'dungeon-cell-b', 'dungeon-cell-c', 'portal-transit', 'town-2'];

const TELEPORT_RE = /^@tele(?:poi [A-Za-z][A-Za-z0-9' -]{0,40}|loc 0x[0-9A-Fa-f]{8}(?: \[-?[\d.]+ -?[\d.]+ -?[\d.]+\])? -?[\d.]+ -?[\d.]+ -?[\d.]+ -?[\d.]+)$/;
export const MIN_SETTLE_MS = 500;
export const MAX_SETTLE_MS = 300_000;

/**
 * `--stops a,b@30000,c`: names from the catalog, each with an optional `@<settle ms>`. `defaultSettleMs` (from `--settle-ms`) replaces every stop's own
 * settle that has no `@`. Returns { stops } or { error }.
 */
export function resolveStops(spec: string | undefined, defaultSettleMs?: number): { stops: SweepStop[]; error?: undefined } | { error: string; stops?: undefined } {
  const names = spec === undefined || spec.trim() === '' ? [...DEFAULT_STOP_NAMES] : spec.split(',').map((s) => s.trim());
  const stops: SweepStop[] = [];
  const seen = new Set<string>();
  for (const item of names) {
    if (item === '') return { error: `--stops has an empty item (${JSON.stringify(spec)})` };
    const at = item.indexOf('@');
    const name = at < 0 ? item : item.slice(0, at);
    const base = STOP_CATALOG[name];
    if (!base) return { error: `unknown stop "${name}" (known: ${Object.keys(STOP_CATALOG).join(', ')})` };
    if (seen.has(name)) return { error: `stop "${name}" is listed twice` };
    seen.add(name);
    let settleMs = defaultSettleMs ?? base.settleMs;
    if (at >= 0) {
      const raw = item.slice(at + 1);
      if (!/^\d+$/.test(raw)) return { error: `stop "${name}": "@${raw}" is not a whole number of milliseconds` };
      settleMs = Number(raw);
    }
    if (settleMs < MIN_SETTLE_MS || settleMs > MAX_SETTLE_MS) return { error: `stop "${name}": settle ${settleMs} ms is outside ${MIN_SETTLE_MS}..${MAX_SETTLE_MS}` };
    stops.push({ ...base, settleMs });
  }
  return { stops };
}

/**
 * `--route file.json`: `{ "stops": [ { "name": "x", "kind": "teleport", "cmd": "@telepoi Holtburg", "settleMs": 15000, "earlyMs": 2000 }, ... ] }`.
 * A panel stop carries `open` and `close` page expressions (the operator's own file: nothing here runs them without being asked).
 */
export function validateRouteJson(raw: unknown): { stops: SweepStop[]; error?: undefined } | { error: string; stops?: undefined } {
  const o = raw as { stops?: unknown } | null;
  if (!o || typeof o !== 'object' || !Array.isArray(o.stops) || o.stops.length === 0) return { error: 'route file must be { "stops": [ ... ] } with at least one stop' };
  const stops: SweepStop[] = [];
  const seen = new Set<string>();
  for (const [i, s] of (o.stops as unknown[]).entries()) {
    const at = `stops[${i}]`;
    const x = s as Record<string, unknown> | null;
    if (!x || typeof x !== 'object') return { error: `${at} is not an object` };
    const name = x.name;
    if (typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,40}$/.test(name)) return { error: `${at}.name must be letters, digits, _ and - (got ${JSON.stringify(name)})` };
    if (seen.has(name)) return { error: `${at}: stop "${name}" is listed twice` };
    seen.add(name);
    const kind = x.kind;
    if (kind !== 'here' && kind !== 'teleport' && kind !== 'panel') return { error: `${at}.kind must be here, teleport or panel (got ${JSON.stringify(kind)})` };
    const settleMs = x.settleMs;
    if (typeof settleMs !== 'number' || !Number.isInteger(settleMs) || settleMs < MIN_SETTLE_MS || settleMs > MAX_SETTLE_MS) return { error: `${at}.settleMs must be a whole number of ms, ${MIN_SETTLE_MS}..${MAX_SETTLE_MS}` };
    const stop: SweepStop = { name, kind, settleMs };
    if (kind === 'teleport') {
      if (typeof x.cmd !== 'string' || !TELEPORT_RE.test(x.cmd)) return { error: `${at}.cmd must be "@telepoi <name>" or "@teleloc 0xLLLLCCCC [x y z] qw qx qy qz" (got ${JSON.stringify(x.cmd)})` };
      stop.cmd = x.cmd;
      if (x.earlyMs !== undefined) {
        if (typeof x.earlyMs !== 'number' || !Number.isInteger(x.earlyMs) || x.earlyMs < MIN_SETTLE_MS || x.earlyMs >= settleMs) return { error: `${at}.earlyMs must be a whole number of ms below settleMs` };
        stop.earlyMs = x.earlyMs;
      }
    } else if (kind === 'panel') {
      if (typeof x.open !== 'string' || typeof x.close !== 'string' || x.open === '' || x.close === '') return { error: `${at}: a panel stop needs "open" and "close" page expressions` };
      stop.open = x.open; stop.close = x.close;
    }
    stops.push(stop);
  }
  return { stops };
}

// -- arguments ----------------------------------------------------------------------------------------------------------------------------

export interface SweepOptions {
  localStream: boolean;
  stops: SweepStop[];
  /** Verdict threshold: stuck misses allowed per stop and at the end (default 0). */
  maxUnresolved: number;
  /** Wait between the two unresolved samples of a stop; a miss only counts as stuck when it is in both. */
  recheckMs: number;
  /** Wait after the last stop, then the final sample: what is still unresolved there never resolved. */
  finalSettleMs: number;
  out: string | null;
  label: string;
  character: string | null;
  clean: boolean;
  failOnConsoleErrors: boolean;
  screenshots: boolean;
  selftest: boolean;
  routeFile: string | null;
}

export type ParsedArgs = { opts: SweepOptions; error?: undefined } | { error: string; opts?: undefined };

const VALUE_FLAGS = new Set(['stops', 'route', 'settle-ms', 'max-unresolved', 'recheck-ms', 'final-settle-ms', 'out', 'label', 'character', 'local-stream']);
const BOOL_FLAGS = new Set(['selftest', 'clean', 'fail-on-console-errors', 'no-screenshots']);

/** `--flag value` and `--flag=value` both work; a boolean flag takes none. `--param k=v` (game-session's own repeatable flag) is skipped with its value. */
export function parseSweepArgs(argv: readonly string[]): ParsedArgs {
  const vals = new Map<string, string>();
  const bools = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--param') { i++; continue; }
    if (!a.startsWith('--')) return { error: `unexpected argument ${JSON.stringify(a)}` };
    const eq = a.indexOf('=');
    const name = eq < 0 ? a.slice(2) : a.slice(2, eq);
    if (BOOL_FLAGS.has(name)) { if (eq >= 0) return { error: `--${name} takes no value` }; bools.add(name); continue; }
    if (!VALUE_FLAGS.has(name)) return { error: `unknown flag --${name}` };
    let v: string | undefined;
    if (eq >= 0) v = a.slice(eq + 1); else { v = argv[i + 1]; i++; }
    if (v === undefined || v === '' || (eq < 0 && v.startsWith('--'))) return { error: `--${name} needs a value` };
    vals.set(name, v);
  }
  const int = (name: string, d: number, min: number, max: number): number | string => {
    const v = vals.get(name);
    if (v === undefined) return d;
    if (!/^\d+$/.test(v) || Number(v) < min || Number(v) > max) return `--${name} needs a whole number ${min}..${max} (got ${JSON.stringify(v)})`;
    return Number(v);
  };
  const lsRaw = vals.get('local-stream') ?? '1';
  if (lsRaw !== '0' && lsRaw !== '1') return { error: `--local-stream must be 0 or 1 (got ${JSON.stringify(lsRaw)})` };
  const settle = vals.has('settle-ms') ? int('settle-ms', 0, MIN_SETTLE_MS, MAX_SETTLE_MS) : undefined;
  if (typeof settle === 'string') return { error: settle };
  if (vals.has('stops') && vals.has('route')) return { error: '--stops and --route are exclusive' };
  const maxUnresolved = int('max-unresolved', 0, 0, 1_000_000);
  const recheckMs = int('recheck-ms', 4000, 0, 120_000);
  const finalSettleMs = int('final-settle-ms', 10_000, 0, 300_000);
  for (const n of [maxUnresolved, recheckMs, finalSettleMs]) if (typeof n === 'string') return { error: n };
  const label = vals.get('label') ?? '';
  if (label !== '' && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,60}$/.test(label)) return { error: '--label must be letters, digits, . _ - only' };
  // A route file is read by the tool (it owns the IO); here it only names a placeholder that the tool replaces.
  const routeFile = vals.get('route') ?? null;
  const r: { stops?: SweepStop[]; error?: string } = routeFile ? { stops: [] } : resolveStops(vals.get('stops'), settle as number | undefined);
  if (r.error !== undefined) return { error: r.error };
  return {
    opts: {
      localStream: lsRaw === '1', stops: r.stops!, maxUnresolved: maxUnresolved as number, recheckMs: recheckMs as number, finalSettleMs: finalSettleMs as number,
      out: vals.get('out') ?? null, label, character: vals.get('character') ?? null, clean: bools.has('clean'),
      failOnConsoleErrors: bools.has('fail-on-console-errors'), screenshots: !bools.has('no-screenshots'), selftest: bools.has('selftest'), routeFile,
    },
  };
}

/** The `localStream=` URL param for the run, as [k, v] for game-session's withParams. The param is honoured only in a dev (URL-overrides) or agent build (dreamweave/localDats/config.ts; a diagnostics-only build ignores it). */
export function localStreamParam(on: boolean): [string, string] { return ['localStream', on ? '1' : '0']; }

// -- misses -------------------------------------------------------------------------------------------------------------------------------

export interface RawMiss { key: string; at: number; stack: string }
export type UnresolvedSource = 'fn' | 'private-set' | 'count' | 'none';
export interface UnresolvedSample { source: UnresolvedSource; keys: string[] | null; count: number | null }
export interface ProbeResult { traceInstalled: boolean; storePresent: boolean; trace: RawMiss[]; unresolved: UnresolvedSample }

/**
 * Page-side source (a string: tsx injects helpers into evaluated closures that the page does not have). Drains `window.__missTrace` IN PLACE (splice, so a
 * store holding the array keeps pushing onto the same one) and reads the unresolved set from the first source that answers (see the file header).
 */
export const MISS_PROBE_JS = `(() => {
  const w = window;
  const out = { traceInstalled: Array.isArray(w.__missTrace), storePresent: !!(w.__datStream && w.__datStream.store), trace: [], unresolved: { source: 'none', keys: null, count: null } };
  if (out.traceInstalled) {
    out.trace = w.__missTrace.splice(0, w.__missTrace.length).map((m) => ({ key: String(m && m.key), at: Number(m && m.at) || 0, stack: String((m && m.stack) || '').slice(0, 3000) }));
  }
  const DAT = { 1: 'portal', 2: 'cell', 3: 'local', 4: 'highres' };
  const keyText = (k) => { if (typeof k === 'string') return k; const code = Math.floor(k / 4294967296); return (DAT[code] || 'dat' + code) + ':' + (k % 4294967296).toString(16).padStart(8, '0'); };
  try {
    if (typeof w.__missUnresolved === 'function') {
      const k = w.__missUnresolved();
      if (Array.isArray(k)) out.unresolved = { source: 'fn', keys: k.map(keyText), count: k.length };
    }
    if (out.unresolved.source === 'none' && out.storePresent) {
      const st = w.__datStream.store;
      if (st.missedKeys && typeof st.missedKeys.forEach === 'function') {
        const keys = []; st.missedKeys.forEach((k) => keys.push(keyText(k)));
        out.unresolved = { source: 'private-set', keys, count: keys.length };
      } else if (st.stats && typeof st.stats.unresolvedMisses === 'number') {
        out.unresolved = { source: 'count', keys: null, count: st.stats.unresolvedMisses };
      }
    }
  } catch (e) { /* a probe must never throw into the page */ }
  return out;
})()`;

/** Init script: the hook must exist before the store's first miss, on every document of the run. */
export const MISS_TRACE_INIT_JS = 'window.__missTrace = window.__missTrace || []';

/** Coerce whatever the page returned into a ProbeResult (a null, a wrong shape and a truncated object all become "nothing readable"). */
export function normalizeProbe(raw: unknown): ProbeResult {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const trace = Array.isArray(r.trace) ? (r.trace as unknown[]).filter((m): m is RawMiss => !!m && typeof m === 'object' && typeof (m as RawMiss).key === 'string') : [];
  const u = (r.unresolved && typeof r.unresolved === 'object' ? r.unresolved : {}) as Record<string, unknown>;
  const source: UnresolvedSource = u.source === 'fn' || u.source === 'private-set' || u.source === 'count' ? u.source : 'none';
  const keys = source === 'fn' || source === 'private-set' ? (Array.isArray(u.keys) ? (u.keys as unknown[]).map(String) : []) : null;
  const count = source === 'none' ? null : typeof u.count === 'number' && Number.isFinite(u.count) ? Math.max(0, Math.floor(u.count)) : keys ? keys.length : null;
  return { traceInstalled: r.traceInstalled === true, storePresent: r.storePresent === true, trace, unresolved: { source: count === null ? 'none' : source, keys, count } };
}

/**
 * `portal:0a0004cd` -> `portal:0a` (the high byte, which is the file's type in portal, highres and language dats). A cell dat's high byte is the landblock x,
 * not a type, so cell files split the way DatStore's own stats do: `cell:info` (the LandBlockInfo, low word 0xFFFE) and `cell:envcell` (everything else).
 */
export function missType(key: string): string {
  const m = /^([a-z]+):([0-9a-fA-F]{8})$/.exec(key);
  if (!m) return 'unknown';
  const id = parseInt(m[2], 16) >>> 0;
  if (m[1] === 'cell') return (id & 0xffff) === 0xfffe ? 'cell:info' : 'cell:envcell';
  return `${m[1]}:${((id >>> 24) & 0xff).toString(16).padStart(2, '0')}`;
}

/** The first stack frames outside the dat layer: the code that read before the file was resident (upstream's caller(), with the local store's modules skipped too). */
export function callerOf(stack: string): string {
  const frames = stack.split('\n').slice(1).map((l) => l.trim().replace(/^at /, '')).filter((l) => l !== '');
  const skip = /DatStore|DatDatabase|StreamedDat|RangedDat|ResidentSource|DatReader|LocalDat|localDats|noteMiss|getFileData|getReader|Error\b/;
  const own = frames.filter((f) => !skip.test(f));
  return own.slice(0, 3).map((f) => f.replace(/\(?https?:\/\/[^)]*\/(src\/[^?:)]+)[^)]*\)?/, '[$1]').replace(/\s+/g, ' ')).join(' <- ') || '(no frame outside the dat layer)';
}

export interface MissTotals {
  total: number;
  unique: number;
  byType: Record<string, number>;
  byCaller: Array<{ caller: string; count: number; types: Record<string, number> }>;
}

const TOP_CALLERS = 10;

export function aggregateMisses(misses: readonly RawMiss[]): MissTotals {
  const byType: Record<string, number> = {};
  const callers = new Map<string, { count: number; types: Record<string, number> }>();
  const keys = new Set<string>();
  for (const m of misses) {
    keys.add(m.key);
    const t = missType(m.key);
    byType[t] = (byType[t] ?? 0) + 1;
    const c = callerOf(m.stack);
    const e = callers.get(c) ?? { count: 0, types: {} };
    e.count++; e.types[t] = (e.types[t] ?? 0) + 1;
    callers.set(c, e);
  }
  const byCaller = [...callers.entries()].map(([caller, v]) => ({ caller, ...v })).sort((a, b) => b.count - a.count || a.caller.localeCompare(b.caller)).slice(0, TOP_CALLERS);
  return { total: misses.length, unique: keys.size, byType, byCaller };
}

export interface StuckResult {
  /** Misses unresolved in BOTH samples (key level), or the smaller of the two counts (count level); null when nothing was readable. */
  count: number | null;
  keys: string[] | null;
  /** 'keys' = exact; 'count' = a number only (the smaller of the two samples); 'none'. */
  basis: 'keys' | 'count' | 'none';
}

/** A miss is stuck only when it was still unresolved at the end of the settle AND after the recheck wait: an in-flight load that lands in between is not. */
export function stuckOf(first: UnresolvedSample, second: UnresolvedSample): StuckResult {
  if (first.keys && second.keys) {
    const b = new Set(second.keys);
    const keys = [...new Set(first.keys)].filter((k) => b.has(k)).sort();
    return { count: keys.length, keys, basis: 'keys' };
  }
  if (first.count !== null && second.count !== null) return { count: Math.min(first.count, second.count), keys: null, basis: 'count' };
  return { count: null, keys: null, basis: 'none' };
}

/** Misses that resolved: of the unique keys this stop missed, those no longer unresolved. Exact only with keys. */
export function resolvedOf(uniqueKeys: readonly string[], unresolved: UnresolvedSample): { count: number | null; exact: boolean } {
  if (unresolved.keys) { const u = new Set(unresolved.keys); return { count: uniqueKeys.filter((k) => !u.has(k)).length, exact: true }; }
  if (unresolved.count !== null) return { count: Math.max(0, uniqueKeys.length - unresolved.count), exact: false };
  return { count: null, exact: false };
}

// -- records and verdict ------------------------------------------------------------------------------------------------------------------

export interface StopRecord {
  name: string;
  kind: StopKind;
  cmd: string | null;
  startedAt: string;
  settleMs: number;
  /** teleport with earlyMs: what the mid-transit sample saw. */
  early: { atMs: number; misses: number; unresolved: number | null } | null;
  misses: MissTotals;
  resolved: { count: number | null; exact: boolean };
  unresolved: { source: UnresolvedSource; atSettle: number | null; stuck: number | null; basis: StuckResult['basis']; keys: string[]; keysTruncated: boolean; byType: Record<string, number> };
  consoleErrors: { count: number; first: string[] };
  screenshot: string | null;
  /** A stop that could not be performed (the command was refused, the world was lost): the run failed there. */
  error: string | null;
}

export interface FinalRecord { source: UnresolvedSource; unresolved: number | null; keys: string[]; keysTruncated: boolean; byType: Record<string, number>; neverResolved: string[] | null }

export const MAX_KEYS_LISTED = 100;

export function keyList(keys: readonly string[] | null): { keys: string[]; truncated: boolean; byType: Record<string, number> } {
  const all = keys ?? [];
  const byType: Record<string, number> = {};
  for (const k of all) { const t = missType(k); byType[t] = (byType[t] ?? 0) + 1; }
  return { keys: all.slice(0, MAX_KEYS_LISTED), truncated: all.length > MAX_KEYS_LISTED, byType };
}

export interface Verdict { ok: boolean; exit: number; failures: string[]; notes: string[] }

/**
 * The pass / fail rule. Exit 4 when a stop could not be performed; exit 1 when any stop's stuck misses, or the final unresolved count, exceed
 * `maxUnresolved` (or a console error under --fail-on-console-errors); exit 3 (inconclusive) when the local store is on but its state could not be read:
 * misses were recorded and no unresolved source answered, or the store never showed up at all. A pass is only returned when none of those hold.
 * With the local store OFF (the A/B control) only the stuck rule applies, and an unreadable source is a note, not a failure: the control's job is to show
 * what the same route records without the local store.
 */
export function judge(stops: readonly StopRecord[], final: FinalRecord | null, o: Pick<SweepOptions, 'localStream' | 'maxUnresolved' | 'failOnConsoleErrors'>, storeSeen: boolean): Verdict {
  const failures: string[] = [];
  const notes: string[] = [];
  let exit = EXIT_OK;
  // Severity: a stop that could not run (4) outranks a finding (1), which outranks "cannot judge" (3).
  const rank = (c: number): number => (c === EXIT_RUN_FAILED ? 3 : c === EXIT_STUCK ? 2 : c === EXIT_INCONCLUSIVE ? 1 : 0);
  const bump = (code: number): void => { if (rank(code) > rank(exit)) exit = code; };
  for (const s of stops) {
    if (s.error) { failures.push(`${s.name}: ${s.error}`); bump(EXIT_RUN_FAILED); }
  }
  for (const s of stops) {
    if (s.error) continue;
    if (s.unresolved.stuck !== null && s.unresolved.stuck > o.maxUnresolved) {
      failures.push(`${s.name}: ${s.unresolved.stuck} miss(es) still unresolved after settle and recheck (limit ${o.maxUnresolved}; ${s.unresolved.basis === 'keys' ? 'by key' : 'by count only'})`);
      bump(EXIT_STUCK);
    }
    if (o.failOnConsoleErrors && s.consoleErrors.count > 0) { failures.push(`${s.name}: ${s.consoleErrors.count} console error(s)`); bump(EXIT_STUCK); }
  }
  if (final && final.unresolved !== null && final.unresolved > o.maxUnresolved) {
    failures.push(`end of route: ${final.unresolved} miss(es) never resolved (limit ${o.maxUnresolved})`);
    bump(EXIT_STUCK);
  }
  const anyMisses = stops.some((s) => s.misses.total > 0);
  const unreadable = stops.filter((s) => !s.error && s.unresolved.source === 'none').length;
  if (o.localStream) {
    if (!storeSeen) { failures.push('the local store never showed up (no window.__datStream on any sample): the run measured the whole-dat boot, not local streaming. Is the build a dev / diagnostics-on build, is ?diag=1 on, and is localStream wired?'); bump(EXIT_INCONCLUSIVE); }
    else if (anyMisses && unreadable > 0) { failures.push(`${unreadable} stop(s) recorded misses but no unresolved source answered (window.__missUnresolved / __datStream.store): cannot judge`); bump(EXIT_INCONCLUSIVE); }
    else if (!anyMisses) notes.push('no miss recorded at any stop: either every read hit, or the miss hook is not wired in this build (nothing here tells the two apart); compare with a --local-stream=0 control');
  } else {
    if (unreadable > 0) notes.push(`control run: ${unreadable} stop(s) had no unresolved source (expected without the local store)`);
    if (anyMisses) notes.push('control run recorded misses: another streaming store is active (a hosted datSet?), so this is not a whole-dat control');
  }
  return { ok: failures.length === 0, exit, failures, notes };
}

/** Console lines worth keeping: errors and uncaught page errors. Warnings are not kept (the game logs many). */
export function isConsoleError(type: string): boolean { return type === 'error' || type === 'pageerror'; }

/** Output folder name: `<label|local-stream-on/off>-<UTC stamp, filesystem safe>`. */
export function runDirName(label: string, localStream: boolean, now: Date): string {
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  return `${label || (localStream ? 'ls-on' : 'ls-off')}-${stamp}`;
}

/** Screenshot file name for stop `index` (0-based): `03-dungeon-entry.png`. */
export function shotName(index: number, stop: string, suffix = ''): string {
  return `${String(index + 1).padStart(2, '0')}-${stop}${suffix}.png`;
}

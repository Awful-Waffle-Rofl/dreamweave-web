/**
 * dw-local-stream-sweep - walk the game with DreamWeave's local dat streaming on and record every dat miss that never resolves or that leaves
 * something wrong on screen. The DreamWeave counterpart of tools/probe-stream-miss-sweep.ts (the hosted-streaming sweep, docs/dat-streaming.md
 * section 6.10), which drives the hosted login and a cold hosted-set profile; this one signs in through the FRONT DOOR, with the player's own game files
 * imported through the repo's live-run helper, and reads the same `window.__missTrace` hook. A separate file rather than a mode of the upstream tool:
 * upstream's tool is a webAC probe (URL login, hosted `datSet`, chargen), none of whose steps apply here, and adding a mode would put DreamWeave code
 * into an upstream file (CLAUDE.md: keep upstream diffs minimal). The hook and the key format are the shared part, and that lives in
 * tools/lib/dw-local-stream-sweep-lib.ts.
 *
 * Usage (a local stack; an account with Developer access, because the stops teleport):
 *   AC_PASSWORD=<password> AC_ACCOUNT=<account> AC_BASE=<page> AC_BRIDGE=<bridge> AC_DW_FILES_DIR=<dat folder> AC_BROWSER_PROFILE_DIR=<one profile folder> \
 *     npx tsx tools/dw-local-stream-sweep.ts [--local-stream 1|0] [--local-phase 1|2] [--stops town,landscape@30000,...] [--route file.json] [--settle-ms N]
 *       [--max-unresolved N] [--recheck-ms N] [--final-settle-ms N] [--out dir] [--label name] [--character name] [--clean]
 *       [--fail-on-console-errors] [--no-screenshots] [--gpu] [--param k=v ...]
 *   npx tsx tools/dw-local-stream-sweep.ts --selftest        (the pure parts, no browser)
 *
 * Through the sim queue the live-stack lock, the account AND THE BROWSER come from the grant (CLAUDE.md "Live dreamweave-web tools go through the queue"):
 * the tool attaches to the granted browser (AC_ATTACH: muted, with the slot's own persistent profile, so the game files are already imported and no
 * Playwright Chromium is needed on the machine) and only outside a grant launches its own muted Chromium (AC_BROWSER_PROFILE_DIR, else a temporary profile).
 * `--pull` is a sim flag, so it goes BEFORE the `--` that ends the sim options; after the `--` it would be handed to this tool, which refuses it:
 *   sim submit --class batch --account simb01 --budget 40m --source worktree:<abs path> --repo dreamweave-web --label lds-sweep \
 *     --pull verification/local-stream-sweep -- \
 *     npx tsx tools/dw-local-stream-sweep.ts --character "<name as the door lists it>" --local-stream 1 --local-phase 2
 * (the page the queue serves is a URL-overrides build, which honours `localStream=` / `localPhase=`; --clean is refused under a grant: the granted profile is not fresh.)
 *
 * --local-phase 1|2 appends `localPhase=` (a dev or agent build honours it like `localStream`; unset leaves the build's own constant).
 * --local-stream 1 (default) appends `localStream=1` to the door URL; `--local-stream 0` appends `localStream=0` (the whole-dat control: the same route,
 * the same screenshots, no misses expected). The param is honoured only by a dev (URL-overrides) or agent build (dreamweave/localDats/config.ts; a diagnostics-only build ignores it): a
 * player build ignores it, and the run then fails as inconclusive (exit 3) because the store never shows up.
 *
 * Default route (tools/lib/dw-local-stream-sweep-lib.ts STOP_CATALOG, where each coordinate's source file is named): arrival, town (@telepoi Holtburg),
 * inventory panel, spellbook panel, landscape, dungeon-entry, dungeon-cell-b, dungeon-cell-c, portal-transit (@telepoi Shoushi, sampled mid-tunnel too),
 * town-2 (@telepoi Arwic). Each stop: act, settle, sample, wait --recheck-ms, sample again, screenshot. A miss is STUCK when it is unresolved in both samples.
 *
 * Output: <out>/misses.json (schema 2: options, per stop the miss totals by type and first caller outside the dat layer, resolved and unresolved counts
 * with the keys, the store's own counters (failed, stats, counters, and what the stop changed), console errors, the screenshot name; then the end-of-route
 * sample with its store counters and the verdict) and <out>/NN-<stop>.png. Default <out> =
 * verification/local-stream-sweep/<label>-<UTC stamp> (gitignored: screenshots are run evidence, not committed fixtures).
 *
 * Exit: 0 pass; 1 a stop's stuck misses (or the end-of-route unresolved count) exceed --max-unresolved (default 0), or the dat store is `failed` / counted a
 * failure at any sample (a failed store clears its unresolved set, so it would otherwise read clean), or a console error under --fail-on-console-errors; 2 usage; 3 inconclusive (the local store is on but the sweep could not read its state); 4 a stop could not be performed;
 * 10 preflight skip; 75 / 78 the account lock / account setup (tools/lib/account-lock.ts). The page's unresolved state is read from
 * window.__missUnresolved(), else __datStream.store.missedKeys, else .stats.unresolvedMisses (lib header: which answers, and what each can say).
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  EXIT_RUN_FAILED, EXIT_USAGE, MISS_PROBE_JS, MISS_TRACE_INIT_JS, aggregateMisses, isConsoleError, isLocalDatsLine, judge, keyList,
  MAX_LOCAL_DATS_LINES, EMPTY_STORE, browserPlan, normalizeProbe, parseSweepArgs, resolvedOf, runDirName, shotName, storeDelta, streamParams, stuckOf, validateRouteJson,
  type BrowserPlan, type FinalRecord, type StoreSnapshot, type ProbeResult, type RawMiss, type StopRecord, type SweepOptions, type SweepStop,
} from './lib/dw-local-stream-sweep-lib.ts';

const TOOL = 'dw-local-stream-sweep';
const argv = process.argv.slice(2);
const log = (s: string): void => console.log(`[${TOOL}] ${s}`);

async function main(): Promise<number> {
  const parsed = parseSweepArgs(argv);
  if (parsed.error !== undefined) { console.error(`[${TOOL}] ${parsed.error}`); return EXIT_USAGE; }
  const opts: SweepOptions = parsed.opts;
  if (opts.selftest) {
    const { runSelftest } = await import('./lib/dw-local-stream-sweep-selftest.ts');
    return runSelftest(log);
  }
  if (opts.routeFile) {
    let raw: unknown;
    try { raw = JSON.parse(readFileSync(opts.routeFile, 'utf8')); } catch (e) { console.error(`[${TOOL}] --route ${opts.routeFile}: ${(e as Error).message}`); return EXIT_USAGE; }
    const r = validateRouteJson(raw);
    if (r.error !== undefined) { console.error(`[${TOOL}] --route ${opts.routeFile}: ${r.error}`); return EXIT_USAGE; }
    opts.stops = r.stops;
  }

  const { assertLocalTarget, doorPasswordError, refuseAttach } = await import('./lib/perf-measure-lib.ts');
  const gs = await import('./lib/game-session.ts');
  const { queueContext } = await import('./lib/queue-context.ts');
  const inQueue = !!queueContext();
  // Outside a grant an AC_ATTACH is somebody's unmuted browser: refused (exit 1). Inside one it is the queue's own muted browser, and is used (browserPlan).
  // An explicit --attach flag is not a flag of this tool at all (parseSweepArgs: usage error).
  if (!inQueue) refuseAttach(TOOL, argv);
  const sess = gs.launchOnlySessionArgs(argv); // --gpu only; the granted browser is chosen below
  const plan = browserPlan(process.env, inQueue, opts.clean);
  if (plan.error !== undefined) { console.error(`[${TOOL}] ${plan.error}`); return EXIT_USAGE; }
  const pwError = doorPasswordError(process.env);
  if (pwError) { console.error(`[${TOOL}] ${pwError}`); return EXIT_USAGE; }
  const password = process.env.AC_PASSWORD ?? '';
  const loginUrl = gs.gameUrl({ cb: 'ldssweep', role: 'perf' }); // read only for the account and the lock's server target: never opened
  const { accountOf } = await import('./lib/account-lock.ts');
  const account = accountOf(loginUrl) ?? '';
  // The door URL names no account or password (a URL login skips the door). `localStream=` rides with `diag=1` and any --param, as every tool URL does.
  const baseUrl = gs.doorUrl({ door: true, cb: 'ldssweep', params: [] });
  const params = gs.withToolDiagnostics(baseUrl, [...gs.paramArgs(argv), ...streamParams(opts)]);
  const targetUrl = gs.withParams(baseUrl, params);
  const importOffUrl = gs.doorUrl({ door: false, cb: 'ldssweep', params: gs.withToolDiagnostics(baseUrl, [...gs.paramArgs(argv), ...streamParams({ localStream: false, localPhase: null })]) });
  assertLocalTarget(TOOL, targetUrl);

  const outDir = resolve(opts.out ?? join('verification', 'local-stream-sweep', runDirName(opts.label, opts.localStream, new Date())));
  mkdirSync(outDir, { recursive: true });

  const { runLive } = await import('./lib/perf-preflight.ts');
  return runLive(() => sweep({ opts, account, password, targetUrl, importOffUrl, outDir, gpu: !!sess.gpu, plan, gs }));
}

interface RunCtx {
  opts: SweepOptions;
  account: string;
  password: string;
  targetUrl: string;
  importOffUrl: string;
  outDir: string;
  gpu: boolean;
  plan: BrowserPlan;
  gs: typeof import('./lib/game-session.ts');
}

async function sweep(c: RunCtx): Promise<number> {
  const { opts, gs, outDir } = c;
  const { teleportWaitState } = await import('./lib/perf-measure-lib.ts');
  const startedAt = new Date().toISOString();
  const needsStaff = opts.stops.some((s) => s.kind === 'teleport');

  const attached = c.plan.mode === 'attach';
  if (attached && c.gpu) log('--gpu is ignored: the granted browser was started by the queue');
  const { browser, page, profileMode } = await gs.openSession({
    gpu: c.gpu, timeoutMs: 420_000, initScript: MISS_TRACE_INIT_JS, clean: opts.clean, ...(c.plan.mode === 'attach' ? { attach: c.plan.endpoint } : {}),
  });
  const session = gs.watchSessionEvents(page);
  let consoleLines: Array<{ type: string; text: string }> = [];
  const localDatsLog: string[] = [];
  page.on('console', (m) => { if (localDatsLog.length < MAX_LOCAL_DATS_LINES && isLocalDatsLine(m.text())) localDatsLog.push(`${m.type()} ${gs.redactSecrets(m.text()).slice(0, 400)}`); });
  page.on('console', (m) => { if (isConsoleError(m.type())) consoleLines.push({ type: m.type(), text: gs.redactSecrets(m.text()).slice(0, 300) }); });
  page.on('pageerror', (e) => consoleLines.push({ type: 'pageerror', text: gs.redactSecrets(String(e?.message ?? e)).slice(0, 300) }));

  const warnings: string[] = [];
  const records: StopRecord[] = [];
  const allKeys = new Set<string>();
  let storeSeen = false;
  // The store's counters as of the last sample that could read them: a stop's record carries them, and the next stop's delta starts from them.
  let lastStore: StoreSnapshot | null = null;
  let final: FinalRecord | null = null;
  let lost = false;

  const probe = async (): Promise<ProbeResult> => {
    const p = normalizeProbe(await page.evaluate(MISS_PROBE_JS).catch(() => null));
    if (p.storePresent) storeSeen = true;
    return p;
  };

  try {
    // The door-off load first (the one-time game-file import, a no-op on an imported profile), then the door itself.
    await gs.claimAccountOrExit({ url: gs.gameUrl({ cb: 'ldssweep', role: 'perf' }) }, browser);
    await gs.prepareDoorPage(page, {
      door: true, runtimeConfigBody: null, importOffUrl: c.importOffUrl, targetUrl: c.targetUrl,
      importFn: () => gs.importDreamWeaveFilesIfRequested(page, { attached }).catch(async (e) => { await browser.close().catch(() => {}); throw e; }),
    });
    await gs.driveDoor(page, { account: c.account, password: c.password, character: opts.character ?? gs.PERF_CHARACTER, selectDwellMs: 2000 });
    if (!(await gs.waitForWorld(page, { reloadEveryMs: 0, timeoutMs: 360_000 }))) throw new Error('never entered the world after Play');
    if (needsStaff) await gs.assertStaffAccount(page, c.account, browser);
    log(`in world (profile ${profileMode}, localStream=${opts.localStream ? 1 : 0}); route: ${opts.stops.map((s) => s.name).join(', ')}`);

    for (const [index, stop] of opts.stops.entries()) {
      const rec = await runStop(stop, index);
      records.push(rec);
      log(`${stop.name}: ${rec.misses.total} misses (${rec.misses.unique} files), ${rec.resolved.count ?? '?'} resolved, stuck ${rec.unresolved.stuck ?? '?'} [${rec.unresolved.source}], store ${storeLine(rec.store)}, ${rec.consoleErrors.count} console errors${rec.error ? ` ERROR ${rec.error}` : ''}`);
      if (lost) break;
    }

    if (!lost) {
      await page.waitForTimeout(opts.finalSettleMs);
      const p = await probe();
      const kl = keyList(p.unresolved.keys);
      final = {
        source: p.unresolved.source, unresolved: p.unresolved.count, keys: kl.keys, keysTruncated: kl.truncated, byType: kl.byType,
        neverResolved: p.unresolved.keys ? p.unresolved.keys.filter((k) => allKeys.has(k)) : null,
        store: p.store, storeDelta: storeDelta(lastStore, p.store),
      };
      lastStore = p.store;
      for (const m of p.trace) allKeys.add(m.key);
      if (opts.screenshots) await page.screenshot({ path: join(outDir, shotName(records.length, 'end')) }).catch(() => {});
      log(`end of route: ${final.unresolved ?? '?'} unresolved [${final.source}], store ${storeLine(final.store)}`);
    }
  } catch (e) {
    records.push(failedRecord('(run)', (e as Error).message));
    console.error(`[${TOOL}] ${gs.redactSecrets((e as Error).message)}`);
    if (opts.screenshots) await page.screenshot({ path: join(outDir, '99-error.png') }).catch(() => {});
  }

  const verdict = judge(records, final, opts, storeSeen);
  const finishedAt = new Date().toISOString();
  const report = {
    schema: 2, tool: TOOL, startedAt, finishedAt, localStream: opts.localStream, localPhase: opts.localPhase, profile: { mode: profileMode }, storeSeen,
    options: { maxUnresolved: opts.maxUnresolved, recheckMs: opts.recheckMs, finalSettleMs: opts.finalSettleMs, clean: opts.clean, stops: opts.stops.map((s) => ({ name: s.name, kind: s.kind, cmd: s.cmd ?? null, settleMs: s.settleMs, earlyMs: s.earlyMs ?? null })) },
    url: c.targetUrl, localDatsLog, stops: records, final, warnings, verdict,
  };
  writeFileSync(join(outDir, 'misses.json'), JSON.stringify(report, null, 1) + '\n');
  log(`wrote ${join(outDir, 'misses.json')}`);
  for (const f of verdict.failures) console.error(`[${TOOL}] FAIL ${f}`);
  for (const n of verdict.notes) log(`note: ${n}`);
  log(verdict.ok ? 'PASS' : `FAIL (exit ${verdict.exit})`);
  await browser.close().catch(() => {});
  return verdict.exit;

  function storeLine(st: StoreSnapshot): string {
    const n = (v: number | undefined): string => (v === undefined ? '?' : String(v));
    return `failed=${st.failed === null ? '?' : st.failed} failures=${n(st.stats?.failures)} retries=${n(st.stats?.retries)} evictions=${n(st.stats?.evictions)} misses=${n(st.stats?.misses)}`;
  }

  // -- one stop -------------------------------------------------------------------------------------------------------------------------

  function failedRecord(name: string, error: string): StopRecord {
    return {
      name, kind: 'here', cmd: null, startedAt: new Date().toISOString(), settleMs: 0, early: null, misses: aggregateMisses([]), resolved: { count: null, exact: false },
      unresolved: { source: 'none', atSettle: null, stuck: null, basis: 'none', keys: [], keysTruncated: false, byType: {} }, consoleErrors: { count: 0, first: [] },
      store: lastStore ?? EMPTY_STORE, storeDelta: {}, screenshot: null, error,
    };
  }

  async function runStop(stop: SweepStop, index: number): Promise<StopRecord> {
    const t0 = new Date().toISOString();
    const collected: RawMiss[] = [];
    consoleLines = [];
    let early: StopRecord['early'] = null;
    try {
      if (stop.kind === 'teleport') {
        const since = Date.now();
        await gs.adminCommand(page, stop.cmd!);
        if (stop.earlyMs) {
          await page.waitForTimeout(stop.earlyMs);
          const p = await probe();
          collected.push(...p.trace);
          early = { atMs: stop.earlyMs, misses: p.trace.length, unresolved: p.unresolved.count };
        }
        let st = teleportWaitState(session.events, since);
        for (let i = 0; i < 120 && st === 'waiting'; i++) { await page.waitForTimeout(500); st = teleportWaitState(session.events, since); }
        if (st === 'fatal') { lost = true; return { ...failedRecord(stop.name, 'the session ended during the teleport (teardown, session end or boot)'), kind: stop.kind, cmd: stop.cmd ?? null }; }
        if (st !== 'done') warnings.push(`${stop.name}: no LoginComplete within 60 s of ${stop.cmd}; sampled anyway`);
      } else if (stop.kind === 'panel') {
        const ok = await page.evaluate(stop.open!).catch((e) => { warnings.push(`${stop.name}: open failed: ${String(e).slice(0, 160)}`); return false; });
        if (!ok) return { ...failedRecord(stop.name, 'the panel did not open'), kind: stop.kind };
      }
      await page.waitForTimeout(stop.settleMs);
      const s1 = await probe();
      collected.push(...s1.trace);
      await page.waitForTimeout(opts.recheckMs);
      const s2 = await probe();
      collected.push(...s2.trace);
      let shot: string | null = null;
      if (opts.screenshots) { shot = shotName(index, stop.name); await page.screenshot({ path: join(outDir, shot) }).catch(() => { shot = null; }); }
      if (stop.kind === 'panel') await page.evaluate(stop.close!).catch(() => {});

      const stuck = stuckOf(s1.unresolved, s2.unresolved);
      const stopDelta = storeDelta(lastStore, s2.store);
      lastStore = s2.store;
      const agg = aggregateMisses(collected);
      const uniqueKeys = [...new Set(collected.map((m) => m.key))];
      for (const k of uniqueKeys) allKeys.add(k);
      const kl = keyList(stuck.keys ?? s2.unresolved.keys);
      return {
        name: stop.name, kind: stop.kind, cmd: stop.cmd ?? null, startedAt: t0, settleMs: stop.settleMs, early, misses: agg,
        resolved: resolvedOf(uniqueKeys, s2.unresolved),
        unresolved: { source: s2.unresolved.source, atSettle: s1.unresolved.count, stuck: stuck.count, basis: stuck.basis, keys: kl.keys, keysTruncated: kl.truncated, byType: kl.byType },
        consoleErrors: { count: consoleLines.length, first: consoleLines.slice(0, 10).map((l) => `${l.type} ${l.text}`) },
        store: s2.store, storeDelta: stopDelta, screenshot: shot, error: null,
      };
    } catch (e) {
      return { ...failedRecord(stop.name, gs.redactSecrets((e as Error).message)), kind: stop.kind, cmd: stop.cmd ?? null };
    }
  }
}

if (process.argv[1] && /dw-local-stream-sweep\.ts$/.test(process.argv[1])) {
  main().then((code) => process.exit(code), (e) => { console.error(e); process.exit(EXIT_RUN_FAILED); });
}

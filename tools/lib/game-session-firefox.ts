/**
 * game-session-firefox - `enterWorldFirefox`: log a lab Firefox into the game world through the BiDi client (the Firefox lane design, Step 3).
 *
 * A PARALLEL of `enterWorld` in game-session.ts, which stays as it is: that one drives Playwright over CDP and cannot attach to Firefox. This one
 * attaches to the lab Firefox that `tools/perf-firefox.ts start` launched (default `ws://127.0.0.1:9346/session`, or `AC_ATTACH_BIDI`), over
 * `BidiGamePage` (bidi-page.ts), and does the same job in the same order: claim the account, open the page, import the operator's game files into
 * the first-run screen when `AC_DW_FILES_DIR` is set, wait for the world (reloading on a phantom-session stall), optionally check staff.
 *
 * What is shared with the Edge path (imported, never copied): `gameUrl`, `claimAccountOrExit`, `characterToCreate`, `createCharacterIfNeeded`, the
 * page-side snapshot sources (`IN_WORLD_JS`, `LOGIN_SNAPSHOT_JS`, `FIRST_RUN_SNAPSHOT_JS`), the refusal / diagnostic texts, and the pure import
 * helpers of dw-game-files.ts. Two private names of game-session.ts were exported for this file (`wslWindowsPath`, `LOGIN_NOISE_RE`); nothing else
 * in that file changed.
 *
 * What differs, on purpose:
 *  - NO input actions. Login is the URL (`?ace&account=...`), as for Edge. The only thing driven in the page besides reads is the game-file import,
 *    through `input.setFiles` with BROWSER-side paths (the Windows spelling for the Windows Firefox), so 1.8 GB never crosses the socket. The
 *    first-run Continue button (storage not persisted) is a DOM `.click()` inside an evaluate, since this client has no pointer actions.
 *  - No launcher login (it types into the page) and no persistent-profile logic: the profile is the lab Firefox's own (`dw-perf-ff`), kept by the launcher.
 *  - The account is claimed BEFORE the socket opens, so a refused tool holds no Firefox session (Firefox allows one, and only `session.end` frees it).
 *  - EVERY failure path awaits `page.close()` (which sends `session.end`) before it throws or exits; a refusal that ends the process does
 *    `await close(); exit(code)`. The `exit` event send of bidi-page.ts is a best-effort backstop only (bidi-page review F3), never the plan.
 *
 * DIFFERENCES FROM THE EDGE `enterWorld` a caller porting from it must know:
 *  1. `onPoll`: Edge's explicit `onPoll` REPLACES character creation (`opts.onPoll ?? create`). Here character creation (`createCharacter`, or the
 *     perf account's default) runs first and the caller's `onPoll` runs after it, every poll. A caller that passes its own
 *     `createCharacterIfNeeded(...)` as `onPoll` AND sets `createCharacter` would create twice; pass one or the other.
 *  2. The phantom-session reload is always `goto(url)`, never `page.reload()`. The same when the URL is unchanged; it differs if the client
 *     rewrites `location` after login (a reload would keep the rewritten URL, this one starts from the login URL again).
 *  3. The first-run Continue button is an UNTRUSTED DOM `.click()` inside an evaluate (this client has no pointer actions), where Edge does a real
 *     `page.click`. If the page's handler needs user activation (for `navigator.storage.persist()`), the click does nothing and the stall guard
 *     (progress line unchanged 180 s) ends the import loudly. Unverified live.
 *  4. A dead socket (BidiClosedError) ends every poll at once (`evalOr`); Edge's polls swallow any error and run to their timeout.
 *
 * Exit codes (nothing new). This function calls `exit` only for 75 / 73 / 64 (the account lock, in `claimAccountOrExit`, before any page exists) and 78
 * (a login or staff refusal inside a queue job, and a staff refusal outside one, exactly as the Edge path does; closed first). Every other failure
 * THROWS: a `FirefoxEnterError` carries the lab's exit code for the caller (3 = the lab Firefox does not answer, 10 = another client holds its one
 * BiDi session, 2 = anything else), and any other error is a plain failure (the tools' catch maps it to 2).
 *
 * Env: AC_ATTACH_BIDI (the attach URL), AC_DW_FILES_DIR / AC_DW_FILES_DIR_BROWSER / AC_DW_IMPORT_TIMEOUT_MS (the import, as for Edge).
 */
import {
  DEFAULT_VIEWPORT, IN_WORLD_JS, LOGIN_NOISE_RE, LOGIN_SNAPSHOT_JS, characterToCreate, claimAccountOrExit, createCharacterIfNeeded, gameUrl,
  loginRefusal, loginStallDiagnostic, ownFilesPageUrl, redactSecrets, wslWindowsPath, type DwImportResult, type ProfileMode,
} from './game-session.ts';
import { ACCOUNT_SETUP_EXIT, STAFF_CHECK_JS, accountOf, staffSetupProblem, staffUnknownLine, type AccountClaim, type AccountRole } from './account-lock.ts';
import { LOGIN_REFUSED_RE, queueContext, queueStaffRefusal } from './queue-context.ts';
import { FIRST_RUN_SNAPSHOT_JS, browserDirFor, browserFilePaths, firstRunStep, newStallState, planGameFileImport, stallCheck, type FirstRunSnapshot } from './dw-game-files.ts';
import { BidiClosedError, BidiGamePage, BidiSessionBusyError, type BidiGamePageOptions } from './bidi-page.ts';
import { DEFAULT_LAB_BIDI_URL } from '../perf-firefox.ts';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

/** The BiDi endpoint of the lab Firefox on its default port; `AC_ATTACH_BIDI` or `opts.attach` override it. */
export const DEFAULT_ATTACH_BIDI = DEFAULT_LAB_BIDI_URL;

/** The slice of `BidiGamePage` this file uses (a fake page implements exactly this). */
export type FirefoxPage = Pick<BidiGamePage, 'evaluate' | 'waitForTimeout' | 'goto' | 'setViewport' | 'setFiles' | 'onConsole' | 'close' | 'screenshot' | 'browserName' | 'browserVersion'>;

/** A failure with the lab's exit code attached: 3 = the lab Firefox does not answer, 10 = its one BiDi session is held by another client, 2 = anything else. */
export class FirefoxEnterError extends Error {
  constructor(message: string, readonly exitCode: 2 | 3 | 10) { super(message); this.name = 'FirefoxEnterError'; }
}

export interface EnterFirefoxOptions {
  /**
   * Called once, right after the BiDi session exists and `page.close` is the closer that ends it (session.end, then the claim release): BEFORE the login wait, which can run
   * up to 360 s. A caller that must end the session on SIGINT / SIGTERM (perf-session-firefox) installs its hook here, so a signal during the login is covered too.
   */
  onPage?: (close: () => Promise<void>) => void;
  url?: string;
  /** Cache-buster tag (`cb=`), one per script so server logs are attributable. */
  cb?: string;
  /** 'perf': default to PERF_ACCOUNT, and create PERF_CHARACTER on it when it has none (as for Edge). */
  role?: AccountRole;
  /** The BiDi endpoint. Default: `AC_ATTACH_BIDI`, else the lab Firefox's default port. */
  attach?: string;
  viewport?: { width: number; height: number };
  /** How long to wait for the world (ms). Default 360000. */
  timeoutMs?: number;
  pollMs?: number;
  /** Reload after this long without success (phantom-session retry); 0 = never. Default 60000. */
  reloadEveryMs?: number;
  /** Extra settle after entry (ms). */
  settleMs?: number;
  /** Create a character with this name if the account has none. */
  createCharacter?: string;
  /** The tool sends admin commands: after world entry, refuse a plain-player account (exit 78, as for Edge). */
  needsStaff?: boolean;
  /** Called each poll before the world check (the Edge `onPoll`). */
  onPoll?: (page: FirefoxPage) => Promise<void>;
  /** Forward matching page console lines to stdout. */
  consoleFilter?: RegExp;
  /** The import's own limits (default: AC_DW_IMPORT_TIMEOUT_MS or 30 min; 120 s for the screen to appear). */
  importTimeoutMs?: number;
  importAppearMs?: number;
  /** The import fails when the progress line has not changed for this long (default: stallCheck's 180 s). */
  importStallMs?: number;
  /** Passed to `BidiGamePage.connect` (the WebSocket factory and timeouts; tests only). */
  bidi?: BidiGamePageOptions;
}

export interface EnterFirefoxDeps {
  env?: NodeJS.ProcessEnv;
  platform?: string;
  connect?: (o: BidiGamePageOptions) => Promise<FirefoxPage>;
  claim?: (login: { url: string }) => Promise<AccountClaim | null>;
  /** Default: `process.exit`. Always called AFTER `page.close()` has been awaited. */
  exit?: (code: number) => unknown;
  now?: () => number;
  log?: (s: string) => void;
  error?: (s: string) => void;
  toWindows?: (p: string) => string | null;
  queue?: () => ReturnType<typeof queueContext>;
  /** The game-files directory as the HOST sees it. */
  files?: { isDir(dir: string): boolean; list(dir: string): string[]; sizeMb(dir: string, name: string): number };
  /** The text of /proc/version (default: read it; '' when unreadable). Only used to tell WSL from native Linux when WSL_DISTRO_NAME is not in the environment. */
  procVersion?: () => string;
}

export interface FirefoxWorld {
  /** The page; `page.close()` ends the BiDi session and releases the account claim. */
  page: FirefoxPage;
  url: string;
  /** The login time (after the import) in ms. */
  ms: number;
  profileMode: ProfileMode;
  /** The browser identity for the report and the floor key: Firefox's own version from `session.new`. */
  browser: { name: 'firefox'; version: string | undefined };
  /** Same as `page.close()`. */
  close(): Promise<void>;
}

const realFiles: NonNullable<EnterFirefoxDeps['files']> = {
  isDir: (d) => existsSync(d) && statSync(d).isDirectory(),
  list: (d) => readdirSync(d),
  sizeMb: (d, n) => Math.round(statSync(join(d, n)).size / (1024 * 1024)),
};

/**
 * True when this process runs under WSL: platform linux and WSL_DISTRO_NAME or WSL_INTEROP set, or /proc/version names Microsoft. The env variables are NOT reliable: a tool started
 * from a job runner or a non-interactive shell often has neither (the first live smoke ran with WSL_DISTRO_NAME empty, so the raw /home/... path reached the Windows Firefox,
 * NS_ERROR_FILE_UNRECOGNIZED_PATH), while /proc/version always says so on WSL. The lab Firefox is a Windows process, so a Linux path must always be mapped.
 */
export function runsUnderWsl(env: Readonly<Record<string, string | undefined>>, platform: string, procVersion: () => string): boolean {
  if (platform !== 'linux') return false;
  if (env.WSL_DISTRO_NAME || env.WSL_INTEROP) return true;
  return /microsoft|wsl/i.test(procVersion());
}
const realProcVersion = (): string => { try { return readFileSync('/proc/version', 'utf8'); } catch { return ''; } };

/**
 * Page expression: answer `navigator.storage.persist()` with false at once. The game client awaits that call BEFORE it starts the import worker (GameFilesClient.start), and in a
 * headless Firefox the persistent-storage permission is "prompt" with no UI to answer it, so the promise never settles: the first-run screen sits at "Copying game files: 0%."
 * forever, with no console error (measured against the lab Firefox 162.0: pending after 10 s, import at 11% 9 s after the override). An honest false makes the client record
 * storagePersisted=false and show its Continue button, which the loop below clicks. The lab profile is not evicted, so nothing is lost. Instance-level: the override dies with the page.
 */
export const ANSWER_PERSIST_JS = "(() => { try { navigator.storage.persist = async () => false; return true; } catch (e) { return false; } })()";

/** A page error caused by the document navigating away or reloading mid-poll (retried next poll, like the Edge path's filter). */
const NAVIGATION_ERROR_RE = /Execution context was destroyed|navigat|Target (page, context or browser )?closed|frame was detached|no such frame|no such (node|realm)|discarded|context (was )?(destroyed|gone)|realm .*(destroyed|gone)/i;

/**
 * `page.evaluate` for a poll: a rejection means "not yet" (a navigation in flight rejects an evaluate on Firefox), EXCEPT a dead socket
 * (BidiClosedError: Firefox crashed or the link dropped), which no retry can fix. That one is rethrown so the run fails at once, closes and
 * releases the claim, instead of spinning to its timeout (up to 30 min in the import). The Edge path keeps its swallow-everything polls.
 */
async function evalOr<T>(page: FirefoxPage, js: string, fallback: T): Promise<unknown> {
  try { return await page.evaluate(js); } catch (e) { if (e instanceof BidiClosedError) throw e; return fallback; }
}

/** Evaluates `js` until it is truthy or `timeoutMs` passes; an evaluate error (a navigation in flight) counts as "not yet". */
async function pollTruthy(page: FirefoxPage, js: string, o: { timeoutMs: number; pollMs: number; now: () => number }): Promise<boolean> {
  const end = o.now() + o.timeoutMs;
  for (;;) {
    if (await evalOr(page, js, false)) return true;
    if (o.now() >= end) return false;
    await page.waitForTimeout(o.pollMs);
  }
}

/**
 * The first-run game-file import for the lab Firefox: `importDreamWeaveFilesIfRequested`'s attached branch, over BiDi. Returns 'disabled' (AC_DW_FILES_DIR
 * unset), 'not-needed' (no first-run screen) or 'imported'. Throws when the directory lacks a required file (before touching the page), neither the screen
 * nor the engine appears, the page reports an error, the import stalls (stallCheck) or the timeout passes.
 */
export async function importGameFilesFirefox(page: FirefoxPage, opts: { timeoutMs?: number; appearMs?: number; stallMs?: number } = {}, deps: EnterFirefoxDeps = {}): Promise<DwImportResult> {
  const env = deps.env ?? process.env;
  const dir = env.AC_DW_FILES_DIR;
  if (!dir) return 'disabled';
  const log = deps.log ?? ((s: string) => console.log(`[enter-firefox] ${s}`));
  const now = deps.now ?? Date.now;
  const files = deps.files ?? realFiles;
  if (!files.isDir(dir)) throw new Error(`AC_DW_FILES_DIR is not a directory: ${dir}`);
  const plan = planGameFileImport(files.list(dir));
  if (plan.missingRequired.length) throw new Error(`AC_DW_FILES_DIR ${dir} has no ${plan.missingRequired.join(', ')} (required; client_highres.dat is optional)`);
  const timeoutMs = opts.timeoutMs ?? (Number(env.AC_DW_IMPORT_TIMEOUT_MS) || 30 * 60_000);
  const appearMs = opts.appearMs ?? 120_000;
  const appeared = await pollTruthy(page, "!!document.querySelector('.first-run-file-input') || !!window.__ac", { timeoutMs: appearMs, pollMs: 500, now });
  if (!appeared) throw new Error(`AC_DW_FILES_DIR is set but neither the first-run screen (.first-run-file-input) nor window.__ac appeared within ${Math.round(appearMs / 1000)} s. Likely causes: the front-door variant of the boot screen (config \`frontDoor: true\` or ?frontDoor=1, a different UI this step does not drive), or a build without debug globals (no window.__ac: a VITE_ACJS_URL_OVERRIDES=1 production build installs them only with ?debug=1 on the URL, packages/renderer/src/utils/debugTools.ts).`);
  if (!(await page.evaluate(FIRST_RUN_SNAPSHOT_JS) as FirstRunSnapshot).inputPresent) { log('no first-run screen: game files already in place or not the DreamWeave edition'); return 'not-needed'; }
  const sizes = plan.chosen.map((c) => `${c.fileName} ${files.sizeMb(dir, c.fileName)} MB`);
  log(`feeding ${plan.chosen.length} local files to the first-run screen: ${sizes.join(', ')}${plan.ignored.length ? ` (ignored: ${plan.ignored.join(', ')})` : ''}`);
  const t0 = now();
  // Firefox reads its own disk: the paths are in ITS spelling (C:\... for the Windows Firefox), never streamed through this client.
  const platform = deps.platform ?? process.platform;
  const wsl = runsUnderWsl(env, platform, deps.procVersion ?? realProcVersion);
  const browserDir = browserDirFor(dir, wsl && !env.WSL_DISTRO_NAME ? { ...env, WSL_DISTRO_NAME: 'wsl' } : env, platform, deps.toWindows ?? wslWindowsPath);
  log(`lab Firefox: it reads the files itself from ${browserDir}`);
  // A failed override (the expression says false, or the evaluate rejects) does not stop the run, but names the likely cause of the 0% stall that would follow. A dead socket surfaces at setFiles just below.
  const overridden = await page.evaluate(ANSWER_PERSIST_JS).catch(() => undefined);
  if (overridden !== true) log('could not override navigator.storage.persist(); the import may stall at 0% (the client waits for that prompt)');
  await page.setFiles('.first-run-file-input', browserFilePaths(plan.chosen, browserDir));
  let lastLine = '', lastLogAt = 0, stall = newStallState(now());
  for (;;) {
    if (now() - t0 > timeoutMs) throw new Error(`the first-run import did not finish within ${Math.round(timeoutMs / 1000)} s (last: ${lastLine || 'no progress line'}); raise AC_DW_IMPORT_TIMEOUT_MS`);
    const snap = await evalOr(page, FIRST_RUN_SNAPSHOT_JS, null) as FirstRunSnapshot | null;
    if (snap) {
      if (snap.progressLine && snap.progressLine !== lastLine && now() - lastLogAt >= 5000) { log(snap.progressLine); lastLine = snap.progressLine; lastLogAt = now(); }
      const sc = stallCheck(stall, snap, now(), opts.stallMs ? { unchangedMs: opts.stallMs } : {});
      stall = sc.state;
      const step = firstRunStep(snap);
      if (step.kind === 'done') { log(`first-run screen closed after ${Math.round((now() - t0) / 1000)} s`); return 'imported'; }
      if (step.kind === 'error') throw new Error(`first-run import failed: ${step.errors.join(' | ')}`);
      if (step.kind === 'wait' && sc.reason) throw new Error(`first-run import stalled: ${sc.reason}`);
      if (step.kind === 'continue') {
        log('storage not persisted: clicking Continue');
        await page.evaluate("(() => { const b = document.querySelector('.first-run-continue'); if (b) b.click(); return !!b; })()").catch(() => undefined);
      }
    }
    await page.waitForTimeout(1000);
  }
}

/** The BiDi connect failures, as the lab's exit codes: no answer -> 3, a held session -> 10, anything else -> 2. */
function connectFailure(e: unknown, attach: string): FirefoxEnterError {
  const msg = (e as Error)?.message ?? String(e);
  if (e instanceof BidiSessionBusyError) return new FirefoxEnterError(`the lab Firefox at ${attach} is held by another BiDi client: ${msg}. \`npx tsx tools/perf-firefox.ts restart\` ends a detached session.`, 10);
  if (e instanceof BidiClosedError) return new FirefoxEnterError(`the lab Firefox does not answer at ${attach}: ${msg}. Start it with \`npx tsx tools/perf-firefox.ts start\`.`, 3);
  return new FirefoxEnterError(`could not open a BiDi session at ${attach}: ${msg}`, 2);
}

/** Thrown after a fake `exit` returns (the real one never does), so the flow still stops. */
class Exited extends Error { constructor(readonly code: number) { super(`exited ${code}`); this.name = 'Exited'; } }

/**
 * Attach to the lab Firefox, log in by URL and wait for world entry. Throws if the world never comes up (the page is closed first, so the session is
 * ended). On success the caller owns `page.close()`.
 */
export async function enterWorldFirefox(opts: EnterFirefoxOptions = {}, deps: EnterFirefoxDeps = {}): Promise<FirefoxWorld> {
  const env = deps.env ?? process.env;
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((s: string) => console.log(`[enter-firefox] ${s}`));
  const error = deps.error ?? ((s: string) => console.error(s));
  const exit = deps.exit ?? ((c: number) => process.exit(c));
  const queue = deps.queue ?? (() => queueContext(env));
  const attach = opts.attach ?? (env.AC_ATTACH_BIDI || DEFAULT_ATTACH_BIDI);
  const url = opts.url ?? gameUrl({ cb: opts.cb, role: opts.role, env });
  const pageUrl = ownFilesPageUrl(url, env); // what the page loads and reloads; the raw `url` stays the claim's and the account's
  // Claim before any socket: a refused tool never takes the lab Firefox's one session (claimAccountOrExit exits 75 with nothing open).
  const claim = await (deps.claim ?? ((l) => claimAccountOrExit(l)))({ url });
  const releaseClaim = (): void => { claim?.release(); };

  let page: FirefoxPage;
  try {
    page = await (deps.connect ?? ((o) => BidiGamePage.connect(o)))({ ...opts.bidi, url: attach });
  } catch (e) { releaseClaim(); throw connectFailure(e, attach); }

  // page.close() ends the session, THEN releases the claim; callers (perf tools in a finally) just call page.close().
  const baseClose = page.close.bind(page);
  let closeP: Promise<void> | null = null;
  const close = (): Promise<void> => closeP ??= (async () => { try { await baseClose(); } finally { releaseClaim(); } })();
  page.close = close;
  opts.onPage?.(close);
  /** Close (session.end first), then exit: the only way this file leaves the process. */
  const bail = async (code: number): Promise<never> => { await close().catch(() => undefined); exit(code); throw new Exited(code); };

  try {
    await page.setViewport((opts.viewport ?? DEFAULT_VIEWPORT).width, (opts.viewport ?? DEFAULT_VIEWPORT).height);
    const stallLines: string[] = [];
    let refusedLine: string | null = null;
    await page.onConsole((m) => {
      const t = m.text;
      if (LOGIN_NOISE_RE.test(t)) { stallLines.push(t); if (stallLines.length > 40) stallLines.shift(); }
      if (refusedLine === null && LOGIN_REFUSED_RE.test(t)) refusedLine = t;
      if (opts.consoleFilter?.test(t)) console.log(`  [page] ${t.slice(0, 200)}`);
    });
    const createCharacter = characterToCreate(opts.role, opts.createCharacter, accountOf(url), env); // the explicit name wins inside
    await page.goto(pageUrl, { waitUntil: 'domcontentloaded' });
    await importGameFilesFirefox(page, { timeoutMs: opts.importTimeoutMs, appearMs: opts.importAppearMs, stallMs: opts.importStallMs }, deps);
    const t0 = now(); // after the import: `ms` is the login, not the minutes-long file copy
    // createCharacterIfNeeded only calls page.evaluate (and swallows its errors), so the BiDi page stands in for the Playwright one.
    const create = createCharacter ? createCharacterIfNeeded(createCharacter) as unknown as (p: FirefoxPage) => Promise<void> : undefined;
    const inner = opts.onPoll;
    const onPoll = async (p: FirefoxPage): Promise<void> => {
      // A login the server refused before the world (a wrong password) never recovers: end the wait now, and inside a queue job say it is the account's setup (78).
      if (refusedLine !== null) {
        const refusal = loginRefusal(refusedLine, accountOf(url) ?? '', queue(), !!env.AC_PASSWORD);
        if (refusal.queue) { error(refusal.text); await bail(ACCOUNT_SETUP_EXIT); }
        throw new Error(refusal.text);
      }
      if (create) await create(p);
      if (inner) await inner(p);
    };
    const timeoutMs = opts.timeoutMs ?? 360_000, pollMs = opts.pollMs ?? 2000, reloadEvery = opts.reloadEveryMs ?? 60_000;
    const start = now();
    let lastReload = start;
    let ok = false;
    while (now() - start < timeoutMs) {
      // A poll interrupted by a navigation is retried next time; any other error (a refused character, a choice that does not exist) ends the wait.
      await onPoll(page).catch((e) => { if (e instanceof Exited || e instanceof BidiClosedError || !NAVIGATION_ERROR_RE.test(String((e as Error)?.message ?? e))) throw e; });
      if (await evalOr(page, IN_WORLD_JS, false)) { ok = true; break; }
      if (reloadEvery > 0 && now() - lastReload > reloadEvery) {
        log('still waiting - reloading (phantom-session retry)');
        await page.goto(pageUrl, { waitUntil: 'domcontentloaded' }).catch(() => undefined);
        lastReload = now();
      }
      await page.waitForTimeout(pollMs);
    }
    if (!ok) ok = !!(await evalOr(page, IN_WORLD_JS, false));
    if (!ok) {
      const snap = await page.evaluate(LOGIN_SNAPSHOT_JS).catch(() => null);
      throw new Error(`never entered world within ${Math.round(timeoutMs / 1000)} s (${redactSecrets(url)})${loginStallDiagnostic(snap, stallLines)}`);
    }
    const ms = now() - t0;
    if (opts.needsStaff) await assertStaffFirefox(page, accountOf(url) ?? '', { queue, error, bail });
    if (opts.settleMs) await page.waitForTimeout(opts.settleMs);
    return { page, url: pageUrl, ms, profileMode: 'attached', browser: { name: 'firefox', version: page.browserVersion }, close };
  } catch (e) {
    await close().catch(() => undefined); // session.end first, on every failure path
    throw e;
  }
}

/** assertStaffAccount for the BiDi page: refuse a plain-player account (exit 78 after the close); say once when the page cannot tell. */
async function assertStaffFirefox(page: FirefoxPage, account: string, io: { queue: () => ReturnType<typeof queueContext>; error: (s: string) => void; bail: (code: number) => Promise<never> }): Promise<void> {
  const staff = await evalOr(page, STAFF_CHECK_JS, null) as boolean | null;
  const q = staff === true ? null : io.queue();
  // Inside a queue job an unreadable flag is a refusal too (the run would otherwise end 0 on an account whose admin commands may all be ignored).
  if (staff === null && !q) { io.error(staffUnknownLine(account)); return; }
  const problem = q ? queueStaffRefusal(account, q, staff === null ? 'staff-unreadable' : 'not-staff') : staffSetupProblem(account, staff);
  if (!problem) return;
  io.error(problem);
  await io.bail(ACCOUNT_SETUP_EXIT);
}

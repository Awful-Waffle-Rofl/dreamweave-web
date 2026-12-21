/**
 * Opening the sessions of a run: the shared page and browser (when there is one), then each session's tab. Used by run-guides and by the parallel probe
 * (tools/playtest/parallel-probe.ts), so both open exactly the same way.
 *
 * One session with no `--dist` is the original open: openPlaytestSession serves Vite (or reads AC_BASE) and launches its own browser. Two or more sessions, or
 * `--dist`, use the shared form: the agent test bundle built once and served by ONE static server (one origin, so the game files are imported into the browser
 * once), ONE browser, one tab per session. The first session boots alone (it is the one that imports the game files); the others boot together afterwards.
 */
import { REPO } from '../lib/game-session.ts';
import { envProfileDir, ProfileBusyError } from '../lib/temp-profile.ts';
import { ensureAgentBundle, PortBusyError, serveBundle } from './bundle.ts';
import type { SessionLogin, Viewport } from './parallel.ts';
import { EXIT } from './runner-core.ts';
import { openBrowserHost, openPlaytestSession, SessionResources, type BrowserHost, type PlaytestSession } from './session.ts';

export interface SessionSpecLite { k: number; profile: string; login: SessionLogin | null }

export interface OpenAllOptions {
  specs: readonly SessionSpecLite[];
  /** The character of a single run (no logins); with logins each session's own. null = the one the tab enters. */
  character: string | null;
  attach: string | undefined;
  /** Vite's first port (one session), or the static server's first port (shared). */
  port: number;
  viewport: Viewport | undefined;
  /** Serve this built bundle (shared form with any number of sessions). */
  dist: string | null;
  rebuild: boolean;
  /** URL params of every session's page (playtestUrlParams); unset = the playtest defaults. */
  urlParams?: Array<[string, string]>;
  /** A busy `port` is an error instead of moving to the next free one (a new origin re-imports the game files). Default: true when this run launches the browser in the shared default profile (no attach, no AC_BROWSER_PROFILE_DIR). */
  strictPort?: boolean;
  chatSource: 'daemon' | 'page';
  command: string;
  signal?: { expired: boolean };
  buildHint?: string;
  /** What every session uses: the static server and the launched browser. */
  shared: SessionResources;
  /** One per session: its tab and daemon. */
  sessionRes: readonly SessionResources[];
  log?: (line: string) => void;
  mask?: (text: string) => string;
}

/** The pieces openAllSessions calls out to; a test hands in fakes. */
export interface OpenAllDeps {
  ensureBundle: typeof ensureAgentBundle;
  serve: typeof serveBundle;
  openHost: typeof openBrowserHost;
  openSession: typeof openPlaytestSession;
}
const REAL_DEPS: OpenAllDeps = { ensureBundle: ensureAgentBundle, serve: serveBundle, openHost: openBrowserHost, openSession: openPlaytestSession };

export interface OpenedSession { spec: SessionSpecLite; session: PlaytestSession; bootMs: number }

export type OpenAllResult = { ok: true; sessions: OpenedSession[]; base: string | undefined } | { ok: false; exit: number };

/** The one line a busy browser profile folder (another run's browser holds it) ends the run with. */
export const busyLine = (e: ProfileBusyError): string => `cannot launch the browser: ${e.message}`;

export const sessionTag = (k: number, n: number): string => (n > 1 ? `[s${k}]` : '');

export async function openAllSessions(o: OpenAllOptions, deps: OpenAllDeps = REAL_DEPS): Promise<OpenAllResult> {
  const log = o.log ?? ((l: string) => console.log(l));
  const mask = o.mask ?? ((t: string) => t);
  const n = o.specs.length;
  const shared = n > 1 || o.dist !== null;
  let host: BrowserHost | undefined;
  let base: string | undefined;
  if (shared) {
    if (process.env.AC_BASE) {
      base = process.env.AC_BASE;
      log(`[run] using the page at AC_BASE=${base} (it must be the agent TEST build; the identity check decides)`);
    } else {
      let dir: string;
      try { dir = (await deps.ensureBundle({ repo: REPO, dist: o.dist, rebuild: o.rebuild, log })).dir; } catch (e) {
        console.error(`cannot prepare the agent test bundle: ${(e as Error).message}`);
        return { ok: false, exit: EXIT.SETUP };
      }
      const strict = o.strictPort ?? (!o.attach && envProfileDir() === undefined);
      let server: Awaited<ReturnType<typeof serveBundle>>;
      try { server = await deps.serve(dir, o.port, undefined, strict); } catch (e) {
        if (e instanceof PortBusyError) { console.error(e.message); return { ok: false, exit: EXIT.SETUP }; }
        throw e;
      }
      o.shared.server = server;
      base = `http://127.0.0.1:${server.port}/`;
      log(`[run] serving the agent test build on ${base} (one origin for ${n} session${n === 1 ? '' : 's'})`);
    }
    try { host = await deps.openHost({ attach: o.attach, viewport: o.viewport, resources: o.shared }); } catch (e) {
      if (e instanceof ProfileBusyError) { console.error(busyLine(e)); return { ok: false, exit: EXIT.SETUP }; }
      throw e;
    }
  }
  // Once any session fails (or the run deadline fires) no session still opening may start anything new: each checks this at its phase boundaries, the last one
  // right before it spawns its daemon. Without it a sibling still booting could start a daemon after the failure was reported and the caller had begun closing.
  let aborted = false;
  const signal = { get expired(): boolean { return aborted || !!o.signal?.expired; }, get reason(): string { return aborted ? 'another session failed to open' : 'run deadline reached'; } };
  const open = async (sp: SessionSpecLite): Promise<{ ok: true; opened: OpenedSession } | { ok: false; exit: number }> => {
    const t0 = Date.now();
    const r = await deps.openSession({
      port: o.port, attach: o.attach, profile: sp.profile, character: sp.login ? sp.login.character : o.character, chatSource: o.chatSource, command: o.command,
      resources: o.sessionRes[sp.k - 1], signal, buildHint: o.buildHint, ...(o.viewport ? { viewport: o.viewport } : {}), ...(o.urlParams ? { urlParams: o.urlParams } : {}), ...(host ? { host, base } : {}),
      ...(sp.login ? { login: { account: sp.login.account, password: sp.login.password }, tag: sessionTag(sp.k, n) } : {}),
    });
    return r.ok ? { ok: true, opened: { spec: sp, session: r.session, bootMs: Date.now() - t0 } } : r;
  };
  type Opened = { ok: true; opened: OpenedSession } | { ok: false; exit: number };
  // A session that throws counts as a failed open; any failure raises the abort flag.
  const guarded = (sp: SessionSpecLite): Promise<Opened> => open(sp).catch((e: unknown): Opened => {
    if (e instanceof ProfileBusyError) { console.error(busyLine(e)); return { ok: false, exit: EXIT.SETUP }; }
    console.error(mask(`${sessionTag(sp.k, n)} open failed: ${(e as Error).stack ?? e}`)); return { ok: false, exit: EXIT.SETUP }; })
    .then((r) => { if (!r.ok) aborted = true; return r; });
  const first = await guarded(o.specs[0]);
  if (!first.ok) return first;
  const sessions: OpenedSession[] = [first.opened];
  if (n > 1) {
    // Wait for EVERY sibling to settle before returning, failed or not: the caller's cleanup then sees every tab and daemon that exists, and nothing starts after it.
    const rest = await Promise.all(o.specs.slice(1).map(guarded));
    for (const r of rest) { if (!r.ok) return r; sessions.push(r.opened); }
  }
  return { ok: true, sessions, base };
}

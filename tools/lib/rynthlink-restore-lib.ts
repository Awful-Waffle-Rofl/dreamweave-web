/**
 * What keeps the server's switch from staying off when a run of step W (tools/rynthlink-real.ts) ends badly: a marker
 * file that outlives the run, the ways back in the order they are tried, and the handlers for a run that dies. The
 * switch is a server value that survives restarts and is off for everybody while it is off.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { serverTargetOf } from './account-lock.js';
import { SWITCH_KEY } from './rynthlink-switch-lib.js';

/** Outside any checkout: a queued run's tree is thrown away, and the next run has to find the file. */
export const markerPath = (env: Record<string, string | undefined> = process.env): string =>
  env.RL_SWITCH_MARKER || join(homedir(), '.cache', 'dreamweave-web', 'rynth-switch-off.json');

/** The game server a run talks to: the address the page connects to, and the world's name where the server told it. */
export type Server = { host: string; port: string; world: string | null };

export function serverId(gameUrl: string, world: string | null): Server {
  let port = '';
  try {
    const u = new URL(gameUrl);
    port = new URL(u.searchParams.get('bridge') ?? gameUrl).port;
  } catch { /* an URL nobody can read names no port */ }
  return { host: serverTargetOf(gameUrl), port, world };
}

export type Marker = { original: boolean; at: string; server: Server | null; pid: number; run: string };

/** This run's own name in the markers it writes. */
export const RUN_ID = randomUUID();

/** Null where there is none. A file that cannot be read names no server and no time, so nothing restores from it by itself. */
export function readMarker(path: string): Marker | null {
  if (!existsSync(path)) return null;
  try {
    const m = JSON.parse(readFileSync(path, 'utf8')) as Partial<Marker>;
    return {
      original: m.original !== false, at: String(m.at ?? ''), pid: Number(m.pid) || 0, run: String(m.run ?? ''),
      server: m.server?.host ? { host: String(m.server.host), port: String(m.server.port ?? ''), world: m.server.world ?? null } : null,
    };
  } catch { return { original: true, at: '', server: null, pid: 0, run: '' }; }
}

export function writeMarker(path: string, original: boolean, server: Server): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.tmp`, JSON.stringify({ key: SWITCH_KEY, original, at: new Date().toISOString(), server, pid: process.pid, run: RUN_ID }));
  renameSync(`${path}.tmp`, path);
}

export const clearMarker = (path: string): void => rmSync(path, { force: true });

export const restoreCommand = (original: boolean, path: string): string =>
  `typed by an Admin in the game, on a server that has the setting: @modifybool ${SWITCH_KEY} ${original}   `
  + `(at the server console: modifybool ${SWITCH_KEY} ${original}), then delete the marker file ${path}`;

/** Every change away from `original` goes through here: the marker is on disk, and the way back printed, before it is sent. */
export async function flipAway(path: string, original: boolean, server: Server, say: (line: string) => void, flip: () => Promise<void>): Promise<void> {
  if (!readMarker(path)) {
    writeMarker(path, original, server);
    say(`about to change ${SWITCH_KEY}. If this run dies before putting it back: ${restoreCommand(original, path)}`);
  }
  await flip();
}

/** How old a marker may be and still be acted on by itself: after that, somebody may have changed the switch on purpose. */
export const MARKER_FRESH_MS = 2 * 3_600_000;

/** Why a marker is not to be acted on by itself from here, or null. A world name is compared only where both are known. */
export function markerRefusal(m: Marker, here: Server, now: number): string | null {
  if (!m.server) return 'it does not say which server it is about';
  if (m.server.host !== here.host || m.server.port !== here.port) return `it is about ${m.server.host}:${m.server.port}, and this run is on ${here.host}:${here.port}`;
  if (m.server.world && here.world && m.server.world !== here.world) return `it is about the world ${m.server.world}, and this one is ${here.world}`;
  const age = now - Date.parse(m.at);
  if (!(age >= -60_000 && age < MARKER_FRESH_MS)) return `it was written at ${m.at || 'an unknown time'}, which is not within the last 2 hours`;
  return null;
}

const processAlive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
};

/** A marker whose run is alive is that run's to put right. */
const stillRunning = (m: Marker, path: string, alive: (pid: number) => boolean): string | null =>
  (m.pid && m.pid !== process.pid && alive(m.pid) ? `the run that changed ${SWITCH_KEY} is still running (process ${m.pid}, run ${m.run}); if it is not, delete ${path}` : null);

/** Before anything logs in: a marker is said, and one whose run is still running keeps this run from starting (the reason, else null). */
export function startCheck(path: string, say: (line: string) => void, alive: (pid: number) => boolean = processAlive): string | null {
  const m = readMarker(path);
  if (!m) return null;
  say(`!!!!!!!!!! A MARKER EXISTS (${path}): a run at ${m.at || 'an unknown time'} changed ${SWITCH_KEY} and has not put it back. `
    + `By hand: ${restoreCommand(m.original, path)} !!!!!!!!!!`);
  return stillRunning(m, path, alive);
}

/** One way back: sends the value and returns what the server then says, or null. `ms` is the most it may take. */
export type Route = { name: string; ms: number; run: () => Promise<boolean | null> };
export type Tried = { route: string; readBack: boolean | null; error?: string };

async function within<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`no answer in ${ms} ms`)), ms); })]);
  } finally { clearTimeout(timer); }
}

/** The routes in order until one reads `original` back. The command for doing it by hand is printed before the first. */
export async function restoreByRoutes(
  original: boolean, routes: readonly Route[], o: { say: (line: string) => void; path: string; deadline?: () => number; now?: () => number },
): Promise<{ via: string | null; tried: Tried[] }> {
  const now = o.now ?? Date.now;
  const tried: Tried[] = [];
  o.say(`restoring ${SWITCH_KEY}. If this fails: ${restoreCommand(original, o.path)}`);
  for (const route of routes) {
    // Asked per route: a signal that arrives during a restore shortens what is left.
    const ms = Math.min(route.ms, (o.deadline?.() ?? Infinity) - now());
    if (ms <= 0) { tried.push({ route: route.name, readBack: null, error: 'no time left' }); continue; }
    try {
      const readBack = await within(route.run(), ms);
      tried.push({ route: route.name, readBack });
      if (readBack === original) return { via: route.name, tried };
    } catch (e) { tried.push({ route: route.name, readBack: null, error: String((e as Error)?.message ?? e).split('\n')[0].slice(0, 200) }); }
  }
  return { via: null, tried };
}

/**
 * Changes the switch only on a server that has it. One that does not keeps what it is asked about before refusing the
 * change, as false, and stores it: the switch would then be off once that server learns it (read in ACE's
 * PropertyManager, InGameModifyBool and DoWork).
 */
export async function setWhereKnown(
  io: { known: () => Promise<boolean | null>; send: () => Promise<void>; read: () => Promise<boolean | null> },
): Promise<boolean | null> {
  const known = await io.known();
  if (known !== true) throw new Error(known === false ? `this server does not have ${SWITCH_KEY}: nothing was sent` : 'no answer to @fetchbool: nothing was sent');
  await io.send();
  return io.read();
}

/** What each route does, apart from the pages, so that the order and the reload can be tested. */
export type RouteOps = {
  page: (value: boolean) => Promise<boolean | null>;
  /** Absent where there is no second Admin session. */
  second?: (value: boolean) => Promise<boolean | null>;
  reload: () => Promise<void>;
};

/** The tested page first, then the second Admin session, then the tested page reloaded and logged in again. */
export function switchRoutes(original: boolean, ops: RouteOps): Route[] {
  const { second } = ops;
  return [
    { name: 'the tested page', ms: 8000, run: () => ops.page(original) },
    ...(second ? [{ name: 'the second Admin session', ms: 8000, run: () => second(original) }] : []),
    { name: 'the tested page, reloaded', ms: 90_000, run: async () => { await ops.reload(); return ops.page(original); } },
  ];
}

export const LEFT_OFF_BANNER = (original: boolean, path: string): string =>
  `!!!!!!!!!! THE SERVER SWITCH ${SWITCH_KEY} MAY STILL BE OFF FOR EVERYBODY. RESTORE IT BY HAND, ${restoreCommand(original, path)} !!!!!!!!!!`;

/**
 * At the start of a run: a marker means an earlier one did not put the switch back. It is acted on only where it is
 * fresh and about this server, within `ms` in all, and stays until the switch reads back.
 */
export async function recoverMarker(path: string, o: {
  here: () => Promise<Server>; routesFor: (original: boolean) => readonly Route[]; say: (line: string) => void;
  ms?: number; deadline?: () => number; now?: () => number; alive?: (pid: number) => boolean;
}): Promise<Found> {
  const marker = readMarker(path);
  if (!marker) return 'none';
  const now = o.now ?? Date.now;
  const why = stillRunning(marker, path, o.alive ?? processAlive) ?? markerRefusal(marker, await o.here(), now());
  if (why) {
    o.say(`!!!!!!!!!! THE MARKER ${path} IS NOT ACTED ON: ${why}. NOTHING IS CHANGED. It reads ${JSON.stringify(marker)}. `
      + `Look at the switch, and where it should be on: ${restoreCommand(marker.original, path)} !!!!!!!!!!`);
    return 'refused';
  }
  o.say(`!!!!!!!!!! AN EARLIER RUN (${marker.at}) LEFT ${SWITCH_KEY} CHANGED. RESTORING IT BEFORE ANYTHING ELSE !!!!!!!!!!`);
  const startBy = now() + (o.ms ?? 150_000);
  const { via, tried } = await restoreByRoutes(marker.original, o.routesFor(marker.original),
    { say: o.say, now, path, deadline: () => Math.min(startBy, o.deadline?.() ?? Infinity) });
  if (via === null) { o.say(`${JSON.stringify(tried)}\n${LEFT_OFF_BANNER(marker.original, path)}`); return 'left-off'; }
  clearMarker(path);
  o.say(`!!!!!!!!!! ${SWITCH_KEY} restored to ${marker.original} and read back (${via}) !!!!!!!!!!`);
  return 'restored';
}

/** Runs one at a time, so that a restore never types into a flip that is still being typed. */
export function serialized(): { run: <T>(fn: () => Promise<T>) => Promise<T>; idle: (ms: number) => Promise<void> } {
  let tail: Promise<unknown> = Promise.resolve();
  return {
    run: <T>(fn: () => Promise<T>): Promise<T> => {
      const next = tail.then(fn);
      tail = next.catch(() => {});
      return next;
    },
    idle: (ms) => within(tail.then(() => {}), ms).catch(() => {}),
  };
}

export type CrashHost = {
  on: (event: string, listener: (reason: unknown) => void) => unknown;
  removeAllListeners: (event: string) => unknown;
  exit: (code: number) => unknown;
};

/**
 * An uncaught exception or unhandled rejection ends the run through `finish`, as a signal does, then exits 2. Whatever
 * listened before is taken off: the session library's own handler closes the pages at once, and the restore needs them.
 * Every new browser session adds that handler again, so call this again after one; `finish` closes the pages itself.
 */
export function takeCrashes(host: CrashHost, finish: (reason: unknown) => Promise<unknown>): void {
  let taken = false;
  for (const event of ['uncaughtException', 'unhandledRejection']) {
    host.removeAllListeners(event);
    host.on(event, (reason) => {
      if (taken) return;
      taken = true;
      void finish(reason).catch(() => {}).then(() => host.exit(2));
    });
  }
}

export type Found = 'none' | 'restored' | 'left-off' | 'refused';

/**
 * At a start: restore first with the tested page alone, then open the second session, then try again with both where the
 * first try left the switch off. The order matters: a refused login of the second account ends the process.
 */
export async function recoverThenOpen(o: { recover: () => Promise<Found>; open: () => Promise<void>; wantOpen: boolean }): Promise<Found> {
  const first = await o.recover();
  if (first === 'refused') return first;
  if (o.wantOpen || first === 'left-off') await o.open();
  if (first !== 'left-off') return first;
  return o.recover();
}

/** The second account's password: named for it, else the one the queue granted with it, else undefined (the account name). */
export function secondPassword(env: Record<string, string | undefined>, account: string): string | undefined {
  if (env.RL_SECOND_PASSWORD) return env.RL_SECOND_PASSWORD;
  return env.AC_ACCOUNT_2?.toLowerCase() === account.toLowerCase() ? env.AC_PASSWORD_2 : undefined;
}

/**
 * What keeps the server's switch from staying off when a run of step W (tools/rynthlink-real.ts) ends badly: a marker
 * file that outlives the run, the ways back in the order they are tried, and the handlers for a run that dies. The
 * switch is a server value that survives restarts and is off for everybody while it is off.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { SWITCH_KEY } from './rynthlink-switch-lib.js';

/** Outside any checkout: a queued run's tree is thrown away, and the next run has to find the file. */
export const markerPath = (env: Record<string, string | undefined> = process.env): string =>
  env.RL_SWITCH_MARKER || join(homedir(), '.cache', 'dreamweave-web', 'rynth-switch-off.json');

export type Marker = { original: boolean; at: string };

/** Null where there is none. A file that cannot be read means a flip was about to happen: the switch belongs on. */
export function readMarker(path: string): Marker | null {
  if (!existsSync(path)) return null;
  try {
    const m = JSON.parse(readFileSync(path, 'utf8')) as Partial<Marker>;
    return { original: m.original !== false, at: String(m.at ?? '') };
  } catch { return { original: true, at: '' }; }
}

export function writeMarker(path: string, original: boolean): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.tmp`, JSON.stringify({ key: SWITCH_KEY, original, at: new Date().toISOString() }));
  renameSync(`${path}.tmp`, path);
}

export const clearMarker = (path: string): void => rmSync(path, { force: true });

export const restoreCommand = (original: boolean): string =>
  `typed by an Admin in the game: @modifybool ${SWITCH_KEY} ${original}   (at the server console: modifybool ${SWITCH_KEY} ${original})`;

/** Every change away from `original` goes through here: the marker is on disk, and the way back printed, before it is sent. */
export async function flipAway(path: string, original: boolean, say: (line: string) => void, flip: () => Promise<void>): Promise<void> {
  if (!readMarker(path)) {
    writeMarker(path, original);
    say(`about to change ${SWITCH_KEY}. If this run dies before putting it back: ${restoreCommand(original)}`);
  }
  await flip();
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
  original: boolean, routes: readonly Route[], o: { say: (line: string) => void; deadline?: () => number; now?: () => number },
): Promise<{ via: string | null; tried: Tried[] }> {
  const now = o.now ?? Date.now;
  const tried: Tried[] = [];
  o.say(`restoring ${SWITCH_KEY}. If this fails: ${restoreCommand(original)}`);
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

export const LEFT_OFF_BANNER = (original: boolean): string =>
  `!!!!!!!!!! THE SERVER SWITCH ${SWITCH_KEY} MAY STILL BE OFF FOR EVERYBODY. RESTORE IT BY HAND, ${restoreCommand(original)} !!!!!!!!!!`;

/** At the start of a run: a marker means an earlier one did not put the switch back. The marker stays until it reads back. */
export async function recoverMarker(
  path: string, routesFor: (original: boolean) => readonly Route[], say: (line: string) => void,
): Promise<'none' | 'restored' | 'left-off'> {
  const marker = readMarker(path);
  if (!marker) return 'none';
  say(`!!!!!!!!!! AN EARLIER RUN (${marker.at || 'time unknown'}) LEFT ${SWITCH_KEY} CHANGED. RESTORING IT BEFORE ANYTHING ELSE !!!!!!!!!!`);
  const { via, tried } = await restoreByRoutes(marker.original, routesFor(marker.original), { say });
  if (via === null) { say(`${JSON.stringify(tried)}\n${LEFT_OFF_BANNER(marker.original)}`); return 'left-off'; }
  clearMarker(path);
  say(`!!!!!!!!!! ${SWITCH_KEY} restored to ${marker.original} and read back (${via}) !!!!!!!!!!`);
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
  exit: (code: number) => unknown;
};

/** An uncaught exception or unhandled rejection ends the run through `finish`, as a signal does, then exits 2. */
export function takeCrashes(host: CrashHost, finish: (reason: unknown) => Promise<unknown>): void {
  let taken = false;
  for (const event of ['uncaughtException', 'unhandledRejection']) {
    host.on(event, (reason) => {
      if (taken) return;
      taken = true;
      void finish(reason).catch(() => {}).then(() => host.exit(2));
    });
  }
}

export type Found = 'none' | 'restored' | 'left-off';

/**
 * At a start: restore first with the tested page alone, then open the second session, then try again with both where the
 * first try left the switch off. The order matters: a refused login of the second account ends the process.
 */
export async function recoverThenOpen(o: { recover: () => Promise<Found>; open: () => Promise<void>; wantOpen: boolean }): Promise<Found> {
  const first = await o.recover();
  if (o.wantOpen || first === 'left-off') await o.open();
  if (first !== 'left-off') return first;
  return o.recover();
}

/** The second account's password: named for it, else the one the queue granted with it, else undefined (the account name). */
export function secondPassword(env: Record<string, string | undefined>, account: string): string | undefined {
  if (env.RL_SECOND_PASSWORD) return env.RL_SECOND_PASSWORD;
  return env.AC_ACCOUNT_2?.toLowerCase() === account.toLowerCase() ? env.AC_PASSWORD_2 : undefined;
}

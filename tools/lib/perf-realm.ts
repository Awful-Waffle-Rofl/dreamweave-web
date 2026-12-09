/**
 * perf-realm - the perf lab's realm switch and its verification (a scenario's `realm`, `prep`; tools/lib/perf-scenario.ts gotoScenarioTask).
 *
 * ACE: `@telerealm <id>` (Developer; InstanceCommands.cs) teleports the character to its current coordinates in the realm's default instance, and `@teleloc`
 * keeps the instance it finds the character in, so the realm is switched FIRST and the scenario's teleport then moves inside it. `@realm` (any player;
 * RealmCommands.cs) answers one system chat line, `RealmLine.Format`: `[REALM] id=<realm> inst=<short instance> eph=<0|1> name=<name>`.
 *
 * The reply is read from the chat the client shows: the page's `gameUI.addSystemMessage` (the sink every server system line goes through) is wrapped once by
 * a tap that keeps the last lines it saw. The tap is idempotent, calls straight through to the real method, and `uninstallChatTapJs` puts the method back
 * exactly as it was (the saved function, or no own property when there was none) and only while the tap's own wrapper is still the one installed.
 *
 * A realm that does not read back is an error, never a guess: a run that ends up in the wrong realm measures a different world, and one that LEAKS realm 1
 * skews every later run, so the verification is part of the pin report (the `realm` check) and the night runner's EXIT trap sends `@telerealm 0`.
 */

/** The part of a page this module needs (perf-scenario's PerfPage satisfies it). */
export interface RealmPage {
  evaluate(js: string): Promise<unknown>;
  waitForTimeout(ms: number): Promise<void>;
}

/** What `@realm` answered. */
export interface RealmReading { id: number; inst: number; eph: boolean; name: string; line: string }

/** The realm could not be switched to or confirmed. goto turns it into an unarrived result with `realmError`; direct callers may catch it. */
export class RealmError extends Error {
  constructor(message: string) { super(message); this.name = 'RealmError'; }
}

export const REALM_REPLY_TIMEOUT_MS = 6000;
export const REALM_SWITCH_TIMEOUT_MS = 60_000;
export const REALM_POLL_MS = 500;
/** Gap after each prep command, ms: the server answers asynchronously and the next command must not overtake it. */
export const PREP_GAP_MS = 1000;
/** How many lines the tap keeps. */
export const CHAT_TAP_KEEP = 400;

const REALM_LINE_RE = /\[REALM\] id=(\d+) inst=(\d+) eph=([01]) name=(.*)$/;

/** Parse one `@realm` reply line; null for any other text. */
export function parseRealmLine(text: string): RealmReading | null {
  const m = REALM_LINE_RE.exec(text);
  return m ? { id: Number(m[1]), inst: Number(m[2]), eph: m[3] === '1', name: m[4].trim(), line: text } : null;
}

/** Page expression: install the chat tap (idempotent); answers the absolute number of lines seen so far. Throws when the page has no gameUI. */
export function installChatTapJs(): string {
  return `(() => {
    const ui = window.__ac && window.__ac.gameUI;
    if (!ui || typeof ui.addSystemMessage !== 'function') throw new Error('chat tap: window.__ac.gameUI.addSystemMessage is missing');
    if (window.__perfChatTap) return window.__perfChatTap.dropped + window.__perfChatTap.lines.length;
    const tap = { lines: [], dropped: 0, own: Object.prototype.hasOwnProperty.call(ui, 'addSystemMessage'), orig: ui.addSystemMessage, wrap: null };
    tap.wrap = function (text) {
      try { tap.lines.push(String(text)); if (tap.lines.length > ${CHAT_TAP_KEEP}) { tap.lines.splice(0, ${CHAT_TAP_KEEP / 2}); tap.dropped += ${CHAT_TAP_KEEP / 2}; } } catch (_) {}
      return tap.orig.apply(this, arguments);
    };
    ui.addSystemMessage = tap.wrap;
    window.__perfChatTap = tap;
    return 0;
  })()`;
}

/** Page expression: every line the tap saw at or after absolute index `from`, and the absolute count now. */
export function chatTapSinceJs(from: number): string {
  return `(() => { const t = window.__perfChatTap; if (!t) return null; const base = t.dropped; return { lines: t.lines.slice(Math.max(0, ${from} - base)), total: base + t.lines.length }; })()`;
}

/** Page expression: put addSystemMessage back (only while our wrapper is still installed) and drop the tap. */
export function uninstallChatTapJs(): string {
  return `(() => {
    const t = window.__perfChatTap; if (!t) return false;
    const ui = window.__ac && window.__ac.gameUI;
    if (ui && ui.addSystemMessage === t.wrap) { if (t.own) ui.addSystemMessage = t.orig; else delete ui.addSystemMessage; }
    delete window.__perfChatTap; return true;
  })()`;
}

const sendJs = (cmd: string): string => `window.acDebug.sendChat(${JSON.stringify(cmd)})`;

/**
 * Ask the server which realm the character is in: send `@realm` and wait for its `[REALM]` reply line. Null when no reply came within the timeout (the
 * caller decides; never read as realm 0). The tap stays installed (the caller uninstalls it when done with the session's realm work).
 */
export async function readRealmTask(page: RealmPage, opts: { timeoutMs?: number; pollMs?: number } = {}): Promise<RealmReading | null> {
  const from = (await page.evaluate(installChatTapJs())) as number;
  await page.evaluate(sendJs('@realm'));
  const polls = Math.max(1, Math.ceil((opts.timeoutMs ?? REALM_REPLY_TIMEOUT_MS) / (opts.pollMs ?? REALM_POLL_MS)));
  for (let i = 0; i < polls; i++) {
    await page.waitForTimeout(opts.pollMs ?? REALM_POLL_MS);
    const seen = (await page.evaluate(chatTapSinceJs(from))) as { lines: string[] } | null;
    for (const line of seen?.lines ?? []) { const r = parseRealmLine(line); if (r) return r; }
  }
  return null;
}

/**
 * Put the character in realm `want` and confirm it from the server's own answer. Already there (the `@realm` reply says so): nothing is sent. Otherwise
 * `@telerealm <want>`, then `@realm` is asked again every few seconds until it answers `want` or REALM_SWITCH_TIMEOUT_MS runs out (the switch is a teleport:
 * an early reply can still be the old realm). Throws RealmError when it never confirms.
 */
export async function enterRealmTask(page: RealmPage, want: number, opts: { switchTimeoutMs?: number; log?: (s: string) => void; now?: () => number } = {}): Promise<RealmReading> {
  const log = opts.log ?? (() => undefined);
  const now = opts.now ?? Date.now;
  const first = await readRealmTask(page);
  if (first && first.id === want) { log(`[realm] already in realm ${want} (${first.line})`); return first; }
  log(`[realm] ${first ? `in realm ${first.id}` : 'no @realm reply'}, switching to realm ${want}`);
  await page.evaluate(sendJs(`@telerealm ${want}`));
  const deadline = now() + (opts.switchTimeoutMs ?? REALM_SWITCH_TIMEOUT_MS);
  let last: RealmReading | null = first;
  for (;;) {
    await page.waitForTimeout(2000);
    last = await readRealmTask(page);
    if (last && last.id === want) { log(`[realm] confirmed: ${last.line}`); return last; }
    if (now() >= deadline) throw new RealmError(`realm ${want} never confirmed after @telerealm ${want}: the server's last @realm answer was ${last ? JSON.stringify(last.line) : 'none (no [REALM] reply; is this ACE build realm-aware, and is the account Developer?)'}`);
  }
}

/** Send the prep commands in order, a gap after each. */
export async function runPrepTask(page: RealmPage, prep: readonly string[], log: (s: string) => void = () => undefined): Promise<void> {
  for (const cmd of prep) {
    log(`[prep] ${cmd}`);
    await page.evaluate(sendJs(cmd));
    await page.waitForTimeout(PREP_GAP_MS);
  }
}

/**
 * Put the character back as a perf run found it: `@attackable on` (a prep command persists as a character property, so a run that sent `@attackable off`
 * leaves the account unattackable until something turns it on again), then the retail realm 0, VERIFIED from the `@realm` reply (a realm that never reads
 * back throws RealmError). `@telerealm 0` teleports to the CURRENT coordinates in realm 0's default instance, and a crowd location (a dungeon cell, a plateau)
 * may not exist there, so `homeTeleport` (a full `@teleloc` command for a retail location) is sent afterwards, best effort and not verified. The chat tap is
 * removed on every path.
 */
export async function restoreRealmTask(page: RealmPage, opts: { log?: (s: string) => void; homeTeleport?: string; switchTimeoutMs?: number; now?: () => number; /** Sent AFTER the realm is confirmed, before `@attackable on` (which then also moves after the realm switch). */ afterRealm?: readonly string[]; /** Never send `@attackable on`. */ skipAttackable?: boolean; /** Sent BEFORE `@attackable on`: what a combat scenario's prep changed beyond attackability (`@ungod`, combat-gate COMBAT_RESTORE). */ before?: readonly string[] } = {}): Promise<RealmReading> {
  const log = opts.log ?? (() => undefined);
  try {
    // `afterRealm` (a character that may stand amid an awake pack, a density combat scenario): leave the realm FIRST, still god and unattackable, then `afterRealm` (`@ungod`), then `@attackable on`.
    // `before` is the old order for a crowd that was already removed. `skipAttackable`: a scenario whose own prep says `@attackable off` after `@god` follows (nothing may make the character attackable before that god).
    if (opts.before?.length) await runPrepTask(page, opts.before, log);
    if (!opts.afterRealm?.length && !opts.skipAttackable) await runPrepTask(page, ['@attackable on'], log);
    const r = await enterRealmTask(page, 0, { log, switchTimeoutMs: opts.switchTimeoutMs, now: opts.now });
    if (opts.afterRealm?.length) await runPrepTask(page, opts.afterRealm, log);
    if (opts.afterRealm?.length && !opts.skipAttackable) await runPrepTask(page, ['@attackable on'], log);
    if (opts.homeTeleport) { log(`[restore] ${opts.homeTeleport}`); await page.evaluate(sendJs(opts.homeTeleport)); await page.waitForTimeout(PREP_GAP_MS); }
    return r;
  } finally {
    await page.evaluate(uninstallChatTapJs());
  }
}

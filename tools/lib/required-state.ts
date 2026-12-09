/**
 * required-state - a fast check that a live run's character is in the state the run depends on, before anything is measured.
 *
 * Why: the perf test account is shared, and another tool can change the character between two runs. Seven runs once measured a level 1
 * character that was meant to be in god mode, because an `@ungod` had been sent minutes earlier. The check reads the page ONCE (one
 * page.evaluate, no appraisal round trips) and compares it with the requirements the run names.
 *
 * Requirements (`--require <req>`, repeatable):
 *   god               level 999 AND max health >= GOD_MIN_MAX_HEALTH. God mode showed level 999 and max health 98999; without it level 1 and 30 health.
 *   wielded:<name>    an item named <name> (case-insensitive, whole name) is in a main-hand slot (melee, missile, held or two-handed).
 *   level>=N          the character's level is at least N.
 *
 * The page fields are the debug bag's `window.__ac.playerState` (main.ts, the `__ac` object; present on `?diag=1` pages, which every tool
 * page is): `.level`, `.health.max` (PlayerState getters) and `.equipment.getAll()` (items carry `name` and `slot`, an EquipMask).
 *
 * `ensureRequiredState` repairs only `god` (it sends `@god` once and waits for the page to show it); `wielded` and `level` are check-only.
 * It never sends `@ungod`: other tools' god / ungod behaviour is theirs.
 */

/** God mode's lower bound for max health (observed 98999 in god mode, 30 without). */
export const GOD_MIN_MAX_HEALTH = 90000;
export const GOD_LEVEL = 999;
/** EquipMask bits that count as the main hand: MeleeWeapon 0x00100000, MissileWeapon 0x00400000, Held 0x01000000, TwoHanded 0x02000000 (packages/shared/src/game-types.ts). */
export const MAIN_HAND_MASK = 0x00100000 | 0x00400000 | 0x01000000 | 0x02000000;
/** How long `ensure` waits for the page to show god mode after sending `@god`. */
export const GOD_WAIT_MS = 10_000;
/** hitch-probe's exit when a `--require` state is still not satisfied after login (0, 2-7 are its own; 64, 73, 75, 78 are game-session's). */
export const REQUIRED_STATE_EXIT = 8;

export type Requirement =
  | { kind: 'god'; text: string }
  | { kind: 'wielded'; name: string; text: string }
  | { kind: 'level'; min: number; text: string };

export interface RequirementParse { ok: Requirement[]; errors: string[] }

export const REQUIREMENT_USAGE = '--require god | --require wielded:<item name> | --require level>=<N> (repeatable)';

/** Parse the `--require` values; every unparseable one is named in `errors` (the caller exits 2). */
export function parseRequirements(values: readonly string[]): RequirementParse {
  const ok: Requirement[] = [];
  const errors: string[] = [];
  for (const raw of values) {
    const text = raw.trim();
    let m: RegExpExecArray | null;
    if (text === 'god') ok.push({ kind: 'god', text });
    else if ((m = /^wielded:(.+)$/.exec(text)) && m[1].trim()) ok.push({ kind: 'wielded', name: m[1].trim(), text });
    else if ((m = /^level>=(\d+)$/.exec(text))) ok.push({ kind: 'level', min: Number(m[1]), text });
    else errors.push(`unparseable requirement ${JSON.stringify(raw)}. Usage: ${REQUIREMENT_USAGE}`);
  }
  return { ok, errors };
}

export interface WornItem { name: string; slot: number }
export interface CharacterState { level: number | null; maxHealth: number | null; worn: WornItem[] }

/** The page-side read: one evaluate, null when the page has no player state yet. A source string (tsx injects helpers into closures the page lacks). */
export const READ_STATE_JS = `(() => { const a = window.__ac; const ps = a && a.playerState; if (!ps) return null;
  let level = null, maxHealth = null, worn = [];
  try { level = ps.level; } catch (e) {}
  try { maxHealth = ps.health.max; } catch (e) {}
  try { worn = ps.equipment.getAll().map((i) => ({ name: String(i.name), slot: i.slot >>> 0 })); } catch (e) {}
  return { level, maxHealth, worn }; })()`;

export interface StatePage {
  evaluate(js: string): Promise<unknown>;
  waitForTimeout(ms: number): Promise<void>;
}

export interface StateCheck { name: string; want: string; got: string; ok: boolean }
export interface StateResult { ok: boolean; checks: StateCheck[] }

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** Pure: judge a read state against the requirements. A null state fails every check with got 'no player state'. */
export function evaluateRequirements(state: CharacterState | null, reqs: readonly Requirement[]): StateResult {
  const checks: StateCheck[] = [];
  for (const r of reqs) {
    if (!state) { checks.push({ name: r.text, want: wantOf(r), got: 'no player state on the page', ok: false }); continue; }
    if (r.kind === 'god') {
      const ok = state.level === GOD_LEVEL && state.maxHealth !== null && state.maxHealth >= GOD_MIN_MAX_HEALTH;
      checks.push({ name: r.text, want: wantOf(r), got: `level ${state.level ?? '?'}, max health ${state.maxHealth ?? '?'}`, ok });
    } else if (r.kind === 'level') {
      checks.push({ name: r.text, want: wantOf(r), got: `level ${state.level ?? '?'}`, ok: state.level !== null && state.level >= r.min });
    } else {
      const hand = state.worn.filter((i) => (i.slot & MAIN_HAND_MASK) !== 0);
      const ok = hand.some((i) => i.name.toLowerCase() === r.name.toLowerCase());
      checks.push({ name: r.text, want: wantOf(r), got: hand.length ? `main hand: ${hand.map((i) => i.name).join(', ')}` : 'nothing in the main hand', ok });
    }
  }
  return { ok: checks.every((c) => c.ok), checks };
}

function wantOf(r: Requirement): string {
  return r.kind === 'god' ? `level ${GOD_LEVEL} and max health >= ${GOD_MIN_MAX_HEALTH}` : r.kind === 'level' ? `level >= ${r.min}` : `"${r.name}" in the main hand`;
}

/** Read the state once (one page.evaluate) and judge it. */
export async function readCharacterState(page: StatePage): Promise<CharacterState | null> {
  const raw = await page.evaluate(READ_STATE_JS).catch(() => null) as { level?: unknown; maxHealth?: unknown; worn?: unknown } | null;
  if (!raw || typeof raw !== 'object') return null;
  const worn = Array.isArray(raw.worn) ? (raw.worn as Array<{ name?: unknown; slot?: unknown }>).filter((i) => typeof i?.name === 'string').map((i) => ({ name: String(i.name), slot: num(i.slot) ?? 0 })) : [];
  return { level: num(raw.level), maxHealth: num(raw.maxHealth), worn };
}

export async function checkRequiredState(page: StatePage, reqs: readonly Requirement[]): Promise<StateResult> {
  return evaluateRequirements(await readCharacterState(page), reqs);
}

export interface EnsureResult { before: StateResult; after: StateResult; applied: string[]; settleMs: number; sendError?: string }

/** How long a null / zero state read, or a not-yet-wielded item, may take to settle before the run is judged (CreateObjects keep arriving around LoginComplete). */
export const SETTLE_MS = 5_000;
export const SETTLE_POLL_MS = 250;

/** A read that says nothing yet: no player state, or a level / max health of zero (PlayerDescription not applied). */
export function isUnreadState(state: CharacterState | null): boolean {
  return !state || !(state.level !== null && state.level > 0) || !(state.maxHealth !== null && state.maxHealth > 0);
}

/**
 * Check, settle, repair god, re-check.
 *  1. Read once and judge. A null / zero read, or a failing `wielded` check, is polled for up to `settleMs` (default 5 s, 250 ms steps): the
 *     character's items and description arrive one message at a time after the in-world gate. A failing god or level on a real read is not polled.
 *  2. For a failed `god` on a REAL read (never on a null or zero one: nothing is known about the character) send `@god` ONCE, wait up to
 *     `godWaitMs` (default 10 s) for the page to show it, re-check. A throw from the send is recorded in `sendError`, not thrown.
 *  3. `wielded` and `level` are never repaired. `@ungod` is never sent.
 *
 * `--require god` DELIBERATELY leaves the character in god mode and owes no `@ungod`: the owner wants the test character left that way, so this
 * does not write the perf lab's god-owed marker (tools/lib/perf-scenario.ts markGodOwed). Other tools' god / ungod behaviour is theirs.
 */
export async function ensureRequiredState(page: StatePage, reqs: readonly Requirement[], opts: { godWaitMs?: number; pollMs?: number; settleMs?: number } = {}): Promise<EnsureResult> {
  const poll = opts.pollMs ?? SETTLE_POLL_MS;
  const settleLimit = opts.settleMs ?? SETTLE_MS;
  let state = await readCharacterState(page);
  const before = evaluateRequirements(state, reqs);
  let current = before;
  const unsettled = (): boolean => !current.ok && (isUnreadState(state) || current.checks.some((c) => c.name.startsWith('wielded:') && !c.ok));
  let settled = 0;
  while (unsettled() && settled < settleLimit) {
    await page.waitForTimeout(poll);
    settled += poll;
    state = await readCharacterState(page);
    current = evaluateRequirements(state, reqs);
  }
  const godFailed = current.checks.some((c) => c.name === 'god' && !c.ok);
  if (current.ok || !godFailed || isUnreadState(state)) return { before, after: current, applied: [], settleMs: settled };
  try {
    await page.evaluate(`window.acDebug.sendChat(${JSON.stringify('@god')})`);
  } catch (e) {
    return { before, after: current, applied: [], settleMs: settled, sendError: String((e as Error)?.message ?? e).split('\n')[0].slice(0, 200) };
  }
  const godOnly = reqs.filter((r) => r.kind === 'god');
  const limit = opts.godWaitMs ?? GOD_WAIT_MS;
  let waited = 0;
  while (waited < limit) {
    await page.waitForTimeout(poll);
    waited += poll;
    if ((await checkRequiredState(page, godOnly)).ok) break;
  }
  return { before, after: await checkRequiredState(page, reqs), applied: ['@god'], settleMs: settled };
}

/** The report / stderr shape of an ensure result: { before, after, applied, settleMs } plus `sendError` when the `@god` send threw. */
export function requiredStateReport(r: EnsureResult): { before: StateResult; after: StateResult; applied: string[]; settleMs: number; sendError?: string } {
  return { before: r.before, after: r.after, applied: r.applied, settleMs: r.settleMs, ...(r.sendError ? { sendError: r.sendError } : {}) };
}

/** One printable line per check, for the console. */
export function formatStateResult(label: string, r: StateResult): string {
  return `[required-state] ${label}: ${r.ok ? 'ok' : 'NOT OK'} - ${r.checks.map((c) => `${c.name} ${c.ok ? 'ok' : 'FAILED'} (${c.got})`).join('; ')}`;
}

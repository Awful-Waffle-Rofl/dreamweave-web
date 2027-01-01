/**
 * Release check: the World Event helper. Server settings saved and put back, one line log over every client with times, start and
 * stop of an event, the two staff aids a small group needs (a plain character that cannot die and a weapon that hits a champion),
 * the fight, the cache claim. Pure parsers first; texts are from ACE `aa9d936ae` (WorldEventAnnouncer.cs, WorldEventCacheHandler.cs,
 * WorldEventAllegianceRewardLimit.cs, AdminCommands.cs). Everything here changes the whole server: private server only.
 */
import { Blocked, type CaseContext, type CaseClients, type ReleaseClient } from './lib.ts';
import { summon, teleloc, type Spot } from './cases/common.ts';

/** An open outdoor spot away from towns: where the Champion Rush was run by hand on 2026-12-30. */
export const FIELD: Spot = { cell: 0x977b001e, x: 73.8, y: 150, z: 0.05 };
export const BLANK_EFFIGY = 1003152;
export const DAGGER = 314;

/** Only a private server may be changed for everyone. Every step that does so requires this first. */
export function requirePrivate(ctx: CaseContext): void {
  ctx.require(process.env.AC_REALM_CONTROL, 'this case changes the whole server: run it on a private server only (tools/playtest/realm)');
}

// ---- what counts ------------------------------------------------------------------------------------------------------------

/** A claim paid a crate. Keys arrive with the participation payout, so "something new in the pack" says nothing about the cache. */
export const paidACrate = (gained: readonly string[]): boolean => gained.some((name) => /Crate/.test(name));

/**
 * The next champion waited for the one before it: its line was read no earlier than one poll (3 s) before that one was last seen
 * alive, and no later than 10 s after.
 */
export function nextInTurn(readAt: number, lastAliveAt: number): boolean {
  const ms = readAt - lastAliveAt;
  return ms >= -3000 && ms <= 10_000;
}

/**
 * Whether an object is the remains of `champion`: "Corpse of X", or "Treasure of X" for a creature that leaves a treasure pile
 * (PropertyBool.TreasureCorpse, such as the Pale Idol of Bak't; Creature_Death.cs:1238).
 */
export function remainsOf(objectName: string, champion: string): boolean {
  const m = /^(?:Corpse|Treasure) of (.+)$/.exec(objectName);
  return !!m && sameChampion(m[1]!, champion);
}

/** Three kinds of golem: three names seen, or two small ones and the elite's spawn in the server log. */
export function threeGolemKinds(seen: ReadonlySet<string>, eliteSpawns: number): boolean {
  return seen.size >= 3 || (seen.size >= 2 && !seen.has('Giant Pancake Golem') && eliteSpawns > 0);
}

/** This character's own damage on `target`: "(combat) You nick <target> for 7 points ...". Another's line, an evade, a resist are not. */
export function ownHit(text: string, target: string): boolean {
  return /^\(combat\) (?:[A-Z][\w' ]*!\s+)*You /.test(text) && text.includes(target) && /\d+ points?/.test(text) && !/evade|resist/i.test(text);
}

/** "[TYM]" in a server log: every warning or error, and the Defense contest that ran. */
export function tymLogEvidence(log: string): { bad: string[]; defense: { line: string; contestants: number } | null } {
  const lines = log.split('\n').filter((l) => l.includes('[TYM]'));
  const running = lines.map((l) => /Defense running with (\d+) contestant/.exec(l) && l).filter((l): l is string => !!l).pop();
  return {
    bad: lines.filter((l) => /\b(WARN|ERROR|FATAL)\b\s*:/.test(l)),
    defense: running ? { line: running.slice(running.indexOf('[TYM]')).trim(), contestants: Number(/running with (\d+)/.exec(running)![1]) } : null,
  };
}

// ---- the event's lines --------------------------------------------------------------------------------------------------------

export type EventLine =
  | { kind: 'champion'; number: number; count: number; name: string }
  | { kind: 'final'; name: string; anchor: string }
  | { kind: 'arrived'; name: string; anchor: string }
  | { kind: 'fallen'; name: string; next: 'next' | 'final'; when: string }
  | { kind: 'slain'; name: string; anchor: string }
  | { kind: 'cancelled'; anchor: string }
  | { kind: 'failed'; reason: string }
  | { kind: 'rewardCount'; used: number; limit: number }
  | { kind: 'rewardTaken'; household: boolean; limit: number; headsUp: boolean; until: string };

const stripKind = (text: string): string => text.replace(/^\(\w+\) /, '');

/** One chat line as the event it reports, or null. */
export function parseEventLine(text: string): EventLine | null {
  const line = stripKind(text).trim();
  const count = /^Allegiance event rewards today: (\d+) of (\d+)\./.exec(line);
  if (count) return { kind: 'rewardCount', used: Number(count[1]), limit: Number(count[2]) };
  const taken = /(You have|Your household has) already taken (\d+) allegiance event rewards? today(, so this event will not give you one)?\. You can take another in (.+?)\.$/.exec(line);
  if (taken) return { kind: 'rewardTaken', household: taken[1] === 'Your household has', limit: Number(taken[2]), headsUp: taken[3] !== undefined, until: taken[4]! };
  if (!line.startsWith('[World Event] ')) return null;
  const body = line.slice('[World Event] '.length);
  let m: RegExpExecArray | null;
  if ((m = /^Champion (\d+) of (\d+): (.+) has come\.$/.exec(body))) return { kind: 'champion', number: Number(m[1]), count: Number(m[2]), name: m[3]! };
  if ((m = /^The final champion, (.+), has arrived at (.+)!$/.exec(body))) return { kind: 'final', name: m[1]!, anchor: m[2]! };
  if ((m = /^(.+) has fallen\. The (next|final) champion comes (.+)\.$/.exec(body))) return { kind: 'fallen', name: m[1]!, next: m[2] as 'next' | 'final', when: m[3]! };
  if ((m = /^(.+?) has arrived at (.+)!$/.exec(body))) return { kind: 'arrived', name: m[1]!, anchor: m[2]! };
  if ((m = /^(.+?) has been slain at (.+?)!/.exec(body))) return { kind: 'slain', name: m[1]!, anchor: m[2]! };
  if ((m = /^The event at (.+) was cancelled\./.exec(body))) return { kind: 'cancelled', anchor: m[1]! };
  if ((m = / failed - (.+?)\./.exec(body))) return { kind: 'failed', reason: m[1]! };
  return null;
}

/** Whether a monster's name is the champion a line named ("The Red Reaping" / "Red Reaping"). */
export function sameChampion(objectName: string, lineName: string): boolean {
  const norm = (s: string): string => s.toLowerCase().replace(/^the /, '').trim();
  const a = norm(objectName);
  const b = norm(lineName);
  return a.length > 0 && b.length > 0 && (a === b || a.startsWith(`${b},`) || b.startsWith(`${a},`));
}

/** Current and maximum health out of an appraisal text, or null. */
export function healthFromAppraisal(text: string): { cur: number; max: number } | null {
  const m = /Health\D{0,20}?([\d,]+)\s*\/\s*([\d,]+)/i.exec(text);
  return m ? { cur: Number(m[1]!.replace(/,/g, '')), max: Number(m[2]!.replace(/,/g, '')) } : null;
}

/**
 * Whether a World Event's shelter is open at `now`, by the last shelter line of the server's log (its times are UTC). While it is, one return
 * to a Thread is free, and an event that starts in the return window continues the same shelter (ACE Docs/WorldEvents/TECH-DESIGN.md 2.19).
 */
export function shelterOpen(log: string, now = Date.now()): boolean {
  const last = log.match(/\[WORLDEVENT\] run=\d+ shelter(?: open|: event over, closes \d\d:\d\d:\d\dZ)/g)?.at(-1);
  if (!last) return false;
  const at = /closes (\d\d:\d\d:\d\d)Z/.exec(last)?.[1];
  if (!at) return true; // opened, and the event is not over yet
  const left = (Date.parse(`${new Date(now).toISOString().slice(0, 10)}T${at}Z`) - now + 86_400_000) % 86_400_000;
  return left <= 3_600_000; // the return window is 60 minutes at most
}

/**
 * Max health of champions 1..count of the last champion rush in a server log: the first count-1 from their "champion fallen"
 * lines, the final one from its "base health rebased" line. null when the log does not hold all of them.
 */
export function championHealthFromLog(log: string, count: number, finalBoss: string): number[] | null {
  // One run only: a champion missing from the last rush must not be filled in from an earlier one.
  const run = [...log.matchAll(/run=(\d+) champion fallen boss=/g)].pop()?.[1];
  const mine = log.split('\n').filter((l) => l.includes(`run=${run} `)).join('\n');
  const early: number[] = [];
  for (const m of mine.matchAll(/champion fallen boss=\S+ index=(\d+)\/(\d+) .*?maxHealth=(\d+)/g)) if (Number(m[2]) === count && Number(m[1]) < count) early[Number(m[1]) - 1] = Number(m[3]);
  const last = [...mine.matchAll(new RegExp(`boss '${finalBoss}' base health rebased to (\\d+)`, 'g'))].pop();
  return last && early.filter((h) => h > 0).length === count - 1 ? [...early, Number(last[1])] : null;
}

/**
 * What a server log says about the elite of the last run that went Active: the waves that had an elite slot (every third one,
 * wave index 2, 5, ...; one that was skipped spawns nothing and has no such line) and the spawn lines of the elite `wcid`.
 */
export function eliteEvidence(log: string, wcid: number): { run: string; eliteWaves: string[]; spawns: string[] } | null {
  const run = [...log.matchAll(/run=(\d+) state Announced -> Active/g)].pop()?.[1];
  if (!run) return null;
  const lines = log.split('\n').filter((l) => l.includes(`run=${run} `));
  const eliteWaves = lines.filter((l) => { const m = / wave=(\d+) band=\S+ spawned=(\d+)/.exec(l); return !!m && Number(m[1]) % 3 === 2 && Number(m[2]) > 0; });
  return { run, eliteWaves, spawns: lines.filter((l) => l.includes(` spawn wcid=${wcid} `)) };
}

/** "Attuned to X. 1 of 50 slain." on a Beast Effigy. */
export function effigyCount(text: string): { have: number; of: number } | null {
  const m = /(\d+) of (\d+) slain/.exec(text);
  return m ? { have: Number(m[1]), of: Number(m[2]) } : null;
}

// ---- server settings --------------------------------------------------------------------------------------------------------

export type SettingKind = 'bool' | 'long' | 'double' | 'string';
export interface Setting { kind: SettingKind; key: string; value: string }

/** The value out of `@fetch<kind> <key>`'s answer, "key - description: value". */
export function parseFetched(lines: readonly string[], key: string): string | null {
  for (const raw of lines) {
    const line = stripKind(raw);
    if (!line.startsWith(`${key} - `)) continue;
    const at = line.lastIndexOf(': ');
    return at < 0 ? null : line.slice(at + 2).trim();
  }
  return null;
}

const sameValue = (kind: SettingKind, a: string, b: string): boolean =>
  kind === 'bool' ? a.toLowerCase() === b.toLowerCase() : kind === 'string' ? a === b : Number(a) === Number(b);

export async function fetchSetting(staff: ReleaseClient, kind: SettingKind, key: string): Promise<string> {
  const lines = await staff.send(`@fetch${kind} ${key}`, { until: new RegExp(`${key} - `), timeoutMs: 8000 });
  const value = parseFetched(lines, key);
  if (value === null) throw new Blocked(`@fetch${kind} ${key} gave no value (the command needs an Admin staff account): ${lines.slice(-3).join(' | ') || 'no answer'}`);
  return value;
}

async function modifySetting(staff: ReleaseClient, s: Setting): Promise<void> {
  await staff.send(`@modify${s.kind} ${s.key} ${s.value}`, { timeoutMs: 3000, quietMs: 500 });
  const now = await fetchSetting(staff, s.kind, s.key);
  if (!sameValue(s.kind, now, s.value)) throw new Blocked(`@modify${s.kind} ${s.key} ${s.value} did not take: it reads ${now}`);
}

/**
 * Save each setting, set it, and register its undo (restores run newest first, so the list is put back in reverse order).
 * The undo is registered BEFORE the change, so a change that half happens is still put back. Returns the values found.
 */
export async function setSettings(ctx: CaseContext, settings: readonly Setting[]): Promise<Record<string, string>> {
  requirePrivate(ctx);
  const found: Record<string, string> = {};
  for (const s of settings) {
    const old = await fetchSetting(ctx.staff, s.kind, s.key);
    found[s.key] = old;
    // A command cannot write an empty string back, so such a setting is not changed at all.
    if (old === '') throw new Blocked(`${s.key} is empty now and could not be put back; it was not changed`);
    ctx.restore(`${s.key} back to ${old}`, async (c: CaseClients) => modifySetting(c.staff, { ...s, value: old }));
    if (!sameValue(s.kind, old, s.value)) await modifySetting(ctx.staff, s);
    ctx.log(`setting ${s.key}: ${old} -> ${s.value}`);
  }
  return found;
}

export const long = (key: string, value: number): Setting => ({ kind: 'long', key, value: String(value) });
export const bool = (key: string, value: boolean): Setting => ({ kind: 'bool', key, value: String(value) });

// ---- the log of every client's lines ------------------------------------------------------------------------------------------

export interface Line { at: number; who: string; type: string; text: string }

/** Every text event of several clients, with the time it was read. The page keeps only its last 400 events, so poll often. */
export class Listener {
  readonly lines: Line[] = [];
  private constructor(private readonly clients: readonly ReleaseClient[], private readonly marks: number[], private readonly now: () => number) {}

  static async start(clients: readonly ReleaseClient[], now: () => number = () => Date.now()): Promise<Listener> {
    const marks: number[] = [];
    for (const c of clients) marks.push(await c.mark());
    return new Listener(clients, marks, now);
  }

  async poll(): Promise<void> {
    for (const [i, c] of this.clients.entries()) {
      const got = await c.evaluate<Array<[number, string, string]>>(`window.__acAgent.events(${this.marks[i]}).map((e) => [e.seq, e.type, e.text || ''])`);
      for (const [seq, type, text] of got) {
        this.marks[i] = Math.max(this.marks[i]!, seq);
        if (text) this.lines.push({ at: this.now(), who: c.name, type, text });
      }
    }
  }

  find(re: RegExp, from = 0, who?: string): Line | undefined {
    return this.lines.slice(from).find((l) => (who === undefined || l.who === who) && re.test(l.text));
  }

  /** The first parsed event line of `kind` from line `from` on. */
  event<K extends EventLine['kind']>(kind: K, from = 0, who?: string): (Extract<EventLine, { kind: K }> & { line: Line }) | undefined {
    for (const l of this.lines.slice(from)) {
      if (who !== undefined && l.who !== who) continue;
      const e = parseEventLine(l.text);
      if (e?.kind === kind) return { ...(e as Extract<EventLine, { kind: K }>), line: l };
    }
    return undefined;
  }

  /** Poll until `probe` gives something or `ms` pass; `tick` runs between polls. */
  async until<T>(ctx: CaseContext, probe: () => T | null | undefined, ms: number, tick?: () => Promise<void>): Promise<T | null> {
    const end = this.now() + ms;
    for (;;) {
      await this.poll();
      const v = probe();
      if (v !== null && v !== undefined) return v;
      if (this.now() >= end) return null;
      if (tick) await tick();
      await ctx.sleep(500);
    }
  }

  /** `12.3 s who: text`, seconds from `t0`. */
  say(l: Line, t0: number): string { return `${((l.at - t0) / 1000).toFixed(1)} s ${l.who}: ${stripKind(l.text)}`; }

  tail(n = 8): string { return this.lines.slice(-n).map((l) => `${l.who}: ${stripKind(l.text)}`).join(' | ') || 'nothing heard'; }
}

// ---- what a client sees -----------------------------------------------------------------------------------------------------

export interface Seen { guid: number; name: string; kind: string; dist: number; bearing: number; dz: number; wcid?: number; dying?: boolean }

export const nearby = (c: ReleaseClient, radius = 60): Promise<Seen[]> =>
  c.evaluate<Seen[]>(`window.__acAgent.observe({ radius: ${radius}, max: 250 }).nearby.map((o) => ({ guid: o.guid, name: o.name, kind: o.kind, dist: o.dist, bearing: o.bearing, dz: o.dz, wcid: o.wcid, dying: !!o.dying }))`);

export const appraiseText = (c: ReleaseClient, target: number | string): Promise<string> =>
  c.evaluate<string>(`(async () => { const r = await window.__acAgent.appraise(${JSON.stringify(target)}); return r.ok ? r.message : ''; })()`);

export async function useOn(c: ReleaseClient, item: number, target: number): Promise<string> {
  return c.evaluate<string>(`(async () => { const r = await window.__acAgent.useOn(${item}, ${target}); return r.message; })()`);
}

// ---- staff aids -----------------------------------------------------------------------------------------------------------------

/** Appraise `target` as staff (the server's "last appraised object"), then `@setproperty`. */
async function setProperty(staff: ReleaseClient, target: number | string, pairs: ReadonlyArray<[string, string]>): Promise<boolean> {
  if ((await appraiseText(staff, target)) === '') return false;
  for (const [prop, value] of pairs) await staff.send(`@setproperty ${prop} ${value}`, { timeoutMs: 2500, quietMs: 500 });
  return true;
}

/**
 * The character takes no damage (PropertyBool.Invincible, Player_Combat.cs:682 and :817), so it stays alive and keeps counting
 * as a player: access level is unchanged. Put back after the case.
 */
export async function protect(ctx: CaseContext, c: ReleaseClient): Promise<void> {
  const target = c.role === 'staff' ? (await c.self()).guid : c.name;
  const ok = await setProperty(ctx.staff, target, [['PropertyBool.Invincible', 'true']]);
  if (!ok) {
    if (c.role === 'staff') { ctx.log('the staff character could not appraise itself; it stays mortal'); return; }
    throw new Blocked(`the staff character could not appraise ${c.name}, so it cannot be kept alive`);
  }
  ctx.restore(`${c.name} mortal again`, async (all: CaseClients) => setProperty(all.staff, target, [['PropertyBool.Invincible', 'false']]));
}

/** Staff and every plain character stand on `spot`; plain ones cannot die. */
export async function gather(ctx: CaseContext, plains: readonly ReleaseClient[], spot: Spot = FIELD): Promise<void> {
  await teleloc(ctx, ctx.staff, spot);
  for (const p of plains) await summon(ctx, ctx.staff, p);
  for (const p of plains) await protect(ctx, p);
  await protect(ctx, ctx.staff);
}

/** The page's give with a NUMBER for the item: its `give` does not read a "#hex" string (cases/common.ts giveOne passes one). */
export const giveGuid = (from: ReleaseClient, guid: number, to: string): Promise<string> =>
  from.evaluate<string>(`(async () => (await window.__acAgent.give(${guid}, ${JSON.stringify(to)}, 1)).message)()`);

/**
 * `@create` puts one of `wcid` on the ground by the staff and `plain`, beside it, picks it up: the way for an item the server will
 * not let one character give to another (the Beast Effigy). Gives the item's guid.
 */
export async function createFor(ctx: CaseContext, plain: ReleaseClient, wcid: number): Promise<number> {
  const before = new Set((await nearby(plain, 30)).map((s) => s.guid));
  await ctx.staff.send(`@create ${wcid}`, { timeoutMs: 3000, quietMs: 500 });
  const made = await plain.waitFor(async () => (await nearby(plain, 30)).find((s) => s.wcid === wcid && !before.has(s.guid)), 10_000);
  if (!made) throw new Blocked(`@create ${wcid} put nothing that ${plain.name} can see beside the staff`);
  const got = await plain.agent.pickUp(`#${made.guid.toString(16)}`);
  if (!(await plain.waitFor(async () => (await plain.inventory()).some((i) => i.guid === made.guid), 10_000))) throw new Blocked(`${plain.name} could not pick up item ${wcid}: ${got.text}`);
  return made.guid;
}

/** Blocked when the character's pack has no free slot: a case run before (T-3 fills the staff pack) can leave it full. */
export async function requireRoom(ctx: CaseContext, c: ReleaseClient): Promise<void> {
  const free = await c.evaluate<number>('window.__acAgent.self().packSlots?.free ?? -1');
  ctx.require(free !== 0, `${c.name}'s pack is full, so nothing can be made or handed over there: empty it (a case run before this one can leave it full) or run on a fresh server`);
}

/**
 * A dagger made by staff, given to `plain` and wielded. `offense` multiplies the attack skill of a new character so that it hits a
 * champion at all; `damage` is its hit. The weapon stays with the throwaway character. Gives its guid.
 */
export async function arm(ctx: CaseContext, plain: ReleaseClient, damage: number, offense = 1000): Promise<number> {
  const staff = ctx.staff;
  await requireRoom(ctx, staff);
  const before = new Set((await staff.inventory()).map((i) => i.guid));
  await staff.send(`@ci ${DAGGER}`, { timeoutMs: 3000, quietMs: 500 });
  const made = await staff.waitFor(async () => (await staff.inventory()).find((i) => i.wcid === DAGGER && !before.has(i.guid)), 8000);
  if (!made) throw new Blocked(`@ci ${DAGGER} put no dagger in the staff pack`);
  if (!(await setProperty(staff, made.guid, [['PropertyInt.Damage', String(damage)], ['PropertyFloat.WeaponOffense', String(offense)]]))) throw new Blocked('the staff could not appraise the new dagger');
  const gave = await giveGuid(staff, made.guid, plain.name);
  if (!(await plain.waitFor(async () => (await plain.inventory()).some((i) => i.guid === made.guid), 8000))) throw new Blocked(`the dagger did not reach ${plain.name}: ${gave}`);
  await wield(plain, made.guid);
  return made.guid;
}

export async function wield(c: ReleaseClient, guid: number): Promise<void> {
  const worn = async (): Promise<boolean> => (await c.inventory()).some((i) => i.guid === guid && i.where === 'equipped');
  for (let tries = 0; tries < 3 && !(await worn()); tries++) {
    await c.evaluate(`(async () => { await window.__acAgent.use(${guid}); return true; })()`);
    await c.waitFor(worn, 5000);
  }
  if (!(await worn())) throw new Blocked(`${c.name} could not wield the weapon`);
}

// ---- the event ------------------------------------------------------------------------------------------------------------------

/** `minDuration` is `--min-duration`: a Slay the Champion boss comes this long after Active (300 s when not given). */
export interface EventAxes { source: string; family: string; goal: string; boss?: string; element?: string; minDuration?: number }

export const startCommand = (axes: EventAxes | 'random'): string => axes === 'random'
  ? '@worldevent start random --here'
  : `@worldevent start --source ${axes.source} --family ${axes.family} --goal ${axes.goal}${axes.boss ? ` --boss ${axes.boss}` : ''}${axes.element ? ` --element ${axes.element}` : ''}${axes.minDuration ? ` --min-duration ${axes.minDuration}` : ''} --here`;

/** Register the stop before the start, so an event never outlives its case. */
export function stopAfter(ctx: CaseContext): void {
  ctx.restore('no event left running', async (c: CaseClients) => c.staff.send('@worldevent stop', { timeoutMs: 4000, quietMs: 800 }));
}

export async function startEvent(ctx: CaseContext, axes: EventAxes | 'random'): Promise<string> {
  requirePrivate(ctx);
  // A contest follows an event that had qualifiers; an earlier case's must not be running into this one.
  await ctx.staff.send('@testyourmight stop', { timeoutMs: 4000, quietMs: 800 });
  const status = await ctx.staff.send('@worldevent status', { until: /World Events/, timeoutMs: 8000 });
  ctx.require(status.some((l) => /World Events: idle/.test(l)), `an event is already running, or the staff account is not Admin: ${status.slice(-2).join(' | ') || 'no answer'}`);
  stopAfter(ctx);
  const lines = await ctx.staff.send(startCommand(axes), { until: /World event run \d+|worldevent start:|disabled/, timeoutMs: 15_000 });
  const ok = lines.find((l) => /World event run \d+/.test(l));
  ctx.require(ok, `the event did not start: ${lines.slice(-4).join(' | ') || 'no answer'}`);
  return stripKind(ok!);
}

export async function stopEvent(staff: ReleaseClient, how: '' | 'fail' = ''): Promise<string[]> {
  return staff.send(`@worldevent stop${how ? ` ${how}` : ''}`, { until: /aborted|stopped as|no world event/, timeoutMs: 8000 });
}

/** `@worldevent status` says the run is in `state`. */
export async function waitState(ctx: CaseContext, state: 'Active' | 'Rewarding', ms: number): Promise<boolean> {
  const hit = await ctx.staff.waitFor(async () => {
    const lines = await ctx.staff.send('@worldevent status', { until: /World Events/, timeoutMs: 5000 });
    if (lines.some((l) => new RegExp(`state ${state}`).test(l))) return true;
    await ctx.sleep(1500);
    return false;
  }, ms);
  return hit === true;
}

// ---- the fight ------------------------------------------------------------------------------------------------------------------

export const attack = (c: ReleaseClient, guid: number, power = 0.5): Promise<string> =>
  c.evaluate<string>(`window.__acAgent.attack(${guid}, { height: 'medium', power: ${power}, far: true }).message`);

export const peace = (c: ReleaseClient): Promise<unknown> => c.evaluate("(async () => { window.__acAgent.stopMoving(); await window.__acAgent.combatMode('peace'); return true; })()");

/** Staff selects the creature and `@smite`s it (AdminCommands.cs:748). */
export async function smite(staff: ReleaseClient, guid: number): Promise<void> {
  await staff.evaluate(`window.__acAgent.select(${guid}).ok`);
  await staff.send('@smite', { timeoutMs: 1500, quietMs: 300 });
}

export const living = (seen: readonly Seen[], name: string): Seen | undefined => seen.find((s) => s.kind === 'monster' && !s.dying && sameChampion(s.name, name));

/** The champion a line named, once it stands where `c` sees it. */
export async function findChampion(ctx: CaseContext, c: ReleaseClient, name: string, ms = 30_000): Promise<Seen | null> {
  return c.waitFor(async () => { const s = living(await nearby(c, 120), name); if (!s) await ctx.sleep(500); return s ?? null; }, ms);
}

export interface Killed { by: 'attack' | 'smite'; lastAliveAt: number }

/**
 * `fighter` attacks the champion until it is down. After `smiteAfterMs` the staff smites it, so a fight that cannot end by hand
 * still ends; the answer says which happened and when the champion was last seen alive.
 */
export async function killChampion(ctx: CaseContext, listener: Listener, fighter: ReleaseClient, champion: Seen, smiteAfterMs = 40_000): Promise<Killed> {
  const start = Date.now();
  let by: 'attack' | 'smite' = 'attack';
  let lastAliveAt = start;
  for (;;) {
    await listener.poll();
    if (!living(await nearby(fighter, 150), champion.name)) return { by, lastAliveAt };
    lastAliveAt = Date.now();
    if (Date.now() - start > smiteAfterMs + 30_000) throw new Blocked(`${champion.name} would not die: ${listener.tail()}`);
    if (Date.now() - start > smiteAfterMs) { by = 'smite'; await smite(ctx.staff, champion.guid); }
    else await attack(fighter, champion.guid, 1);
    await ctx.sleep(3000);
  }
}

// ---- the reward -----------------------------------------------------------------------------------------------------------------

export interface Claim { caches: number; gained: string[]; lines: string[] }

/** Walk to the Weave Cache and use it; what arrived in the pack and what was said. */
export async function claimCache(ctx: CaseContext, listener: Listener, c: ReleaseClient, ms = 60_000): Promise<Claim> {
  const caches = await c.waitFor(async () => {
    const found = (await nearby(c, 80)).filter((s) => /Weave Cache/i.test(s.name));
    if (found.length === 0) await ctx.sleep(1000);
    return found.length > 0 ? found : null;
  }, ms);
  ctx.require(caches, `${c.name} sees no Weave Cache: ${listener.tail()}`);
  await peace(c);
  const before = new Set((await c.inventory()).map((i) => i.guid));
  await listener.poll();
  const from = listener.lines.length;
  const cache = [...caches!].sort((a, b) => a.dist - b.dist)[0]!;
  const walked = await c.agent.walkTo(`#${cache.guid.toString(16)}`, { within: 2, timeoutS: 30, clear: false });
  const there = walked.ok || (await nearby(c, 80)).some((s) => s.guid === cache.guid && s.dist <= 4);
  ctx.require(there, `${c.name} could not walk to the Weave Cache: ${walked.text}`);
  await c.evaluate(`(async () => { await window.__acAgent.use(${cache.guid}); return true; })()`);
  const answered = await listener.until(ctx, () => listener.find(/You participated for|already taken|This cache|cache holds|did not fight|free pack slots|private allegiance/, from, c.name), 12_000);
  await ctx.sleep(2500);
  await listener.poll();
  const gained = (await c.inventory()).filter((i) => !before.has(i.guid)).map((i) => i.name);
  ctx.require(answered || gained.length > 0, `the Weave Cache said and gave ${c.name} nothing: ${listener.tail()}`);
  return { caches: caches!.length, gained, lines: listener.lines.slice(from).filter((l) => l.who === c.name).map((l) => stripKind(l.text)) };
}

export const claimText = (claim: Claim): string => `caches seen ${claim.caches}; new in pack: ${claim.gained.join(', ') || 'nothing'}; said: ${claim.lines.filter((l) => !/Audit/.test(l)).slice(-6).join(' | ') || 'nothing'}`;

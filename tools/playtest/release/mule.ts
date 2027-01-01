import { readFileSync } from 'node:fs';
/**
 * Release check: the Fighting Mule helper (cases M-*, I-5, I-8). Setup 2 and 3 of the test plan as functions, the summon damage
 * parser and an in-page sampler for what a chat line cannot say (where the mule stands, how many projectiles a cast released).
 * Server facts it rests on (ACE aa9d936ae): the mule is weenie 1003160, named "<owner>'s Mule" (MuleCombatText.MuleName) and is
 * NOT sent with a pet owner (WorldObject_Networking.SendsPetOwnerToClient), so the name is what marks your own one. Its damage line
 * is Pet.FormatDamageMessage.
 */
import type { CaseContext, ReleaseClient, ReleaseCase } from './lib.ts';

export const MULE_WCID = 1003160;
export const EFFIGY_WCID = 1003152;
/** The pre-filled Beast Effigy of the Bokrok Lugian: using it puts the stock look back (MuleFormKey). */
export const STOCK_EFFIGY_WCID = 1003154;

// ---- pure --------------------------------------------------------------------------------------------------------------------------

export interface Hit { attacker: string; target: string; amount: number; critical: boolean; type: string | null }

/** Pet.FormatDamageMessage: "[Critical hit! ]<pet> hits <target> for N [type ]damage!". */
const HIT = /^(Critical hit! )?(.+?) hits (.+) for (\d+) (?:(slashing|piercing|bludgeoning|cold|fire|acid|electric|health|nether) )?damage!$/;

export function parseHit(line: string): Hit | null {
  // The page's chat lines carry their kind in front: "(combat) ...".
  const m = HIT.exec(line.trim().replace(/^\([a-z-]+\) /, ''));
  return m ? { critical: m[1] !== undefined, attacker: m[2]!, target: m[3]!, amount: Number(m[4]), type: m[5] ?? null } : null;
}

export const muleName = (owner: string): string => `${owner.trim()}'s Mule`;

/** The hit lines this owner's mule wrote. */
export function muleHits(lines: readonly string[], owner: string): Hit[] {
  const name = muleName(owner);
  return lines.map(parseHit).filter((h): h is Hit => h !== null && h.attacker === name);
}

export function tally(hits: readonly Hit[]): { count: number; targets: string[]; types: string[] } {
  const uniq = (xs: string[]): string[] => [...new Set(xs)].sort();
  return { count: hits.length, targets: uniq(hits.map((h) => h.target)), types: uniq(hits.map((h) => h.type ?? 'untyped')) };
}

export const hitText = (hits: readonly Hit[]): string => {
  const t = tally(hits);
  return `${t.count} hit line(s); targets ${t.targets.join(', ') || 'none'}; types ${t.types.join(', ') || 'none'}`;
};

/** "Health: 123/456 (26 %)", or "Health: 26 %" for a failed appraisal. */
export function parseHealth(appraisal: string): { cur: number; max: number } | { pct: number } | null {
  const full = /^Health: (\d+)\/(\d+)/m.exec(appraisal);
  if (full) return { cur: Number(full[1]), max: Number(full[2]) };
  const pct = /^Health: (\d+) ?%/m.exec(appraisal);
  return pct ? { pct: Number(pct[1]) } : null;
}

/** Health in points; a percent (a failed appraisal) is no reading, since the two cannot be compared. */
export const healthValue = (h: ReturnType<typeof parseHealth>): number | null => (h !== null && 'cur' in h ? h.cur : null);

export function parseStat(appraisal: string, label: string): number | null {
  const m = new RegExp(`^${label}: (\\d+)`, 'm').exec(appraisal);
  return m ? Number(m[1]) : null;
}

/** /mule status: "Your <form> mule is level L (N XP to level L+1)." (MuleStatusText.Lines). */
export function parseStatus(lines: readonly string[]): { form: string; level: number; toNext: number | null } | null {
  for (const l of lines) {
    const m = /^Your (.+) mule is level (\d+)(?: \(([\d,]+) XP to level \d+\))?/.exec(l);
    if (m) return { form: m[1]!, level: Number(m[2]), toNext: m[3] ? Number(m[3].replace(/,/g, '')) : null };
  }
  return null;
}

/** `x` and `y` are GLOBAL metres (landblock column and row times 192 m, plus the local place), as the page's self() gives them. */
export interface Place { cell: number; x: number; y: number; z: number }

export const groundDistance = (a: Place, b: Place): number => Math.hypot(a.x - b.x, a.y - b.y);

export const globalPlace = (cell: number, x: number, y: number, z: number): Place => ({ cell: cell >>> 0, x: ((cell >>> 24) & 0xff) * 192 + x, y: ((cell >>> 16) & 0xff) * 192 + y, z });

/** The page's walk target text for a global point ("43.512N, 33.250E"): one map unit is 240 m. */
export const coordsOf = (x: number, y: number): string => {
  const unit = (v: number, plus: string, minus: string): string => { const m = v / 240 - 101.95; return `${Math.abs(m).toFixed(3)}${m >= 0 ? plus : minus}`; };
  return `${unit(y, 'N', 'S')}, ${unit(x, 'E', 'W')}`;
};

export interface Seen { t: number; guid: number; name: string; wcid: number }

/** Objects that appeared together (within `gapMs` of the one before): one cast's projectiles come in one burst. */
export function bursts(seen: readonly Seen[], gapMs = 250): Array<{ t: number; name: string; count: number }> {
  const out: Array<{ t: number; last: number; name: string; count: number }> = [];
  for (const s of [...seen].sort((a, b) => a.t - b.t)) {
    const open = out.find((b) => b.name === s.name && s.t - b.last <= gapMs);
    if (open) { open.count++; open.last = s.t; } else out.push({ t: s.t, last: s.t, name: s.name, count: 1 });
  }
  return out.map(({ t, name, count }) => ({ t, name, count }));
}

/** One entry of `@getenchantments` (Enchantment.GetInfo). `startTime` counts down from 0, one heartbeat at a time. */
export interface Enchant { name: string; id: number; startTime: number | null }

export function parseEnchantments(text: string): Enchant[] {
  return text.split('Spell: ').slice(1).flatMap((chunk) => {
    const head = /^(.+?) \((\d+)\)/.exec(chunk);
    if (!head) return [];
    const start = /StartTime: (-?\d+(?:\.\d+)?)/.exec(chunk);
    return [{ name: head[1]!, id: Number(head[2]), startTime: start ? Number(start[1]) : null }];
  });
}

export const enchantmentIds = (text: string): number[] => parseEnchantments(text).map((e) => e.id);

/** A vulnerability by name: "Incantation of X Vulnerability Other", or the level 7 "... Gift". Imperil and Yield are not one. */
export const isVulnerability = (e: Enchant): boolean => /Vulnerability|'s Gift/.test(e.name);

/** A creature's heartbeat, which is the step `StartTime` moves in: a reading is that coarse. */
export const HEARTBEAT_S = 5;

/** One reading of a target's enchantments: when it was asked and when the answer arrived, on the page's clock (ms). */
export interface DebuffReading { sentT: number; gotT: number; enchantments: Enchant[] }

/** Was a Vulnerability on the target before the first mule hit? `before` and `after` are proven; anything else is `unknown`.
 * Proof of before: an answer that shows it had arrived by the hit, or its StartTime puts the cast before the hit even at the
 * latest. Proof of after: an answer asked after the hit line arrived shows none (while another reading shows that the command
 * can show one), or StartTime puts the cast after the hit even at the earliest. */
export function debuffOrder(firstHitT: number, readings: readonly DebuffReading[]): { order: 'before' | 'after' | 'unknown'; why: string } {
  const seen = readings.flatMap((r) => r.enchantments.filter(isVulnerability).map((e) => ({ r, e })));
  if (seen.length === 0) return { order: 'unknown', why: `no Vulnerability was read in ${readings.length} reading(s)` };
  const ms = (x: number): number => Math.round(x - firstHitT);
  const name = seen[0]!.e.name;
  const early = seen.find(({ r, e }) => r.gotT - Math.max(0, -(e.startTime ?? 0) - HEARTBEAT_S) * 1000 <= firstHitT);
  if (early) return { order: 'before', why: `${name}: read ${ms(early.r.gotT)} ms from the first hit line with StartTime ${early.e.startTime}` };
  const none = readings.find((r) => r.sentT > firstHitT && !r.enchantments.some(isVulnerability));
  if (none) return { order: 'after', why: `a reading asked ${ms(none.sentT)} ms after the first hit line showed no Vulnerability; ${name} showed later` };
  const late = seen.find(({ r, e }) => e.startTime !== null && r.sentT - (-e.startTime + HEARTBEAT_S) * 1000 > firstHitT);
  if (late) return { order: 'after', why: `${name}: StartTime ${late.e.startTime} read ${ms(late.r.sentT)} ms after the first hit line` };
  return { order: 'unknown', why: `${name} was first read ${ms(seen[0]!.r.gotT)} ms after the first hit line with StartTime ${seen[0]!.e.startTime}, which does not say which came first` };
}

/** When the first reading that shows a Vulnerability arrived: the debuff landing is the mule at work, though it writes no hit line. */
export const debuffArrived = (readings: readonly DebuffReading[]): number | null => readings.find((r) => r.enchantments.some(isVulnerability))?.gotT ?? null;

/** One stop of a walk away from the mule: how far you stood from the farther of the target and the mule's place, and whether the
 * mule had jumped to you by then. */
export interface Stop { reach: number; jumped: boolean }

/** The 46 m leash judged from stops: it holds to 44 m and the mule has jumped at the first stop between 46 and 50 m. */
export function leashVerdict(stops: readonly Stop[]): { verdict: 'pass' | 'fail' | 'skip'; why: string } {
  const j = stops.findIndex((s) => s.jumped);
  // The farthest stop before the jump: a walk can step back, and what the mule has once held to stays shown.
  const held = Math.max(0, ...(j < 0 ? stops : stops.slice(0, j)).map((s) => s.reach));
  const m = (x: number): string => `${x.toFixed(1)} m`;
  if (j < 0) return held >= 50 ? { verdict: 'fail', why: `no jump with you ${m(held)} off` } : { verdict: 'skip', why: `the walk ended at ${m(held)} with no jump` };
  const at = stops[j]!.reach;
  const why = `held at ${m(held)}, jumped by the stop at ${m(at)}`;
  if (at < 44 || held >= 50) return { verdict: 'fail', why };
  // A shorter leash would look the same unless a stop at 44 m or more saw the mule still holding.
  if (held < 44) return { verdict: 'skip', why: `${why}: too long a step to judge` };
  return at >= 46 && at <= 50.5 ? { verdict: 'pass', why } : { verdict: 'skip', why: `${why}: too near the edge or too long a step to judge` };
}

/** One M-8 aim. A hit on another monster is the fault however far the ring reached; only a clean attempt can be left unjudged
 * (the ring did not reach both, or fewer than two hits came after it). */
export function aimVerdict(aimed: string, hitTargets: readonly string[], ringReached: number, hitsAfterRing: number): 'pass' | 'fail' | 'skip' {
  if (hitTargets.some((t) => t !== aimed)) return 'fail';
  return ringReached < 2 || hitsAfterRing < 2 ? 'skip' : 'pass';
}

/** The stretches without a hit line from `startT` to `endT`: before the first, between two, after the last. */
export function standstill(startT: number, hitTs: readonly number[], endT: number): { first: number; between: number; last: number; longest: number } {
  const ts = hitTs.filter((t) => t >= startT && t <= endT).sort((a, b) => a - b);
  if (ts.length === 0) return { first: endT - startT, between: 0, last: endT - startT, longest: endT - startT };
  const first = ts[0]! - startT, last = endT - ts.at(-1)!;
  const between = Math.max(0, ...ts.slice(1).map((t, i) => t - ts[i]!));
  return { first, between, last, longest: Math.max(first, between, last) };
}

/** The items later than the last of your ring lines and not past `untilT`. `ringT` is null when there is no ring line. */
export function afterRing<T extends { t: number }>(items: readonly T[], ringTs: readonly number[], untilT: number): { ringT: number | null; after: T[] } {
  if (ringTs.length === 0) return { ringT: null, after: [] };
  const ringT = Math.max(...ringTs);
  return { ringT, after: items.filter((i) => i.t > ringT && i.t <= untilT) };
}

/** I-5 after the dispel: a missing buff with time to spare was taken (fail); one whose time was up cannot be judged (skip). */
export function buffOutcome(named: readonly string[], left: readonly string[], secondsLeft: (name: string) => number, elapsedS: number): { verdict: 'pass' | 'fail' | 'skip'; lost: string[]; ranOut: string[] } {
  const missing = named.filter((n) => !left.includes(n));
  // The server ends a buff on a heartbeat, so it may go up to one heartbeat ahead of the countdown the client shows.
  const lost = missing.filter((n) => secondsLeft(n) > elapsedS + HEARTBEAT_S + 1);
  const ranOut = missing.filter((n) => !lost.includes(n));
  return { verdict: lost.length > 0 ? 'fail' : ranOut.length > 0 ? 'skip' : 'pass', lost, ranOut };
}

/** What to type to put a `/mule role` or `/mule element` choice back, from the "Now: ..." of its list. */
export function choiceWord(list: string, kind: 'role' | 'element'): string {
  const now = /Now: ([^.]+)\./.exec(list)?.[1]?.trim();
  if (!now || now.startsWith('automatic')) return 'auto';
  if (kind === 'role') return now.split(' ').at(-1)!;
  return /\b(slash|pierce|bludgeon|fire|frost|cold|acid|lightning|electric|nether)\w*/i.exec(now)?.[0] ?? 'auto';
}

/** The element a war projectile's name gives, or null for something that is not one. */
export function projectileElement(name: string): string | null {
  // The names of the war projectile weenies (ace_world_prod, the weenie type of Flame Bolt 1499).
  const of: Array<[RegExp, string]> = [[/^(Flame (Bolt|Blast|Burst|Bomb|Wave|Seeker|Grenade)|Spectral Flame)$/, 'fire'], [/^Frost (Bolt|Blast|Burst|Bomb|Wave)$/, 'cold'], [/^Acid (Stream|Bomb|Wave)$/, 'acid'], [/^Lightning (Bolt|Wave)$/, 'electric'], [/^(Shockwave|Shock Waves|Shock Bomb)$/, 'bludgeoning'], [/^Force (Bolt|Bomb|Wave|Ring)$/, 'piercing'], [/^(Whirling Blade|Blade (Bomb|Wave))$/, 'slashing']];
  return of.find(([re]) => re.test(name))?.[1] ?? null;
}

/** The value in the `@getproperty` answer about this object: '' when the property is not set (the line then ends at the "="),
 * null when no line answers. */
export function propertyValue(lines: readonly string[], guid: number, name: string): string | null {
  const re = new RegExp(`\\(${(guid >>> 0).toString(16)}\\): ${name.replace('.', '\\.')} =(.*)$`, 'i');
  const found = lines.map((l) => re.exec(l)?.[1]).find((v) => v !== undefined);
  return found === undefined ? null : found.trim();
}

// ---- live --------------------------------------------------------------------------------------------------------------------------

export interface WorldThing extends Place { guid: number; name: string; wcid: number; wielder: number; petOwner: number; itemType: number }

const OBJECTS_JS = `[...window.__ac.serverObjectManager.getAllObjects().values()].map((o) => { const p = (o.lastServerPosition && o.lastServerPosition.position) || o.position; return {
  guid: o.guid >>> 0, name: o.name || '', wcid: o.weenieClassId || 0, wielder: o.wielderId || 0, petOwner: o.petOwner || 0, itemType: o.itemType || 0,
  cell: p ? p.landblock >>> 0 : 0, x: p ? ((p.landblock >>> 24) & 255) * 192 + p.x : 0, y: p ? ((p.landblock >>> 16) & 255) * 192 + p.y : 0, z: p ? p.z : 0 }; })`;

export const things = (c: ReleaseClient): Promise<WorldThing[]> => c.evaluate<WorldThing[]>(OBJECTS_JS);

export async function me(c: ReleaseClient): Promise<Place & { guid: number; name: string; level: number; health: { current: number; max: number }; xpTotal?: number }> {
  return c.evaluate(`(() => { const s = window.__acAgent.self(); return { guid: s.guid, name: s.name, level: s.level, health: s.health, xpTotal: s.xp && s.xp.total, cell: parseInt(s.cell, 16) >>> 0, x: s.pos.x, y: s.pos.y, z: s.pos.z }; })()`);
}

export async function findMule(c: ReleaseClient): Promise<WorldThing | null> {
  const name = muleName((await c.self()).name);
  return (await things(c)).find((t) => t.wcid === MULE_WCID && t.name === name && t.cell !== 0) ?? null;
}

export async function appraise(c: ReleaseClient, guid: number): Promise<{ ok: boolean; text: string; spellIds: number[]; activeSpellIds: number[] }> {
  return c.evaluate(`(async () => { const r = await window.__acAgent.appraise(${guid >>> 0}, { quiet: true }); const d = r.data || {}; return { ok: !!r.ok, text: String(r.message || ''), spellIds: (d.spellIds || []).map((s) => s >>> 0), activeSpellIds: (d.activeSpellIds || []).map((s) => s >>> 0) }; })()`);
}

export async function health(c: ReleaseClient, guid: number): Promise<number | null> {
  const a = await appraise(c, guid);
  return a.ok ? healthValue(parseHealth(a.text)) : null;
}

/** Guids go to the page API as numbers: it reads a string as a name. */
export async function useOn(c: ReleaseClient, item: number, target: number): Promise<string> {
  return c.evaluate<string>(`(async () => (await window.__acAgent.useOn(${item >>> 0}, ${target >>> 0})).message)()`);
}

export async function useItem(c: ReleaseClient, guid: number): Promise<string> {
  return c.evaluate<string>(`(async () => (await window.__acAgent.use(${guid >>> 0})).message)()`);
}

/** `has created <name> (0x...)`: the ids `owner` made, from the Audit channel echo. */
export function createdLines(lines: readonly string[], owner: string): Array<{ name: string; guid: number }> {
  const out: Array<{ name: string; guid: number }> = [];
  for (const l of lines) {
    const m = /"(.+?) has created (.+?) \(0x([0-9A-Fa-f]{8})\)/.exec(l);
    if (m && m[1] === owner) out.push({ name: m[2]!, guid: parseInt(m[3]!, 16) >>> 0 });
  }
  return out;
}

/** `@create`: the new objects of that weenie (the server places them in front of you). A mule that is out may kill one at once, so what
 * was seen once stays counted, and the Audit echo counts too; a dead one comes back with its id and name only. */
export async function create(ctx: CaseContext, c: ReleaseClient, wcid: number, n = 1): Promise<WorldThing[]> {
  const before = new Set((await things(c)).map((t) => t.guid));
  const owner = (await c.self()).name;
  const got = new Map<number, WorldThing>();
  const mark = await c.mark();
  for (let i = 0; i < n; i++) {
    await c.send(`@create ${wcid}`, { timeoutMs: 1, quietMs: 1 });
    await c.waitFor(async () => {
      for (const t of await things(c)) if (t.wcid === wcid && !before.has(t.guid) && t.cell !== 0) got.set(t.guid, t);
      for (const m of createdLines(await c.linesSince(mark), owner)) if (!got.has(m.guid)) got.set(m.guid, { guid: m.guid, name: m.name, wcid, wielder: 0, petOwner: 0, itemType: 0, cell: 0, x: 0, y: 0, z: 0 });
      return got.size > i;
    }, 6000);
    await c.sleep(300);
  }
  ctx.require(got.size >= n, `@create ${wcid} gave ${got.size} of ${n}: ${(await c.linesSince(mark)).slice(-4).join(' | ')}`);
  return [...got.values()];
}

/** `/mule` commands share a short server cooldown ("too recently"): send again after it. */
export async function command(c: ReleaseClient, text: string, quietMs = 800): Promise<string[]> {
  let lines: string[] = [];
  for (let tries = 0; tries < 5; tries++) {
    lines = await c.send(text, { timeoutMs: 6000, quietMs });
    if (!lines.some((l) => /too recently/i.test(l))) return lines;
    await c.sleep(3000);
  }
  return lines;
}

/** `@delete` takes the selected object before the appraised one (AdminCommands.HandleDeleteSelected): send it only once the select
 * worked, and check the thing is gone. */
export async function remove(c: ReleaseClient, guid: number): Promise<void> {
  const here = async (): Promise<boolean> => (await things(c)).some((t) => t.guid === guid);
  for (let tries = 0; tries < 2 && await here(); tries++) {
    const selected = await c.evaluate<boolean>(`Promise.resolve(window.__acAgent.select(${guid >>> 0})).then((r) => !!(r && r.ok))`);
    if (!selected) break;
    await appraise(c, guid);
    await c.send('@delete', { timeoutMs: 2000, quietMs: 300 });
    await c.waitFor(async () => !(await here()), 5000);
  }
  if (await here()) throw new Error(`could not delete #${(guid >>> 0).toString(16)}`);
}

/** Appraise, and stop when no reply came: `@setproperty` and `@getproperty` act on the last appraised object. */
export async function aim(c: ReleaseClient, guid: number): Promise<string> {
  const a = await appraise(c, guid);
  if (!a.ok) throw new Error(`no appraisal reply for #${(guid >>> 0).toString(16)}: ${a.text}`);
  return a.text;
}

/** A property of an object by `@getproperty`: '' when it is not set. */
export async function property(c: ReleaseClient, guid: number, name: string): Promise<string> {
  await aim(c, guid);
  const mark = await c.mark();
  await c.send(`@getproperty ${name}`, { timeoutMs: 1, quietMs: 1 });
  let value: string | null = null;
  await c.waitFor(async () => (value = propertyValue(await c.linesSince(mark), guid, name)) !== null, 5000);
  if (value === null) throw new Error(`no answer to @getproperty ${name}`);
  return value;
}

/** Delete a pack item (an effigy: using it does not consume it). True when it is gone. */
export async function discard(c: ReleaseClient, guid: number): Promise<boolean> {
  const held = async (): Promise<boolean> => (await c.inventory()).some((i) => i.guid === guid);
  const selected = await c.evaluate<boolean>(`Promise.resolve(window.__acAgent.select(${guid >>> 0})).then((r) => !!(r && r.ok))`);
  if (!selected || !(await appraise(c, guid)).ok) return false;
  await c.send('@delete', { timeoutMs: 2000, quietMs: 300 });
  await c.waitFor(async () => !(await held()), 5000);
  return !(await held());
}

/** A pack item of `wcid`, made with `@ci` when none is held (`fresh`: always a new one). */
export async function ci(ctx: CaseContext, c: ReleaseClient, wcid: number, fresh = false): Promise<number> {
  const held = new Set((await c.inventory()).filter((i) => i.wcid === wcid).map((i) => i.guid));
  if (held.size > 0 && !fresh) return [...held][0]!;
  await c.send(`@ci ${wcid}`, { timeoutMs: 2500, quietMs: 400 });
  let got: number | undefined;
  await c.waitFor(async () => { got = (await c.inventory()).find((i) => i.wcid === wcid && !held.has(i.guid))?.guid; return got !== undefined; }, 6000);
  ctx.require(got !== undefined, `@ci ${wcid} put nothing in the pack`);
  return got!;
}

/** Setup 2: give the account's mule the look of creature `wcid` with a Beast Effigy. Gives the creature's name and the chat of the last use. */
export async function setLook(ctx: CaseContext, c: ReleaseClient, wcid: number): Promise<{ donor: string; said: string[] }> {
  await dismiss(c); // a mule that is out would kill the creature before the effigy reaches it
  const effigy = await ci(ctx, c, EFFIGY_WCID, true);
  const [donor] = await create(ctx, c, wcid);
  let mark = await c.mark();
  const said = await useOn(c, effigy, donor!.guid);
  await c.sleep(1500);
  const attune = await c.linesSince(mark);
  await remove(c, donor!.guid);
  const a = await appraise(c, effigy);
  if (!/Attuned to/.test(a.text)) await discard(c, effigy);
  ctx.require(/Attuned to/.test(a.text), `the effigy did not attune to ${wcid} (${donor!.name}): ${[said, ...attune].join(' | ').slice(0, 300)}`);
  await c.send('@setproperty PropertyInt.Structure 50', { timeoutMs: 2500, quietMs: 400 });
  mark = await c.mark();
  await useItem(c, effigy);
  await c.sleep(2000);
  const used = await c.linesSince(mark);
  if (!(await discard(c, effigy))) ctx.log(`the effigy used for ${wcid} could not be deleted`);
  return { donor: donor!.name, said: used };
}

/** Summon the fighting mule (`/mule`, outdoors away from the peaceful areas), waiting out the combat lockouts. */
export async function summon(ctx: CaseContext, c: ReleaseClient, settleMs = 1500): Promise<WorldThing> {
  let lines: string[] = [];
  for (let tries = 0; tries < 6; tries++) {
    const old = await findMule(c);
    lines = await command(c, '/mule');
    const wait = /(?:Try again in|You can summon it again) (\d+) second|can fight again in (\d+) second/.exec(lines.join(' | '));
    if (wait) { await c.sleep((Number(wait[1] ?? wait[2]) + 1) * 1000); continue; }
    if (/summoned .* too recently|too busy/i.test(lines.join(' '))) { await c.sleep(3000); continue; }
    let mule: WorldThing | null = null;
    await c.waitFor(async () => { mule = await findMule(c); return mule !== null && (old === null || mule.guid !== old.guid); }, 8000);
    if (mule) { await c.sleep(settleMs); return mule; }
    await c.sleep(3000);
  }
  ctx.require(false, `no mule appeared after /mule: ${lines.join(' | ') || 'no answer'}`);
  throw new Error('unreachable');
}

export async function dismiss(c: ReleaseClient): Promise<void> {
  await command(c, '/mule dismiss', 600);
  await c.waitFor(async () => (await findMule(c)) === null, 5000);
}

export async function damageFeed(c: ReleaseClient, on: boolean): Promise<void> {
  await c.send(`/summondamage ${on ? 'on' : 'off'}`, { timeoutMs: 3000, quietMs: 400 });
}

/** Wait until the mule has written `min` hit lines (or `ms` pass), then give them. */
export async function collectHits(c: ReleaseClient, since: number, min: number, ms: number): Promise<Hit[]> {
  const owner = (await c.self()).name;
  let hits: Hit[] = [];
  await c.waitFor(async () => { hits = muleHits(await c.linesSince(since), owner); return hits.length >= min; }, ms);
  return hits;
}

/** Run to a global point (the page walks there). */
export async function runTo(c: ReleaseClient, x: number, y: number, ms = 30_000, within = 2): Promise<string> {
  return c.evaluate<string>(`(async () => (await window.__acAgent.walkTo(${JSON.stringify(coordsOf(x, y))}, { timeoutMs: ${ms}, within: ${within}, avoidMonsters: false, stopOnAggro: false })).message)()`);
}

/** Dismiss first (`@smite all` would kill the mule too and start its 60 s block), then clear what is left. */
export async function sweep(c: ReleaseClient): Promise<void> {
  await dismiss(c);
  await c.send('@smite all', { timeoutMs: 3000, quietMs: 600 });
  await c.sleep(1500);
}

/** New objects (projectiles, mostly) and the mule's and your places, sampled in the page every 100 ms. */
export async function startSampler(c: ReleaseClient, muleGuid: number): Promise<void> {
  await c.evaluate(`(() => { clearInterval(window.__muleSampler && window.__muleSampler.id);
    const s = { seen: [], track: [], known: new Set([...window.__ac.serverObjectManager.getAllObjects().keys()].map((k) => k >>> 0)), n: 0 };
    s.id = setInterval(() => { const t = Math.round(performance.now()); const all = window.__ac.serverObjectManager.getAllObjects();
      for (const o of all.values()) { const g = o.guid >>> 0; if (s.known.has(g)) continue; s.known.add(g); if (s.seen.length < 4000) s.seen.push({ t, guid: g, name: o.name || '', wcid: o.weenieClassId || 0 }); }
      if (s.n++ % 2 === 0 && s.track.length < 3000) { const o = window.__ac.serverObjectManager.getObject(${muleGuid >>> 0}); const p = o && ((o.lastServerPosition && o.lastServerPosition.position) || o.position); const me = window.__acAgent.self();
        s.track.push({ t, mule: p ? { cell: p.landblock >>> 0, x: ((p.landblock >>> 24) & 255) * 192 + p.x, y: ((p.landblock >>> 16) & 255) * 192 + p.y, z: p.z } : null, me: { cell: parseInt(me.cell, 16) >>> 0, x: me.pos.x, y: me.pos.y, z: me.pos.z } }); } }, 100);
    window.__muleSampler = s; return true; })()`);
}

export async function readSampler(c: ReleaseClient): Promise<{ seen: Seen[]; track: Array<{ t: number; mule: Place | null; me: Place }> }> {
  return c.evaluate(`(() => { const s = window.__muleSampler; if (!s) return { seen: [], track: [] }; clearInterval(s.id); return { seen: s.seen, track: s.track }; })()`);
}

/** Qinxikit Island (portal 29785's destination): no placement and no generator in the landblock or the ones beside it (ace_world_prod). */
export const ARENA = { cell: 0x1048001d, x: 85.25, y: 108.1, z: 6.1 };

/** To the empty spot, with the safety that goes with it. */
export async function goToArena(ctx: CaseContext, c: ReleaseClient): Promise<void> {
  const to = ARENA;
  let lines: string[] = [];
  let there: boolean | null = null;
  // A new character can stand in the Training Academy, whose instance @teleloc stays in: the Marketplace recall gets it out.
  for (let tries = 0; tries < 2 && !there; tries++) {
    if (tries > 0) { await c.send('/mp', { timeoutMs: 3000, quietMs: 1000 }); await c.waitFor(async () => ((await c.self()).cell >>> 16) === 0x01f5, 35_000); await c.sleep(2500); }
    lines = await c.send(`@teleloc 0x${to.cell.toString(16)} ${to.x} ${to.y} ${to.z}`, { timeoutMs: 3000, quietMs: 500 });
    there = await c.waitFor(async () => ((await c.self()).cell >>> 16) === (to.cell >>> 16), 20_000);
  }
  ctx.require(there, `@teleloc to the arena did not arrive: ${lines.join(' | ') || 'no answer'}`);
  await c.sleep(4000);
}

// ---- case plumbing -------------------------------------------------------------------------------------------------------------------

const AUDIT = /on the Audit channel/;

/** A chat line or command; the answer joined to one string, the audit echo left out. */
export async function say(c: ReleaseClient, text: string, quietMs = 1200): Promise<string> {
  return (await command(c, text, quietMs)).filter((l) => !AUDIT.test(l)).map((l) => l.replace(/^\((system|other|channel|combat|magic)\) /, '')).join(' ');
}

/** Put the stock look back on the account's mule (the Bokrok Lugian effigy shares the default look and its progress). */
export async function stockLook(ctx: CaseContext, c: ReleaseClient): Promise<void> {
  const effigy = await ci(ctx, c, STOCK_EFFIGY_WCID);
  await useItem(c, effigy);
  await c.sleep(2000);
  await dismiss(c);
  if (!(await discard(c, effigy))) ctx.log('the stock effigy could not be deleted');
}

export async function setMuleLevel(c: ReleaseClient, wcid: number, level: number): Promise<string> {
  return say(c, `@mulelevel ${wcid} ${level}`, 1500);
}

/** The level `/mule status` gives the current look, or null. */
export async function muleLevel(c: ReleaseClient): Promise<number | null> {
  return parseStatus((await say(c, '/mule status', 1500)).split(/(?=Your )/))?.level ?? null;
}

type Who = 'staff' | 'plain';

/** Each switch below reads what it was, registers putting that back, then sets what the case needs. */
export async function summonDamageOn(ctx: CaseContext, who: Who = 'staff'): Promise<void> {
  const c = ctx[who];
  const was = /messages are (ON|OFF)/.exec(await say(c, '/summondamage', 800))?.[1];
  ctx.require(was, '/summondamage gave no state');
  ctx.restore(`summon damage messages ${was}`, (r) => damageFeed(r[who], was === 'ON'));
  await damageFeed(c, true);
}

export async function assistOn(ctx: CaseContext): Promise<void> {
  const was = /Pet assist is currently (on|off)/.exec(await say(ctx.staff, '/summonattackontarget', 800))?.[1];
  ctx.require(was, '/summonattackontarget gave no state');
  ctx.restore(`summon assist ${was}`, (r) => say(r.staff, `/summonattackontarget ${was}`, 600));
  await say(ctx.staff, '/summonattackontarget on', 600);
}

/** The staff character immortal for the case. */
export async function immortal(ctx: CaseContext): Promise<void> {
  const was = (await property(ctx.staff, (await me(ctx.staff)).guid, 'PropertyBool.Invincible')) === 'True';
  ctx.restore(`immortality ${was ? 'on' : 'off'}`, (r) => say(r.staff, `@neversaydie ${was ? 'on' : 'off'}`, 600));
  await say(ctx.staff, '@neversaydie on', 600);
}

/** Read the current look's role and element, and give an undo: call it at the end of the section, while that look is still on.
 * It also runs as a restore, for a case that stopped before it. */
export async function keepChoice(ctx: CaseContext, c: ReleaseClient): Promise<() => Promise<void>> {
  const roles = await say(c, '/mule role', 1200);
  const elements = await say(c, '/mule element', 1200);
  const look = /Your (.+?) mule /.exec(roles)?.[1];
  ctx.require(look, `/mule role named no look: ${roles}`);
  const role = choiceWord(roles, 'role'), element = choiceWord(elements, 'element');
  let done = false;
  const undo = async (on: ReleaseClient): Promise<void> => {
    if (done || !(await say(on, '/mule role', 1200)).includes(`Your ${look} mule`)) return;
    await say(on, `/mule role ${role}`);
    await say(on, `/mule element ${element}`);
    done = true;
  };
  ctx.restore(`${look} role ${role}, element ${element}`, (r) => undo(r.staff));
  return () => undo(c);
}

/** Every mule case starts here: the empty spot, no mule out, the damage feed on; all of it put back afterwards, the look included. */
export async function prepare(ctx: CaseContext, o: { changesLook?: boolean } = {}): Promise<void> {
  const staff = ctx.staff;
  await goToArena(ctx, staff);
  await dismiss(staff);
  await say(staff, '@smite all', 600);
  if (o.changesLook) ctx.restore('the stock mule look', (r) => stockLook(ctx, r.staff));
  // The monsters go for you as much as for the mule: immortal for the case (nothing about a mule depends on it).
  await immortal(ctx);
  ctx.restore('clear the arena', (r) => sweep(r.staff));
  await summonDamageOn(ctx);
}

/** A staff character that can cast war, life and creature spells: `@god` unless it already has such stats, undone afterwards. */
export async function ensureCaster(ctx: CaseContext): Promise<void> {
  if ((await me(ctx.staff)).health.max >= 50_000) return;
  await say(ctx.staff, '@god', 2000);
  ctx.restore('@ungod', (r) => say(r.staff, '@ungod', 2000));
  ctx.require(await ctx.staff.waitFor(async () => (await me(ctx.staff)).health.max >= 50_000, 8000), '@god did not take');
  await ctx.staff.sleep(2000);
}

/** The spell ids on a creature or item, from `@getenchantments` (Admin) on the appraised object. */
export async function enchantments(c: ReleaseClient, guid: number): Promise<number[]> {
  await aim(c, guid);
  return enchantmentIds(await say(c, '@getenchantments', 800));
}

/** One reading of the enchantments of the object already aimed at. The server answers in order, so the `@getproperty` answer marks
 * the end, and proves which object the reading was of: "no enchantment" writes nothing at all. */
export async function readDebuffs(c: ReleaseClient, guid: number): Promise<DebuffReading> {
  const mark = await c.mark();
  const sentT = await c.evaluate<number>('performance.now()');
  await c.send('@getenchantments', { timeoutMs: 1, quietMs: 1 });
  await c.send('@getproperty PropertyBool.Invincible', { timeoutMs: 1, quietMs: 1 });
  const end = new RegExp(`\\(${(guid >>> 0).toString(16)}\\): PropertyBool\\.Invincible`, 'i');
  let lines: Line[] = [];
  const done = await c.waitFor(async () => { lines = await timedLines(c, mark); return lines.some((l) => end.test(l.text)); }, 5000);
  if (done === null) throw new Error('no end marker after @getenchantments');
  const at = lines.findIndex((l) => end.test(l.text));
  return { sentT, gotT: lines[at]!.t, enchantments: parseEnchantments(lines.slice(0, at).map((l) => l.text).join('\n')) };
}


/** Casting asks for spell components, which a test character does not carry: off for the case, on again afterwards. */
export async function noComponents(ctx: CaseContext): Promise<void> {
  const NAME = 'PropertyBool.SpellComponentsRequired';
  const set = async (c: ReleaseClient, value: boolean): Promise<void> => {
    await aim(c, (await me(c)).guid);
    await say(c, `@setproperty ${NAME} ${value}`, 600);
  };
  const was = (await property(ctx.staff, (await me(ctx.staff)).guid, NAME)) !== 'False';
  ctx.restore(`spell components required: ${was}`, (r) => set(r.staff, was));
  await set(ctx.staff, false);
}

/** Change the look and end with no mule out, at the mule level asked for (put back afterwards). */
export async function takeLook(ctx: CaseContext, c: ReleaseClient, wcid: number, level?: number): Promise<string> {
  const { donor, said } = await setLook(ctx, c, wcid);
  await c.sleep(1000);
  await dismiss(c);
  const status = await say(c, '/mule status', 1500);
  ctx.require(status.includes(`Your ${donor} mule`), `the look ${wcid} (${donor}) did not take: ${[...said, status].join(' | ').slice(0, 300)}`);
  if (level !== undefined) {
    const before = parseStatus([status])?.level;
    const reply = await setMuleLevel(c, wcid, level);
    ctx.require(new RegExp(`-> ${level}\\.`).test(reply), `@mulelevel ${wcid} ${level}: ${reply}`);
    if (before !== undefined) ctx.restore(`mule level of ${wcid} back to ${before}`, async (r) => { await dismiss(r.staff); await setMuleLevel(r.staff, wcid, before); });
  }
  return status;
}

/** Give the monster a name of its own (the hit lines use it) and, with `resist`, make every hit on it weak so it lives. */
/** Monstrous Mite (4800+ health, level 135, no spell book): it lasts, and no projectile near it is anybody's but the mule's or yours. */
export const TOUGH = 25871;

export async function dress(c: ReleaseClient, guid: number, o: { name?: string; resist?: number; harmless?: boolean; still?: boolean }): Promise<void> {
  await aim(c, guid);
  if (o.harmless) { await say(c, '@setproperty PropertyFloat.DamageMod 0.01', 200); await say(c, '@setproperty PropertyInt.DamageRating -9900', 200); }
  if (o.still) await say(c, '@setproperty PropertyBool.AiImmobile true', 200);
  for (let tries = 0; o.name !== undefined && tries < 3; tries++) {
    if (tries > 0) await aim(c, guid);
    await say(c, `@setproperty PropertyString.Name ${o.name}`, 300);
    if ((await c.waitFor(async () => (await things(c)).some((t) => t.guid === guid && t.name === o.name), 3000)) !== null) break;
  }
  if (o.resist !== undefined) for (const t of ['Slash', 'Pierce', 'Bludgeon', 'Fire', 'Cold', 'Acid', 'Electric']) await say(c, `@setproperty PropertyFloat.Resist${t} ${o.resist}`, 200);
}

export interface Line { t: number; text: string }

/** Chat lines with the page's clock, so a hit can be set beside the cast that made it. */
export const timedLines = (c: ReleaseClient, since: number): Promise<Line[]> =>
  c.evaluate<Line[]>(`window.__acAgent.events(${Number(since)}).filter((e) => e.type === 'chat').map((e) => ({ t: Math.round(e.t ?? e.at ?? 0), text: e.text }))`);

// ---- the server log ------------------------------------------------------------------------------------------------------------------

/** Lines that name a mule and read like a fault but are known to be harmless. */
export const HARMLESS_LOG = [/World watchdog poll failed/];
const STAMP = /^\d{4}-\d\d-\d\d (\d\d):(\d\d):(\d\d)[,.](\d{3})/;

const stampMs = (record: string): number => {
  const m = STAMP.exec(record);
  return m ? ((Number(m[1]) * 60 + Number(m[2])) * 60 + Number(m[3])) * 1000 + Number(m[4]) : NaN;
};

/** Every ERROR, FATAL or exception record of a server log that names a mule: the record with the first of its stack, what the server
 * wrote in the second before it, and the mule's next [MULE CASTS] line (its look, role and level). */
export function muleFaults(log: string): string[] {
  const records: string[] = [];
  for (const line of log.split('\n')) {
    if (STAMP.test(line) || records.length === 0) records.push(line);
    else records[records.length - 1] += `\n${line}`;
  }
  return records.flatMap((r, i) => {
    if (!/ (ERROR|FATAL) *:|Exception/.test(r) || !/Mule/i.test(r) || HARMLESS_LOG.some((h) => h.test(r))) return [];
    const at = stampMs(r);
    const before = records.slice(Math.max(0, i - 8), i).filter((p) => at - stampMs(p) <= 1000 && !/SLOW_TICK/.test(p)).map((p) => p.split('\n')[0]!.slice(24, 200));
    const casts = records.slice(i + 1).find((p) => p.includes('[MULE CASTS]'));
    return [`${r.split('\n').slice(0, 5).map((l) => l.trim()).join(' / ')} || in the second before: ${before.join(' / ') || 'nothing'} || ${casts ? casts.split('\n')[0]!.slice(24) : 'no [MULE CASTS] line after it'}`];
  });
}

const serverLog = (): string | null => (process.env.AC_REALM_LOG ? readFileSync(process.env.AC_REALM_LOG, 'utf8') : null);

/** Every mule case: it fails when the server log of its time holds a fault that names a mule, however the case itself went. */
export function watched(kase: ReleaseCase): ReleaseCase {
  return {
    ...kase,
    async run(ctx: CaseContext) {
      const from = serverLog()?.length;
      try {
        await kase.run(ctx);
      } finally {
        if (from !== undefined) {
          const faults = muleFaults(serverLog()!.slice(from));
          ctx.check('no server exception or ERROR names a mule', faults.length === 0, faults.length === 0 ? 'none in the server log of this case' : `${faults.length}: ${faults[0]!.slice(0, 900)}`);
        } else ctx.log('the server log cannot be read here, so it was not searched for mule faults');
      }
    },
  };
}

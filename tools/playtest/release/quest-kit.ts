/**
 * Release check: the steps the mule, quest and magic cases share (C-1, C-3, I-6, M-11, Q-1 to Q-9). Uses the page's own agent API
 * through `evaluate`, so it works for every client, whatever its agent port can do.
 */
import { countWcid, firstMatch, type CaseContext, type ReleaseClient } from './lib.ts';
import { landblockOf, summon, teleloc, walkTo, type Spot } from './cases/common.ts';

export const OZAWA = 'Porter-Master Ozawa Nen'; // Content/placements/marketplace_mule_conversion.sql
export const BY_OZAWA: Spot = { cell: 0x01f50257, x: 27.4, y: -123.3, z: 6.005 };
export const MULE_LINE = /A mule cannot make quest progress\./;

export const q = (s: string): string => JSON.stringify(s);
export const guidArg = (guid: number): string => q(`#${(guid >>> 0).toString(16)}`);

/** The outdoor cell of a landblock-local point: what `@teleloc` wants when a placement row only names the landblock. */
export function outdoorCell(landblock: number, x: number, y: number): number {
  const i = (v: number): number => Math.min(7, Math.max(0, Math.floor(v / 24)));
  return ((landblock << 16) | (i(x) * 8 + i(y) + 1)) >>> 0;
}

/** The lines of a `/quest next` answer that name the current step (`[>]`) and the finished ones (`[x]`). */
export function questSteps(lines: readonly string[]): { current: string[]; done: string[] } {
  const trimmed = lines.map((l) => l.trim());
  return { current: trimmed.filter((l) => l.startsWith('[>]')), done: trimmed.filter((l) => /^\[[xX]\]/.test(l)) };
}

/** A call of the page's agent API that answers `{ ok, message }`. */
export async function api(c: ReleaseClient, expression: string): Promise<{ ok: boolean; message: string }> {
  const r = await c.evaluate<{ ok?: boolean; message?: string; text?: string } | undefined>(`(async () => window.__acAgent.${expression})()`);
  return { ok: !!r?.ok, message: r?.message ?? r?.text ?? '' };
}

/** Walk to a thing and use it; gives the chat that followed (waiting for `until`, else a quiet spell). */
export async function useThing(ctx: CaseContext, c: ReleaseClient, name: string, until?: RegExp, within = 2): Promise<{ lines: string[]; answer: string }> {
  ctx.require(await seen(c, name, 20_000), `${name} is not in view: ${(await nearby(c)).map((o) => o.name).join(', ')}`);
  await walkTo(ctx, c, name, within);
  await c.sleep(500);
  const since = await c.mark();
  const answer = (await api(c, `use(${q(name)})`)).message;
  if (until) return { lines: (await c.waitLine(until, since, 10_000)).lines, answer };
  await c.sleep(4000);
  return { lines: await c.linesSince(since), answer };
}

export interface Near { guid: number; name: string; kind?: string }
export function nearby(c: ReleaseClient, radius = 40): Promise<Near[]> {
  return c.evaluate<Near[]>(`window.__acAgent.observe({ radius: ${radius}, max: 120, full: true }).nearby.map((o) => ({ guid: o.guid, name: o.name, kind: o.kind }))`);
}

/** Wait until the thing is in view. */
export async function seen(c: ReleaseClient, name: string, ms = 15_000): Promise<boolean> {
  return (await c.waitFor(async () => (await nearby(c)).some((o) => o.name === name), ms)) !== null;
}

/** Staff goes to the spot and brings every other client of the case that is listed. */
export async function goTo(ctx: CaseContext, staff: ReleaseClient, spot: Spot, ...others: ReleaseClient[]): Promise<void> {
  await teleloc(ctx, staff, spot);
  for (const c of others) await summon(ctx, staff, c);
}

/** `@smite all` where nobody else stands: players not in `ours` within view stop it. */
export async function clearMonsters(ctx: CaseContext, staff: ReleaseClient, ours: readonly ReleaseClient[]): Promise<void> {
  const names = new Set([staff, ...ours].map((c) => c.name.replace(/^\+/, '')));
  const strangers = (await nearby(staff, 200)).filter((o) => o.kind === 'player' && !names.has(o.name.replace(/^\+/, '')));
  if (strangers.length > 0) return ctx.log(`  not smiting, others are here: ${strangers.map((o) => o.name).join(', ')}`);
  await staff.send('@smite all', { timeoutMs: 3000, quietMs: 500 });
}

/** Turn a new plain character into a mule at Ozawa (two Yes dialogs). It cannot be undone. Staff and it must already be there. */
export async function makeMule(ctx: CaseContext, mule: ReleaseClient): Promise<string[]> {
  await walkTo(ctx, mule, OZAWA);
  const since = await mule.mark();
  await api(mule, `use(${q(OZAWA)})`);
  const first = await mule.answerDialog('Yes', { timeoutMs: 15_000 });
  await mule.answerDialog('Yes', { timeoutMs: 15_000, after: first });
  const made = await mule.waitLine(/You are now a mule/, since, 10_000);
  ctx.require(made.line, `the character did not become a mule: ${made.lines.slice(-6).join(' | ')}`);
  await mule.sleep(1500);
  return mule.linesSince(since);
}

/** Staff selects a client's character (the target of `@qst`). */
export async function selectClient(ctx: CaseContext, staff: ReleaseClient, other: ReleaseClient): Promise<void> {
  const guid = (await other.self()).guid;
  const ok = await staff.waitFor(async () => staff.evaluate<boolean>(`!!window.__acAgent.select(${guidArg(guid)}).ok`), 6000);
  ctx.require(ok, `staff could not select ${other.name}`);
  await staff.sleep(800);
}

/** Staff examines a client's character, which is what `@setproperty` acts on. */
export async function appraiseClient(ctx: CaseContext, staff: ReleaseClient, other: ReleaseClient): Promise<string> {
  const guid = (await other.self()).guid;
  const r = await api(staff, `appraise(${guidArg(guid)})`);
  ctx.require(r.ok, `staff could not examine ${other.name}: ${r.message}`);
  await staff.sleep(800);
  return r.message;
}

/** `@grantxp <name>` until the character is at least `level`. */
export async function raiseLevel(ctx: CaseContext, staff: ReleaseClient, other: ReleaseClient, xp: number, level: number): Promise<number> {
  const lines = await staff.send(`@grantxp ${other.name} ${xp}`, { until: /experience granted|Usage|not found|not online/i, timeoutMs: 6000 });
  const reached = await other.waitFor(async () => (await other.self()).level >= level, 10_000);
  const now = (await other.self()).level;
  ctx.require(reached, `@grantxp did not bring ${other.name} to level ${level} (now ${now}): ${lines.join(' | ') || 'no answer'}`);
  return now;
}

export const landblock = async (c: ReleaseClient): Promise<number> => landblockOf((await c.self()).cell);
export const hex4 = (n: number): string => `0x${n.toString(16).toUpperCase().padStart(4, '0')}`;

/** Use something that should move the character, and wait for the landblock to change to `to`. */
export async function movedTo(c: ReleaseClient, to: number, ms = 20_000): Promise<boolean> {
  return (await c.waitFor(async () => (await landblock(c)) === to, ms)) !== null;
}

export async function held(c: ReleaseClient, wcid: number): Promise<number> {
  return countWcid(await c.inventory(), wcid);
}

export const tail = (lines: readonly string[], n = 4): string => lines.slice(-n).join(' | ') || 'nothing';
export const found = (lines: readonly string[], re: RegExp): string | null => firstMatch(lines, re) ?? null;

/**
 * Staff creates one of `wcid` and hands it to the plain character beside it, with a fresh item on every try: a give the server cuts
 * ("You have moved too far!", seen just after a teleport) can leave the old item listed but no longer givable.
 */
export async function receive(ctx: CaseContext, staff: ReleaseClient, plain: ReleaseClient, wcid: number): Promise<void> {
  const start = await held(plain, wcid);
  const tried = new Set<number>((await staff.inventory()).filter((i) => i.wcid === wcid).map((i) => i.guid));
  let last = '';
  for (let n = 0; n < 3; n++) {
    await staff.sleep(3000);
    await staff.send(`@ci ${wcid}`, { timeoutMs: 3000, quietMs: 600 });
    const item = await staff.waitFor(async () => (await staff.inventory()).find((i) => i.wcid === wcid && !tried.has(i.guid)), 6000);
    if (!item) { last = `@ci ${wcid} made no new item`; continue; }
    tried.add(item.guid);
    last = (await api(staff, `give(${guidArg(item.guid)}, ${q(plain.name)}, 1)`)).message;
    if (await plain.waitFor(async () => (await held(plain, wcid)) > start, 8000)) return;
  }
  ctx.require((await held(plain, wcid)) > start, `the staff could not hand item ${wcid} to ${plain.name}: ${last}`);
}

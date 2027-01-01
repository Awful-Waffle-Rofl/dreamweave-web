/**
 * Release check: the steps the mule, quest and magic cases share (C-1, C-3, I-6, M-11, Q-1 to Q-9). Uses the page's own agent API
 * through `evaluate`, so it works for every client, whatever its agent port can do.
 */
import { countWcid, firstMatch, type CaseContext, type ReleaseClient } from './lib.ts';
import { BY_OZAWA, OZAWA } from './prepare.ts';
import { landblockOf, summon, teleloc, walkTo, type Spot } from './cases/common.ts';

export const MULE_LINE = /A mule cannot make quest progress\./;

/** Only `realm.ts` sets this, for a server that lives as long as the job: server-wide changes and leftovers are harmless there. */
export const isPrivateServer = (env: Record<string, string | undefined> = process.env): boolean => !!env.AC_REALM_CONTROL;

export const q = (s: string): string => JSON.stringify(s);
/** The page API takes a guid as a number; a "#hex" string is matched as a name. */
export const guidArg = (guid: number): string => String(guid >>> 0);

/** The outdoor cell of a landblock-local point: what `@teleloc` wants when a placement row only names the landblock. */
export function outdoorCell(landblock: number, x: number, y: number): number {
  const i = (v: number): number => Math.min(7, Math.max(0, Math.floor(v / 24)));
  return ((landblock << 16) | (i(x) * 8 + i(y) + 1)) >>> 0;
}

/** The lines of a `/quest next` answer that name the current step (`[>]`) and the finished ones (`[x]`). */
export function questSteps(lines: readonly string[]): { current: string[]; done: string[] } {
  // Chat lines carry their channel ("(system) [>] ...").
  const trimmed = lines.map((l) => l.trim().replace(/^\([a-z]+\)\s*/i, ''));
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

/** The realm of the last `[REALM] id=N ...` line (RealmLine.cs), or null when there is none. */
export function realmId(lines: readonly string[]): number | null {
  const id = /\[REALM\] id=(\d+)/.exec(lines.filter((l) => l.includes('[REALM] id=')).at(-1) ?? '')?.[1];
  return id === undefined ? null : Number(id);
}

/** The server's own word for where the character is; the case is blocked when it is another realm. Returns that line. */
export async function requireRealm(ctx: CaseContext, c: ReleaseClient, realm: number): Promise<string> {
  const lines = await c.send('@realm', { until: /\[REALM\] id=/, timeoutMs: 6000 });
  ctx.require(realmId(lines) === realm, `${c.name} is not in realm ${realm}: ${found(lines, /\[REALM\]/) ?? tail(lines)}`);
  return found(lines.slice().reverse(), /\[REALM\] id=/)!;
}

/** A place and the realm its content is in: 0 the base world, 1 the realm of the Marketplace, the Drift and Marae Lassel. */
export type Place = Spot & { realm?: number };

const calmed = new WeakSet<CaseContext>();

/**
 * Monsters leave the staff character alone for the rest of the case. A ready-made staff character has a new character's health, what
 * stands at these places kills it, and a dead one answers from its lifestone, not from where the case put it.
 */
export async function calm(ctx: CaseContext, staff: ReleaseClient): Promise<void> {
  if (calmed.has(ctx)) return;
  // The flag is saved with the character, so a pool character left unattackable must show in the report.
  ctx.restore('staff attackable again', async (raw) => {
    const back = await raw.staff.send('@attackable on', { until: /attack you normally/i, timeoutMs: 5000 });
    if (!found(back, /attack you normally/i)) throw new Error(`@attackable on was not answered: ${tail(back)}`);
  });
  const said = await staff.send('@attackable off', { until: /only attack you if provoked/i, timeoutMs: 5000 });
  ctx.require(found(said, /only attack you if provoked/i), `@attackable off did not take: ${tail(said)}`);
  calmed.add(ctx);
}

/**
 * Staff goes to the spot in its realm and brings every other client of the case that is listed. `@teleloc` stays in the realm the
 * character is in (after `/mp` that is realm 1, where the base world's spawns are absent), so `@telerealm` sets it. It goes FIRST: a
 * realm change inside one landblock leaves the client's view of it stale (it then cannot see or select the character brought there),
 * and the `@teleloc` that follows loads the target landblock afresh. Each character's realm is then asked of the server.
 */
export async function goTo(ctx: CaseContext, staff: ReleaseClient, place: Place, ...others: ReleaseClient[]): Promise<void> {
  await calm(ctx, staff);
  const lines = await staff.send(`@telerealm ${place.realm ?? 0}`, { until: /Teleporting|Unknown realm/i, timeoutMs: 5000 });
  ctx.require(firstMatch(lines, /Teleporting to realm/i), `@telerealm ${place.realm ?? 0} did not take: ${tail(lines)}`);
  await staff.sleep(3000);
  await teleloc(ctx, staff, place);
  await staff.sleep(1500);
  await requireRealm(ctx, staff, place.realm ?? 0);
  for (const c of others) {
    await summon(ctx, staff, c);
    await requireRealm(ctx, c, place.realm ?? 0);
  }
}

/** `@smite all` where nobody else stands: players not in `ours` within view stop it. */
export async function clearMonsters(ctx: CaseContext, staff: ReleaseClient, ours: readonly ReleaseClient[]): Promise<void> {
  const names = new Set([staff, ...ours].map((c) => c.name.replace(/^\+/, '')));
  const strangers = (await nearby(staff, 200)).filter((o) => o.kind === 'player' && !names.has(o.name.replace(/^\+/, '')));
  if (strangers.length > 0) return ctx.log(`  not smiting, others are here: ${strangers.map((o) => o.name).join(', ')}`);
  await staff.send('@smite all', { timeoutMs: 3000, quietMs: 500 });
}

/** A new plain character becomes a mule at Ozawa Nen (two Yes dialogs), through the page's own use. It cannot be undone. */
export async function makeMuleHere(ctx: CaseContext, staff: ReleaseClient, mule: ReleaseClient): Promise<string[]> {
  await goTo(ctx, staff, { ...BY_OZAWA, realm: 1 }, mule);
  await mule.dismissPopups();
  await walkTo(ctx, mule, OZAWA);
  await mule.sleep(1500);
  const since = await mule.mark();
  await api(mule, `use(${q(OZAWA)})`);
  const first = await mule.answerDialog('Yes', { timeoutMs: 15_000 });
  await mule.answerDialog('Yes', { timeoutMs: 15_000, after: first });
  const made = await mule.waitLine(/You are now a mule/, since, 10_000);
  ctx.require(made.line, `the character did not become a mule: ${made.lines.slice(-6).join(' | ')}`);
  await mule.sleep(2000);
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


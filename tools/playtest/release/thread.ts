/**
 * Release check: the Thread helper. Get a gem, enter, read the entries left, leave, come back, end the run, press a fragment with a
 * Lure, place and list encounters, and measure where a Defense pillar's portals opened. Pure parsers first; commands and texts are from
 * ACE `aa9d936ae` (ThreadDungeonCommands.cs, ThreadDungeonGemHandler.cs, RawFragment.cs, FragmentPressStation.cs).
 */
import { execFileSync } from 'node:child_process';
import { Blocked, type CaseContext, type CaseClients, type ReleaseClient } from './lib.ts';
import { recall, teleloc, type Spot } from './cases/common.ts';
import { appraiseText, bool, setSettings, useOn, type Setting } from './event.ts';

export const WCID = { gem: 1003600, fragment: 1003615, press: 1003614, tradeNote: 20630, exitPortal: 1003601 } as const;
export const PILLARS: readonly number[] = [1007951, 1007952, 1007953, 1007954, 1007955];
export const PORTAL_LAYERS: readonly number[] = [1002644, 1002645];
/** Two metres east of the Fragment Press (Content/realms/driftnetwork_fragments.sql). */
export const BY_PRESS: Spot = { cell: 0x00070134, x: 58.8, y: -79.27, z: 0.005 };
export const MARKETPLACE = 0x01f5;

/** A portal's layers hang 5 m up (ThreadEncounterPortalWaves.PortalParts Dz) scaled by the dungeon portal scale 0.3 (encounters.json). */
export const LAYER_LIFT = 5 * 0.3;

export const ENTER_LINE = /opens a way into (.+?)\. It will bring you back (\d+) more time/;
export const REENTER_LINE = /You step back into (.+?)\. Entries left: (\d+)\./;
export const SHELTER_RETURN_LINE = /You left it for the World Event, so this return costs you nothing\./;
/** Every line that answers a gem use, good or bad. */
export const GEM_ANSWER = /opens a way into|You step back into|gathers you back|crumbles to dust|not enabled|does not answer|bound to another|no entries left|already inside|already closed|while in combat|from inside another|No dungeon answers/;

// ---- pure parsers -------------------------------------------------------------------------------------------------------------

export interface RunRow { instance: string; dungeon: string; owner: string; state: string }

/** The rows of `@dd list` (one chat line may hold several). */
export function parseRuns(lines: readonly string[]): RunRow[] {
  const out: RunRow[] = [];
  for (const line of lines.flatMap((l) => l.split('\n'))) {
    const m = /(0x[0-9A-F]{8}) (\S+) owner=(.+?) roster=\d+ (\w+)/.exec(line);
    if (m) out.push({ instance: m[1]!, dungeon: m[2]!, owner: m[3]!, state: m[4]! });
  }
  return out;
}

/** "Entries: N of M" out of a gem's appraisal. */
export function parseEntries(text: string): { have: number; of: number } | null {
  const m = /Entries:\s*(\d+) of (\d+)/.exec(text);
  return m ? { have: Number(m[1]), of: Number(m[2]) } : null;
}

/** "... at 0xCCCCCCCC (x, y, z) ..." as `@dd encounter place` answers. */
export function parsePointAt(text: string): Spot | null {
  const m = /at 0x([0-9A-F]{8}) \((-?[\d.]+), (-?[\d.]+), (-?[\d.]+)\)/.exec(text);
  return m ? { cell: parseInt(m[1]!, 16) >>> 0, x: Number(m[2]), y: Number(m[3]), z: Number(m[4]) } : null;
}

/** `@dd encounter list` shows this Lure as placed, on this row. The outcome can also be Returned, Lost or pending (ThreadDungeonRun_Lure.cs). */
export function lureHonoured(list: string, wcid: number, row: string): boolean {
  return new RegExp(`:${wcid} placed ${row} `).test(list);
}

/** Where a walk to a portal ended: a walk that never moved says nothing about the game, one that moved and stopped short does. */
export function walkVerdict(from: { x: number; y: number }, end: { x: number; y: number; z: number }, to: { x: number; y: number; z: number }): 'reached' | 'short' | 'never-moved' {
  if (Math.hypot(end.x - to.x, end.y - to.y) <= 2.5 && Math.abs(end.z - to.z) <= 2) return 'reached';
  return Math.hypot(end.x - from.x, end.y - from.y) < 1 ? 'never-moved' : 'short';
}

export function parseBankedNotes(lines: readonly string[]): number | null {
  for (const l of [...lines].reverse()) {
    const m = /Promissory Notes:\s*([\d,]+)/i.exec(l);
    if (m) return Number(m[1]!.replace(/,/g, ''));
  }
  return null;
}

export interface Obj { guid: number; name: string; wcid?: number; cell: number; x: number; y: number; z: number }
export interface Portal { cell: number; x: number; y: number; floorZ: number; layers: number }

/** The portal layers grouped into portals: layers within `span` metres on the ground belong to one. `floorZ` is the floor under them. */
export function groupPortals(objects: readonly Obj[], lift = LAYER_LIFT, span = 3): Portal[] {
  const groups: Obj[][] = [];
  for (const o of objects.filter((x) => x.wcid !== undefined && PORTAL_LAYERS.includes(x.wcid))) {
    const g = groups.find((m) => m.some((p) => Math.hypot(p.x - o.x, p.y - o.y) <= span && Math.abs(p.z - o.z) <= span));
    if (g) g.push(o); else groups.push([o]);
  }
  const mean = (g: Obj[], f: (o: Obj) => number): number => g.reduce((t, o) => t + f(o), 0) / g.length;
  const round = (n: number): number => Math.round(n * 100) / 100;
  return groups.map((g) => ({ cell: g[0]!.cell, x: round(mean(g, (o) => o.x)), y: round(mean(g, (o) => o.y)), floorZ: round(mean(g, (o) => o.z) - lift), layers: g.length }));
}

export interface PortalMeasure { portal: Portal; dz: number; fromPillar: number; fromExit: number | null }

const round1 = (n: number): number => Math.round(n * 10) / 10;

/** Each portal's height against the pillar's floor, its distance from the pillar and from the nearest exit (null: no exit seen). */
export function measurePortals(pillar: { x: number; y: number; z: number }, portals: readonly Portal[], exits: ReadonlyArray<{ x: number; y: number; z: number }>): PortalMeasure[] {
  return portals.map((p) => ({
    portal: p,
    dz: round1(p.floorZ - pillar.z),
    fromPillar: round1(Math.hypot(p.x - pillar.x, p.y - pillar.y)),
    fromExit: exits.length === 0 ? null : round1(Math.min(...exits.map((e) => Math.hypot(e.x - p.x, e.y - p.y, e.z - p.floorZ)))),
  }));
}

// ---- the client ---------------------------------------------------------------------------------------------------------------

export interface Where { cell: number; x: number; y: number; z: number }

/** The page's `where` is global map metres (192 m per landblock column and row); everything here is landblock-local. */
export function localOf(g: Where): Where {
  const cell = g.cell >>> 0;
  return { cell, x: g.x - ((cell >>> 24) & 0xff) * 192, y: g.y - ((cell >>> 16) & 0xff) * 192, z: g.z };
}

export const where = async (c: ReleaseClient): Promise<Where> => localOf(await c.evaluate<Where>('window.__acAgent.where()'));

export interface Seen { guid: number; name: string; wcid?: number; dist: number; bearing: number; dz: number }

/** An observed object's position from where the character stands: compass bearing (0 = +y, 90 = +x), ground distance, height. */
export function placeOf(me: Where, s: Seen): Obj {
  const a = (s.bearing * Math.PI) / 180;
  return { guid: s.guid >>> 0, name: s.name, ...(s.wcid !== undefined ? { wcid: s.wcid } : {}), cell: me.cell, x: me.x + s.dist * Math.sin(a), y: me.y + s.dist * Math.cos(a), z: me.z + s.dz };
}

/** What is in view within `radius` metres, placed to about 0.2 m (the bearing is whole degrees). `cell` is the observer's. */
export async function objects(c: ReleaseClient, radius = 100): Promise<Obj[]> {
  const got = await c.evaluate<{ me: Where; seen: Seen[] }>(`(() => { const a = window.__acAgent; const me = a.where();
    return { me, seen: a.observe({ radius: ${radius}, max: 500 }).nearby.map((o) => ({ guid: o.guid, name: o.name, wcid: o.wcid, dist: o.dist, bearing: o.bearing, dz: o.dz })) }; })()`);
  const me = localOf(got.me);
  return got.seen.map((s) => placeOf(me, s));
}

/** Settings change the whole server, which other jobs share on the owner's: only a private server (the release realm) may be changed. */
export async function serverSettings(ctx: CaseContext, list: readonly Setting[]): Promise<void> {
  ctx.require(process.env.AC_REALM_INFO, 'changes the whole server: private server only (AC_REALM_INFO unset)');
  await setSettings(ctx, list);
}

/** Threads (and the press) switched on, plus `more`; every value is put back after the case. Private server only. */
export async function ensureThreads(ctx: CaseContext, more: readonly Setting[] = []): Promise<void> {
  await serverSettings(ctx, [bool('dynamic_dungeons_enabled', true), bool('dynamic_dungeons_press_enabled', true), ...more]);
}

/** One new item of `wcid` in `c`'s pack that was not among `before`. */
export async function newItem(c: ReleaseClient, wcid: number | null, before: ReadonlySet<number>, ms = 10_000): Promise<{ guid: number; name: string; wcid?: number } | null> {
  return c.waitFor(async () => (await c.inventory()).find((i) => (wcid === null || i.wcid === wcid) && !before.has(i.guid)), ms);
}

export const pack = async (c: ReleaseClient): Promise<Set<number>> => new Set((await c.inventory()).map((i) => i.guid));

/** `@ci` one `wcid` into the staff pack and give its guid. */
export async function create(ctx: CaseContext, wcid: number): Promise<number> {
  const before = await pack(ctx.staff);
  const lines = await ctx.staff.send(`@ci ${wcid}`, { timeoutMs: 800, quietMs: 300 });
  const made = await newItem(ctx.staff, wcid, before);
  if (!made) throw new Blocked(`@ci ${wcid} put nothing in the staff pack: ${lines.slice(-2).join(' | ')}`);
  return made.guid;
}

export interface GemAsk { level: number; tier: number; mods: number; dungeon?: string }

/** `@dd give` by the staff to `to` (itself included); the new gem's guid. */
export async function giveGem(ctx: CaseContext, to: ReleaseClient, ask: GemAsk): Promise<number> {
  const before = await pack(to);
  const who = to === ctx.staff ? '' : ` any 3 "${to.name}"`;
  const dungeon = ask.dungeon ?? 'any';
  const lines = await ctx.staff.send(`@dd give ${ask.level} ${ask.tier} ${ask.mods} ${dungeon}${who}`, { until: /Gave .+ a Thread Gem|Usage|not online|no room|dd status/i, timeoutMs: 10_000 });
  const gem = await newItem(to, WCID.gem, before);
  if (!gem) throw new Blocked(`@dd give put no gem in ${to.name}'s pack: ${lines.slice(-3).join(' | ') || 'no answer'}`);
  return gem.guid;
}

/** The entries left on a gem, from a fresh appraisal. */
export async function entries(c: ReleaseClient, gem: number): Promise<number> {
  await c.sleep(600);
  const e = parseEntries(await appraiseText(c, gem));
  if (!e) throw new Blocked(`${c.name}'s gem shows no "Entries: N of M"`);
  return e.have;
}

export interface Entered { line: string; lines: string[] }

/** Use the gem and wait until the character stands inside. The answering line is the evidence; a refusal is Blocked. */
export async function enter(ctx: CaseContext, c: ReleaseClient, gem: number): Promise<Entered> {
  await c.dismissPopups();
  const from = (await where(c)).cell >>> 16;
  // Just after a recall the character is still in portal space and the use is refused ("You're too busy!"), so it is tried again.
  let got: { line: string | null; lines: string[] } = { line: null, lines: [] };
  for (let tries = 0; tries < 4; tries++) {
    await ctx.sleep(tries === 0 ? 3000 : 5000);
    const since = await c.mark();
    await c.evaluate(`(async () => { await window.__acAgent.combatMode('peace'); await window.__acAgent.use(${gem}); return true; })()`);
    got = await c.waitLine(GEM_ANSWER, since, 20_000);
    if (got.line || !got.lines.some((l) => /too busy|Portal Space/i.test(l))) break;
  }
  ctx.require(got.line && /opens a way into|You step back into|gathers you back/.test(got.line), `${c.name} did not get into the Thread: ${got.line ?? (got.lines.slice(-6).join(' | ') || 'no answer')}`);
  const moved = await c.waitFor(async () => (await where(c)).cell >>> 16 !== from, 40_000);
  ctx.require(moved !== null, `${c.name} never left landblock ${from.toString(16)} after: ${got.line}`);
  await c.sleep(5000);
  return { line: got.line!.replace(/^\(\w+\) /, ''), lines: got.lines };
}

/**
 * A character made for a run has not left the Training Academy, so the server refuses its recalls (Player_Location.cs RecallsDisabled).
 * The staff switches that off; call it while the character stands beside the staff.
 */
export async function allowRecalls(ctx: CaseContext, c: ReleaseClient): Promise<void> {
  ctx.require((await appraiseText(ctx.staff, c.name)) !== '', `the staff could not appraise ${c.name}`);
  await ctx.staff.send('@setproperty PropertyBool.RecallsDisabled false', { timeoutMs: 3000, quietMs: 500 });
}

/** Walk out the way a player does: `/mp` (a willing exit), answering "Leave anyway?" when the Thread asks. */
export async function leave(ctx: CaseContext, c: ReleaseClient): Promise<void> {
  const since = await c.mark();
  await c.send('/mp', { timeoutMs: 2000, quietMs: 500 });
  const out = await c.waitFor(async () => {
    if ((await c.dialogs()).some((d) => /Leave anyway/.test(d.text))) await c.answerDialog('Yes');
    return (await where(c)).cell >>> 16 === MARKETPLACE;
  }, 45_000);
  ctx.require(out !== null, `${c.name} did not leave the Thread with /mp: ${(await c.linesSince(since)).slice(-5).join(' | ')}`);
  await c.sleep(3000);
}

/** The live runs. A `@dd list` that gives no answer is Blocked, never "no runs". */
export async function runs(staff: ReleaseClient): Promise<RunRow[]> {
  const lines = await staff.send('@dd list', { until: /owner=|No live runs/, timeoutMs: 8000 });
  if (!lines.some((l) => /owner=|No live runs/.test(l))) throw new Blocked(`@dd list gave no answer: ${lines.slice(-3).join(' | ') || 'nothing'}`);
  return parseRuns(lines);
}

/** The one live run `owner` holds, or null. */
export async function runOf(staff: ReleaseClient, owner: string): Promise<RunRow | null> {
  return (await runs(staff)).find((r) => r.owner === owner) ?? null;
}

export async function endRunsOf(staff: ReleaseClient, owners: readonly string[]): Promise<void> {
  for (const r of await runs(staff)) {
    if (owners.includes(r.owner)) await staff.send(`@dd end ${r.instance}`, { until: /Ended|No such/, timeoutMs: 8000 });
  }
}

/** Register the end of every run these characters own. Call before the first gem is used. */
export function endAfter(ctx: CaseContext, who: readonly ReleaseClient[]): void {
  const names = who.map((c) => c.name);
  ctx.restore('no Thread left open', async (c: CaseClients) => endRunsOf(c.staff, names));
}

export async function encounterPlace(staff: ReleaseClient, kind: string): Promise<string> {
  const re = /Queued |No point fits|not finished populating|Stand inside|registered|Could not queue|No live run/;
  const lines = await staff.send(`@dd encounter place ${kind}`, { until: re, timeoutMs: 10_000 });
  return lines.filter((l) => re.test(l)).join(' | ') || lines.slice(-3).join(' | ') || 'no answer';
}

/** `@dd encounter list` for the run the staff stands in, as one text. */
export async function encounterList(staff: ReleaseClient): Promise<string> {
  const lines = await staff.send('@dd encounter list', { until: /Placed:|Stand inside/, timeoutMs: 10_000 });
  return lines.join('\n');
}

/** The server's own line about a pillar's portals, out of `@dd encounter list` (DefenseEncounterType.OpenPortals). */
export function parseOpened(list: string): { portals: number; layers: number; line: string } | null {
  const m = /(\d+) portal\(s\) opened \((\d+) layer\(s\)[^)\n]*\)/.exec(list);
  return m ? { portals: Number(m[1]), layers: Number(m[2]), line: m[0] } : null;
}

function placements(where: string): Spot[] {
  const mysql = process.env.AC_REALM_MYSQL;
  if (!mysql) return [];
  const q = `SELECT li.obj_Cell_Id, li.origin_X, li.origin_Y, li.origin_Z FROM ace_world.landblock_instance li JOIN ace_world.weenie w ON w.class_Id = li.weenie_Class_Id WHERE ${where}`;
  const out = execFileSync(mysql, ['-N', '-B', '-e', q], { encoding: 'utf8' });
  return out.split('\n').filter(Boolean).map((l) => { const [cell, x, y, z] = l.split('\t').map(Number); return { cell: cell!, x: x!, y: y!, z: z! }; });
}

/** The places of a landblock's own objects, from the private server's world database; none off a private server. */
export function landblockPoints(landblock: number): Spot[] {
  return placements(`(li.obj_Cell_Id >> 16) = ${landblock}`);
}

/** Where a landblock's own portals stand (weenie type 7): the places a dungeon Thread puts its exit portals. */
export function portalPlacements(landblock: number): Spot[] {
  return placements(`(li.obj_Cell_Id >> 16) = ${landblock} AND w.type = 7`);
}

/** The points a portal can be at: 6 to 30 m from the pillar, nearest first, one per 3 m. */
export function aroundPillar(points: readonly Spot[], pillar: { x: number; y: number; z: number }): Spot[] {
  const far = (p: Spot): number => Math.hypot(p.x - pillar.x, p.y - pillar.y, p.z - pillar.z);
  const out: Spot[] = [];
  for (const p of [...points].filter((q) => far(q) >= 6 && far(q) <= 30).sort((a, b) => far(a) - far(b))) {
    if (!out.some((o) => Math.hypot(o.x - p.x, o.y - p.y, o.z - p.z) < 3)) out.push(p);
  }
  return out;
}

/** Staff goes to the Fragment Press in the Drift Network. */
export async function toPress(ctx: CaseContext): Promise<number> {
  await recall(ctx, ctx.staff, '/dn', 0x0007);
  await teleloc(ctx, ctx.staff, BY_PRESS);
  const press = await ctx.staff.waitFor(async () => (await objects(ctx.staff, 30)).find((o) => o.wcid === WCID.press), 15_000);
  ctx.require(press, 'no Fragment Press in sight in the Drift Network');
  return press!.guid;
}

/**
 * The staff makes a fragment, loads the Lure on it (the FRAGMENT is used on the Lure: a Lure itself is not usable) and presses it for
 * one Trade Note. Gives the gem and the two lines that answered. Call `toPress` first.
 */
export async function pressGem(ctx: CaseContext, press: number, lureWcid: number): Promise<{ gem: number; loaded: string; pressed: string }> {
  const staff = ctx.staff;
  const lure = await create(ctx, lureWcid);
  const fragment = await create(ctx, WCID.fragment);
  await create(ctx, WCID.tradeNote);
  let since = await staff.mark();
  await useOn(staff, fragment, lure);
  const taken = await staff.waitFor(async () => !(await staff.inventory()).some((i) => i.guid === lure), 10_000);
  const loaded = (await staff.linesSince(since)).join(' | ');
  ctx.require(taken !== null, `the fragment did not take Lure ${lureWcid}: ${loaded || 'no answer'}`);
  await staff.sleep(1500);
  const before = await pack(staff);
  since = await staff.mark();
  await useOn(staff, fragment, press);
  const gem = await newItem(staff, WCID.gem, before, 20_000);
  const pressed = (await staff.linesSince(since)).join(' | ');
  ctx.require(gem, `the Fragment Press gave no gem: ${pressed || 'no answer'}`);
  await staff.sleep(1500);
  return { gem: gem!.guid, loaded, pressed };
}

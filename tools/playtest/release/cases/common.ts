/** Release check: the steps several cases share (staff moves, hands items over, brings the plain character). Plain staff commands only, no `/test`. */
import { countWcid, firstMatch, type CaseContext, type ReleaseClient } from '../lib.ts';

export const landblockOf = (cell: number): number => cell >>> 16;
const hex = (n: number, width = 8): string => `0x${(n >>> 0).toString(16).toUpperCase().padStart(width, '0')}`;

export interface Spot { cell: number; x: number; y: number; z: number }

async function waitLandblock(c: ReleaseClient, landblock: number, ms: number): Promise<boolean> {
  return (await c.waitFor(async () => landblockOf((await c.self()).cell) === landblock, ms)) !== null;
}

/** `@teleloc` (staff only): the case is blocked when the character does not arrive. */
export async function teleloc(ctx: CaseContext, c: ReleaseClient, to: Spot): Promise<void> {
  const lines = await c.send(`@teleloc ${hex(to.cell)} ${to.x} ${to.y} ${to.z}`, { timeoutMs: 3000, quietMs: 500 });
  ctx.require(await waitLandblock(c, landblockOf(to.cell), 20_000), `@teleloc to ${hex(to.cell)} did not arrive: ${lines.join(' | ') || 'no answer'}`);
  await c.sleep(2500);
}

/**
 * A recall (`/mp`, `/dn`): it takes several seconds, and it also sets the realm a later `@teleloc` stays in. Asked again while the server says
 * the character is too busy. From inside the same landblock only the portal space shows that it happened: a `@teleloc` sent before that would
 * be undone by the recall.
 */
export async function recall(ctx: CaseContext, c: ReleaseClient, command: string, landblock: number): Promise<void> {
  // The server refuses `/dn` from inside landblock 0x0007, which the Town Network of the other realm shares: go out first.
  if (command === '/dn' && landblockOf((await c.self()).cell) === landblock) await recall(ctx, c, '/mp', 0x01f5);
  let there = false;
  let lines: string[] = [];
  for (let tries = 0; ; tries++) {
    // Read before every try: a recall that an earlier step left pending can land between two of them.
    there = landblockOf((await c.self()).cell) === landblock;
    lines = await c.send(command, { timeoutMs: 3000, quietMs: 1000 });
    if (tries === 6 || !lines.some((l) => /You're too busy!/.test(l))) break;
    await c.sleep(3000);
  }
  if (there) {
    // Marked after the send: this recall lands many seconds later, and a portal line before that belongs to an earlier one.
    const portal = await c.waitLine(/In Portal Space/, await c.mark(), 35_000);
    ctx.require(portal.line, `${command} from inside landblock ${hex(landblock, 4)} did not happen: ${[...lines, ...portal.lines].slice(-6).join(' | ') || 'no answer'}`);
  }
  ctx.require(await waitLandblock(c, landblock, 35_000), `${command} did not arrive in landblock ${hex(landblock, 4)}: ${lines.join(' | ') || 'no answer'}`);
  await c.sleep(2500);
}

/** Staff brings the plain character to where the staff stands. */
export async function summon(ctx: CaseContext, staff: ReleaseClient, plain: ReleaseClient): Promise<void> {
  const landblock = landblockOf((await staff.self()).cell);
  const lines = await staff.send(`@teletome ${plain.name}`, { timeoutMs: 3000, quietMs: 500 });
  ctx.require(await waitLandblock(plain, landblock, 20_000), `@teletome ${plain.name} did not bring them: ${lines.join(' | ') || 'no answer'}`);
  await plain.sleep(3000);
}

/** `@ci` one item at a time until the staff character holds `n` of `wcid`. */
export async function ensureHeld(ctx: CaseContext, staff: ReleaseClient, wcid: number, n: number): Promise<void> {
  for (let tries = 0; tries < n + 3; tries++) {
    const have = await staff.count(wcid);
    if (have >= n) return;
    await staff.send(`@ci ${wcid}`, { timeoutMs: 2000, quietMs: 300 });
    await staff.waitFor(async () => (await staff.count(wcid)) > have, 5000);
  }
  ctx.require((await staff.count(wcid)) >= n, `@ci ${wcid} did not put ${n} in the staff pack (holds ${await staff.count(wcid)})`);
}

/** The page's own give, with an amount: one of the carried items of `wcid` to `target` (a name). Gives the page's answer text. */
export async function giveOne(from: ReleaseClient, wcid: number, target: string): Promise<string> {
  const item = (await from.inventory()).find((i) => i.wcid === wcid);
  if (!item) return `no item ${wcid} in the pack`;
  // The page API takes a guid as a number; a "#hex" string is matched as a name.
  const r = await from.evaluate<{ ok: boolean; message: string }>(`window.__acAgent.give(${item.guid}, ${JSON.stringify(target)}, 1)`);
  return r.message;
}

/** An attuned item cannot be given: staff clears it on the item `giveOne` takes next (`@setproperty` acts on the last appraised object). */
async function unbind(staff: ReleaseClient, wcid: number): Promise<void> {
  const item = (await staff.inventory()).find((i) => i.wcid === wcid);
  if (!item) return;
  await staff.evaluate(`window.__acAgent.appraise(${item.guid})`);
  await staff.send('@setproperty PropertyInt.Attuned 0', { timeoutMs: 2000, quietMs: 500 });
}

/** Staff creates `n` of `wcid` and hands them to the plain character, which must be beside it. */
export async function handOver(ctx: CaseContext, staff: ReleaseClient, plain: ReleaseClient, wcid: number, n = 1): Promise<void> {
  const start = await plain.count(wcid);
  let last = '';
  for (let tries = 0; tries < n + 3; tries++) {
    const have = await plain.count(wcid);
    if (have >= start + n) return;
    await ensureHeld(ctx, staff, wcid, 1);
    last = await giveOne(staff, wcid, plain.name);
    if (/can't be given/i.test(last)) {
      await unbind(staff, wcid);
      last = await giveOne(staff, wcid, plain.name);
    }
    await plain.waitFor(async () => (await plain.count(wcid)) > have, 4000);
  }
  ctx.require(countWcid(await plain.inventory(), wcid) >= start + n, `the staff could not hand item ${wcid} to ${plain.name}: ${last}`);
}

/** Walk to a thing by name; the case is blocked when it is not there. */
export async function walkTo(ctx: CaseContext, c: ReleaseClient, name: string, within = 2): Promise<void> {
  // A landblock that has just loaded takes some seconds to show its objects.
  let r = await c.agent.walkTo(name, { within, timeoutS: 30 });
  for (let tries = 0; !r.ok && /no object matching/i.test(r.text) && tries < 8; tries++) {
    await c.sleep(2500);
    r = await c.agent.walkTo(name, { within, timeoutS: 30 });
  }
  ctx.require(r.ok, `could not walk to ${name}: ${r.text}`);
}

/** A line matching `re` among `lines`, or the lines themselves as the evidence of its absence. */
export const lineEvidence = (lines: readonly string[], re: RegExp): { ok: boolean; evidence: string } => {
  const hit = firstMatch(lines, re);
  return hit !== undefined ? { ok: true, evidence: hit } : { ok: false, evidence: `no line matched ${re}; got: ${lines.slice(-6).join(' | ') || 'nothing'}` };
};

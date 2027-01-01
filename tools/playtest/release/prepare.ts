/**
 * Release check: makes the opened characters what their specs ask for, before the case runs: level (staff `@grantxp`), mule (Porter-Master
 * Ozawa Nen), allegiance (the client's own swear, accepted by the patron). A step that does not take is Blocked.
 */
import { Blocked, type CaseContext, type ReleaseClient, type ResolvedSpec } from './lib.ts';
import { recall, summon, teleloc, walkTo, type Spot } from './cases/common.ts';

export const OZAWA = 'Porter-Master Ozawa Nen'; // Content/placements/marketplace_mule_conversion.sql
export const BY_OZAWA: Spot = { cell: 0x01f50257, x: 27.4, y: -123.3, z: 6.005 };

export interface PrepareIo {
  /** Total experience a character has on reaching `level`. */
  xpForLevel(level: number): Promise<bigint>;
}

async function raise(ctx: CaseContext, c: ReleaseClient, level: number, io: PrepareIo): Promise<void> {
  if ((await c.self()).level >= level) return;
  const lines = await ctx.staff.send(`@grantxp ${c.name} ${await io.xpForLevel(level)}`, { until: /granted|Usage|not found|Unknown/i, timeoutMs: 8000 });
  const ok = await c.waitFor(async () => (await c.self()).level >= level, 20_000);
  ctx.require(ok !== null, `@grantxp did not raise ${c.name} to level ${level} (is ${(await c.self()).level}): ${lines.join(' | ') || 'no answer'}`);
  ctx.log(`  ${c.name} raised to level ${(await c.self()).level}`);
}

/** Two Yes/No dialogs in a row. It cannot be undone. */
export async function makeMule(ctx: CaseContext, c: ReleaseClient): Promise<void> {
  await recall(ctx, ctx.staff, '/mp', 0x01f5);
  await teleloc(ctx, ctx.staff, BY_OZAWA);
  await summon(ctx, ctx.staff, c);
  await c.dismissPopups();
  // The walk to him can end against a wall corner with no dialog: walk closer and use him again.
  let since = 0;
  let first: string | null = null;
  for (let tries = 1; first === null; tries++) {
    await walkTo(ctx, c, OZAWA, 1.5);
    since = await c.mark();
    await c.agent.use(OZAWA);
    try { first = await c.answerDialog('Yes', { timeoutMs: 10_000 }); } catch (e) { if (tries >= 3) throw e; await summon(ctx, ctx.staff, c); }
  }
  await c.answerDialog('Yes', { timeoutMs: 15_000, after: first });
  const made = await c.waitLine(/You are now a mule/, since, 10_000);
  ctx.require(made.line, `${c.name} did not become a mule: ${made.lines.slice(-6).join(' | ')}`);
  ctx.log(`  mule: ${made.line}`);
}

async function swear(ctx: CaseContext, vassal: ReleaseClient, patron: ReleaseClient): Promise<void> {
  if (patron.role === 'staff') await summon(ctx, patron, vassal);
  else {
    await recall(ctx, ctx.staff, '/mp', 0x01f5);
    await summon(ctx, ctx.staff, patron);
    await summon(ctx, ctx.staff, vassal);
  }
  await vassal.dismissPopups();
  await patron.dismissPopups();
  const since = await vassal.mark();
  const asked = await vassal.evaluate<{ ok: boolean; message: string }>(`window.__acAgent.swearAllegiance(${JSON.stringify(patron.name)})`);
  if (!asked.ok) throw new Blocked(`${vassal.name} could not swear to ${patron.name}: ${asked.message}`);
  await patron.answerDialog('Yes', { timeoutMs: 20_000 });
  const bare = patron.name.replace(/^\+/, '');
  const sworn = await vassal.waitFor(async () => (await vassal.evaluate<string>('window.__acAgent.allegiance()')).includes(bare), 15_000);
  ctx.require(sworn !== null, `${vassal.name} is not sworn to ${patron.name}: ${(await vassal.linesSince(since)).slice(-4).join(' | ')}`);
  ctx.log(`  ${vassal.name} is sworn to ${patron.name}`);
}

export async function prepareClients(ctx: CaseContext, specs: readonly ResolvedSpec[], io: PrepareIo): Promise<void> {
  for (const s of specs) if (s.level !== undefined) await raise(ctx, ctx.client(s.as), s.level, io);
  for (const s of specs) {
    const c = ctx.client(s.as);
    if (s.mule && !c.raw.ready?.mule) await makeMule(ctx, c);
  }
  for (const s of specs) if (s.allegianceWith !== undefined) await swear(ctx, ctx.client(s.as), ctx.client(s.allegianceWith));
}

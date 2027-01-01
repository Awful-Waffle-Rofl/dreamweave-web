/**
 * Release check: Proving Grounds (Speed) claims, for P-1 and P-2. The recorded best time is set by staff (the plan's note), so the three
 * payments are proven without playing the course. Content/placements/proving_grounds_speed_surface.sql places the portal and Odda Cray.
 */
import { appraiseText } from './event.ts';
import type { CaseContext, ReleaseClient } from './lib.ts';
import { recall, summon, teleloc, walkTo, type Spot } from './cases/common.ts';

export const ODDA = 'Pace-Master Odda Cray';
export const PORTAL = 'Proving Grounds (Speed)';
export const BY_ODDA: Spot = { cell: 0x01f5015d, x: 99.5, y: -88.5, z: -30 };
const NOTE = 20630;
/** The three tiers give 10, 25 and 100 Trade Notes (weenie 1003002): only all three once each make 135. */
const PAID_IN_ALL = 10 + 25 + 100;

export interface Season { id: number; name: string; month: string; marks: [string, string, string]; timeCenti: number }

/** The marks Odda Cray named as paid, in the order said. Each of the three tiers has its own wording after "Under m:ss.". */
export function paidMarks(lines: readonly string[]): string[] {
  return lines.map((l) => /Under (\d+:\d\d)\. (?:That is a mark, and marks are paid|You have stopped reading the walls|There is no line under that one)/.exec(l)?.[1]).filter((m): m is string => !!m);
}

/** Odda Cray's answer to a claimant who has had all three: silence or any other line is not it. */
export function paidOutAnswer(lines: readonly string[]): string | null {
  return lines.find((l) => /Odda Cray tells you, "You have taken the whole ledger/.test(l)) ?? null;
}

/** A season id ends in the UTC month it is served in (season * 1000000 + yyyyMM): is that `now`? */
export function seasonIsNow(id: number, now: Date): boolean {
  return id % 1_000_000 === now.getUTCFullYear() * 100 + now.getUTCMonth() + 1;
}

export async function activeSeason(staff: ReleaseClient): Promise<string> {
  const lines = await staff.send('@speedseason', { until: /Next scheduled season/, timeoutMs: 8000 });
  return lines.join('\n');
}

const talk = async (ctx: CaseContext, plain: ReleaseClient): Promise<string[]> => {
  const since = await plain.mark();
  await walkTo(ctx, plain, ODDA);
  await plain.agent.use(ODDA);
  // He speaks and pays in steps, slower on a busy PC: read until he has answered and nothing new has come for 6 s.
  await plain.waitLine(/Odda Cray tells you/, since, 30_000);
  let heard = -1;
  for (let tries = 0; tries < 10; tries++) {
    const count = (await plain.linesSince(since)).length;
    if (count === heard) break;
    heard = count;
    await ctx.sleep(6000);
  }
  await plain.dismissPopups();
  return plain.linesSince(since);
};

/** Staff and the plain character to Odda Cray; the season is shown, the claim paid once per mark, and the portal starts the clock. */
export async function claimRun(ctx: CaseContext, season: Season): Promise<void> {
  const { staff, plain } = ctx;
  ctx.require(seasonIsNow(season.id, new Date()), `the case expects season id ${season.id} (${season.month}, UTC); the server serves this month's`);
  await recall(ctx, staff, '/mp', 0x01f5);
  await teleloc(ctx, staff, BY_ODDA);
  await summon(ctx, staff, plain);
  await plain.dismissPopups();

  const shown = await activeSeason(staff);
  const active = /Active season: id (\d+) - (.+)/.exec(shown);
  ctx.check(`@speedseason shows id ${season.id}, ${season.name}`, Number(active?.[1]) === season.id && active?.[2]?.trim() === `${season.name} (${season.month})`, active?.[0] ?? shown.slice(0, 300));

  ctx.require((await appraiseText(staff, plain.name)) !== '', `the staff could not appraise ${plain.name}`);
  await staff.send(`@setproperty PropertyInt.SpeedChallengeSeasonId ${season.id}`, { timeoutMs: 3000, quietMs: 500 });
  await staff.send(`@setproperty PropertyInt64.BestSpeedRunCenti ${season.timeCenti}`, { timeoutMs: 3000, quietMs: 500 });

  const had = await plain.count(NOTE);
  const first = await talk(ctx, plain);
  const paid = paidMarks(first);
  const after = await plain.count(NOTE);
  ctx.check(`he pays under ${season.marks.join(', ')} once each`, paid.join(',') === season.marks.join(',') && after - had === PAID_IN_ALL,
    `paid marks said: ${paid.join(', ') || 'none'}; Trade Notes ${had} -> ${after} (+${after - had}; the tiers give 10, 25 and 100 = ${PAID_IN_ALL}); ${first.filter((l) => /Odda|mark|pay|ledger|Under|Nothing/i.test(l)).slice(0, 8).join(' | ').slice(0, 600)}`);
  const again = await talk(ctx, plain);
  const more = await plain.count(NOTE);
  const done = paidOutAnswer(again);
  ctx.require(done, `Odda Cray did not give his paid-out answer the second time: ${again.slice(-4).join(' | ').slice(0, 300) || 'no line'}`);
  ctx.check('then he stops paying', paidMarks(again).length === 0 && more === after, `second visit: ${paidMarks(again).length} payments, Trade Notes ${after} -> ${more}; ${done!.slice(0, 200)}`);
  ctx.person('the claim and the season stamps stay on the character: on a server that is kept, undo them with "@resetspeedboard" and "/rewardclaim"');

  const since = await plain.mark();
  await walkTo(ctx, plain, PORTAL);
  await plain.agent.use(PORTAL);
  const begun = await plain.waitLine(/Your time starts now\./, since, 25_000);
  ctx.check('the portal starts the clock: "Your time starts now."', begun.line !== null, begun.line ?? `not said: ${begun.lines.slice(-5).join(' | ') || 'no line'}`);
  ctx.person(`run the ${season.name} course from the portal to the claim: "Objective complete! Your time: ...", the run on "/top speed", and the run counting toward the marks`);
  await ctx.sleep(4000);
  await plain.send('/mp', { timeoutMs: 3000, quietMs: 500 });
}

/**
 * Q-7: directions respect what you may use (ACE #2925, #2957). The plan pins three spots inside dungeons, which the server refuses
 * (Pins/PinPlaceRule.cs), so each place is reached by a quest step that lies in it (Content/quest-guides), asked with `/navto quest` from realm 0.
 * A new character, because staff can switch portal rules off.
 */
import type { CaseContext, ReleaseCase } from '../lib.ts';
import { firstMatch } from '../lib.ts';
import { holtburgRealm0, qst, realmOf, row, target } from '../quests.ts';
import { xpForLevel } from '../dat.ts';
import { summon } from './common.ts';

const ROUTE = /^\d+\/\d+ /;
const NO_ROUTE = /No route found\./;

/** Puts the character on the step and proves it: `current` is a piece of that step's text, without which a missing step would read as a fault. */
async function onStep(ctx: CaseContext, guide: string, stamps: string[], current: string): Promise<string | null> {
  await ctx.plain.send('/quest untrack', { timeoutMs: 3000, quietMs: 500 });
  await target(ctx);
  for (const s of stamps) { const bad = await qst(ctx.staff, 'stamp', s); if (bad) return bad; }
  const tracked = await ctx.plain.send(`/quest track ${guide}`, { until: /Tracking:|No quest|locked|can only|requires|needs|not /i, timeoutMs: 6000 });
  if (!tracked.some((l) => l.includes('Tracking:'))) return `could not track ${guide}: ${tracked.slice(-3).join(' | ') || 'no answer'}`;
  const since = await ctx.plain.mark();
  await ctx.plain.send('/quest next', { until: /\[>\]|not tracking/i, timeoutMs: 8000 });
  await ctx.plain.sleep(800);
  const lines = await ctx.plain.linesSince(since);
  const now = lines.filter((l) => l.trimStart().startsWith('[>]'));
  if (!now.some((l) => l.includes(current))) return `not on the step: current is ${now.join(' | ') || lines.slice(-4).join(' | ') || 'nothing'}`;
  await ctx.plain.sleep(1200); // the quest pin follows the tracker
  return null;
}

/** The server's answer to `/navto quest`: a route's lines or a refusal; null when it gave neither. */
async function navto(ctx: CaseContext): Promise<string[] | null> {
  for (let tries = 0; tries < 4; tries++) {
    const lines = await ctx.plain.send('/navto quest', { until: /Type \/navto again|No route found|cannot use|still starting|too quickly/i, timeoutMs: 20_000 });
    await ctx.plain.sleep(1500);
    if (lines.some((l) => /still starting|too quickly/i.test(l))) continue;
    return firstMatch(lines, ROUTE) !== undefined || firstMatch(lines, /No route found|cannot use/) !== undefined ? lines : null;
  }
  return null;
}

async function trapDoor(ctx: CaseContext, label: string): Promise<void> {
  // Dranith Menacet (14428) stands in landblock 0x5276, the plan's Trap Door place.
  const why = await onStep(ctx, 'ElysasFavor', [row('ElysasFavor', 'tenshin'), 'RegicideUniform', 'RegicideHusk', 'RegicideSpherule'], 'Dranith Menacet');
  if (why) return ctx.skip(label, why);
  const lines = await navto(ctx);
  if (!lines) return ctx.skip(label, '/navto quest gave no route and no refusal');
  const hit = firstMatch(lines, /^\d+\/\d+ .*Trap Door/i);
  ctx.check(label, hit !== undefined, hit ?? `no Trap Door step; got: ${lines.slice(-6).join(' | ')}`);
}

async function levelLimit(ctx: CaseContext, label: string): Promise<void> {
  const level = (await ctx.plain.self()).level;
  if (level >= 100) return ctx.skip(label, `the character is level ${level}; the portal's limit of 100 needs one below it`);
  // The Apostate Nexus Gateway (40810) stands in landblock 0x0110, behind a portal for level 100 and up.
  const why = await onStep(ctx, 'NexusCrawl', ['NexusCrawlStarted0509', row('NexusCrawl', 'enter')], 'Apostate Nexus Gateway');
  if (why) return ctx.skip(label, why);
  const low = await navto(ctx);
  if (!low) return ctx.skip(label, '/navto quest gave no route and no refusal');
  await judgeLevelLimit(ctx, label, level, low, () => navto(ctx));
}

/**
 * The control: the same request from the same spot by the same character, raised past the limit, must find a way. Without a character that
 * really reached the level there is no control, and nothing is judged.
 */
export async function judgeLevelLimit(ctx: CaseContext, label: string, level: number, low: string[], again: () => Promise<string[] | null>, xpFor: (level: number) => Promise<bigint> = xpForLevel): Promise<void> {
  const xp = (await xpFor(150)) - (await xpFor(level));
  await ctx.staff.send(`@grantxp ${ctx.plain.name} ${xp}`, { until: /granted|Usage|not found/i, timeoutMs: 8000 });
  const raised = await ctx.plain.waitFor(async () => { const now = (await ctx.plain.self()).level; return now >= 150 ? now : null; }, 20_000);
  if (raised === null) return ctx.skip(label, `the character did not reach level 150 (it is level ${(await ctx.plain.self()).level}), so there is no control`);
  await ctx.plain.sleep(2000);
  const high = await again();
  if (!high || firstMatch(high, ROUTE) === undefined) return ctx.skip(label, `no route at level ${raised} either, so the level limit cannot be told from another cause: ${(high ?? []).slice(-3).join(' | ')}`);
  const hit = firstMatch(low, NO_ROUTE);
  ctx.check(label, hit !== undefined, `at level ${level}: ${hit ?? low.slice(-4).join(' | ')}; control at level ${raised}: ${firstMatch(high, ROUTE)}`);
}

export const q7: ReleaseCase = {
  id: 'Q-7',
  title: 'Directions respect what you may use',
  needs: { clients: ['staff', { role: 'plain', level: 50 }] },
  timeLimitS: 300,
  async run(ctx: CaseContext) {
    ctx.restore('untrack', (c) => c.plain.send('/quest untrack', { timeoutMs: 3000, quietMs: 500 }));
    await holtburgRealm0(ctx);
    await summon(ctx, ctx.staff, ctx.plain);
    const realm = await realmOf(ctx.plain);
    ctx.require(realm.includes('id=0 '), `not in realm 0: ${realm}`);
    ctx.skip('PK-only portal is named', 'no way to ask: no pin can be set in a dungeon, no quest guide step lies in landblock 0x02E3, and `/test navto` answers with a reason code only, not the planner\'s sentence (Player_AutoTest.cs AutoTestNavReason)');
    await trapDoor(ctx, 'a route with a Trap Door step');
    await levelLimit(ctx, 'a level limit gives No route found');
  },
};

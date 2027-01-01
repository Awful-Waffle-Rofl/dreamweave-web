/** Release check: the steps of cases that put a character on a quest step and ask the server's way there. Staff stamps the plain character. */
import { firstMatch, type CaseContext, type ReleaseClient } from './lib.ts';
import { summon, teleloc } from './cases/common.ts';

const literal = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export const row = (guide: string, step: string): string => `QuestTracker:${guide}:${step}`;

/**
 * `@qst` on the selected character (AdminCommands.cs Handleqst: it never falls back to the caller and changes nothing without a target). The
 * server's own answer is required: null when it took, else what it said.
 */
export async function qst(staff: ReleaseClient, verb: 'stamp' | 'erase', name: string): Promise<string | null> {
  const took = verb === 'stamp' ? new RegExp(`${literal(name)} stamped with \\d+ completions`) : new RegExp(`${literal(name)} (erased|not found)\\.`);
  const lines = await staff.send(`@qst ${verb} ${name}`, { until: new RegExp(`${took.source}|Selected object|Couldn't stamp|not a valid`), timeoutMs: 6000 });
  return firstMatch(lines, took) !== undefined ? null : `@qst ${verb} ${name}: ${lines.slice(-2).join(' | ') || 'no answer'}`;
}

/** Brings the quest character to the staff, selects it on the staff page and proves `@qst` acts on it. */
export async function target(ctx: CaseContext): Promise<void> {
  const { staff, plain } = ctx;
  await summon(ctx, staff, plain);
  await staff.evaluate(`window.__acAgent.select(${(await plain.self()).guid})`);
  await staff.sleep(1000);
  const lines = await staff.send('@qst list zz', { until: /Quest Registry for|Selected object/, timeoutMs: 6000 });
  ctx.require(firstMatch(lines, new RegExp(`Quest Registry for ${literal(plain.name)}`)) !== undefined, `@qst does not act on ${plain.name}: ${lines.slice(-3).join(' | ') || 'no answer'}`);
}

/** The last `[REALM]` line the character was sent (RealmLine.cs): where it asks from. */
export async function realmOf(c: ReleaseClient): Promise<string> {
  return (await c.linesSince(0)).filter((l) => l.includes('[REALM]')).at(-1) ?? 'no [REALM] line seen';
}

/** Staff to Holtburg in realm 0, where a character's own plain portals land; the plain character is brought along. */
export async function holtburgRealm0(ctx: CaseContext): Promise<void> {
  await ctx.staff.send('@telerealm 0', { timeoutMs: 6000, quietMs: 1500 });
  await ctx.staff.sleep(4000);
  await teleloc(ctx, ctx.staff, { cell: 0xa9b40019, x: 84, y: 7.1, z: 94.005 });
}

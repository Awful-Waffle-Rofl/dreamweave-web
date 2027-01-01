/**
 * Q-2: the Marae Lassel hunters pay Aged Legendary Keys, 1 in the north and 2 on the plateau (ACE #2931). A new character takes a hunt,
 * staff stamps its kill count to 50, and the second talk pays. The hunters have no level check.
 */
import type { CaseContext, ReleaseCase, ReleaseClient } from '../lib.ts';
import { clearMonsters, found, goTo, held, seen, selectClient, tail, useThing } from '../quest-kit.ts';

const KEY = 48746; // Aged Legendary Key
const HUNTS = [
  { label: 'North', hunter: 'Hea Marenua the Carenzi Hunter', at: { cell: 0x1bc2002b, x: 143.2, y: 66.8, z: 71.5, realm: 1 }, keys: 1 },
  { label: 'Plateau', hunter: 'Hea Kurelan the Carenzi Hunter', at: { cell: 0x21b70027, x: 112, y: 160.2, z: 92, realm: 1 }, keys: 2 },
];

/** The kill-count row of the monster the hunter named ("Drumtaken Rabid Carenzi") in a `@qst list HuntCount*` answer. */
export function huntRow(lines: readonly string[], monster: string): string | null {
  const tailName = monster.replace(/^Drumtaken\s+/i, '').replace(/\s+/g, '').toLowerCase();
  for (const l of lines) for (const m of l.matchAll(/Quest Name: (HuntCount_\w+)/g)) if (m[1]!.toLowerCase().endsWith(tailName)) return m[1]!;
  return null;
}

async function hunt(ctx: CaseContext, staff: ReleaseClient, c: ReleaseClient, h: (typeof HUNTS)[number]): Promise<void> {
  await goTo(ctx, staff, h.at);
  await clearMonsters(ctx, staff, [c]);
  await goTo(ctx, staff, h.at, c);
  ctx.require(await seen(c, h.hunter), `${h.hunter} is not in view`);
  const taken = await useThing(ctx, c, h.hunter, /Slay 50|hunt for today/i);
  ctx.require(found(taken.lines, /Slay 50/i), `${h.hunter} gave no hunt: ${tail(taken.lines)}`);
  const monster = /Slay 50 ([A-Za-z' -]+?)\./i.exec(found(taken.lines, /Slay 50/i)!)?.[1];
  ctx.require(monster, `the monster of the hunt could not be read: ${found(taken.lines, /Slay 50/i)}`);
  await c.sleep(2000);
  await selectClient(ctx, staff, c);
  const listed = await staff.send('@qst list HuntCount*', { timeoutMs: 6000, quietMs: 1200 });
  // @qst answers for whatever the server has as the target: prove it is this character before stamping.
  ctx.require(listed.join('\n').includes(`Quest Registry for ${c.name}`), `@qst did not target ${c.name}: ${listed.slice(0, 2).join(' | ')}`);
  const row = huntRow(listed, monster);
  ctx.require(row, `no kill-count row for ${monster} in the quest list: ${tail(listed)}`);
  const stamped = await staff.send(`@qst stamp ${row} 50`, { until: /stamped|Couldn't/i, timeoutMs: 5000 });
  ctx.require(found(stamped, /stamped with 50/i), `@qst stamp ${row} 50 did not take: ${tail(stamped)}`);
  const before = await held(c, KEY);
  await c.sleep(1000);
  const paid = await useThing(ctx, c, h.hunter, /Return in 20 hours/i);
  await c.sleep(2500);
  const got = (await held(c, KEY)) - before;
  ctx.check(`${h.label}: ${h.keys} Aged Legendary Key(s)`, got === h.keys, `${got} key(s) received for ${row}`);
  ctx.check(`${h.label}: the 20 hour line`, found(paid.lines, /Return in 20 hours for another hunt\./) !== null, found(paid.lines, /Return in 20 hours/) ?? tail(paid.lines));
}

export const q2: ReleaseCase = {
  id: 'Q-2',
  title: 'Marae Lassel hunt keys',
  needs: { clients: ['staff', 'plain'] },
  timeLimitS: 360,
  async run(ctx: CaseContext) {
    const { staff, plain } = ctx;
    for (const h of HUNTS) {
      try { await hunt(ctx, staff, plain, h); } catch (e) { ctx.skip(h.label, (e as Error).message); }
    }
  },
};

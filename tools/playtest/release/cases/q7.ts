/** Q-7: directions respect what you may use (ACE #2925, #2957). A new character, because staff can switch portal rules off. */
import type { CaseContext, ReleaseCase } from '../lib.ts';
import { lineEvidence, recall, summon, teleloc, type Spot } from './common.ts';

const AWAY: Spot = { cell: 0xa9b40019, x: 84, y: 7.1, z: 94.005 }; // Holtburg
/** The lines that end a /navto answer: a route (its last line), or one line saying why there is none. */
const END = /Type \/navto again|cannot use|No route found|planner|Navigation|There is no|pin/i;

async function routeTo(ctx: CaseContext, label: string, spot: Spot, expect: RegExp): Promise<void> {
  const { staff, plain } = ctx;
  await teleloc(ctx, staff, spot);
  await summon(ctx, staff, plain);
  await plain.send('/pin clear all', { timeoutMs: 3000, quietMs: 600 });
  const pinned = await plain.send('/pin here', { timeoutMs: 4000, quietMs: 800 });
  ctx.log(`  /pin here: ${pinned.join(' | ') || 'no answer'}`);
  // PinPlaceRule.cs: the server pins nothing inside a dungeon, so such a destination cannot be reached this way.
  if (pinned.some((l) => /can't be placed inside a dungeon/i.test(l))) return ctx.skip(label, `no pin can be set at ${spot.cell.toString(16)}: ${pinned.join(' | ')}`);
  await teleloc(ctx, staff, AWAY);
  await summon(ctx, staff, plain);
  let lines: string[] = [];
  for (let tries = 0; tries < 4; tries++) {
    lines = await plain.send('/navto 1', { until: END, timeoutMs: 20_000 });
    await plain.sleep(1500);
    if (!lines.some((l) => /still starting|too quickly/i.test(l))) break;
  }
  ctx.require(lines.length > 0, `${label}: /navto 1 answered nothing`);
  const hit = lineEvidence(lines, expect);
  ctx.check(label, hit.ok, hit.ok ? hit.evidence : `${hit.evidence}; /pin here said: ${pinned.join(' | ')}`);
}

export const q7: ReleaseCase = {
  id: 'Q-7',
  title: 'Directions respect what you may use',
  needs: { clients: ['staff', 'plain'] },
  timeLimitS: 240,
  async run(ctx: CaseContext) {
    ctx.restore('clear the pins', (c) => c.plain.send('/pin clear all', { timeoutMs: 3000, quietMs: 600 }));
    // From the Marketplace the staff is in the default realm a player routes in.
    await recall(ctx, ctx.staff, '/mp', 0x01f5);
    await routeTo(ctx, 'PK-only portal is named', { cell: 0x02e3015a, x: 60.4, y: -55.6, z: 12.1 }, /The only way there is Judging Station, which you cannot use: non-player killers may not use it\./);
    await routeTo(ctx, 'a route with a Trap Door step', { cell: 0x527601cf, x: 30, y: -220, z: 12 }, /^\d+\/\d+ .*Trap Door/i);
    // A new character is level 1; the dungeon's portal needs 100.
    await routeTo(ctx, 'a level limit gives No route found', { cell: 0x01100133, x: 40, y: -130, z: -65.99 }, /No route found\./);
  },
};

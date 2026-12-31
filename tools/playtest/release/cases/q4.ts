/** Q-4: a collector pays for the Giant Jungle Phyntos Wasp Stinger (ACE #2931). */
import type { CaseContext, ReleaseCase } from '../lib.ts';
import { recall } from './common.ts';
import { found, goTo, held, receive, seen, tail } from '../quest-kit.ts';

const STINGER = 38438;
const AT = { cell: 0x3ea40102, x: 84.8, y: 36.9, z: -0.79 };

export const q4: ReleaseCase = {
  id: 'Q-4',
  title: 'Giant stinger collectors',
  needs: { clients: ['staff', 'plain'] },
  timeLimitS: 240,
  async run(ctx: CaseContext) {
    const { staff, plain } = ctx;
    await recall(ctx, staff, '/mp', 0x01f5);
    await goTo(ctx, staff, AT, plain);
    await receive(ctx, staff, plain, STINGER);
    ctx.require(await seen(plain, 'Collector'), 'the collector is not in view');
    const since = await plain.mark();
    const given = await plain.agent.give('Giant Jungle Phyntos Wasp Stinger', 'Collector');
    const paid = await plain.waitLine(/1,275,000/, since, 12_000);
    await plain.sleep(2000);
    const lines = await plain.linesSince(since);
    const left = await held(plain, STINGER);
    ctx.check('1,275,000 XP', paid.line !== null && left === 0, `${paid.line ?? `no XP line; got: ${tail(lines)}`}; stingers left ${left} (give: ${given.text})`);
    const about = found(lines, /Giant Jungle Phyntos Wasp/i);
    ctx.check('a line about the Giant Jungle Phyntos Wasps', about !== null, about ?? tail(lines));
  },
};

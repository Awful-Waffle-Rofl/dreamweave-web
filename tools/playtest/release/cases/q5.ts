/**
 * Q-5: a step that wants two items counts them (ACE #2909). A new character is raised to the quest's level, put on the last step of
 * The Writings of Jhong Mi by its tracker rows, and hands Dai Ya the two writings one at a time.
 */
import type { CaseContext, ReleaseCase, ReleaseClient } from '../lib.ts';
import { handOver } from './common.ts';
import { found, goTo, held, questSteps, seen, tail } from '../quest-kit.ts';
import { qst, row, target } from '../quests.ts';

const GUIDE = 'TheWritingsOfJhongMi';
const WRITINGS = [5060, 5061];
const DAI = 'Dai Ya the Scholar';
const AT = { cell: 0xb470014f, x: 126.95, y: 76.1, z: 42.01 };

async function log(c: ReleaseClient): Promise<{ lines: string[]; current: string }> {
  const lines = await c.send('/quest log', { timeoutMs: 6000, quietMs: 1000 });
  const next = await c.send('/quest next', { timeoutMs: 6000, quietMs: 900 });
  return { lines: [...lines, ...next], current: questSteps(next).current.join(' | ') };
}

export const q5: ReleaseCase = {
  id: 'Q-5',
  title: 'Steps that want several items count them',
  needs: { clients: ['staff', { role: 'plain', level: 40 }] },
  timeLimitS: 300,
  async run(ctx: CaseContext) {
    const { staff, plain } = ctx;
    await goTo(ctx, staff, AT, plain);
    ctx.restore('untrack', (raw) => raw.plain.send('/quest untrack', { timeoutMs: 3000, quietMs: 500 }));
    await target(ctx);
    for (const step of ['key', 'ruin', 'first', 'dai', 'others']) {
      const bad = await qst(staff, 'stamp', row(GUIDE, step));
      ctx.require(bad === null, bad ?? '');
    }
    const tracked = await plain.send(`/quest track ${GUIDE}`, { until: /Tracking:|No quest|locked|requires|not /i, timeoutMs: 6000 });
    ctx.require(found(tracked, /Tracking:/), `could not track: ${tail(tracked)}`);
    const start = await log(plain);
    ctx.require(start.current.includes('two writings'), `not on the hand-in step: ${start.current || tail(start.lines)}`);
    for (const w of WRITINGS) await handOver(ctx, staff, plain, w);
    ctx.require(await seen(plain, DAI), 'Dai Ya is not in view');
    const writings = (await plain.inventory()).filter((i) => WRITINGS.includes(i.wcid ?? 0));

    const give = async (wcid: number): Promise<void> => {
      const item = writings.find((i) => i.wcid === wcid)!;
      const r = await plain.evaluate<{ message: string }>(`window.__acAgent.give(${item.guid}, ${JSON.stringify(DAI)}, 1)`);
      ctx.require(await plain.waitFor(async () => (await held(plain, wcid)) === 0, 12_000), `Dai Ya did not take ${wcid}: ${r.message}`);
      await plain.sleep(4000);
    };
    await give(WRITINGS[0]!);
    const half = await log(plain);
    const count = half.lines.find((l) => /\b1\s*(of|\/)\s*2\b/i.test(l));
    ctx.check('1 of 2 after the first, and the step stays open', count !== undefined && half.current.includes('two writings'), `count line: ${count ?? 'none'}; current: ${half.current || 'none'}; log: ${tail(half.lines, 6)}`);
    await give(WRITINGS[1]!);
    const end = await log(plain);
    // An empty or refused answer has no current step either, so the finished state must be named.
    const finished = end.lines.some((l) => /\(complete\)/.test(l) || (/^\s*(\([a-z]+\)\s*)?\[x\]/i.test(l) && l.includes('two writings')));
    ctx.check('the step is finished after the second', finished && !end.current.includes('two writings'), `current: ${end.current || 'none'}; log: ${tail(end.lines, 6)}`);
  },
};

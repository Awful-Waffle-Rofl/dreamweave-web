/**
 * Q-1: the Apostate Nexus Gateway stays open after the resonator turn-in, and a repeat of the quest starts from the first step
 * (ACE #2931). The character is a new one raised to the quest's level by staff. Control: the gateway is inert before the quest.
 */
import type { CaseContext, ReleaseCase, ReleaseClient } from '../lib.ts';
import { recall } from './common.ts';
import { api, clearMonsters, found, goTo, held, hex4, landblock, movedTo, questSteps, raiseLevel, seen, selectClient, tail, useThing } from '../quest-kit.ts';

const RESONATOR = 40808;
const NED = 'Ned the Clever';
const GATE = 'Apostate Nexus Gateway';
const DEPOSIT = 'Apostate Aetherium Deposit';
const AT_GATE = { cell: 0x0110028a, x: 40, y: -137.5, z: 12.06 };
const AT_NED = { cell: 0x80900163, x: 107.1, y: 35.6, z: 123.71 };
const AT_DEPOSIT = { cell: 0x7f020107, x: 40, y: -18, z: 0.1 };

async function steps(c: ReleaseClient): Promise<{ current: string[]; done: string[]; lines: string[] }> {
  const lines = await c.send('/quest next', { timeoutMs: 6000, quietMs: 900 });
  return { ...questSteps(lines), lines };
}

export const q1: ReleaseCase = {
  id: 'Q-1',
  title: 'Nexus gateway stays open',
  needs: { clients: ['staff', 'plain'] },
  timeLimitS: 540,
  async run(ctx: CaseContext) {
    const { staff, plain } = ctx;
    await recall(ctx, staff, '/mp', 0x01f5);
    const level = await raiseLevel(ctx, staff, plain, 4_000_000_000, 150);
    ctx.log(`  ${plain.name} is level ${level}`);
    const tracked = await plain.send('/quest track NexusCrawl', { until: /Tracking:|No quest|locked|requires|not /i, timeoutMs: 6000 });
    ctx.require(found(tracked, /Tracking:/), `could not track NexusCrawl: ${tail(tracked)}`);

    const gate = async (label: string): Promise<{ moved: boolean; lines: string[] }> => {
      await goTo(ctx, staff, AT_GATE);
      await clearMonsters(ctx, staff, [plain]);
      await goTo(ctx, staff, AT_GATE, plain);
      ctx.require(await seen(plain, GATE), `${label}: the gateway is not in view`);
      const said = await useThing(ctx, plain, GATE, /crystal (seems to shiver|remains inert)/i);
      return { moved: await movedTo(plain, 0x7f02, found(said.lines, /inert/i) ? 4000 : 20_000), lines: said.lines };
    };

    const shut = await gate('control');
    ctx.check('control: the gateway is shut before the quest', !shut.moved && found(shut.lines, /remains inert/i) !== null, `landblock ${hex4(await landblock(plain))}; ${tail(shut.lines, 2)}`);

    const resonator = async (): Promise<string[]> => {
      await goTo(ctx, staff, AT_NED, plain);
      ctx.require(await seen(plain, NED), 'Ned the Clever is not in view');
      const said = await useThing(ctx, plain, NED);
      ctx.require(await plain.waitFor(async () => (await held(plain, RESONATOR)) > 0, 8000), `Ned gave no Aetheric Resonator: ${tail(said.lines)}`);
      return said.lines;
    };
    await resonator();

    await goTo(ctx, staff, AT_DEPOSIT);
    await clearMonsters(ctx, staff, [plain]);
    await goTo(ctx, staff, AT_DEPOSIT, plain);
    ctx.require(await seen(plain, DEPOSIT), 'the Apostate Aetherium Deposit is not in view');
    const give = await plain.agent.give('Aetheric Resonator', DEPOSIT);
    ctx.require(await plain.waitFor(async () => (await held(plain, RESONATOR)) === 0, 10_000), `the deposit did not take the resonator: ${give.text}`);
    await plain.sleep(1500);

    await goTo(ctx, staff, AT_NED, plain);
    ctx.require(await seen(plain, NED), 'Ned the Clever is not in view');
    const turnIn = await useThing(ctx, plain, NED, /Congratulations/);
    ctx.require(found(turnIn.lines, /Congratulations/), `Ned did not take the turn-in: ${tail(turnIn.lines)}`);
    await plain.sleep(3000);
    ctx.log(`  turned in: ${found(turnIn.lines, /Congratulations/)}`);

    const open = await gate('after the turn-in');
    ctx.check('the gateway still lets you in after the turn-in', open.moved, `landblock ${hex4(await landblock(plain))}; ${tail(open.lines, 2)}`);

    // Second run: clear the timer, then look at the tracker before and after talking to Ned again.
    await goTo(ctx, staff, AT_NED, plain);
    await selectClient(ctx, staff, plain);
    const erased = await staff.send('@qst erase NexusCrawlCompleted0509', { until: /erased|not found|Couldn't/i, timeoutMs: 5000 });
    ctx.require(found(erased, /erased/i), `@qst erase did not erase the timer: ${tail(erased)}`);
    await plain.sleep(2000);
    const fresh = await steps(plain);
    ctx.check('after the timer is cleared the tracker is back at the first step', fresh.current.some((l) => l.includes('Speak with Ned')), `current: ${fresh.current.join(' | ') || 'none'}; done: ${fresh.done.join(' | ') || 'none'}; answer: ${tail(fresh.lines, 3)}`);
    ctx.require(await seen(plain, NED), 'Ned the Clever is not in view');
    await resonator();
    await plain.sleep(2000);
    const second = await steps(plain);
    const dirty = second.done.filter((l) => !l.includes('Speak with Ned'));
    ctx.check('the second run has no step carried over from the first', second.current.some((l) => l.includes('Nexus Portal')) && dirty.length === 0, `current: ${second.current.join(' | ') || 'none'}; done: ${second.done.join(' | ') || 'none'}; answer: ${tail(second.lines, 3)}`);
    await api(plain, 'closeWindow()');
    await plain.send(`/quest untrack`, { timeoutMs: 3000, quietMs: 500 });
  },
};

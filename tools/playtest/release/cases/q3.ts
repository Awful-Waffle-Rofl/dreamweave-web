/**
 * Q-3: the two new quest stamp gems (ACE #2944). The character is a new one; staff sets its account stamp count (the value Watari Jun
 * reads) instead of stamping 1,500 quests. The half with an allegiance that owns an open mansion is for a person.
 */
import type { CaseContext, ReleaseCase, ReleaseClient } from '../lib.ts';
import { api, appraiseClient, found, goTo, held, hex4, landblock, movedTo, outdoorCell, q, seen, tail, useThing } from '../quest-kit.ts';

const LIFE_GEM = 1009380;
const MANSION_GEM = 1009381;
const LIFE_NAME = 'Stamped Lifestone Gem';
const MANSION_NAME = 'Stamped Allegiance Mansion Gem';
const WATARI = 'Deed-Counter Watari Jun';
const AT_WATARI = { cell: 0x01f50218, x: 43.9, y: -113.5, z: 0.005, realm: 1 }; // landblock_instance_realm, realm 1
/** The server's own refusal. The gem's name has "Allegiance" in it, so the client's "Using the ..." line must not count. */
export const MANSION_REFUSAL = /not in an allegiance/i;
const AT_STONE = { cell: outdoorCell(0xa9b4, 82.8, 11.8), x: 82.8, y: 11.8, z: 94.01 }; // Holtburg's Life Stone at 81.3, 11.8

async function useGem(c: ReleaseClient, name: string): Promise<string[]> {
  const since = await c.mark();
  const r = await api(c, `use(${q(name)})`);
  await c.sleep(5000);
  return [...(await c.linesSince(since)), `use: ${r.message}`];
}

export const q3: ReleaseCase = {
  id: 'Q-3',
  title: 'Two new stamp gems',
  needs: { clients: ['staff', 'plain'] },
  timeLimitS: 420,
  async run(ctx: CaseContext) {
    const { staff, plain } = ctx;
    await goTo(ctx, staff, AT_WATARI, plain);
    ctx.require(await seen(plain, WATARI), 'Watari Jun is not in view');

    const talk = async (count: number): Promise<{ life: number; mansion: number; lines: string[] }> => {
      await appraiseClient(ctx, staff, plain);
      await staff.send(`@setproperty PropertyInt64.AccountQuestStampCount ${count}`, { timeoutMs: 4000, quietMs: 700 });
      const read = await staff.send('@getproperty PropertyInt64.AccountQuestStampCount', { until: /AccountQuestStampCount =/i, timeoutMs: 6000 });
      ctx.require(found(read, new RegExp(`AccountQuestStampCount = ${count}\\b`)), `the account stamp count was not set to ${count}: ${tail(read)}`);
      const since = await plain.mark();
      await useThing(ctx, plain, WATARI);
      await plain.sleep(6000);
      const lines = await plain.linesSince(since);
      // "No new gem" only means something once Watari has answered this talk.
      ctx.require(found(lines, /Watari Jun tells you/), `Watari Jun did not answer at ${count} stamps: ${tail(lines)}`);
      return { life: await held(plain, LIFE_GEM), mansion: await held(plain, MANSION_GEM), lines };
    };

    const under = await talk(1249);
    ctx.check('control: no new gem at 1249 stamps', under.life === 0 && under.mansion === 0, `Lifestone gems ${under.life}, Mansion gems ${under.mansion}`);
    const first = await talk(1250);
    ctx.check('Watari gives the Lifestone gem at 1250 stamps', first.life === 1 && first.mansion === 0, `Lifestone gems ${first.life}, Mansion gems ${first.mansion}; ${tail(first.lines, 3)}`);
    const second = await talk(1500);
    ctx.check('Watari gives the Mansion gem at 1500 stamps', second.life === 1 && second.mansion === 1, `Lifestone gems ${second.life}, Mansion gems ${second.mansion}; ${tail(second.lines, 3)}`);
    const again = await talk(1500);
    ctx.check('a second talk hands over no gem again', again.life === 1 && again.mansion === 1, `after another talk: Lifestone gems ${again.life}, Mansion gems ${again.mansion}; ${tail(again.lines, 3)}`);

    // Lifestone gem: bind at Holtburg's stone, go to the Marketplace, use the gem.
    await goTo(ctx, staff, AT_STONE, plain);
    ctx.require(await seen(plain, 'Life Stone'), 'no Life Stone in view');
    const bound = await useThing(ctx, plain, 'Life Stone', /attuned/i);
    ctx.require(found(bound.lines, /attuned/i), `the lifestone did not bind: ${tail(bound.lines)}`);
    await plain.sleep(3000);
    await goTo(ctx, staff, { cell: 0x01f50257, x: 27.4, y: -123.3, z: 6.005, realm: 1 }, plain);
    const away = await landblock(plain);
    const lines = await useGem(plain, LIFE_NAME);
    const landed = await movedTo(plain, 0xa9b4, 15_000);
    const kept = await held(plain, LIFE_GEM);
    ctx.check('the Lifestone gem lands at the lifestone and is not used up', landed && kept === 1, `from ${hex4(away)} to ${hex4(await landblock(plain))}; ${kept} gem(s) left; ${tail(lines, 3)}`);
    await plain.sleep(3000);

    // Mansion gem without an allegiance.
    const before = (await plain.self()).cell;
    const refused = await useGem(plain, MANSION_NAME);
    const after = (await plain.self()).cell;
    const why = found(refused, MANSION_REFUSAL);
    const left = await held(plain, MANSION_GEM);
    ctx.check('without an allegiance the Mansion gem refuses and says why', why !== null && after >>> 16 === before >>> 16 && left === 1, `${why ?? 'no refusal from the server'}; all lines: ${tail(refused, 8)}; landblock ${hex4(before >>> 16)} -> ${hex4(after >>> 16)}; ${left} gem(s) left`);
    ctx.person('Mansion gem with an allegiance that owns an open mansion: you land there (needs a monarch with a mansion opened to the allegiance)');
  },
};

/**
 * M-5: a hybrid opens with its Vulnerability, then its damage spell, then mixes swings and spells (ACE #2916, #2924). A debuff writes no
 * chat line, so the casts are read from what appears in the world (projectiles) and the debuff from `@getenchantments` (Admin), asked
 * over and over from before the first hit; the order is judged by M.debuffOrder and is blocked when the readings do not show it.
 */
import type { CaseContext, ReleaseCase } from '../lib.ts';
import * as M from '../mule.ts';

const TUMEROK = 2485;

export const m5: ReleaseCase = M.watched({
  id: 'M-5',
  title: 'Hybrid opens with its debuff',
  needs: { clients: ['staff'] },
  timeLimitS: 300,
  async run(ctx: CaseContext) {
    const c = ctx.staff;
    await M.prepare(ctx, { changesLook: true });
    await M.takeLook(ctx, c, TUMEROK, 200);
    await M.say(c, '/mule role auto');
    const [target] = await M.create(ctx, c, M.TOUGH);
    await M.dress(c, target!.guid, { resist: 0.3, harmless: true, still: true });
    // About 17 m from where the mule will appear, so that it has to cast or walk before it can strike.
    const from = await M.me(c);
    const put = (await M.things(c)).find((t) => t.guid === target!.guid);
    ctx.require(put, 'the target is not seen');
    const d0 = M.groundDistance(put, from) || 1;
    await M.runTo(c, from.x + ((from.x - put.x) * 12) / d0, from.y + ((from.y - put.y) * 12) / d0, 15_000, 1);
    const away = M.groundDistance((await M.things(c)).find((t) => t.guid === target!.guid) ?? put, await M.me(c));
    ctx.require(away >= 13 && away <= 22, `the target is ${away.toFixed(1)} m from you`);
    const owner = (await c.self()).name;
    await M.aim(c, target!.guid);
    const mark = await c.mark();
    const mine = async (): Promise<M.Line[]> => (await M.timedLines(c, mark)).filter((l) => M.muleHits([l.text], owner).length > 0);
    await M.startSampler(c, 0); // for the projectiles
    // Asked from before /mule on, so that readings stand on both sides of the mule's first hit.
    const readings: M.DebuffReading[] = [await M.readDebuffs(c, target!.guid)];
    const asked = await c.evaluate<number>('performance.now()');
    await c.send('/mule', { timeoutMs: 1, quietMs: 1 });
    let startT: number | null = null;
    const until = Date.now() + 30_000;
    while (Date.now() < until) {
      readings.push(await M.readDebuffs(c, target!.guid));
      if (startT === null && (await M.findMule(c))) startT = await c.evaluate<number>('performance.now()');
      if (startT !== null && readings.some((r) => r.enchantments.some(M.isVulnerability)) && (await mine()).length > 0) break;
      await c.sleep(50);
    }
    ctx.require(startT !== null, `no mule appeared after /mule: ${(await c.linesSince(mark)).filter((l) => /mule/i.test(l)).slice(-3).join(' | ')}`);
    ctx.require((await c.waitFor(async () => (await mine()).length > 0, 20_000)) !== null, 'the mule wrote no hit line');
    await c.sleep(20_000);
    const endT = await c.evaluate<number>('performance.now()');
    const lines = (await mine()).filter((l) => l.t <= endT);
    const gap = M.standstill(Math.min(startT, lines[0]!.t), lines.map((l) => l.t), endT);
    const { seen } = await M.readSampler(c);
    const summary = M.bursts(seen).slice(0, 12).map((b) => `${b.name} x${b.count}`).join(', ');
    const firstLines = lines.slice(0, 4).map((l) => `${Math.round(l.t - startT)} ms: ${l.text}`).join(' | ');
    const order = M.debuffOrder(lines[0]!.t, readings);
    const at = (t: number): string => `+${Math.round(t - asked)}`;
    const withIt = readings.find((r) => r.enchantments.some(M.isVulnerability));
    const without = readings.filter((r) => !r.enchantments.some(M.isVulnerability) && (!withIt || r.sentT < withIt.sentT)).at(-1);
    ctx.log(`M-5 timeline (ms from /mule), target ${away.toFixed(1)} m: mule seen ${at(startT!)}; last reading without a Vulnerability asked ${without ? at(without.sentT) : 'none'}; first with it answered ${withIt ? at(withIt.gotT) : 'none'}; objects ${M.bursts(seen).slice(0, 6).map((b) => `${b.name} x${b.count} ${at(b.t)}`).join(', ') || 'none'}; hits ${lines.slice(0, 5).map((l) => at(l.t)).join(', ')}`);
    ctx.person('after the Vulnerability, its strongest damage spell, then swings and spells mixed');
    const label = 'a Vulnerability is on the target by the first damage';
    const evidence = `${order.why}; ${readings.length} reading(s); first hits from the summon: ${firstLines}`;
    if (order.order === 'unknown') ctx.skip(label, evidence);
    else ctx.check(label, order.order === 'before', evidence);
    ctx.check('it keeps fighting without standing still', lines.length >= 8 && gap.longest <= 6000, `${lines.length} mule hits in ${Math.round((endT - startT) / 1000)} s; without a hit line: ${Math.round(gap.first)} ms after the summon, ${Math.round(gap.between)} ms between two, ${Math.round(gap.last)} ms at the end; projectiles: ${summary || 'none'}`);
    ctx.log(`M-5 lines: ${lines.slice(0, 12).map((l) => l.text).join(' | ')}`);
  },
});

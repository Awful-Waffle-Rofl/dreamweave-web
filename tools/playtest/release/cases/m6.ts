/** M-6: a mule mage rings a group, never one target, four monsters at most, and a fighter never does (ACE #2933). */
import type { CaseContext, ReleaseCase } from '../lib.ts';
import * as M from '../mule.ts';

const SIRROCCO = 14878;
const NPC = 3921;
const NAMES = ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo', 'Foxtrot'];
const RING_WCID = 7270; // the projectile of Cassius' Ring of Fire, nine to a ring
const RING = 8;

/** The mule's own casts: every object that appeared and is neither a monster nor something a monster holds or leaves. */
const casts = (seen: M.Seen[]): Array<{ t: number; name: string; count: number }> =>
  M.bursts(seen).filter((b) => !/Drudge|Corpse|Dagger|Club|Board|Spear|Axe|Alpha|Bravo|Charlie|Delta|Echo|Foxtrot/.test(b.name));
const ringsOf = (seen: M.Seen[]): Array<{ t: number; name: string; count: number }> => M.bursts(seen.filter((s) => s.wcid === RING_WCID)).filter((b) => b.count >= RING);
const tallyNames = (bs: Array<{ name: string; count: number }>): string => {
  const m = new Map<string, number>();
  for (const b of bs) m.set(`${b.name} x${b.count}`, (m.get(`${b.name} x${b.count}`) ?? 0) + 1);
  return [...m].map(([k, n]) => `${n} cast(s) of ${k}`).join(', ') || 'none';
};

export const m6: ReleaseCase = M.watched({
  id: 'M-6',
  title: 'Ring spells on groups',
  needs: { clients: ['staff'] },
  timeLimitS: 600,
  async run(ctx: CaseContext) {
    const c = ctx.staff;
    await M.prepare(ctx, { changesLook: true });
    await M.takeLook(ctx, c, SIRROCCO, 200);
    await M.keepChoice(ctx, c);
    await M.say(c, '/mule role mage');
    await M.say(c, '/mule element fire');

    const [one] = await M.create(ctx, c, M.TOUGH);
    await M.dress(c, one!.guid, { resist: 0.3, harmless: true });
    let mule = await M.summon(ctx, c);
    await M.startSampler(c, mule.guid);
    await c.sleep(35_000);
    const alone = (await M.readSampler(c)).seen;
    const single = casts(alone);
    ctx.require(single.length >= 5, `only ${single.length} cast(s) seen in 35 s at one target`);
    const ringShots = alone.filter((s) => s.wcid === RING_WCID).length;
    ctx.check('one target: bolts only', ringShots === 0, `${ringShots} ring projectile(s) in ${single.length} casts: ${tallyNames(single)}`);
    await M.sweep(c);
    await c.sleep(10_000);

    const [npc] = await M.create(ctx, c, NPC);
    ctx.restore('delete the NPC', (r) => M.remove(r.staff, npc!.guid));
    const npcBefore = await M.health(c, npc!.guid);
    // Stand 1.5 m short of the NPC (it was made in front of you): the crowd and the mule then gather within a ring's reach of it.
    const from = await M.me(c);
    const stands = (await M.things(c)).find((t) => t.guid === npc!.guid);
    const gap = stands ? M.groundDistance(stands, from) : 0;
    if (stands && gap > 1.5) await M.runTo(c, stands.x - ((stands.x - from.x) * 1.5) / gap, stands.y - ((stands.y - from.y) * 1.5) / gap, 10_000, 0.5);
    const crowd = await M.create(ctx, c, M.TOUGH, NAMES.length);
    for (const [i, m] of crowd.entries()) await M.dress(c, m.guid, { name: NAMES[i]!, resist: 0.3, harmless: true });
    mule = await M.summon(ctx, c);
    await M.startSampler(c, mule.guid);
    const mark = await c.mark();
    await c.sleep(60_000);
    const lines = await M.timedLines(c, mark);
    const sample = await M.readSampler(c);
    const among = sample.seen;
    const group = casts(among);
    const rings = ringsOf(among);
    const owner = (await c.self()).name;
    const hits = lines.flatMap((l) => M.muleHits([l.text], owner).map((h) => ({ t: l.t, target: h.target })));
    // A ring flies out from the mule; its hits land within a second and a half, before the next cast can.
    // The window closes at the next cast, so a following bolt's hit is not counted to the ring.
    const until = (t: number): number => Math.min(t + 1500, ...group.filter((b) => b.t > t).map((b) => b.t));
    const perRing = rings.map((r) => hits.filter((h) => h.t >= r.t && h.t < until(r.t)).map((h) => h.target));
    ctx.require(group.length >= 5, `only ${group.length} cast(s) seen in 60 s at the group`);
    ctx.person('you do not block the ring');
    ctx.check('a group: rings now and then', rings.length >= 1, `${rings.length} ring(s) among ${group.length} casts at ${NAMES.length} monsters: ${tallyNames(group)}`);
    ctx.check('a ring hits at most four monsters, once each', rings.length >= 1 && perRing.every((t) => t.length <= 4 && new Set(t).size === t.length) && perRing.some((t) => t.length >= 2), `hits after each of ${rings.length} ring(s): ${JSON.stringify(perRing).slice(0, 400)}`);
    const npcAfter = await M.health(c, npc!.guid);
    const npcName = npc!.name;
    const named = hits.filter((h) => h.target === npcName).length;
    if (npcBefore === null || npcAfter === null) ctx.skip('the peaceful NPC takes nothing', `${npcName} could not be appraised for health; hit lines naming it: ${named}`);
    else {
      // It only means something when a ring could have reached the NPC (MuleRing.ReachMeters, 3 m).
      const npcPlace = (await M.things(c)).find((t) => t.guid === npc!.guid);
      const reach = npcPlace ? rings.flatMap((r) => {
        const at = sample.track.filter((s) => s.mule !== null).sort((a, b) => Math.abs(a.t - r.t) - Math.abs(b.t - r.t))[0];
        return at ? [M.groundDistance(at.mule!, npcPlace)] : [];
      }) : [];
      const hurt = npcAfter < npcBefore || named > 0;
      const evidence = `${npcName} health ${npcBefore} -> ${npcAfter}; hit lines naming it: ${named}; from the mule at the ring(s): ${reach.map((d) => d.toFixed(1)).join(', ') || 'not known'} m`;
      if (!hurt && !reach.some((d) => d <= 3)) ctx.skip('the peaceful NPC takes nothing', `no ring was cast with it in reach: ${evidence}`);
      else ctx.check('the peaceful NPC takes nothing', !hurt, evidence);
    }
    await M.sweep(c);
    await c.sleep(10_000);

    await M.say(c, '/mule role fighter');
    mule = await M.summon(ctx, c);
    const more = await M.create(ctx, c, M.TOUGH, 3);
    for (const [i, m] of more.entries()) await M.dress(c, m.guid, { name: NAMES[i]!, resist: 0.3, harmless: true });
    await M.startSampler(c, mule.guid);
    const before = await c.mark();
    await c.sleep(30_000);
    const meleed = (await M.readSampler(c)).seen;
    const fighter = casts(meleed);
    const swung = M.muleHits(await c.linesSince(before), owner);
    ctx.require(swung.length >= 3, `the fighter wrote ${swung.length} hit line(s) in 30 s`);
    ctx.check('a fighter never casts a ring', ringsOf(meleed).length === 0, `${M.hitText(swung)}; rings ${ringsOf(meleed).length}; projectiles: ${tallyNames(fighter)}`);
  },
});

/** M-7: past 46 m the mule drops its target and appears beside you, and it takes nothing that stands past 46 m (ACE #2929). */
import type { CaseContext, ReleaseCase } from '../lib.ts';
import * as M from '../mule.ts';

const TUMEROK = 2485;
const ARC = 2744; // Flame Arc VI: it arcs over the ground a flat bolt hits

export const m7: ReleaseCase = M.watched({
  id: 'M-7',
  title: 'Mule 46 m leash',
  needs: { clients: ['staff'] },
  timeLimitS: 660,
  async run(ctx: CaseContext) {
    const c = ctx.staff;
    await M.ensureCaster(ctx);
    await M.noComponents(ctx);
    await M.prepare(ctx, { changesLook: true });
    await M.takeLook(ctx, c, TUMEROK, 200);
    const owner = (await c.self()).name;
    await M.assistOn(ctx);
    ctx.person('a mule that drops its target does not stand frozen in a cast pose; not staged with a mage look. To set it up: Beast Effigy of Sirrocco 14878, /mule role mage, let it cast at a monster, run 50 m off while it winds up a cast, watch its pose');
    ctx.person('walking away from a mule during a mule duel');

    const named = async (guid: number, name: string): Promise<void> => ctx.require((await M.things(c)).some((t) => t.guid === guid && t.name === name), `the target did not take the name ${name}, so its other settings are not to be trusted`);
    const [far] = await M.create(ctx, c, M.TOUGH);
    await M.dress(c, far!.guid, { name: 'Leftbehind', resist: 0.02, harmless: true, still: true });
    await named(far!.guid, 'Leftbehind');
    let mark = await c.mark();
    let mule = await M.summon(ctx, c);
    const engaged = await M.collectHits(c, mark, 2, 30_000);
    ctx.require(engaged.length >= 2, `the mule did not engage: ${M.hitText(engaged)}`);
    const start = await M.me(c);
    const samples = async () => (await M.readSampler(c)).track.filter((s) => s.mule !== null).map((s) => ({ t: s.t, apart: M.groundDistance(s.mule!, s.me), mule: s.mule!, me: s.me }));
    const jumpIn = (d: Array<{ apart: number; mule: M.Place }>): number => d.findIndex((s, i) => i > 0 && M.groundDistance(s.mule, d[i - 1]!.mule) > 20);

    // First the 46 m, walked in steps: a running owner's reported place trails the place the server measures from.
    await M.startSampler(c, mule.guid);
    mark = await c.mark();
    await M.runTo(c, start.x, start.y + 38);
    // Longer than the follow rules' 15 s, so a teleport by time would show here and not be read as the leash.
    await c.sleep(20_000);
    const leg = await samples();
    const out = M.groundDistance(start, await M.me(c));
    ctx.require(out >= 33 && out <= 44, `the first leg ended ${out.toFixed(1)} m out`);
    ctx.require(leg.length > 0, 'the mule was not seen on the first leg');
    ctx.check('inside the leash it does not jump to you', jumpIn(leg) < 0, `you ran ${out.toFixed(1)} m and waited 20 s; mule up to ${Math.max(...leg.map((s) => s.apart)).toFixed(1)} m from you, no step over 20 m wanted; hit lines on the way: ${M.muleHits(await c.linesSince(mark), owner).length}`);

    const stops: M.Stop[] = [];
    const seen: string[] = [];
    let stood = await M.findMule(c);
    ctx.require(stood, 'the mule is not seen before the walk');
    for (let y = 40; y <= 56; y += 2) {
      await M.runTo(c, start.x, start.y + y, 10_000, 0.4);
      await c.sleep(1500);
      const me = await M.me(c);
      const now = await M.findMule(c);
      const target = (await M.things(c)).find((t) => t.guid === far!.guid);
      ctx.require(now && target, 'the mule or the target is not seen at a stop');
      const jumped = M.groundDistance(now, stood!) > 20;
      const reach = Math.max(M.groundDistance(target, me), M.groundDistance(stood!, me));
      stops.push({ reach, jumped });
      seen.push(`target ${M.groundDistance(target, me).toFixed(1)} / mule ${M.groundDistance(now, me).toFixed(1)} m${jumped ? ' JUMPED' : ''}`);
      if (jumped) break;
      stood = now;
    }
    const settings = `${await M.say(c, '@fetchdouble mule_combat_leash_distance')}; ${await M.say(c, '@fetchdouble pet_follow_teleport_distance')}`;
    const verdict = M.leashVerdict(stops);
    const walked = `${verdict.why}; stops (you to target / you to mule): ${seen.join(', ')}; server: ${settings}`;
    ctx.log(`M-7 walked leg: ${walked}`);
    if (verdict.verdict === 'skip') ctx.skip('walked away, it jumps to you between 46 and 50 m', walked);
    else ctx.check('walked away, it jumps to you between 46 and 50 m', verdict.verdict === 'pass', walked);

    // Then the plan's own step, running, with a fresh mule on the same target.
    await M.dismiss(c);
    await M.runTo(c, start.x, start.y, 30_000, 1);
    mark = await c.mark();
    mule = await M.summon(ctx, c);
    const again = await M.collectHits(c, mark, 2, 30_000);
    ctx.require(again.length >= 2, `the fresh mule did not engage: ${M.hitText(again)}`);
    // Measured from where the target stands now: it can have moved since the first engagement.
    const now = (await M.things(c)).find((t) => t.guid === far!.guid);
    ctx.require(now, 'the far target is not seen before the run');
    ctx.log(`M-7: Leftbehind stands ${M.groundDistance(now, start).toFixed(1)} m from where you first engaged it`);
    await M.startSampler(c, mule.guid);
    await M.runTo(c, now.x, now.y + 60, 30_000, 1);
    await c.sleep(8000);
    const d = await samples();
    const j = jumpIn(d);
    const jump = j < 0 ? null : d[j]!;
    const beforeJump = j < 0 ? null : d[j - 1]!;
    const monster = (await M.things(c)).find((t) => t.guid === far!.guid);
    const me = await M.me(c);
    const monsterAway = monster ? M.groundDistance(monster, me) : NaN;
    ctx.require(M.groundDistance(now, me) > 50, `the run ended ${Math.round(M.groundDistance(now, me))} m from the far target`);
    const end = d.at(-1);
    const path = jump ? `jumped ${M.groundDistance(jump.mule, beforeJump!.mule).toFixed(1)} m, ${jump.apart.toFixed(1)} m from you at the next sample` : `no jump over 20 m; farthest ${Math.max(...d.map((s) => s.apart)).toFixed(1)} m`;
    ctx.check('left behind, it appears beside you', !!jump && end!.apart < 6, `${path}; ${end?.apart.toFixed(1)} m from you 8 s after the run; the monster is ${monsterAway.toFixed(1)} m from you`);
    ctx.require(await M.findMule(c), 'no mule is out after the run, so no hit line would mean anything');
    mark = await c.mark();
    await c.sleep(8000);
    const after = M.muleHits(await c.linesSince(mark), owner);
    // The server measures the leash between the two bodies (cylinder distance), a metre or two less than between their centres.
    if (monsterAway > 50) ctx.check('it drops the far target', after.length === 0, `Leftbehind is ${monsterAway.toFixed(1)} m from you; in the next 8 s: ${M.hitText(after)}`);
    else ctx.skip('it drops the far target', `the monster followed you (${monsterAway.toFixed(1)} m away), so it is inside the leash again`);

    // A second monster beside the mule, and the first 60 m away: shoot the far one.
    const [near] = await M.create(ctx, c, M.TOUGH);
    await M.dress(c, near!.guid, { name: 'Closeby', harmless: true });
    await named(near!.guid, 'Closeby');
    await M.say(c, `@addspell ${ARC}`);
    const wand = await M.ci(ctx, c, 2472);
    await c.evaluate(`window.__acAgent.equip(${wand}).then((r) => r.message)`);
    await c.sleep(2000);
    mule = (await M.findMule(c)) ?? await M.summon(ctx, c);
    await M.startSampler(c, mule.guid);
    mark = await c.mark();
    const casts: string[] = [];
    // The plan's 60 m. The ground can take the arc from one spot, so a few spots at that range are tried.
    let range = NaN;
    for (const off of [0, -10, 10, -18]) {
      const at = (await M.things(c)).find((t) => t.guid === far!.guid);
      if (!at) break;
      await M.runTo(c, at.x + off, at.y + Math.sqrt(60 * 60 - off * off), 30_000, 1);
      const stood = (await M.things(c)).find((t) => t.guid === far!.guid);
      range = stood ? M.groundDistance(stood, await M.me(c)) : NaN;
      if (!(range >= 58 && range <= 62)) continue;
      await M.startSampler(c, mule.guid);
      mark = await c.mark();
      casts.length = 0;
      for (let i = 0; i < 3; i++) { casts.push(await c.evaluate<string>(`window.__acAgent.cast(${ARC}, ${far!.guid >>> 0}).then((r) => r.message)`)); await c.sleep(5000); }
      if ((await c.linesSince(mark)).some((l) => /Flame Arc/.test(l) && /Leftbehind/.test(l) && !/not cast/.test(l))) break;
    }
    ctx.require(range >= 58 && range <= 62, `the far monster is ${range.toFixed(1)} m from you, not the plan's 60`);
    const shot = await c.linesSince(mark);
    const hits = M.muleHits(shot, owner);
    const second = (await M.readSampler(c)).track.filter((s) => s.mule !== null).map((s) => M.groundDistance(s.mule!, s.me));
    const farNow = (await M.things(c)).find((t) => t.guid === far!.guid);
    const away = farNow ? M.groundDistance(farNow, await M.me(c)) : NaN;
    const landed = shot.some((l) => /^(\([a-z]+\) )?(With |You )/.test(l) && /Leftbehind/.test(l) && /Flame Arc/.test(l));
    if (!(away > 50) || !landed) ctx.skip('it ignores the monster at 60 m', `the shot did not start right: far monster ${away.toFixed(1)} m away, your spell reached it: ${landed} (${casts.join('; ').slice(0, 200)})`);
    else ctx.check('it ignores the monster at 60 m and keeps working near you', hits.some((h) => h.target === 'Closeby') && !hits.some((h) => h.target === 'Leftbehind') && Math.max(...second) <= 46, `you hit Leftbehind ${away.toFixed(1)} m away; ${M.hitText(hits)}; mule at most ${Math.max(...second).toFixed(1)} m from you`);
  },
});

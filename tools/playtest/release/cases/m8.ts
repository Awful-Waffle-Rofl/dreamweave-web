/** M-8: summons stay on the monster you aimed at, whatever else your ring hits (ACE #2913). Run once aiming at each of two. */
import { unprefixed, type CaseContext, type ReleaseCase } from '../lib.ts';
import * as M from '../mule.ts';

const AIM = 7; // Harm Other I: a few points, no projectile
const FIRST = { wcid: M.TOUGH, name: 'Alpha' };
const SECOND = { wcid: M.TOUGH, name: 'Bravo' };
const RING = 1785;
/** Your own spell damage line on `name` ("You scorch Bravo for 45 points with Flame Bolt I."). */
const yours = (line: string, name: string, spell = ''): boolean => /^((Critical hit|Sneak Attack|Recklessness)!\s+)*(You |With )/.test(unprefixed(line)) && line.includes(name) && line.includes(spell);

export const m8: ReleaseCase = M.watched({
  id: 'M-8',
  title: 'Summons stay on your target',
  needs: { clients: ['staff'] },
  timeLimitS: 360,
  async run(ctx: CaseContext) {
    const c = ctx.staff;
    await M.ensureCaster(ctx);
    await M.noComponents(ctx);
    await M.prepare(ctx, { changesLook: true });
    await M.takeLook(ctx, c, 2485, 200);
    await M.assistOn(ctx);
    await M.say(c, `@addspell ${AIM}`);
    await M.say(c, `@addspell ${RING}`);
    const wand = await M.ci(ctx, c, 2472);
    await c.evaluate(`window.__acAgent.equip(${wand}).then((r) => r.message)`);
    await c.sleep(2000);
    // A fighter: a caster mule's own ring would name the other monster by design.
    await M.keepChoice(ctx, c);
    await M.say(c, '/mule role fighter');
    // Made east and west of you, both walk up to you; once they are beside you they are made to stand.
    const put = async (wcid: number, name: string, bearing: number): Promise<number> => {
      await c.evaluate(`Promise.resolve(window.__acAgent.turn(${bearing})).then(() => 1)`);
      await c.sleep(500);
      const [m] = await M.create(ctx, c, wcid);
      await M.dress(c, m!.guid, { name, resist: 0.02, harmless: true });
      ctx.require((await M.things(c)).some((t) => t.guid === m!.guid && t.name === name), `the target did not take the name ${name}, so its other settings are not to be trusted`);
      return m!.guid;
    };
    const first = await put(FIRST.wcid, FIRST.name, 90);
    const second = await put(SECOND.wcid, SECOND.name, 270);
    await c.sleep(5000);
    for (const g of [first, second]) { await M.aim(c, g); await M.say(c, '@setproperty PropertyBool.AiImmobile true', 300); }
    await c.sleep(1500);
    const here = await M.me(c);
    const things = await M.things(c);
    const apart = [first, second].map((g) => { const t = things.find((x) => x.guid === g); return t ? M.groundDistance(t, here) : NaN; });
    ctx.require(apart.every((d) => d <= 2.6), `the targets stand ${apart.map((d) => d.toFixed(1)).join(' and ')} m from you`);
    ctx.log(`targets ${apart.map((d) => d.toFixed(1)).join(' and ')} m from you`);
    const a = { guid: first }, b = { guid: second };
    await M.summon(ctx, c);
    const owner = (await c.self()).name;
    /** One aim at one target: checks it and gives null, or gives why it could not be judged. */
    const aimOnce = async (name: string, guid: number): Promise<{ label: string; why: string } | null> => {
      const mark = await c.mark();
      const said: string[] = [];
      let landed: number | null = null;
      for (let i = 0; i < 3 && landed === null; i++) {
        said.push(await c.evaluate<string>(`window.__acAgent.cast(${AIM}, ${guid >>> 0}).then((r) => r.message)`));
        await c.waitFor(async () => { landed = (await M.timedLines(c, mark)).find((l) => yours(l.text, name, 'Harm Other'))?.t ?? null; return landed !== null; }, 5000);
      }
      if (landed === null) return { label: `aimed at ${name}`, why: `your aimed spell never landed on it: ${said.join('; ').slice(0, 200)}` };
      const ringed: string[] = [];
      for (let i = 0; i < 2; i++) {
        await c.sleep(1800);
        ringed.push(await c.evaluate<string>(`window.__acAgent.cast(${RING}, null).then((r) => r.message)`));
        if ((await c.waitFor(async () => { const l = await M.timedLines(c, mark); return [FIRST.name, SECOND.name].every((n) => l.some((x) => x.t >= landed! + 1500 && (yours(x.text, n, 'Ring') || x.text.includes(`${n} resists`)))); }, 2500)) !== null) break;
      }
      await c.sleep(4000);
      const all = await M.timedLines(c, mark);
      const held = all.filter((l) => l.t >= landed! + 1500 && l.t <= landed! + 9000);
      const hits = held.flatMap((l) => M.muleHits([l.text], owner));
      // A resisted or evaded ring reached it too.
      const reached = (x: string, n: string): boolean => yours(x, n, 'Ring') || new RegExp(`${n} (resists|evade)`).test(x);
      const ringHit = [FIRST.name, SECOND.name].filter((n) => held.some((l) => reached(l.text, n)));
      // Only a hit after the ring shows what the mule did once the ring had hit the other one.
      const ringTs = held.filter((l) => reached(l.text, FIRST.name) || reached(l.text, SECOND.name)).map((l) => l.t);
      const { ringT, after } = M.afterRing(all.filter((l) => M.muleHits([l.text], owner).length > 0), ringTs, landed! + 9000);
      const when = ringT === null ? 'no ring line of yours' : `your last ring line ${Math.round(ringT - landed!)} ms after the aimed spell, ${after.length} mule hit line(s) after it`;
      const label = `aimed at ${name}: every mule hit is on it`;
      const evidence = `${M.hitText(hits)} from 1.5 s to 9 s after your aimed spell landed; ${when}`;
      const verdict = M.aimVerdict(name, hits.map((h) => h.target), ringHit.length, after.length);
      if (verdict === 'fail') ctx.check(label, false, evidence);
      else if (ringHit.length < 2) return { label: `aimed at ${name}: the ring hits both`, why: `your ring's lines within 9 s of the bolt name only ${ringHit.join(', ') || 'none'}; the ring's answer: ${ringed.join(' / ').replace(/\n/g, ' ').slice(0, 300)}` };
      else if (verdict === 'skip') return { label, why: `${when}: too few to judge` };
      else ctx.check(label, true, `${evidence}; your ring hit both`);
      return null;
    };
    // A ring that lands late leaves too little of the 9 s hold to judge: aim again, three times in all.
    for (const [name, guid] of [[FIRST.name, a.guid], [SECOND.name, b.guid], [FIRST.name, a.guid]] as const) {
      let unjudged = await aimOnce(name, guid);
      for (let i = 1; i < 3 && unjudged !== null; i++) {
        ctx.log(`${unjudged.label}: not judged, aiming again (${unjudged.why.slice(0, 160)})`);
        await c.sleep(3000);
        unjudged = await aimOnce(name, guid);
      }
      if (unjudged !== null) ctx.skip(unjudged.label, unjudged.why);
    }
  },
});

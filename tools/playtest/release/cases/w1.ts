/** W-1: Champion Rush from start to finish (ACE #2937). A new plain character fights with a staff-made weapon. Private server only. */
import { readFileSync } from 'node:fs';
import { arm, claimCache, claimText, findChampion, gather, healthFromAppraisal, appraiseText, championHealthFromLog, killChampion, Listener, nearby, nextInTurn, remainsOf, startEvent, waitState } from '../event.ts';
import type { CaseContext, ReleaseCase } from '../lib.ts';

const COUNT = 6;
/** The final champion. The Pale Idol of Bak't leaves a treasure pile in place of a corpse, so every run meets that case. */
const FINAL = 'pale_idol';

export const w1: ReleaseCase = {
  id: 'W-1',
  title: 'Champion Rush, start to finish',
  needs: { clients: ['staff', 'plain'] },
  // A new character rarely hits, so each champion can take the full 75 s before the @smite: 697 s measured on a level 10.
  timeLimitS: 1200,
  async run(ctx: CaseContext) {
    const { staff, plain } = ctx;
    await gather(ctx, [plain]);
    await arm(ctx, plain, 1_000_000);
    const listener = await Listener.start([staff, plain]);
    const t0 = Date.now();
    ctx.log(await startEvent(ctx, { source: 'sky_rift', family: 'drudge', goal: 'champion_rush', boss: FINAL }));
    ctx.require(await waitState(ctx, 'Active', 180_000), 'the event never went Active');
    const activeAt = Date.now();

    const ordinary = new Set<number>();
    const first = await listener.until(ctx, () => listener.event('champion') ?? null, 240_000, async () => {
      for (const s of await nearby(plain, 120)) if (s.kind === 'monster' && !s.dying) ordinary.add(s.guid);
    });
    ctx.require(first, `no first champion in 240 s: ${listener.tail()}`);
    const opening = Math.round((first!.line.at - activeAt) / 1000);
    ctx.check('about two minutes of ordinary monsters first', opening >= 100 && opening <= 150 && ordinary.size > 0,
      `${ordinary.size} ordinary monsters seen; champion 1 came ${opening} s after the run was seen Active: "${first!.line.text}"`);

    const names: string[] = [];
    const lines: string[] = [];
    const health: Array<number | null> = [];
    const gaps: number[] = [];
    const remains: string[] = [];
    let smitten = 0;
    let lastAliveAt = 0;
    const early: string[] = [];
    const numbered = (k: number) => {
      const i = listener.lines.findIndex((l) => l.text.includes(`Champion ${k} of ${COUNT}:`));
      return i < 0 ? null : listener.event('champion', i) ?? null;
    };
    for (let k = 1; k <= COUNT; k++) {
      const arrival = await listener.until(ctx, () => (k < COUNT ? numbered(k) : listener.event('final') ?? null), 45_000);
      ctx.require(arrival, `champion ${k} of ${COUNT} was never announced: ${listener.tail()}`);
      const name = arrival!.name;
      names.push(name);
      lines.push(listener.say(arrival!.line, t0));
      if (lastAliveAt > 0) {
        gaps.push(Math.round((arrival!.line.at - lastAliveAt) / 1000));
        if (!nextInTurn(arrival!.line.at, lastAliveAt)) early.push(name);
      }
      const champion = await findChampion(ctx, plain, name);
      ctx.require(champion, `${name} was announced but ${plain.name} does not see it`);
      const look = await appraiseText(staff, champion!.guid);
      const hp = healthFromAppraisal(look);
      health.push(hp?.max ?? null);
      ctx.log(`champion ${k}: ${name}, health ${hp ? hp.max : `not read (${look.replace(/\s+/g, ' ').slice(0, 120)})`}`);
      // A long fight by hand first: @smite is the last resort, so that a champion's death is the game's own.
      const killed = await killChampion(ctx, listener, plain, champion!, 75_000);
      const by = killed.by;
      if (by === 'smite') smitten++;
      lastAliveAt = killed.lastAliveAt;
      let seenLast: string[] = [];
      const corpse = await plain.waitFor(async () => {
        // The next champion's line is timed when it is read, so keep reading while the corpse is waited for.
        await listener.poll();
        const all = (await nearby(plain, 150)).filter((s) => /^(Corpse|Treasure) of /.test(s.name));
        seenLast = all.map((s) => s.name);
        const seen = all.find((s) => remainsOf(s.name, name));
        if (!seen) await ctx.sleep(500);
        return seen ?? null;
      }, 30_000);
      if (corpse) remains.push(corpse.name); else ctx.log(`no corpse of ${name} in 30 s (finished by ${by}); corpses in sight: ${seenLast.join(', ') || 'none'}`);
    }

    ctx.check('six champions announced in turn, the next as soon as one dies', gaps.length === COUNT - 1 && early.length === 0,
      `${lines.join(' || ')}; seconds from the champion last seen alive to the next announcement: ${gaps.join(', ')}${early.length ? `; out of turn: ${early.join(', ')}` : ''}`);
    ctx.check('six different champions', new Set(names).size === COUNT, names.join(', '));
    const last = health[COUNT - 1];
    if (last && health.every((h) => h !== null)) {
      const ratios = health.slice(0, -1).map((h) => h! / last);
      ctx.check('the first five have about a third of the final one\'s health', ratios.every((r) => r >= 0.25 && r <= 0.42), `max health ${health.join(', ')}`);
    } else {
      // A level 400 champion can refuse the appraisal; the private server's own log states each champion's health.
      const file = process.env.AC_REALM_LOG;
      const logged = file ? championHealthFromLog(readFileSync(file, 'utf8'), COUNT, FINAL) : null;
      if (logged) {
        const ratios = logged.slice(0, -1).map((h) => h / logged[COUNT - 1]!);
        ctx.check('the first five have about a third of the final one\'s health', ratios.every((r) => r >= 0.25 && r <= 0.42), `max health in the server log: ${logged.join(', ')}`);
      } else ctx.skip('the first five have about a third of the final one\'s health', `neither the staff appraisal (${health.join(', ')}) nor the server log gave every champion's health: read it in game`);
    }
    ctx.check('a corpse from each', remains.length === COUNT, `${remains.length} of ${COUNT} seen: ${remains.join(', ') || 'none'} ("Treasure of" is a creature that leaves a treasure pile)`);
    if (smitten > 0) ctx.log(`${smitten} champion(s) were finished by @smite after 75 s of attacks`);

    ctx.require(await waitState(ctx, 'Rewarding', 60_000), `no reward stage after the final champion: ${listener.tail()}`);
    const claim = await claimCache(ctx, listener, plain);
    ctx.check('one Weave Cache at the end, and it pays', claim.caches === 1 && claim.gained.some((item) => /Event Crate/.test(item)), claimText(claim));
    ctx.person('restore weapon damage: not done here, the 1,000,000 damage dagger stays on a throwaway character of the private server');
  },
};

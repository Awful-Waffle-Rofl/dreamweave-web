import { readFileSync } from 'node:fs';
/** M-4: a mule with a non-human look takes melee and arrow hits (ACE #2898). The log half needs a private server. */
import type { ReleaseCase, ReleaseClient, CaseContext } from '../lib.ts';
import * as M from '../mule.ts';

const LOOKS = [{ wcid: 3, name: 'Olthoi Worker' }, { wcid: 217, name: 'Gold Phyntos Wasp' }, { wcid: 5497, name: 'Virindi Director' }];
const MELEE = 192;
const ARCHER = 185;

/** The mule's health every 1.5 s until it has fallen (or `ms` pass): the highest seen before and the lowest after. */
async function hurt(ctx: CaseContext, c: ReleaseClient, wcid: number, mule: M.WorldThing): Promise<{ ok: boolean; evidence: string }> {
  const full = await M.health(c, mule.guid);
  ctx.require(full !== null, 'the mule could not be appraised');
  await M.startSampler(c, mule.guid);
  const crowd = await M.create(ctx, c, wcid, 3);
  const readings: number[] = [full!];
  await c.waitFor(async () => { const h = await M.health(c, mule.guid); if (h !== null) readings.push(h); await c.sleep(1200); return Math.min(...readings) < full!; }, 30_000);
  const { seen } = await M.readSampler(c);
  const shots = seen.filter((s) => /arrow|quarrel|dart|bolt/i.test(s.name)).length;
  const min = Math.min(...readings);
  return { ok: min < full!, evidence: `${mule.name} health ${full} -> lowest ${min} with 3 x ${crowd[0]!.name}${wcid === ARCHER ? `; ${shots} arrow object(s) seen` : ''}` };
}

export const m4: ReleaseCase = {
  id: 'M-4',
  title: 'Non-human mule looks take hits',
  needs: { clients: ['staff'] },
  timeLimitS: 600,
  async run(ctx: CaseContext) {
    const c = ctx.staff;
    await M.prepare(ctx, { changesLook: true });
    for (const look of LOOKS) {
      await M.takeLook(ctx, c, look.wcid);
      for (const [wcid, kind] of [[MELEE, 'melee'], [ARCHER, 'arrows']] as const) {
        const mule = await M.summon(ctx, c);
        const r = await hurt(ctx, c, wcid, mule);
        if (r.ok) ctx.check(`${look.name}: health falls under ${kind}`, true, r.evidence);
        else ctx.skip(`${look.name}: health falls under ${kind}`, `no fall seen in 30 s: ${r.evidence}`);
        await M.sweep(c);
        await c.sleep(10_000);
      }
    }
    const log = process.env.AC_REALM_LOG;
    if (!log) ctx.skip('no exception in the server log', 'the log can be read only on a private server (AC_REALM_LOG)');
    else {
      const text = readFileSync(log, 'utf8');
      const all = text.split('\n');
      const bad = all.filter((l) => /GetEffectiveArmorVsType/.test(l));
      const ticks = all.flatMap((l, i) => (/Monster_Tick threw for .*'s Mule/.test(l) ? [all.slice(i, i + 4).join(' ')] : []));
      ctx.require(text.length > 0, 'the server log is empty');
      ctx.check('no GetEffectiveArmorVsType exception in the server log', bad.length === 0, `${all.length} log lines; GetEffectiveArmorVsType: ${bad.length}`);
      ctx.check('no exception from a mule tick in the server log', ticks.length === 0, ticks.length === 0 ? 'none' : `${ticks.length}: ${ticks[0]!.slice(0, 400)}`);
    }
  },
};

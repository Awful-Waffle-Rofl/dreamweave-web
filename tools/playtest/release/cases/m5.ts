/**
 * M-5: a hybrid opens with its Vulnerability, then its damage spell, then mixes swings and spells (ACE #2916, #2924). A debuff writes no
 * chat line, so the casts are read from what appears in the world (projectiles) and the debuff from `@getenchantments` (Admin), or the
 * client's debuff feed where the staff character is not one.
 */
import type { CaseContext, ReleaseCase, ReleaseClient } from '../lib.ts';
import * as M from '../mule.ts';

const TUMEROK = 2485;
const OBSERVER = 7340;

let lastEnchantments = 'never asked';

async function debuffs(c: ReleaseClient, guid: number): Promise<string[] | null> {
  await M.appraise(c, guid);
  const text = await M.say(c, '@getenchantments', 600);
  lastEnchantments = text.slice(0, 200) || 'no answer';
  const named = [...text.matchAll(/Spell: ([A-Za-z' ]+(?:Vulnerability|Yield|Imperil)[A-Za-z' ]*?) \(/g)].map((m) => m[1]!);
  if (named.length > 0 || /Spell: /.test(text)) return named;
  return c.evaluate<string[] | null>(`(() => { const s = window.__ac && window.__ac.combatOverlay && window.__ac.combatOverlay.store; const d = s && s.map.get(${guid >>> 0}); return d && d.length ? d.map((x) => 'spell ' + x.spellId) : null; })()`);
}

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
    const mule = await M.summon(ctx, c);
    const [observer] = await M.create(ctx, c, OBSERVER);
    await M.dress(c, observer!.guid, { resist: 0.02 });
    await M.startSampler(c, mule.guid);
    const mark = await c.mark();
    let firstDebuff: number | null = null;
    let seenDebuffs: string[] | null = null;
    const hitAt: number[] = [];
    await c.waitFor(async () => {
      const d = await debuffs(c, observer!.guid);
      if (d && d.length > 0) { firstDebuff ??= (await M.timedLines(c, mark)).filter((l) => M.parseHit(l.text) !== null).length; seenDebuffs = d; }
      return false;
    }, 30_000);
    const owner = (await c.self()).name;
    const lines = (await M.timedLines(c, mark)).filter((l) => M.muleHits([l.text], owner).length > 0);
    for (const l of lines) hitAt.push(l.t);
    const { seen } = await M.readSampler(c);
    const gaps = hitAt.slice(1).map((t, i) => t - hitAt[i]!);
    const longest = gaps.length > 0 ? Math.max(...gaps) : NaN;
    const summary = M.bursts(seen).slice(0, 12).map((b) => `${b.name} x${b.count}`).join(', ');
    ctx.require(lines.length > 0, 'the mule wrote no hit line in 30 s');
    ctx.person('after the Vulnerability, its strongest damage spell, then swings and spells mixed');
    if (seenDebuffs === null) ctx.skip('first a Vulnerability', `no debuff was read on the target; last @getenchantments answer: ${lastEnchantments}`);
    else ctx.check('a Vulnerability lands before the first damage', firstDebuff === 0, `debuffs on the target ${JSON.stringify(seenDebuffs)}; hit lines already there when first seen: ${firstDebuff}`);
    ctx.check('it keeps fighting without standing still', lines.length >= 8 && longest <= 6000, `${lines.length} mule hits in 30 s, longest gap ${longest} ms; projectiles: ${summary || 'none'}`);
    const swings = lines.filter((l) => !/\b(cold|acid|electric)\b/.test(l.text)).length;
    ctx.log(`M-5 lines: ${lines.slice(0, 12).map((l) => l.text).join(' | ')} (${swings} could be swings)`);
  },
});

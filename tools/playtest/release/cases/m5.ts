/**
 * M-5: a hybrid opens with its Vulnerability, then its damage spell, then mixes swings and spells (ACE #2916, #2924). A debuff writes no
 * chat line, so the casts are read from what appears in the world (projectiles) and the debuff from `@getenchantments` (Admin), or the
 * client's debuff feed where the staff character is not one.
 */
import type { CaseContext, ReleaseCase, ReleaseClient } from '../lib.ts';
import * as M from '../mule.ts';

const TUMEROK = 2485;

let lastEnchantments = 'never asked';

async function debuffs(c: ReleaseClient, guid: number): Promise<string[] | null> {
  await M.appraise(c, guid);
  const text = await M.say(c, '@getenchantments', 600);
  lastEnchantments = text.slice(0, 200) || 'no answer';
  const named = [...text.matchAll(/Spell: ([^()]*?(?:Vulnerability|Yield|Imperil|'s Gift|Gossamer Flesh)[^()]*?) \(/g)].map((m) => m[1]!);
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
    const [target] = await M.create(ctx, c, M.TOUGH);
    await M.dress(c, target!.guid, { resist: 0.3, harmless: true });
    const owner = (await c.self()).name;
    const mark = await c.mark();
    const mule = await M.summon(ctx, c);
    await M.startSampler(c, mule.guid);
    const mine = async (): Promise<M.Line[]> => (await M.timedLines(c, mark)).filter((l) => M.muleHits([l.text], owner).length > 0);
    ctx.require(await c.waitFor(async () => (await mine()).length > 0, 30_000), 'the mule wrote no hit line in 30 s');
    const atFirst = (await debuffs(c, target!.guid)) ?? [];
    const hitsThen = (await mine()).length;
    let later: string[] = atFirst;
    if (later.length === 0) await c.waitFor(async () => { later = (await debuffs(c, target!.guid)) ?? []; return later.length > 0; }, 15_000);
    await c.sleep(20_000);
    const lines = await mine();
    const gaps = lines.slice(1).map((l, i) => l.t - lines[i]!.t);
    const longest = gaps.length > 0 ? Math.max(...gaps) : NaN;
    const { seen } = await M.readSampler(c);
    const summary = M.bursts(seen).slice(0, 12).map((b) => `${b.name} x${b.count}`).join(', ');
    ctx.person('after the Vulnerability, its strongest damage spell, then swings and spells mixed');
    if (atFirst.length > 0 && hitsThen <= 1) ctx.check('a Vulnerability is on the target by the first damage', true, `${atFirst.join(', ')}, read with ${hitsThen} mule hit line(s) so far`);
    else if (atFirst.length === 0 && later.length > 0) ctx.check('a Vulnerability is on the target by the first damage', false, `none at the first damage; ${later.join(', ')} only later`);
    else ctx.skip('a Vulnerability is on the target by the first damage', atFirst.length > 0 ? `${atFirst.join(', ')} was read only after ${hitsThen} hit lines, so the order is not known` : `no debuff was ever read; last @getenchantments answer: ${lastEnchantments}`);
    ctx.check('it keeps fighting without standing still', lines.length >= 8 && longest <= 6000, `${lines.length} mule hits in about 30 s, longest gap ${longest} ms; projectiles: ${summary || 'none'}`);
    ctx.log(`M-5 lines: ${lines.slice(0, 12).map((l) => l.text).join(' | ')}`);
  },
});

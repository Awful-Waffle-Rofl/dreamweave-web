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
    const mule = await M.summon(ctx, c, 0);
    await M.startSampler(c, mule.guid);
    const mine = async (): Promise<M.Line[]> => (await M.timedLines(c, mark)).filter((l) => M.muleHits([l.text], owner).length > 0);
    // Read the debuff over and over, counting the hit lines before each reading: a reading that shows none after a hit is the fault.
    let hitsBefore = 0;
    let found: string[] = [];
    let missedAfterHit = 0;
    await c.waitFor(async () => {
      const hits = (await mine()).length;
      const now = (await debuffs(c, target!.guid)) ?? [];
      if (now.length === 0) { if (hits > 0) missedAfterHit = hits; return false; }
      found = now;
      hitsBefore = hits;
      return true;
    }, 30_000);
    ctx.require((await c.waitFor(async () => (await mine()).length > 0, 20_000)) !== null, 'the mule wrote no hit line');
    await c.sleep(20_000);
    const lines = await mine();
    const gaps = lines.slice(1).map((l, i) => l.t - lines[i]!.t);
    const longest = gaps.length > 0 ? Math.max(...gaps) : NaN;
    const { seen } = await M.readSampler(c);
    const summary = M.bursts(seen).slice(0, 12).map((b) => `${b.name} x${b.count}`).join(', ');
    ctx.person('after the Vulnerability, its strongest damage spell, then swings and spells mixed');
    if (missedAfterHit > 0) ctx.check('a Vulnerability is on the target by the first damage', false, `${missedAfterHit} mule hit(s) were written and the target still had none; later: ${found.join(', ') || 'never'}`);
    else if (found.length > 0 && hitsBefore <= 1) ctx.check('a Vulnerability is on the target by the first damage', true, `${found.join(', ')}, first read with ${hitsBefore} mule hit line(s) written, and no reading after a hit showed none`);
    else ctx.skip('a Vulnerability is on the target by the first damage', found.length > 0 ? `${found.join(', ')} was first read after ${hitsBefore} hit lines, so the order is not known` : `no debuff was ever read; last @getenchantments answer: ${lastEnchantments}`);
    ctx.check('it keeps fighting without standing still', lines.length >= 8 && longest <= 6000, `${lines.length} mule hits in about 30 s, longest gap ${longest} ms; projectiles: ${summary || 'none'}`);
    ctx.log(`M-5 lines: ${lines.slice(0, 12).map((l) => l.text).join(' | ')}`);
  },
});

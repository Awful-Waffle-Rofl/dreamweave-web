/**
 * Auto-play ammo fletching planner (docs/superpowers/specs/2026-12-02-autoplay-fletching-design.md).
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { PlanSkill } from '../packages/shared/src/index.ts';
import { FLETCHING_SKILL, indexRecipes, type CraftRow } from '../packages/renderer/src/agent/macro/craftPlan.ts';
import EOL from '../packages/renderer/src/agent/macro/crafts/eol.ts';
import { AMMO_TYPE_BY_NAME } from '../packages/renderer/src/dreamweave/autoplay/ammoTypes.ts';
import { fletchChance, planAmmoCraft, type AmmoCraftItem } from '../packages/renderer/src/dreamweave/autoplay/ammoCraft.ts';

const rows = JSON.parse(EOL) as CraftRow[];
const recipes = indexRecipes(rows);
const bow: AmmoCraftItem = { guid: 1, name: 'Yew Longbow', where: 'equipped', itemType: 0x100, ammoType: 1 };
const crossbow: AmmoCraftItem = { ...bow, name: 'Crossbow', ammoType: 2 };
const item = (guid: number, name: string, stack?: number): AmmoCraftItem => ({ guid, name, where: 'main pack', ...(stack ? { stack } : {}) });
const fletcher = (buffed: number, training: PlanSkill['training'] = 'trained'): PlanSkill[] => [{ id: FLETCHING_SKILL, name: 'Fletching', training, base: buffed, buffed }];
const plan = (items: AmmoCraftItem[], skills: PlanSkill[]) => planAmmoCraft({ recipes, items, skills });

describe('planAmmoCraft (auto-play fletching, owner rules 2026-12-02)', () => {
  it('table matches the world data', () => {
    const fixture = JSON.parse(readFileSync(new URL('./fixtures/dreamweave-ammo-types-eol.json', import.meta.url), 'utf8')) as Record<string, number>;
    const want = new Map(Object.entries(fixture).map(([k, v]) => [k.toLowerCase(), v]));
    expect(AMMO_TYPE_BY_NAME).toEqual(want);
    // The table holds the ammo results only (the world query); other fletching results (oil-wrapped heads, tooth picks,
    // puzzles) are absent and read as 0 = not ammo. Ammo is recognised by recipe shape, not result name: the final step
    // puts a head on a shaft, so a shaft ingredient whose result is neither a bundle nor another shaft is ammo.
    const shaftIngredient = /(arrow|quarrel)shafts?\b|dart ?shafts?\b/i;
    const shaftOrBundle = /^(wrapped )?bundle of |shaft$/i;
    const ammoRows = rows.filter((r) => r[4] === FLETCHING_SKILL && (shaftIngredient.test(r[0]) || shaftIngredient.test(r[1])) && !shaftOrBundle.test(r[2]));
    expect(ammoRows.length).toBeGreaterThan(100);
    for (const r of ammoRows) expect(AMMO_TYPE_BY_NAME.has(r[2].toLowerCase()), r[2]).toBe(true);
  });

  it('75% boundary', () => {
    expect(fletchChance(100, 63)).toBeGreaterThanOrEqual(0.75);
    expect(fletchChance(100, 64)).toBeLessThan(0.75);
    // The planner applies it: Arrow is difficulty 5, so skill 41 (36 over, 74.6%) makes nothing and 42 (37 over) does.
    const parts = [bow, item(2, 'Bundle of Arrowheads'), item(3, 'Bundle of Arrowshafts')];
    expect(plan(parts, fletcher(41))).toBeNull();
    expect(plan(parts, fletcher(42))).toMatchObject({ result: 'Arrow' });
  });

  it('highest difficulty wins', () => {
    const items = [bow, item(2, 'Bundle of Arrowheads'), item(3, 'Bundle of Greater Arrowheads'), item(4, 'Bundle of Arrowshafts')];
    expect(plan(items, fletcher(157))).toMatchObject({ result: 'Greater Arrow', for: 'Greater Arrow' });
    expect(plan(items, fletcher(156))).toMatchObject({ result: 'Arrow' });
    expect(plan(items, fletcher(157))?.why).toMatch(/^fletching Greater Arrow \(Bundle of Greater Arrowheads on Bundle of Arrowshafts\), \d+% chance$/);
  });

  it('launcher filter', () => {
    const base = [crossbow, item(2, 'Bundle of Arrowheads'), item(3, 'Bundle of Arrowshafts')];
    expect(plan(base, fletcher(400))).toBeNull();
    expect(plan([...base, item(4, 'Bundle of Quarrelshafts')], fletcher(400))).toMatchObject({ result: 'Quarrel' });
  });

  it('special launcher', () => {
    const parts = [item(2, 'Bundle of Chorizite Arrowheads'), item(3, 'Bundle of Arrowshafts')];
    expect(plan([bow, ...parts], fletcher(400))).toBeNull();
    expect(plan([{ ...bow, ammoType: 64 }, ...parts], fletcher(400))).toMatchObject({ result: 'Chorizite Arrow' });
  });

  it('head upgrades never run', () => {
    expect(plan([bow, item(2, 'Fire Oil'), item(3, 'Bundle of Arrowheads')], fletcher(400))).toBeNull();
  });

  it('untrained makes nothing', () => {
    const items = [bow, item(2, 'Bundle of Arrowheads'), item(3, 'Bundle of Arrowshafts')];
    expect(plan(items, fletcher(300, 'untrained'))).toBeNull();
    expect(plan(items, [])).toBeNull();
  });

  it('restock threshold', () => {
    const parts = [item(2, 'Bundle of Arrowheads'), item(3, 'Bundle of Arrowshafts')];
    const ammo = (stack: number, where = 'main pack'): AmmoCraftItem => ({ guid: 9, name: 'Arrow', stack, where, fits: 'MissileAmmo', ammoType: 1 });
    expect(plan([bow, ...parts, ammo(199)], fletcher(300))).not.toBeNull();
    expect(plan([bow, ...parts, ammo(200)], fletcher(300))).toBeNull();
    expect(plan([bow, ...parts, ammo(150, 'equipped'), { ...ammo(50), guid: 10 }], fletcher(300))).toBeNull();
  });

  it('equipped ammo is not an ingredient', () => {
    expect(plan([bow, { ...item(2, 'Bundle of Arrowheads'), where: 'equipped' }, item(3, 'Bundle of Arrowshafts')], fletcher(300))).toBeNull();
  });

  it('no launcher / unexamined launcher', () => {
    const parts = [item(2, 'Bundle of Arrowheads'), item(3, 'Bundle of Arrowshafts')];
    expect(plan(parts, fletcher(300))).toBeNull();
    const { ammoType: _a, ...unexamined } = bow;
    expect(() => plan([unexamined, ...parts], fletcher(300))).not.toThrow();
    expect(plan([unexamined, ...parts], fletcher(300))).toBeNull();
  });
});

/**
 * DreamWeave fork, auto-play: reads what weaponPick.ts decides from (AutoGear): what you carry with its appraisal (the
 * agent's inventory rows: wield requirements met or not), the item quick bar's live slots, and the era's recipes.
 *
 * gather() is the turn-on read: weapons and casters not yet examined are examined first, the wielded ones first, a few at
 * a time, waiting at most `timeoutMs` (the loadout gather, defaultLoadout.ts, asks about the weapons too, but its answers
 * can land after this read was taken: a wielded sword read unexamined was once no primary, and the first turn-on after a
 * login stopped with "nothing to fight with"). One still unanswered then is unusable from the pack (a wand); a wielded one
 * is fought with all the same (weaponPick.ts). The recipe and special-ammunition tables
 * are loaded once and kept, each waiting at most `timeoutMs`. now() is the same read without waiting (the controller's
 * ammunition watch).
 */
import type { LoadoutGame } from '../../agent/macro/defaultLoadout.js';
import { indexRecipes, type CraftRow } from '../../agent/macro/craftPlan.js';
import type { AutoGear, GearItem } from './weaponPick.js';

/** One inventory row as the agent lists it (AgentItem's fields this reads). */
export interface GearRow {
  guid: number; name: string; where: string; slot?: string; mask?: number; stack?: number; itemType?: number; ammoType?: number;
  fits?: string; objectDescFlags?: number; appraised?: boolean; wieldReqs?: ReadonlyArray<{ met?: boolean }>;
}

export interface AutoGearSource {
  /** Examine and read examinations (the loadout's game: main.ts loadoutGame). */
  game: Pick<LoadoutGame, 'examined' | 'examine' | 'sleep'>;
  /** What you carry and wield, with appraisals (main.ts: agentApi.inventory()). */
  rows(): GearRow[];
  /** The item quick bar's object id per slot, slot 1 first, 0 empty (main.ts: itemShortcutRestorer.objectAt). */
  quickBar(): number[];
  /** The era's recipe table (main.ts: agentApi.craftTable()). */
  recipes(): Promise<CraftRow[] | null>;
  /** The era's special ammunition, [name, UseSpecialAmmo mask] (main.ts: agentApi.specialAmmoTable()); unset: none known. */
  specialAmmo?(): Promise<Array<[string, number]> | null>;
}

const IT_WEAPON = 0x1 | 0x100 | 0x8000;
const isAmmoRow = (r: GearRow): boolean => /(^|\+)MissileAmmo(\+|$)/.test(r.fits ?? r.slot ?? '');
/** `p`, or null once `ms` has passed (or it fails). */
function within<T>(p: Promise<T | null>, ms: number, sleep: (ms: number) => Promise<void>): Promise<T | null> {
  return Promise.race([p.catch(() => null), sleep(ms).then(() => null)]);
}
/** At most this many weapons and casters are examined per turn-on, six questions out at once (as the loadout gather does). */
const MAX_EXAMINE = 20;

export function createAutoGear(src: AutoGearSource): { gather(timeoutMs?: number): Promise<AutoGear>; now(): AutoGear } {
  let recipes: Map<string, CraftRow[]> | null = null;
  let specialAmmo: Map<string, number> | null = null;
  const now = (): AutoGear => ({
    items: src.rows().map((r): GearItem => {
      const ints = src.game.examined(r.guid);
      return { ...r, ...(ints ? { ints } : {}) };
    }),
    quickBar: src.quickBar(),
    recipes,
    specialAmmo,
  });
  async function gather(timeoutMs = 6000): Promise<AutoGear> {
    const tables = Promise.all([
      recipes ? Promise.resolve(null) : within(src.recipes(), timeoutMs, src.game.sleep).then((rows) => { if (rows) recipes = indexRecipes(rows); }),
      specialAmmo || !src.specialAmmo ? Promise.resolve(null)
        : within(src.specialAmmo(), timeoutMs, src.game.sleep).then((t) => { if (t) specialAmmo = new Map(t.map(([n, m]) => [n.toLowerCase(), m])); }),
    ]);
    const unexamined = src.rows().filter((r) => ((r.itemType ?? 0) & IT_WEAPON) !== 0 && !isAmmoRow(r) && !src.game.examined(r.guid));
    // The wielded ones first: the primary is decided from them.
    const want = [...unexamined.filter((r) => r.where === 'equipped'), ...unexamined.filter((r) => r.where !== 'equipped')].slice(0, MAX_EXAMINE).map((r) => r.guid);
    const asked = new Set<number>();
    const step = 200;
    for (let t = 0; t <= timeoutMs; t += step) {
      const waiting = want.filter((g) => !src.game.examined(g));
      if (!waiting.length) break;
      const out = waiting.filter((g) => asked.has(g)).length;
      for (const g of waiting.filter((x) => !asked.has(x)).slice(0, Math.max(0, 6 - out))) { asked.add(g); src.game.examine(g); }
      await src.game.sleep(step);
    }
    await tables;
    return now();
  }
  return { gather, now };
}

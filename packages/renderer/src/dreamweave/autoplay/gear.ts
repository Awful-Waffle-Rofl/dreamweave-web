/**
 * DreamWeave fork, auto-play: reads what weaponPick.ts decides from (AutoGear): what you carry with its appraisal (the
 * agent's inventory rows: wield requirements met or not), the item quick bar's live slots, and the era's recipes.
 *
 * gather() is the turn-on read: casters not yet appraised are examined first (the loadout gather, defaultLoadout.ts, leaves
 * casters alone), a few at a time, waiting at most `timeoutMs`; one still unanswered then counts as unusable. The recipes
 * are loaded once and kept. now() is the same read without waiting (the controller's ammunition watch).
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
}

const IT_CASTER = 0x8000;
/** At most this many casters are examined per turn-on, six questions out at once (as the loadout gather does). */
const MAX_EXAMINE = 20;

export function createAutoGear(src: AutoGearSource): { gather(timeoutMs?: number): Promise<AutoGear>; now(): AutoGear } {
  let recipes: Map<string, CraftRow[]> | null = null;
  const now = (): AutoGear => ({
    items: src.rows().map((r): GearItem => {
      const ints = src.game.examined(r.guid);
      return { ...r, ...(ints ? { ints } : {}) };
    }),
    quickBar: src.quickBar(),
    recipes,
  });
  async function gather(timeoutMs = 6000): Promise<AutoGear> {
    if (!recipes) {
      try { const rows = await src.recipes(); recipes = rows ? indexRecipes(rows) : null; } catch { recipes = null; }
    }
    const want = src.rows().filter((r) => ((r.itemType ?? 0) & IT_CASTER) !== 0 && !r.appraised).slice(0, MAX_EXAMINE).map((r) => r.guid);
    const asked = new Set<number>();
    const step = 200;
    for (let t = 0; t <= timeoutMs; t += step) {
      const waiting = want.filter((g) => !src.game.examined(g));
      if (!waiting.length) break;
      const out = waiting.filter((g) => asked.has(g)).length;
      for (const g of waiting.filter((x) => !asked.has(x)).slice(0, Math.max(0, 6 - out))) { asked.add(g); src.game.examine(g); }
      await src.game.sleep(step);
    }
    return now();
  }
  return { gather, now };
}

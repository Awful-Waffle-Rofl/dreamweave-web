/**
 * DreamWeave perf-lab candidate 9 (`?npclod=`, FIDELITY TRADEOFF): creatures take their dats' own lower degrade levels sooner.
 *
 * What it changes. Every part of a server object already draws one level of its GfxObjDegradeInfo chain (models/DegradeLod.ts, retail's
 * CPhysicsPart::LoadGfxObjArray / GfxObjDegradeInfo::get_degrade), picked from the viewer distance MINUS the Degrade Distance preference.
 * The DreamWeave High tier sets that preference to 100 m (qualityTiers.ts), so a humanoid keeps its level 0 out to roughly 100 m and its
 * parts only reach their lower, cheaper levels (fewer draws: 27 draws at level 1, 14 at level 4, 7 at level 5 for Setup 0x02000001) beyond
 * that. With the switch on, the preference is capped at `?npclodm=` metres (default 20) for the parts of a marked creature, so the same
 * tables are read from the cap instead of from 100 m. Nothing else about the level choice changes: same chains, same bias (deg_mul),
 * same object / cell distance rule, same billboard modes. Pools (scenery, statics, buildings), furniture and every non-creature object
 * keep the tier's preference.
 *
 * The trade. A creature farther than the cap draws a coarser body than the tier alone would give it (the dats' authored lower levels:
 * fewer triangles, and from level 3 on fewer parts). The owner's tier choice (Degrade Distance 100, High) is "keep detail longer", so
 * this is a measured step back toward retail's default of 50. In the census town view every drawn creature stands 60-140 m away and is
 * 5-12 px tall; the loss is there, and nearer creatures keep level 0 until the cap.
 *
 * Who is excluded (never marked, so they draw exactly as with the switch off):
 *  - the player's own figure (not a server object, and its root carries DegradeLod.NO_DEGRADE_KEY);
 *  - the selected target (read per frame, so selecting a creature gives it full detail at once, deselecting hands it back);
 *  - anything held, worn or wielded by the player: an item whose wielder is one of the player's guids, and the held copies
 *    drawn on the player's own parts (they sit under the player's root, which is NO_DEGRADE);
 *  - every non-creature object (doors, chests, signs, lifestones, forges that are not creatures).
 * A creature that holds something (an NPC's sword) is marked as a whole, so its held copy follows its holder's detail.
 *
 * Picking is unchanged: a degraded creature stays clickable. Level meshes are visual only; the pick raycasts every mesh under the object's root
 * (ServerObjectManager.ts:2763-2766 checks the root's `visible`, not a part's), and the hidden level-0 meshes stay in it, so the full-detail
 * geometry still answers the ray.
 *
 * `?npclod=0` turns it off on every build; `1` turns it on where URL overrides are honoured; otherwise the DreamWeave edition's default
 * (on in this candidate, which is how perf-ab measures it) and off in the upstream edition. `?npclodm=<metres>` sets the cap, honoured
 * only where URL overrides are (the same rule as the switch's `1`).
 */
import type { Object3D } from 'three';
import { ItemType } from '@ac/shared';
import { DegradeLod } from '../../models/DegradeLod.js';
import { urlOverridesEnabled } from '../../config/urlOverrides.js';
import { pagePerfSwitch } from './perfSwitch.js';

/** The DreamWeave edition's default for the switch: on in this candidate (the owner decides the card after the night run). */
export const NPC_LOD_DREAMWEAVE_DEFAULT = true;
/** `?npclod=`: creatures cap the Degrade Distance preference at the threshold (off in the upstream edition). */
export const npcLodOn: () => boolean = pagePerfSwitch('npclod', NPC_LOD_DREAMWEAVE_DEFAULT);

/** The default cap, metres: the camera distance up to which a creature's parts read their tables with no extra shift. */
export const NPC_LOD_DEFAULT_CAP_M = 20;
/** The largest cap honoured (the High tier's own Degrade Distance is 100: a larger cap changes nothing). */
export const NPC_LOD_MAX_CAP_M = 100;

/** The cap a URL asks for (pure: the tests call it). Anything but a finite number in [0, 100] from an override-honouring page is the default. */
export function npcLodCapFromSearch(search: string, urlOverrides: boolean): number {
  if (!urlOverrides) return NPC_LOD_DEFAULT_CAP_M;
  const raw = new URLSearchParams(search).get('npclodm');
  if (raw === null || raw.trim() === '') return NPC_LOD_DEFAULT_CAP_M;
  const v = Number(raw);
  if (!Number.isFinite(v) || v < 0 || v > NPC_LOD_MAX_CAP_M) return NPC_LOD_DEFAULT_CAP_M;
  return v;
}

let capCache: number | null = null;
/** The page's cap in metres, read from the URL on the first call and cached. */
export function npcLodCapM(): number {
  capCache ??= npcLodCapFromSearch(typeof location !== 'undefined' ? location.search : '', urlOverridesEnabled());
  return capCache;
}

/** What eligibility reads of a server object (ServerObjectManager's ServerObject). */
export interface NpcLodObject {
  guid: number;
  mesh: Object3D | null;
  itemType: number;
  wielderId?: number;
}

/**
 * Whether an object's parts take the cap (pure: the tests call it). A creature that is not the player, not the selected target, and not
 * held or worn by the player.
 */
export function npcLodEligible(o: Pick<NpcLodObject, 'guid' | 'itemType' | 'wielderId'>, ownGuids: readonly number[], selectedGuid: number): boolean {
  if ((o.itemType & ItemType.Creature) === 0) return false;
  // Defensive: this clause cannot fire today (ServerObjectManager.ts:1290 never creates the player as a server object, so its guid is
  // never in the object map this reads). It keeps the rule true if a player record is ever added.
  if (ownGuids.includes(o.guid)) return false;
  if (selectedGuid !== 0 && o.guid === selectedGuid) return false;
  // Defensive as well: held items are not creatures, so the creature test above already drops a player's sword. Kept for the same reason.
  if (o.wielderId && ownGuids.includes(o.wielderId)) return false;
  return true;
}

/**
 * Once per frame before DegradeLod.updateParts: set the cap and mark each object root eligible or not. With the switch off the cap is
 * null (DegradeLod ignores every mark) and no object is touched. A root whose mark is already right is not written. The loop itself does
 * not allocate; the caller builds `objects` (syncNpcLodFrame returns before building it when the switch is off).
 */
export function syncNpcLod(
  lod: Pick<DegradeLod, 'npcDegradeCap'>, on: boolean, capM: number,
  objects: Iterable<NpcLodObject>, ownGuids: readonly number[], selectedGuid: number,
): void {
  if (!on) { lod.npcDegradeCap = null; return; }
  lod.npcDegradeCap = capM;
  for (const o of objects) {
    const root = o.mesh;
    if (!root) continue;
    const want = npcLodEligible(o, ownGuids, selectedGuid);
    if ((root.userData[DegradeLod.NPC_LOD_KEY] === true) !== want) root.userData[DegradeLod.NPC_LOD_KEY] = want;
  }
}

/** What the per-frame call reads of the ServerObjectManager. */
export interface NpcLodSource {
  getAllObjects(): ReadonlyMap<number, NpcLodObject>;
  ownGuids(): readonly number[];
}

/**
 * The frame's call (main.ts, and the census's frameStep): the page's switch and cap, the manager's objects and own guids, and the selected
 * target's guid. `on` / `capM` are overridable for tools that sweep them in one world and for the tests. No manager yet (before login):
 * the cap is still set, nothing is marked.
 */
export function syncNpcLodFrame(
  lod: Pick<DegradeLod, 'npcDegradeCap'>, som: NpcLodSource | null, selectedGuid: number,
  on: boolean = npcLodOn(), capM: number = npcLodCapM(),
): void {
  // Off: one assignment and nothing else. Return before building the arguments (a Map iterator, and ownGuids() rewrites its list).
  if (!on) { lod.npcDegradeCap = null; return; }
  syncNpcLod(lod, on, capM, som ? som.getAllObjects().values() : [], som ? som.ownGuids() : [], selectedGuid);
}

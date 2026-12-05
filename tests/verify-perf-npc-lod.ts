/**
 * Perf-lab candidate 9 (`?npclod=`, dreamweave/perf/npcLod.ts + DegradeLod.npcDegradeCap): creatures cap the Degrade Distance preference.
 *
 *   1. the threshold: the URL parse (default, the override rule, range), the cap rule in DegradeLod.levelFor (min of the preference and the cap,
 *      never above it) and the levels updateParts gives a marked creature, against literal levels worked out from the chain below;
 *   2. the exclusions: the player, the selected target, what the player holds or wears and every non-creature are never marked, and an
 *      unmarked object's parts get exactly the tier's level;
 *   3. switch off: the cap is null, no object is touched, and every part's level is the one selectDegradeLevel (unchanged by this candidate)
 *      gives with the tier's preference, for marked and unmarked roots alike.
 * The whole-world count (a real Setup 0x02000001 at the town view, off = as drawn) is tools/probe-npc-lod.ts, which needs the dats.
 */
import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { ItemType } from '@ac/shared';
import {
  DegradeLod, DegradeMode, selectDegradeLevel, type DegradeChain,
} from '../packages/renderer/src/models/DegradeLod.js';
import {
  NPC_LOD_DEFAULT_CAP_M, NPC_LOD_DREAMWEAVE_DEFAULT, NPC_LOD_MAX_CAP_M, npcLodCapFromSearch, npcLodEligible, syncNpcLod, syncNpcLodFrame, type NpcLodObject, type NpcLodSource,
} from '../packages/renderer/src/dreamweave/perf/npcLod.js';
import { attachHeldChild } from '../packages/renderer/src/models/WieldedItemVisual.js';
import { perfSwitchOn } from '../packages/renderer/src/dreamweave/perf/perfSwitch.js';

const GFX = 0x01000001;
/**
 * A humanoid-shaped chain: at bias 1 level i holds while the shifted distance is under maxDist_i (selectDegradeLevel), so the levels switch
 * at shifted distances 8 / 15 / 30 / 84 and the last one is INVALID (the part vanishes), like the dats' chains for Setup 0x02000001.
 */
const LEVELS = [
  { gfxObjId: GFX, degradeMode: DegradeMode.Normal, minDist: 2, idealDist: 4, maxDist: 8 },
  { gfxObjId: 0x01000002, degradeMode: DegradeMode.Normal, minDist: 4, idealDist: 8, maxDist: 15 },
  { gfxObjId: 0x01000003, degradeMode: DegradeMode.Normal, minDist: 8, idealDist: 15, maxDist: 30 },
  { gfxObjId: 0x01000004, degradeMode: DegradeMode.Normal, minDist: 15, idealDist: 30, maxDist: 84 },
  { gfxObjId: 0, degradeMode: DegradeMode.Normal, minDist: 3e38, idealDist: 3e38, maxDist: 3e38 },
];
const CHAIN: DegradeChain = { infoId: 0x11000000, degrades: LEVELS, levelIds: LEVELS.map(l => l.gfxObjId), sortCenter: new THREE.Vector3() };
/** The High tier: Degrade Distance 100, bias 1, Adaptive off so the bias is the slider's (the town-40fps scenario's tier). */
const TIER = { degradeDistance: 100, adaptiveDegradeBias: 1, adaptiveDegrade: false } as const;

const PLAYER = 0x50000001;
const SELECTED = 0x80000010;

function newLod(): DegradeLod {
  const lod = new DegradeLod(null);
  lod.setChain(GFX, CHAIN);
  lod.setPrefs(TIER);
  return lod;
}

interface World { scene: THREE.Scene; roots: Map<number, THREE.Group>; parts: Map<number, THREE.Group>; objects: NpcLodObject[] }

/** One object root per entry at (x, 0, 0), each with one part registered with the lod; the viewer stands at the origin. */
function world(lod: DegradeLod, entries: Array<{ guid: number; x: number; itemType: number; wielderId?: number; noDegrade?: boolean }>): World {
  const scene = new THREE.Scene();
  const w: World = { scene, roots: new Map(), parts: new Map(), objects: [] };
  for (const e of entries) {
    const root = new THREE.Group();
    root.position.set(e.x, 0, 0);
    if (e.noDegrade) root.userData[DegradeLod.NO_DEGRADE_KEY] = true;
    const part = new THREE.Group();
    part.name = 'part_0';
    part.add(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial()));
    root.add(part);
    scene.add(root);
    expect(lod.attachPart(part, GFX, () => new THREE.Group())).toBe(true);
    w.roots.set(e.guid, root); w.parts.set(e.guid, part);
    w.objects.push({ guid: e.guid, mesh: root, itemType: e.itemType, wielderId: e.wielderId });
  }
  scene.updateMatrixWorld(true);
  return w;
}

const levelOf = (w: World, guid: number): number => w.parts.get(guid)!.userData.acDegrade.level;
const VIEWER = new THREE.Vector3(0, 0, 0);

describe('the threshold', () => {
  it('parses ?npclodm= only where URL overrides are honoured, and keeps the default for anything outside [0, 100]', () => {
    expect(NPC_LOD_DEFAULT_CAP_M).toBe(20);
    expect(npcLodCapFromSearch('', true)).toBe(20);
    expect(npcLodCapFromSearch('?npclodm=30', false)).toBe(20); // a prod build ignores the override
    expect(npcLodCapFromSearch('?npclodm=30', true)).toBe(30);
    expect(npcLodCapFromSearch('?npclodm=0', true)).toBe(0);
    expect(npcLodCapFromSearch('?npclodm=12.5', true)).toBe(12.5);
    expect(npcLodCapFromSearch(`?npclodm=${NPC_LOD_MAX_CAP_M}`, true)).toBe(100);
    for (const bad of ['', ' ', 'abc', '-1', '101', 'NaN', 'Infinity']) expect(npcLodCapFromSearch(`?npclodm=${bad}`, true)).toBe(20);
  });

  it('the switch is on by default in the DreamWeave edition, off upstream, and ?npclod=0 turns it off everywhere', () => {
    const at = (search: string, dreamWeave: boolean, urlOverrides: boolean): boolean => perfSwitchOn('npclod', { search, dreamWeave, urlOverrides, dreamWeaveDefault: NPC_LOD_DREAMWEAVE_DEFAULT });
    expect(NPC_LOD_DREAMWEAVE_DEFAULT).toBe(true);
    expect(at('', true, false)).toBe(true);
    expect(at('', false, false)).toBe(false);
    expect(at('?npclod=0', true, false)).toBe(false);
    expect(at('?npclod=0', true, true)).toBe(false);
    expect(at('?npclod=1', false, true)).toBe(true);
  });

  it('levelFor caps the shift at the cap and never raises it', () => {
    const lod = newLod();
    lod.npcDegradeCap = 20;
    // 60 m: tier shift 100 -> shifted 0 -> level 0; cap 20 -> shifted 40 -> under 84 -> level 3 (literal, from LEVELS)
    expect(lod.levelFor(CHAIN, 60, false)).toBe(0);
    expect(lod.levelFor(CHAIN, 60, true)).toBe(3);
    // within the cap: the same level 0 either way
    expect(lod.levelFor(CHAIN, 20, true)).toBe(0);
    expect(lod.levelFor(CHAIN, 27.9, true)).toBe(0); // shifted 7.9: under 8
    expect(lod.levelFor(CHAIN, 28, true)).toBe(1); // shifted 8: not under 8, so level 1
  });

  it('a cap at or above the tier preference changes nothing, and so does a null cap', () => {
    for (const cap of [100, 250, null]) {
      const lod = newLod();
      lod.npcDegradeCap = cap;
      for (let d = 0; d <= 240; d += 4) expect(lod.levelFor(CHAIN, d, true)).toBe(selectDegradeLevel(LEVELS, d, 100, 1));
    }
  });

  it('updateParts gives a marked creature the capped level and an unmarked one the tier level, at the same distance', () => {
    const lod = newLod();
    lod.npcDegradeCap = 20;
    const w = world(lod, [{ guid: 1, x: 60, itemType: ItemType.Creature }, { guid: 2, x: 60, itemType: ItemType.Creature }]);
    w.roots.get(1)!.userData[DegradeLod.NPC_LOD_KEY] = true;
    lod.updateParts(VIEWER, w.scene);
    expect(levelOf(w, 1)).toBe(3);
    expect(levelOf(w, 2)).toBe(0);
    // at 110 m the cap reaches the INVALID last level (shifted 90, not under 84) where the tier is at level 1 (shifted 10, under 15)
    w.roots.get(1)!.position.x = 110; w.roots.get(2)!.position.x = 110; w.scene.updateMatrixWorld(true);
    lod.updateParts(VIEWER, w.scene);
    expect(levelOf(w, 1)).toBe(4);
    expect(levelOf(w, 2)).toBe(1);
  });
});

describe('the exclusions', () => {
  const own = [PLAYER];
  const creature = ItemType.Creature;
  it('npcLodEligible: a creature other than the player and the selected target, not held by the player', () => {
    expect(npcLodEligible({ guid: 7, itemType: creature }, own, 0)).toBe(true);
    expect(npcLodEligible({ guid: PLAYER, itemType: creature }, own, 0)).toBe(false); // the player
    expect(npcLodEligible({ guid: SELECTED, itemType: creature }, own, SELECTED)).toBe(false); // the selected target
    expect(npcLodEligible({ guid: SELECTED, itemType: creature }, own, 0)).toBe(true); // deselected: marked again
    expect(npcLodEligible({ guid: 8, itemType: creature, wielderId: PLAYER }, own, 0)).toBe(false); // worn or wielded by the player
    expect(npcLodEligible({ guid: 9, itemType: creature, wielderId: 7 }, own, 0)).toBe(true); // a creature holding or holding on to another creature: not the player's
    expect(npcLodEligible({ guid: 10, itemType: ItemType.MeleeWeapon }, own, 0)).toBe(false); // not a creature
    expect(npcLodEligible({ guid: 11, itemType: ItemType.MeleeWeapon, wielderId: PLAYER }, own, 0)).toBe(false); // the player's sword
    expect(npcLodEligible({ guid: 12, itemType: 0 }, own, 0)).toBe(false);
    expect(npcLodEligible({ guid: 13, itemType: creature | ItemType.Misc }, own, 0)).toBe(true); // a creature bit among others
    expect(npcLodEligible({ guid: 14, itemType: creature }, [], 0)).toBe(true); // no own guids yet
  });

  it('syncNpcLod marks creatures only; the selected target and the player keep the tier level through updateParts', () => {
    const lod = newLod();
    const w = world(lod, [
      { guid: 21, x: 60, itemType: ItemType.Creature }, // a distant NPC
      { guid: SELECTED, x: 60, itemType: ItemType.Creature }, // the selected target
      { guid: PLAYER, x: 60, itemType: ItemType.Creature, noDegrade: true }, // the player's own figure (NO_DEGRADE root)
      { guid: 22, x: 60, itemType: ItemType.MeleeWeapon, wielderId: PLAYER }, // an item the player wields
      { guid: 23, x: 60, itemType: ItemType.Misc }, // a door / sign / chest
    ]);
    syncNpcLod(lod, true, 20, w.objects, [PLAYER], SELECTED);
    expect(lod.npcDegradeCap).toBe(20);
    lod.updateParts(VIEWER, w.scene);
    expect(levelOf(w, 21)).toBe(3);
    expect(levelOf(w, SELECTED)).toBe(0);
    expect(levelOf(w, PLAYER)).toBe(0);
    expect(levelOf(w, 22)).toBe(0);
    expect(levelOf(w, 23)).toBe(0);
    // selecting the NPC gives it full detail on the next frame; deselecting hands it back
    syncNpcLod(lod, true, 20, w.objects, [PLAYER], 21);
    lod.updateParts(VIEWER, w.scene);
    expect(levelOf(w, 21)).toBe(0);
    expect(levelOf(w, SELECTED)).toBe(3);
    syncNpcLod(lod, true, 20, w.objects, [PLAYER], 0);
    lod.updateParts(VIEWER, w.scene);
    expect(levelOf(w, 21)).toBe(3);
  });

  it('a player-marked root never degrades even if something marks it: NO_DEGRADE beats the cap', () => {
    const lod = newLod();
    lod.npcDegradeCap = 0;
    const w = world(lod, [{ guid: PLAYER, x: 200, itemType: ItemType.Creature, noDegrade: true }]);
    w.roots.get(PLAYER)!.userData[DegradeLod.NPC_LOD_KEY] = true;
    lod.updateParts(VIEWER, w.scene);
    expect(levelOf(w, PLAYER)).toBe(0);
  });

  it('what a held copy sits under decides it: a copy under a marked NPC follows the NPC, a copy under the player does not', () => {
    const lod = newLod();
    lod.npcDegradeCap = 20;
    const w = world(lod, [{ guid: 31, x: 60, itemType: ItemType.Creature }, { guid: PLAYER, x: 60, itemType: ItemType.Creature, noDegrade: true }]);
    for (const guid of [31, PLAYER]) {
      const held = new THREE.Group(); // the copy of a held sword, on its holder's part
      const heldPart = new THREE.Group(); heldPart.name = 'part_0';
      heldPart.add(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial()));
      held.add(heldPart);
      w.parts.get(guid)!.add(held);
      expect(lod.attachPart(heldPart, GFX, () => new THREE.Group())).toBe(true);
      w.parts.set(guid * 10, heldPart);
    }
    w.roots.get(31)!.userData[DegradeLod.NPC_LOD_KEY] = true;
    w.scene.updateMatrixWorld(true);
    lod.updateParts(VIEWER, w.scene);
    expect(levelOf(w, 310)).toBe(3);
    expect(levelOf(w, PLAYER * 10)).toBe(0);
  });
  it('a wielded_* copy attached the way attachHeldChild does follows its holder: marked NPC -> capped level, player -> level 0, then selecting the NPC hands it full detail', () => {
    const lod = newLod();
    const w = world(lod, [{ guid: 61, x: 60, itemType: ItemType.Creature }, { guid: PLAYER, x: 60, itemType: ItemType.Creature, noDegrade: true }]);
    const copies = new Map<number, THREE.Group>();
    for (const [holder, wielded] of [[61, 0x70000001], [PLAYER, 0x70000002]] as const) {
      const itemMesh = new THREE.Group(); // buildWieldedItemMesh's root: the item's own setup, one registered part
      const itemPart = new THREE.Group(); itemPart.name = 'part_0';
      itemPart.add(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial()));
      itemMesh.add(itemPart);
      expect(lod.attachPart(itemPart, GFX, () => new THREE.Group())).toBe(true);
      attachHeldChild(w.roots.get(holder)!, w.parts.get(holder)!, itemMesh, 1, wielded);
      expect(itemMesh.name).toBe('wielded_1');
      expect(itemMesh.parent).toBe(w.parts.get(holder));
      copies.set(holder, itemPart as unknown as THREE.Group);
    }
    w.scene.updateMatrixWorld(true);
    syncNpcLod(lod, true, 20, w.objects, [PLAYER], 0);
    lod.updateParts(VIEWER, w.scene);
    expect(copies.get(61)!.userData.acDegrade.level).toBe(3);
    expect(copies.get(PLAYER)!.userData.acDegrade.level).toBe(0);
    syncNpcLod(lod, true, 20, w.objects, [PLAYER], 61);
    lod.updateParts(VIEWER, w.scene);
    expect(copies.get(61)!.userData.acDegrade.level).toBe(0);
  });
});

describe('the frame call', () => {
  it('reads the manager\'s objects and own guids and the selected guid; no manager yet sets the cap and marks nothing', () => {
    const lod = newLod();
    const w = world(lod, [{ guid: 51, x: 60, itemType: ItemType.Creature }, { guid: SELECTED, x: 60, itemType: ItemType.Creature }, { guid: PLAYER, x: 60, itemType: ItemType.Creature }]);
    const som: NpcLodSource = { getAllObjects: () => new Map(w.objects.map((o) => [o.guid, o] as const)), ownGuids: () => [PLAYER] };
    syncNpcLodFrame(lod, som, SELECTED, true, 20);
    expect(lod.npcDegradeCap).toBe(20);
    expect(w.roots.get(51)!.userData[DegradeLod.NPC_LOD_KEY]).toBe(true);
    expect(w.roots.get(SELECTED)!.userData[DegradeLod.NPC_LOD_KEY]).not.toBe(true);
    expect(w.roots.get(PLAYER)!.userData[DegradeLod.NPC_LOD_KEY]).not.toBe(true);
    const empty = newLod();
    syncNpcLodFrame(empty, null, 0, true, 35);
    expect(empty.npcDegradeCap).toBe(35);
    syncNpcLodFrame(empty, null, 0, false, 35);
    expect(empty.npcDegradeCap).toBeNull();
    // off: the manager is never read (no iterator built, ownGuids() not called)
    let reads = 0;
    const counting: NpcLodSource = { getAllObjects: () => { reads++; return new Map(); }, ownGuids: () => { reads++; return []; } };
    syncNpcLodFrame(empty, counting, 0, false, 20);
    expect(reads).toBe(0);
    expect(empty.npcDegradeCap).toBeNull();
    syncNpcLodFrame(empty, counting, 0, true, 20);
    expect(reads).toBe(2);
    // the page's own switch is off outside the DreamWeave edition (this process sets none): the defaults give a null cap
    syncNpcLodFrame(empty, som, 0);
    expect(empty.npcDegradeCap).toBeNull();
  });
});

describe('switch off', () => {
  it('no cap, no writes: off clears a cap an earlier frame set and touches no object', () => {
    const lod = newLod();
    const w = world(lod, [{ guid: 41, x: 60, itemType: ItemType.Creature }, { guid: 42, x: 90, itemType: ItemType.Misc }]);
    syncNpcLod(lod, false, 20, w.objects, [PLAYER], 0);
    expect(lod.npcDegradeCap).toBeNull();
    for (const root of w.roots.values()) expect(Object.prototype.hasOwnProperty.call(root.userData, DegradeLod.NPC_LOD_KEY)).toBe(false);
    syncNpcLod(lod, true, 20, w.objects, [PLAYER], 0);
    expect(lod.npcDegradeCap).toBe(20);
    syncNpcLod(lod, false, 20, w.objects, [PLAYER], 0);
    expect(lod.npcDegradeCap).toBeNull();
  });

  it('every part is at the level selectDegradeLevel gives with the tier preference, marked or not, over a spread of distances', () => {
    const lod = newLod();
    const entries = [] as Array<{ guid: number; x: number; itemType: number }>;
    for (let i = 0; i < 60; i++) entries.push({ guid: 100 + i, x: 3 + i * 4.7, itemType: i % 3 === 0 ? ItemType.Misc : ItemType.Creature });
    const w = world(lod, entries);
    // marks left on the roots by an earlier on-frame must not matter while the cap is null
    for (const root of w.roots.values()) root.userData[DegradeLod.NPC_LOD_KEY] = true;
    syncNpcLod(lod, false, 20, w.objects, [PLAYER], 0);
    lod.updateParts(VIEWER, w.scene);
    const expected = entries.map((e) => selectDegradeLevel(LEVELS, e.x, 100, 1));
    expect(entries.map((e) => levelOf(w, e.guid))).toEqual(expected);
    // a spread, so the comparison means something
    expect(new Set(expected).size).toBeGreaterThan(2);
    // and the same world with the cap ON differs for creatures (the control: the equality above is not vacuous)
    syncNpcLod(lod, true, 20, w.objects, [PLAYER], 0);
    lod.updateParts(VIEWER, w.scene);
    expect(entries.map((e) => levelOf(w, e.guid))).not.toEqual(expected);
    // off again: back to the tier levels exactly
    syncNpcLod(lod, false, 20, w.objects, [PLAYER], 0);
    lod.updateParts(VIEWER, w.scene);
    expect(entries.map((e) => levelOf(w, e.guid))).toEqual(expected);
  });
});

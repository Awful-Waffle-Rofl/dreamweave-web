/**
 * tools/playtest planner, strict mode: the GUIDE step decides kill vs pickup for the item it wants, not the item's create-list history (owner ruling
 * 2026-12-21: "If the target item is held by a creature, we need to kill the creature. If the target item is just on the ground, we just pick it up.
 * direction data should be clear about what the wcid is.").
 *
 * The case that failed live: FacilityHubSuntik `item` (done hasItem 1439, wraps AcidAxe through `axe`, pins dungeon cell 0x0113). The axe is placed on the
 * ground at that pin; the playbook ALSO lists a `create 1486 dest 8` row whose generator is nowhere in the world, and the plan was `navto npc 1486` plus a
 * fightLoot (`navto ERR noplacement wcid=1486`). Pure: no browser, no shard. The builders below are hand-built fixtures, so the shapes are exactly the
 * playbook's (`items`, `weenies`, `landblockSets`, `pin`, `guide`), not text read out of the planner.
 */
import { describe, expect, it } from 'vitest';
import type { Condition, Guide, GuideStep, ItemSource, Playbook } from '../tools/playtest/playbook.ts';
import { describeAction, planGuide, type Plan, type PlannedStep } from '../tools/playtest/planner.ts';

const AXE = 1439;
const DEAD_DROPPER = 1486;
const BOSS = 1600;
const OTHER = 1601;
const NPC = 600;
const CHEST = 43031;
const OTHER_CHEST = 43032;
const KEY = 35504;
const PIN = { set: 'dungeon', cell: '0x0113', x: 156.642, y: 137.126, z: 223.205 };
const ELSEWHERE = { set: 'far', cell: '0x0101', x: 1, y: 2, z: 3 };

const step = (id: string, done: Condition, extra: Partial<GuideStep> = {}): GuideStep => ({ id, text: `step ${id}`, done, ...extra });
const guideOf = (id: string, steps: GuideStep[], extra: Partial<Guide> = {}): Guide => ({ id, title: id, tier: 'A', requires: [], landblockSets: { dungeon: ['0x8493'], far: ['0x7777'] }, steps, complete: { allSteps: true }, ...extra });
const create = (source: number, destination = 8): ItemSource => ({ kind: 'create', source, destination, chance: 1 });
const placed = (landblock: string): ItemSource => ({ kind: 'placed', landblock });

function pbOf(guides: Guide[], items: Record<string, ItemSource[]>): Playbook {
  const weenies: Record<string, { type: number; name: string | null }> = {
    [String(DEAD_DROPPER)]: { type: 10, name: 'Mosswart Mucker' },
    [String(BOSS)]: { type: 10, name: 'Boss' },
    [String(OTHER)]: { type: 10, name: 'Other' },
    [String(NPC)]: { type: 10, name: 'Npc' },
    [String(CHEST)]: { type: 20, name: 'Engraved Chest' },
    [String(OTHER_CHEST)]: { type: 20, name: 'Other Chest' },
  };
  return { schema: 2, guidesSha: '0123456789abcdef', guides: Object.fromEntries(guides.map((g) => [g.id, g])), dropped: [], writers: {}, weenies, carriers: {}, items };
}

const lines = (s: PlannedStep): string[] => s.actions.map(describeAction);
const stepOf = (p: Plan, id: string): PlannedStep => p.steps.find((s) => s.id === id)!;
const kills = (s: PlannedStep): Array<{ creature: number; item: number }> => s.actions.flatMap((a) => (a.kind === 'fightLoot' ? [{ creature: a.creature, item: a.item }] : []));
const pickups = (s: PlannedStep): number[] => s.actions.flatMap((a) => (a.kind === 'agent' && a.op === 'pickUp' ? [a.target.wcid] : []));
/** The plan of guide `G`, step `id`. */
const planStep = (pb: Playbook, id: string): PlannedStep => stepOf(planGuide(pb, 'G', { strict: true }), id);

/** Suntik's shape: the axe is placed in the pinned landblock and a create row from a dropper that is nowhere in the world is also listed. */
const suntikItems = (): Record<string, ItemSource[]> => ({ [String(AXE)]: [create(DEAD_DROPPER), placed('0x8493')] });

// ------------------------------------------------------------------------------------------------------------------------------- the pin shows the item on the ground

describe('a step whose pin shows the item on the ground plans a pickup, whatever the create history', () => {
  it('Suntik: a wrapper step (hasItem, pin) over a manual through-step: pickup, no kill of the dead dropper', () => {
    const inner = guideOf('Axe', [step('axe', { manual: true }, { pin: PIN }), step('return', { stamp: 'AxeDone' }, { npc: NPC })]);
    const outer = guideOf('G', [step('item', { hasItem: AXE, count: 1 }, { guide: { id: 'Axe', through: 'axe' }, pin: PIN })]);
    const s = planStep(pbOf([outer, inner], suntikItems()), 'item');
    expect(pickups(s)).toEqual([AXE]);
    expect(kills(s)).toEqual([]);
    expect(lines(s).some((l) => l.includes(String(DEAD_DROPPER)))).toBe(false);
    expect(s.mode).toBe('real');
  });

  it('the same item on a plain (unwrapped) hasItem step with a pin in the landblock: pickup', () => {
    const g = guideOf('G', [step('item', { hasItem: AXE }, { pin: PIN })]);
    const s = planStep(pbOf([g], suntikItems()), 'item');
    expect(pickups(s)).toEqual([AXE]);
    expect(kills(s)).toEqual([]);
  });

  it('only the wrapped through-step carries the pin (the wrapper has none): still a pickup', () => {
    const inner = guideOf('Axe', [step('axe', { manual: true }, { pin: PIN })]);
    const outer = guideOf('G', [step('item', { hasItem: AXE }, { guide: { id: 'Axe', through: 'axe' } })]);
    const s = planStep(pbOf([outer, inner], suntikItems()), 'item');
    expect(pickups(s)).toEqual([AXE]);
    expect(kills(s)).toEqual([]);
  });

  it('a pin that IS the item (a wcid pin equal to the target) plans the pickup too', () => {
    const g = guideOf('G', [step('item', { hasItem: AXE }, { pin: { wcid: AXE } })]);
    const s = planStep(pbOf([g], suntikItems()), 'item');
    expect(pickups(s)).toEqual([AXE]);
    expect(kills(s)).toEqual([]);
  });

  it('a pin on the item whose playbook row has no ground source is NOT a pickup (nothing to walk to): the history stays', () => {
    const g = guideOf('G', [step('item', { hasItem: AXE }, { pin: { wcid: AXE } })]);
    const s = planStep(pbOf([g], { [String(AXE)]: [create(DEAD_DROPPER)] }), 'item');
    expect(kills(s)).toEqual([{ creature: DEAD_DROPPER, item: AXE }]);
  });
});

// ------------------------------------------------------------------------------------------------------------------------------- the step names a creature that holds the item

describe('a step that names a creature that drops the item plans the kill, even when the item is also placed', () => {
  const items = (): Record<string, ItemSource[]> => ({ [String(AXE)]: [create(BOSS), create(OTHER), placed('0x8493')] });

  it('the step pins the creature (pin wcid): kill THAT creature only (the second dropper, so the playbook order cannot pick it), not both droppers', () => {
    const g = guideOf('G', [step('item', { hasItem: AXE }, { pin: { wcid: OTHER } })]);
    const s = planStep(pbOf([g], items()), 'item');
    expect(kills(s)).toEqual([{ creature: OTHER, item: AXE }]);
    expect(s.actions.find((a) => a.kind === 'fightLoot' && a.candidates !== undefined)).toBeUndefined();
  });

  it('the step names the creature as its npc, with a set pin over a placement in the same landblock: kill, not pickup', () => {
    const g = guideOf('G', [step('item', { hasItem: AXE }, { npc: BOSS, pin: PIN })]);
    const s = planStep(pbOf([g], items()), 'item');
    expect(kills(s)).toEqual([{ creature: BOSS, item: AXE }]);
    expect(pickups(s)).toEqual([]);
  });

  it('a wrapped through-step that pins the creature decides for the wrapper (non-historic Contain row, which a sure ground source would otherwise beat)', () => {
    const inner = guideOf('Axe', [step('axe', { manual: true }, { pin: { wcid: BOSS } })]);
    const outer = guideOf('G', [step('item', { hasItem: AXE }, { guide: { id: 'Axe', through: 'axe' }, pin: PIN })]);
    const s = planStep(pbOf([outer, inner], { [String(AXE)]: [create(BOSS, 1), placed('0x8493')] }), 'item');
    expect(kills(s)).toEqual([{ creature: BOSS, item: AXE }]);
    expect(pickups(s)).toEqual([]);
  });

  it('a named creature that is NOT a source of the item names no source: the pin on the ground decides (pickup)', () => {
    const g = guideOf('G', [step('item', { hasItem: AXE }, { npc: NPC, pin: PIN })]);
    const s = planStep(pbOf([g], suntikItems()), 'item');
    expect(pickups(s)).toEqual([AXE]);
    expect(kills(s)).toEqual([]);
  });
});

// ------------------------------------------------------------------------------------------------------------------------------- the guide names no source: the historic order

describe('a guide that names no source leaves the choice to the playbook history', () => {
  it('a pin in a landblock where the item is NOT placed: the dest-8 dropper is still killed', () => {
    const g = guideOf('G', [step('item', { hasItem: AXE }, { pin: ELSEWHERE })]);
    expect(kills(planStep(pbOf([g], suntikItems()), 'item'))).toEqual([{ creature: DEAD_DROPPER, item: AXE }]);
  });

  it('no pin at all: the dest-8 dropper is still killed over the placement', () => {
    const g = guideOf('G', [step('item', { hasItem: AXE })]);
    const s = planStep(pbOf([g], suntikItems()), 'item');
    expect(kills(s)).toEqual([{ creature: DEAD_DROPPER, item: AXE }]);
    expect(pickups(s)).toEqual([]);
  });

  it('an item that is only on the ground is picked up with or without a pin (no history to override)', () => {
    const g = guideOf('G', [step('item', { hasItem: AXE })]);
    expect(pickups(planStep(pbOf([g], { [String(AXE)]: [placed('0x8493')] }), 'item'))).toEqual([AXE]);
  });

  it('only the step TARGET is read: a hand-in item pinned in its landblock still follows the history', () => {
    const g = guideOf('G', [step('give', { handIn: AXE, npc: NPC }, { npc: NPC, pin: PIN })]);
    const s = planStep(pbOf([g], suntikItems()), 'give');
    expect(kills(s)).toEqual([{ creature: DEAD_DROPPER, item: AXE }]);
    expect(pickups(s)).toEqual([]);
  });
});

// ------------------------------------------------------------------------------------------------------------------------------- the pin names a container that holds the item

describe('a step pinned on a container that holds the item takes from it', () => {
  // LordMhoire `key`: the key has many corpse-drop rows and is generated INSIDE the chest (where 8); the guide pins the chest.
  const CHEST_KEY = 43033;
  const GEN = 43040;
  const keyItems = (): Record<string, ItemSource[]> => ({ [String(KEY)]: [create(BOSS, 9), create(OTHER, 9), { kind: 'generated', source: CHEST, where: 8 }] });
  const takes = (s: PlannedStep): Array<{ container: number; item: number }> => s.actions.flatMap((a) => (a.kind === 'takeFrom' ? [{ container: a.container.wcid, item: a.item.wcid }] : []));
  /** The chest is locked with `CHEST_KEY`; by default the key is a drop of DEAD_DROPPER (a route), `keySources` replaces its rows. */
  const withChest = (g: Guide[], items = keyItems(), keySources: ItemSource[] | null = [create(DEAD_DROPPER, 9)]): Playbook => {
    const pb = pbOf(g, items);
    if (keySources !== null) pb.items![String(CHEST_KEY)] = keySources;
    pb.weenies![String(GEN)] = { type: 1, name: 'Ground generator' };
    return { ...pb, containers: { [String(CHEST)]: { locked: true, resistLockpick: 9999, keys: [CHEST_KEY] } } };
  };
  const gapOf = (s: PlannedStep): string => s.note ?? '';

  it('a container pin plus corpse-drop history: take from the container, no kill of the item', () => {
    const g = guideOf('G', [step('item', { hasItem: KEY }, { pin: { wcid: CHEST } })]);
    const s = planStep(withChest([g]), 'item');
    expect(takes(s)).toEqual([{ container: CHEST, item: KEY }]);
    expect(kills(s).filter((k) => k.item === KEY)).toEqual([]);
    const a = s.actions.find((x) => x.kind === 'takeFrom');
    expect(a !== undefined && a.kind === 'takeFrom' ? a.lock?.keys : null).toEqual([CHEST_KEY]);
  });

  it('the container pin sits on a wrapped through-step: still a take', () => {
    const inner = guideOf('Key', [step('key', { manual: true }, { pin: { wcid: CHEST } })]);
    const outer = guideOf('G', [step('item', { hasItem: KEY }, { guide: { id: 'Key', through: 'key' } })]);
    const s = planStep(withChest([outer, inner]), 'item');
    expect(takes(s)).toEqual([{ container: CHEST, item: KEY }]);
  });

  it('a pinned wcid that is in the item sources but is not a container holder (a ground generator) does not take', () => {
    const items = { [String(KEY)]: [...keyItems()[String(KEY)], { kind: 'generated', source: GEN, where: 4 } as ItemSource] };
    const g = guideOf('G', [step('item', { hasItem: KEY }, { pin: { wcid: GEN } })]);
    const s = planStep(withChest([g], items), 'item');
    expect(takes(s)).toEqual([]);
  });

  it('a pinned wcid that is not in the item sources at all does not take: the history stays', () => {
    const g = guideOf('G', [step('item', { hasItem: KEY }, { pin: { wcid: OTHER_CHEST } })]);
    const s = planStep(withChest([g]), 'item');
    expect(takes(s)).toEqual([]);
    expect(kills(s).length).toBe(1);
  });

  it('a step that names a creature that drops the item still kills it, even with a container pin in the step set (documented choice: the creature wins)', () => {
    const g = guideOf('G', [step('item', { hasItem: KEY }, { npc: OTHER, pin: { wcid: CHEST } })]);
    const s = planStep(withChest([g]), 'item');
    expect(kills(s)).toEqual([{ creature: OTHER, item: KEY }]);
    expect(takes(s)).toEqual([]);
  });

  it('a container pin on a step whose hasItem is another item names no source for this one', () => {
    const g = guideOf('G', [step('item', { hasItem: AXE }, { pin: { wcid: CHEST } })]);
    const s = planStep(withChest([g], { ...keyItems(), ...suntikItems() }), 'item');
    expect(takes(s)).toEqual([]);
  });

  it('the container pin beats a ground pickup of the same item (documented order: creature, container, ground)', () => {
    const items = { [String(KEY)]: [...keyItems()[String(KEY)], placed('0x8493')] };
    const g = guideOf('G', [step('item', { hasItem: KEY }, { pin: { wcid: CHEST } })]);
    const s = planStep(withChest([g], items), 'item');
    expect(takes(s)).toEqual([{ container: CHEST, item: KEY }]);
    expect(pickups(s).filter((w) => w === KEY)).toEqual([]);
  });

  it('the item pin on the ground still wins over a container that is NOT pinned (the container only counts when the step pins it)', () => {
    const items = { [String(KEY)]: [{ kind: 'generated', source: CHEST, where: 8 } as ItemSource, placed('0x8493')] };
    const g = guideOf('G', [step('item', { hasItem: KEY }, { pin: PIN })]);
    const s = planStep(withChest([g], items), 'item');
    expect(pickups(s)).toEqual([KEY]);
    expect(takes(s)).toEqual([]);
  });

  describe('a locked container needs its key first', () => {
    const g = (): Guide => guideOf('G', [step('item', { hasItem: KEY }, { pin: { wcid: CHEST } })]);

    it('the key is a corpse drop: the plan kills for the key, THEN takes', () => {
      const s = planStep(withChest([g()]), 'item');
      const kinds = s.actions.map((a) => (a.kind === 'fightLoot' ? `kill:${a.item}` : a.kind === 'takeFrom' ? `take:${a.item.wcid}` : null)).filter((x) => x !== null);
      expect(kinds).toEqual([`kill:${CHEST_KEY}`, `take:${KEY}`]);
      expect(s.mode).toBe('real');
    });

    it('the key is already held (an earlier step wants it): no key acquire, just the take', () => {
      const early = step('k', { hasItem: CHEST_KEY });
      const gd = guideOf('G', [early, step('item', { hasItem: KEY }, { pin: { wcid: CHEST } })]);
      const p = planGuide(withChest([gd]), 'G', { strict: true });
      const s = stepOf(p, 'item');
      expect(takes(s)).toEqual([{ container: CHEST, item: KEY }]);
      expect(kills(s)).toEqual([]);
    });

    it('the key has no source in the playbook: a gap that names the key and the container, no take planned', () => {
      const s = planStep(withChest([g()], keyItems(), null), 'item');
      expect(s.mode).toBe('gap');
      expect(takes(s)).toEqual([]);
      expect(gapOf(s)).toContain(`takeFrom ${CHEST}`);
      expect(gapOf(s)).toContain(`key ${CHEST_KEY}`);
    });

    it('the key has only an unwalkable source (a recipe): a gap that names the key', () => {
      const s = planStep(withChest([g()], keyItems(), [{ kind: 'recipe' } as ItemSource]), 'item');
      expect(s.mode).toBe('gap');
      expect(takes(s)).toEqual([]);
      expect(gapOf(s)).toContain(`key ${CHEST_KEY}`);
    });

    it('a key that lies inside the same chest is a gap, not a loop', () => {
      const s = planStep(withChest([g()], keyItems(), [{ kind: 'generated', source: CHEST, where: 8 }]), 'item');
      expect(s.mode).toBe('gap');
      expect(takes(s)).toEqual([]);
    });

    it('the unpinned generator-chest path is unchanged for a key with no source: the old take, and no setup give of the key', () => {
      const gd = guideOf('G', [step('item', { hasItem: KEY })]);
      const p = planGuide(withChest([gd], { [String(KEY)]: [{ kind: 'generated', source: CHEST, where: 8 }] }, null), 'G', { strict: true });
      const s = stepOf(p, 'item');
      expect(takes(s)).toEqual([{ container: CHEST, item: KEY }]);
      expect(JSON.stringify(p).includes(`give ${CHEST_KEY}`)).toBe(false);
      expect(JSON.stringify(p.setupItems ?? []).includes(String(CHEST_KEY))).toBe(false);
      expect(s.mode).toBe('real');
    });

    it('an unlocked container needs no key', () => {
      const pb = withChest([g()], keyItems(), null);
      pb.containers = { [String(CHEST)]: { locked: false } };
      expect(takes(planStep(pb, 'item'))).toEqual([{ container: CHEST, item: KEY }]);
    });
  });
});

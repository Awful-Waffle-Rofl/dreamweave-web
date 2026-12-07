/**
 * DreamWeave equip auto-replace (owner ruling 2026-12-07): armor wears take every covering piece off first, jewelry
 * that fits two slots takes an empty slot and else replaces the one drawn on the inventory paperdoll's LEFT (the
 * RIGHT-hand mask: the figure is mirrored), and the inventory shows the Slots view only. Behavioural: the pure
 * decisions, the wear step run against a simulated server, and the real GameUI panel in happy-dom.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { EquipMask, resolveAutoWield, UISlotSide, AUTOWIELD_CANNOT_UNWIELD_SUFFIX } from '@ac/shared';
import {
  acceptPaperdollDrop, autoSortDecision, paperdollBandDragAcceptState, PAPERDOLL_STRINGS,
  type PaperdollDropObject, type PaperdollEquippedObject, type PaperdollWearContext,
} from '../packages/renderer/src/inventory/PaperdollDragObject.js';
import {
  autoSortWieldOptions, autoWearBlockers, runWearStep, wearReplaceRefusal, WEAR_NOT_AT_PEACE_LINE,
  type WearDequipResult, type WearRefusalFacts, type WearStepDeps,
} from '../packages/renderer/src/dreamweave/inventory/equipReplace.js';
import { equipAutoReplace, inventorySlotsViewOnly, resetEdition, setEdition } from '../packages/renderer/src/dreamweave/edition.js';
import { mountGameUI, type GameUIFixture } from './_harness/gameui.js';

const PLAYER = 0x50000001;
const dw = (): void => setEdition({ edition: 'dreamweave', features: { automation: false } });
const upstream = (): void => setEdition({ edition: 'webac', features: { automation: true } });

// Coverage bits (ClothingPriority is a CoverageMask, not an EquipMask) and the wear locations they come with.
const COV_CHEST = 0x2, COV_ARMS = 0x8, COV_LEGS = 0x40;
const LOC_BODY = 0x0e; // chest + abdomen + upper arms, whatever the exact bits: the whole valid mask goes out
const LOC_ARMS = 0x18;
const LOC_LEGS = 0x44;

const piece = (id: number, name: string, validLocations: number, clothingPriority: number, slot = 0): PaperdollEquippedObject =>
  ({ id, name, validLocations, clothingPriority, slot });
const carried = (id: number, name: string, validLocations: number, clothingPriority: number): PaperdollDropObject =>
  ({ id, name, validLocations, clothingPriority });

const BREASTPLATE = piece(0x101, 'Breastplate', LOC_BODY, COV_CHEST, LOC_BODY);
const SLEEVES = piece(0x102, 'Sleeves', LOC_ARMS, COV_ARMS, LOC_ARMS);
const GREAVES = piece(0x103, 'Greaves', LOC_LEGS, COV_LEGS, LOC_LEGS);
const HAUBERK = carried(0x201, 'Hauberk', LOC_BODY | LOC_ARMS, COV_CHEST | COV_ARMS);

const ctxOf = (equipped: PaperdollEquippedObject[], over: Partial<PaperdollWearContext> = {}): PaperdollWearContext =>
  ({ playerId: PLAYER, equipped, inCombat: false, readyRefusal: null, autoReplace: true, ...over });

describe('autoWearBlockers: every equipped item sharing a coverage bit', () => {
  it('a hauberk over a breastplate plus sleeves has both, and not the greaves', () => {
    const ids = autoWearBlockers(HAUBERK, [BREASTPLATE, SLEEVES, GREAVES]).map((e) => e.id);
    expect(ids).toEqual([BREASTPLATE.id, SLEEVES.id]);
  });
  it('no overlap -> none; priority 0 -> none', () => {
    expect(autoWearBlockers(carried(0x202, 'Boots', 0x100, 0x100), [BREASTPLATE, SLEEVES])).toEqual([]);
    expect(autoWearBlockers(carried(0x203, 'Plain', 0x100, 0), [BREASTPLATE])).toEqual([]);
  });
  it('the item itself is never its own blocker', () => {
    const worn = piece(HAUBERK.id, 'Hauberk', LOC_BODY | LOC_ARMS, COV_CHEST | COV_ARMS, LOC_BODY | LOC_ARMS);
    expect(autoWearBlockers(HAUBERK, [worn, SLEEVES]).map((e) => e.id)).toEqual([SLEEVES.id]);
  });
});

describe('the wear decision under autoReplace', () => {
  it('a covered wear (band drop) names every blocker and sends nothing itself', () => {
    const out = acceptPaperdollDrop(HAUBERK, { kind: 'band' }, ctxOf([BREASTPLATE, SLEEVES, GREAVES]));
    expect(out.wieldLocation).toBeNull();
    expect(out.notice).toBeUndefined();
    expect(out.wearReplace).toEqual({ location: LOC_BODY | LOC_ARMS, blockerIds: [BREASTPLATE.id, SLEEVES.id] });
  });
  it('a drop on the Shirt slot goes the same way', () => {
    const out = acceptPaperdollDrop(HAUBERK, { kind: 'slot', mask: 0x2 }, ctxOf([BREASTPLATE, SLEEVES]));
    expect(out.wearReplace?.blockerIds).toEqual([BREASTPLATE.id, SLEEVES.id]);
  });
  it('the hauberk on the Chest armor slot (0x200) takes the breastplate and sleeves off first', () => {
    const hauberk = carried(0x201, 'Hauberk', 0x1e00, 0x1a);
    const out = acceptPaperdollDrop(hauberk, { kind: 'slot', mask: EquipMask.ChestArmor }, ctxOf([
      piece(0x101, 'Breastplate', 0x200, 0x2, 0x200), piece(0x102, 'Sleeves', 0x1800, 0x18, 0x1800)]));
    expect(out.wieldLocation).toBeNull();
    expect(out.wearReplace).toEqual({ location: 0x1e00, blockerIds: [0x101, 0x102] });
  });
  it('no overlap wears at once, with the whole valid mask', () => {
    const out = acceptPaperdollDrop(HAUBERK, { kind: 'band' }, ctxOf([GREAVES]));
    expect(out).toEqual({ wieldLocation: LOC_BODY | LOC_ARMS });
  });
  it('the double-click path (autoSortDecision) wears too', () => {
    expect(autoSortDecision(HAUBERK, ctxOf([BREASTPLATE, SLEEVES]), true)).toEqual({ kind: 'wear', location: LOC_BODY | LOC_ARMS });
  });
  it('an item that is already worn is still refused, with the retail line', () => {
    const worn = piece(HAUBERK.id, 'Hauberk', LOC_BODY | LOC_ARMS, COV_CHEST | COV_ARMS, LOC_BODY | LOC_ARMS);
    const out = acceptPaperdollDrop(HAUBERK, { kind: 'band' }, ctxOf([worn]));
    expect(out.notice).toBe(PAPERDOLL_STRINGS.alreadyBeingWorn.replace('%s', 'Hauberk'));
    expect(out.wearReplace).toBeUndefined();
  });
  it('the request gate still refuses first', () => {
    const out = acceptPaperdollDrop(HAUBERK, { kind: 'band' }, ctxOf([BREASTPLATE], { readyRefusal: 'busy' }));
    expect(out).toEqual({ wieldLocation: null, notice: 'busy' });
  });
  it('the drag-over state of the band accepts a covered wear (green), and refuses upstream', () => {
    expect(paperdollBandDragAcceptState(HAUBERK, ctxOf([BREASTPLATE]))).toBe(0x10000040);
    expect(paperdollBandDragAcceptState(HAUBERK, ctxOf([BREASTPLATE], { autoReplace: false }))).toBe(0x10000041);
  });
  it('switch off: the old refusal, naming the first blocker, nothing to replace', () => {
    const out = acceptPaperdollDrop(HAUBERK, { kind: 'band' }, ctxOf([BREASTPLATE, SLEEVES], { autoReplace: false }));
    expect(out.wearReplace).toBeUndefined();
    expect(out.notice).toBe(PAPERDOLL_STRINGS.mustRemoveToWear.replace('%s', 'Breastplate'));
  });
});

/** A simulated server and pack around runWearStep: dequips take effect at once, the confirmation is the loop's next turn. */
const blockedLine = (id: number, from: PaperdollEquippedObject[]): string =>
  PAPERDOLL_STRINGS.mustRemoveToWear.replace('%s', from.find((e) => e.id === id)?.name ?? 'armor');

function simulate(start: PaperdollEquippedObject[], item: PaperdollDropObject,
  opts: { packFull?: boolean; blockerComesBack?: number; refusal?: string } = {}) {
  let equipped = [...start];
  const lines: string[] = [];
  const sentWear: number[] = [];
  const dequipped: number[] = [];
  let pending: { blockingId: number; containerId: number } | null = null;
  let gateOpen = true;
  const seen = new Set<number>();
  const deps = {
    decide: (skipGate: boolean) => acceptPaperdollDrop(item, { kind: 'band' },
      ctxOf(equipped, { readyRefusal: gateOpen || skipGate ? null : 'one item at a time' })),
    dequip: (id: number): WearDequipResult | null => {
      const b = equipped.find((e) => e.id === id);
      if (!b) return null;
      if (opts.packFull) return { sent: false, containerId: null, name: b.name };
      dequipped.push(id);
      if (opts.blockerComesBack !== id) equipped = equipped.filter((e) => e.id !== id);
      gateOpen = false; // a request is in flight until the server answers
      return { sent: true, containerId: PLAYER, name: b.name };
    },
    sendWear: (loc: number) => { sentWear.push(loc); return true; },
    say: (line: string) => { lines.push(line); },
    pend: (p: { blockingId: number; containerId: number } | null) => { pending = p; },
    blockedLine: (id: number) => blockedLine(id, start),
    refusal: () => opts.refusal ?? null,
  };
  const first = runWearStep(deps, seen, false);
  let rounds = 0;
  while (pending && rounds++ < 10) { runWearStep(deps, seen, true); } // the dequip left the gate closed: the retry must skip it
  return { first, lines, sentWear, dequipped, equipped: () => equipped, rounds };
}

// Every Slots-view body slot, as GameUI builds them (checked against the real panel below), is a wear target.
const BODY_MASKS: Array<[string, number]> = [
  ['Head', EquipMask.HeadWear], ['Chest', EquipMask.ChestArmor], ['Abdomen', EquipMask.AbdomenArmor],
  ['Upper Arms', EquipMask.UpperArmArmor], ['Lower Arms', EquipMask.LowerArmArmor], ['Hands', EquipMask.HandWear],
  ['Upper Legs', EquipMask.UpperLegArmor], ['Lower Legs', EquipMask.LowerLegArmor], ['Feet', EquipMask.FootWear],
];
describe('a drop on any body slot is a wear (every Slots-view body slot)', () => {
  for (const [label, mask] of BODY_MASKS) {
    it(`${label} (0x${mask.toString(16)}): a covering worn piece is taken off first, the whole valid mask is worn`, () => {
      const item = carried(0x400, 'Piece', mask | 0x1000000, 0x2); // valid = this slot plus a bit the slot is not
      const covering = piece(0x401, 'Covering', 0x40000000, 0x2, 0x40000000);
      const out = acceptPaperdollDrop(item, { kind: 'slot', mask }, ctxOf([covering]));
      expect(out.wieldLocation).toBeNull();
      expect(out.wearReplace).toEqual({ location: mask | 0x1000000, blockerIds: [0x401] });
    });
    it(`${label}: no overlap wears at once with the whole valid mask; switch off keeps upstream's drop`, () => {
      const item = carried(0x400, 'Piece', mask | 0x1000000, 0x2);
      expect(acceptPaperdollDrop(item, { kind: 'slot', mask }, ctxOf([]))).toEqual({ wieldLocation: mask | 0x1000000 });
      const off = acceptPaperdollDrop(item, { kind: 'slot', mask }, ctxOf([], { autoReplace: false }));
      expect(off.wearReplace).toBeUndefined();
    });
  }
  it('a slot the item does not fit is still refused (nothing to replace)', () => {
    const item = carried(0x400, 'Piece', EquipMask.ChestArmor, 0x2);
    expect(acceptPaperdollDrop(item, { kind: 'slot', mask: EquipMask.LowerLegArmor }, ctxOf([BREASTPLATE]))).toEqual({ wieldLocation: null });
  });
});

describe('runWearStep: take the covering pieces off one at a time, then wear', () => {
  it('a hauberk over a breastplate and sleeves: both come off, in order, then one wear with the whole mask', () => {
    const r = simulate([BREASTPLATE, SLEEVES, GREAVES], HAUBERK);
    expect(r.first).toBe(true);
    expect(r.dequipped).toEqual([BREASTPLATE.id, SLEEVES.id]);
    expect(r.sentWear).toEqual([LOC_BODY | LOC_ARMS]);
    expect(r.equipped().map((e) => e.id)).toEqual([GREAVES.id]);
    expect(r.lines).toEqual(['Moving Breastplate to your backpack', 'Moving Sleeves to your backpack']);
  });
  it('no covering piece: the wear goes out at once, nothing is dequipped', () => {
    const r = simulate([GREAVES], HAUBERK);
    expect(r.dequipped).toEqual([]);
    expect(r.sentWear).toEqual([LOC_BODY | LOC_ARMS]);
  });
  it('a full pack: the cannot-unwield line shows and the wear is NEVER sent', () => {
    const r = simulate([BREASTPLATE, SLEEVES], HAUBERK, { packFull: true });
    expect(r.sentWear).toEqual([]);
    expect(r.dequipped).toEqual([]);
    expect(r.lines).toHaveLength(1);
    expect(r.lines[0]).toContain('Breastplate');
    expect(r.lines[0]).toContain(AUTOWIELD_CANNOT_UNWIELD_SUFFIX.replace('%s', 'Breastplate'));
  });
  it('a blocker that will not stay off is not taken off twice, the wear is never sent over it, and the player is told', () => {
    const r = simulate([BREASTPLATE, SLEEVES], HAUBERK, { blockerComesBack: BREASTPLATE.id });
    expect(r.dequipped.filter((id) => id === BREASTPLATE.id)).toHaveLength(1);
    expect(r.sentWear).toEqual([]);
    expect(r.lines[r.lines.length - 1]).toBe('You must remove your Breastplate to wear that');
  });
  it('a blocker that vanished from our record before its dequip: nothing sent, the player is told', () => {
    const lines: string[] = [];
    const ok = runWearStep({
      decide: () => ({ wieldLocation: null, wearReplace: { location: 1, blockerIds: [BREASTPLATE.id] } }),
      dequip: () => null, sendWear: () => { throw new Error('must not wear'); },
      say: (l) => lines.push(l), pend: () => {}, blockedLine: (id) => blockedLine(id, [BREASTPLATE]), refusal: () => null,
    }, new Set(), false);
    expect(ok).toBe(true);
    expect(lines).toEqual(['You must remove your Breastplate to wear that']);
  });
  it('a refusal up front (trade, not at peace, unmet requirement) dequips nothing and wears nothing', () => {
    const r = simulate([BREASTPLATE, SLEEVES], HAUBERK, { refusal: 'refused up front' });
    expect(r.lines).toEqual(['refused up front']);
    expect(r.dequipped).toEqual([]);
    expect(r.sentWear).toEqual([]);
    expect(r.equipped().map((e) => e.id)).toEqual([BREASTPLATE.id, SLEEVES.id]);
  });
  it('the refusal is asked once, before the first dequip only (never on a retry)', () => {
    let asked = 0;
    const deps: WearStepDeps = {
      decide: () => ({ wieldLocation: null, wearReplace: { location: 1, blockerIds: [BREASTPLATE.id, SLEEVES.id] } }),
      dequip: (id) => ({ sent: true, containerId: PLAYER, name: String(id) }),
      sendWear: () => true, say: () => {}, pend: () => {}, blockedLine: () => 'x',
      refusal: () => { asked++; return null; },
    };
    const seen = new Set<number>();
    runWearStep(deps, seen, false);
    runWearStep(deps, seen, true);
    expect(asked).toBe(1);
  });
  it('the first step does not skip the request gate (the retry does, see the hauberk test)', () => {
    // First step with the gate closed: acceptPaperdollDrop's own refusal line, nothing dequipped.
    let equipped = [BREASTPLATE];
    const lines: string[] = [];
    const ok = runWearStep({
      decide: () => acceptPaperdollDrop(HAUBERK, { kind: 'band' }, ctxOf(equipped, { readyRefusal: 'one item at a time' })),
      dequip: () => { equipped = []; return { sent: true, containerId: PLAYER, name: 'x' }; },
      sendWear: () => true, say: (l) => lines.push(l), pend: () => {}, blockedLine: () => 'x', refusal: () => null,
    }, new Set(), false);
    expect(ok).toBe(true);
    expect(lines).toEqual(['one item at a time']);
    expect(equipped).toEqual([BREASTPLATE]);
  });
});

describe('wearReplaceRefusal: foreseeable refusals come before anything is taken off', () => {
  const viewer = {
    skills: new Map(), attributes: new Map(), vitals: new Map(), level: 30,
  } as unknown as NonNullable<WearRefusalFacts['viewer']>;
  const levelReq = (diff: number) => ({ propertiesInt: new Map<number, number>([[158, 7], [159, 0], [160, diff]]) });
  const facts = (over: Partial<WearRefusalFacts> = {}): WearRefusalFacts => ({
    itemName: 'Hauberk', blockedLine: 'You must remove your Breastplate to wear that',
    inTrade: false, ground: false, inCombat: false, appraisal: null, viewer, ...over,
  });
  it('nothing in the way: no refusal', () => { expect(wearReplaceRefusal(facts())).toBeNull(); });
  it('an item in a trade: the covered-wear line', () => {
    expect(wearReplaceRefusal(facts({ inTrade: true }))).toBe('You must remove your Breastplate to wear that');
  });
  it('a ground object while not at peace: the server wording; carried in combat is not refused here', () => {
    expect(wearReplaceRefusal(facts({ ground: true, inCombat: true }))).toBe(WEAR_NOT_AT_PEACE_LINE);
    expect(wearReplaceRefusal(facts({ ground: true, inCombat: false }))).toBeNull();
    expect(wearReplaceRefusal(facts({ ground: false, inCombat: true }))).toBeNull();
  });
  it('a cached appraisal with an unmet level requirement: the client wield-failure line naming the item', () => {
    expect(wearReplaceRefusal(facts({ appraisal: levelReq(80) }))).toBe("The Hauberk can't be wielded");
  });
  it('a met requirement, or no cached appraisal: proceed', () => {
    expect(wearReplaceRefusal(facts({ appraisal: levelReq(20) }))).toBeNull();
    expect(wearReplaceRefusal(facts({ appraisal: null }))).toBeNull();
  });
  it('a requirement the client cannot judge gives no mark and no refusal (a skill the snapshot lacks)', () => {
    const skillReq = { propertiesInt: new Map<number, number>([[158, 1], [159, 6], [160, 300]]) };
    expect(wearReplaceRefusal(facts({ appraisal: skillReq }))).toBeNull();
  });
  it('no viewer snapshot yet: proceed', () => {
    expect(wearReplaceRefusal(facts({ appraisal: levelReq(80), viewer: null }))).toBeNull();
  });
});

describe('jewelry that fits two slots (resolveAutoWield as the double-click calls it: side Right, other side allowed)', () => {
  const L = EquipMask.WristWearLeft, R = EquipMask.WristWearRight;
  const bracelet = { id: 0x300, validLocations: L | R };
  const ring = { id: 0x301, validLocations: EquipMask.FingerWearLeft | EquipMask.FingerWearRight };
  const at = (occ: Record<number, number>) => (bits: number) => Object.entries(occ).find(([m]) => (Number(m) & bits) !== 0)?.[1] ?? 0;
  const resolve = (item: { id: number; validLocations: number }, occ: Record<number, number>) =>
    resolveAutoWield(item, Object.keys(occ).reduce((m, k) => m | Number(k), 0), at(occ), UISlotSide.Right, true);

  it('both empty -> the Right mask (drawn on the screen-left of the inventory paperdoll)', () => {
    expect(resolve(bracelet, {})).toEqual({ kind: 'wield', slot: R });
    expect(resolve(ring, {})).toEqual({ kind: 'wield', slot: EquipMask.FingerWearRight });
  });
  it('one empty -> that slot, whichever side it is', () => {
    expect(resolve(bracelet, { [R]: 0x900 })).toEqual({ kind: 'wield', slot: L });
    expect(resolve(bracelet, { [L]: 0x901 })).toEqual({ kind: 'wield', slot: R });
  });
  it('both full -> blocked on the Right-mask occupant (the screen-left slot), never the other one', () => {
    const r = resolve(bracelet, { [R]: 0x900, [L]: 0x901 });
    expect(r).toMatchObject({ kind: 'blocked', blockingId: 0x900 });
    const rr = resolve(ring, { [EquipMask.FingerWearRight]: 0x910, [EquipMask.FingerWearLeft]: 0x911 });
    expect(rr).toMatchObject({ kind: 'blocked', blockingId: 0x910 });
  });
  it('after that occupant is dequipped the retry lands in the freed Right slot', () => {
    expect(resolve(bracelet, { [L]: 0x901 })).toEqual({ kind: 'wield', slot: R });
  });
  it('the double-click asks for keepOccupant only upstream: DreamWeave replaces, upstream keeps the refusal line', () => {
    try {
      dw();
      expect(autoSortWieldOptions()).toEqual({ silent: true, keepOccupant: false });
      upstream();
      expect(autoSortWieldOptions()).toEqual({ silent: true, keepOccupant: true });
    } finally { resetEdition(); }
  });
});

describe('the edition switches', () => {
  afterEach(() => resetEdition());
  it('on for DreamWeave, off upstream', () => {
    dw();
    expect([equipAutoReplace(), inventorySlotsViewOnly()]).toEqual([true, true]);
    upstream();
    expect([equipAutoReplace(), inventorySlotsViewOnly()]).toEqual([false, false]);
  });
});

describe('the inventory shows the Slots view only (GameUI in happy-dom)', () => {
  let H: GameUIFixture;
  const portraitCalls: number[] = [];
  beforeAll(async () => {
    H = await mountGameUI();
    const doc = H.win.document;
    H.ui.layoutRenderer = {
      renderPanel: (_id: number, container: HTMLElement) => {
        const wrapper = doc.createElement('div');
        container.appendChild(wrapper);
        const root = doc.createElement('div');
        wrapper.appendChild(root);
        const elements = new Map<number, HTMLElement>();
        for (const id of [0x100001cc, 0x100001cd, 0x100001ce, 0x100001cf, 0x100001d0]) {
          const el = doc.createElement('div');
          root.appendChild(el);
          elements.set(id, el);
        }
        return { root, elements, setText: () => {}, close: () => { wrapper.remove(); } };
      },
    };
    const real = H.ui.showPaperdollPortrait.bind(H.ui);
    H.ui.showPaperdollPortrait = (el: HTMLElement) => { portraitCalls.push(1); return real(el); };
  }, 60_000);
  afterAll(() => { H.teardown(); resetEdition(); });
  beforeEach(() => {
    portraitCalls.length = 0;
    H.ui.inventorySlotsView = false;
    H.ui.setSidePackGuids([PLAYER]);
    H.ui.setInventoryData([], [], 30, 15000);
  });
  afterEach(() => resetEdition());

  const open = () => { if (!H.ui.inventoryVisible) H.ui.toggleInventory(); else H.ui.renderInventoryPanel(); };
  const paperdoll = (): HTMLElement => H.ui.inventoryPanelHandle.elements.get(0x100001cd);
  const toggle = (): HTMLElement | undefined =>
    ([...paperdoll().children] as HTMLElement[]).find((c) => c.style.left === '42px' && c.style.top === '190px');
  const hasBodySlot = (): boolean => ([...paperdoll().children] as HTMLElement[]).some((c) => c.dataset.equipSlot === 'Feet');

  it('DreamWeave: body slots, no toggle gem, no portrait built, even with a stored "rendered" state', () => {
    dw();
    H.ui.inventorySlotsView = false; // a stored rendered-view state cannot bring the figure back
    open();
    expect(hasBodySlot()).toBe(true);
    expect(toggle()).toBeUndefined();
    expect(portraitCalls).toEqual([]);
    expect(paperdoll().querySelector('canvas[data-paperdoll-portrait]')).toBeNull();
    expect(H.ui.paperdollPortraitEl).toBeNull();
  });
  it('the body-slot table the drop tests walk is the panel\'s own list (no slot is missed)', () => {
    dw();
    open();
    const shown: number[] = H.ui.inventoryShownEquipSlots().body.map((d: { mask: number }) => d.mask);
    expect([...shown].sort((x, y) => x - y)).toEqual(BODY_MASKS.map(([, m]) => m).sort((x, y) => x - y));
  });
  it('upstream: the portrait is built first, with the Slots toggle', () => {
    upstream();
    open();
    expect(hasBodySlot()).toBe(false);
    expect(toggle()).toBeDefined();
    expect(portraitCalls.length).toBeGreaterThan(0);
  });
});

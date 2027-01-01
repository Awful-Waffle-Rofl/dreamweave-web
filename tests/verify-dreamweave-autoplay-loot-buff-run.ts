/**
 * Auto-play's Buff and Loot switches end to end (docs/superpowers/specs/2026-12-26-autoplay-loot-buff-design.md): the real
 * AutoPlayController driving the real RoutineEngine and AgentApi. Only the game is faked: it takes about as long as a
 * server does to answer a wield, a mode change, a cast, a Use, an item move and an examination; a wand or a weapon takes
 * the hands from each other (and the wand the shield); a kill leaves a described corpse a moment later; one inventory
 * request is held at a time; a second Use closes a corpse.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi, toGlobal } from '../packages/renderer/src/agent/AgentApi.ts';
import { mapCoordsText } from '../packages/renderer/src/agent/RoutineEngine.ts';
import { AutoPlayController, type AutoPlayAssist, type AutoPlayDeps, type PatrolPlan } from '../packages/renderer/src/dreamweave/autoplay/controller.ts';
import { AUTO_STATUS, autoWeaponRefused } from '../packages/renderer/src/dreamweave/autoplay/copy.ts';
import { createAutoGear } from '../packages/renderer/src/dreamweave/autoplay/gear.ts';
import { createEngageFilter } from '../packages/renderer/src/dreamweave/autoplay/engage.ts';
import { loadLootFilterFile } from '../packages/renderer/src/dreamweave/autoplay/lootFilter.ts';
import { LOOT_PRESETS } from '../packages/renderer/src/dreamweave/autoplay/lootPresets.ts';
import { FakeHost, HOLTBURG } from './_harness/agentFake.ts';

const SWORD = 0x50000e01, SHIELD = 0x50000e02, WAND = 0x50000e03, BLADE = 0x50000e04, AXE = 0x50000e05;
/** What the client prints when the caster cannot come off for the weapon (AgentApi holds the wield on it). */
const CANNOT = 'Moving Training Wand to your backpack - cannot unwield the Training Wand';
const EM_MELEE = 0x00100000, EM_SHIELD = 0x00200000, EM_HELD = 0x01000000;
/** `packFits` / `packValid`: what a pack row states where it differs from the slot worn (a dual-wield blade is a melee weapon). */
const GEAR: Record<number, { name: string; itemType: number; slot: string; mask: number; int: Record<number, number>; packFits?: string; packValid?: number }> = {
  [SWORD]: { name: 'Practice Sword', itemType: 0x1, slot: 'MeleeWeapon', mask: EM_MELEE, int: { 48: 44 } },
  [SHIELD]: { name: 'Practice Shield', itemType: 0x2, slot: 'Shield', mask: EM_SHIELD, int: {} },
  [WAND]: { name: 'Training Wand', itemType: 0x8000, slot: 'Held', mask: EM_HELD, int: {} },
  [BLADE]: { name: 'Practice Blade', itemType: 0x1, slot: 'Shield', mask: EM_SHIELD, int: { 48: 44 }, packFits: 'MeleeWeapon', packValid: EM_MELEE },
  [AXE]: { name: 'Practice Axe', itemType: 0x1, slot: 'MeleeWeapon', mask: EM_MELEE, int: { 48: 44 } },
};

const STRENGTH = 1, BLOOD = 2, ACID = 3, QUICK = 4, FLAME_BOLT = 27;
const BUFFS = [STRENGTH, QUICK, BLOOD, ACID];
type Row = { name: string; desc: string; category: number; school: number; bitfield: number; power: number; duration: number; baseMana: number };
const row = (name: string, category: number, school: number, desc: string): Row => ({ name, desc, category, school, bitfield: 0xc, power: 1, duration: 1800, baseMana: 20 });
const TABLE = new Map<number, Row>([
  [STRENGTH, row('Might Self 1', 1, 4, "Increases the caster's Strength by 10 points.")],
  [QUICK, row('Haste Self 1', 5, 4, "Increases the caster's Quickness by 10 points.")],
  [BLOOD, row('Aura of Thirst Self 1', 154, 3, "Increases a weapon's damage value by 2 points.")],
  [ACID, row('Etchward Self 1', 101, 2, "Reduces damage the caster takes from Acid by 10%")],
]);
const SCHOOL: Record<number, string> = { 4: 'Creature', 3: 'Item', 2: 'Life' };
/** A war mage's one attack spell, so a run that fights with the wand really casts war (category 10, school 1). */
const BOLT: Row = { ...row('Flame Bolt I', 10, 1, 'Shoots a bolt of flame for 1-2 points of fire damage.'), bitfield: 0 } as Row;

/** What a game differs in from the usual sword and shield. */
interface GameSetup {
  /** A second weapon in the shield slot instead of the shield, and War Magic trained with a bolt known. */
  dual?: boolean;
}

/** How long the server takes to answer (ms). */
const LAG = { wield: 800, mode: 500, cast: 2000, use: 500, move: 500, shut: 100, pickupReturn: 800, appraise: 300, swing: 1500, fall: 500, corpse: 400, hit: 2000 };

interface LootSpec {
  name: string; itemType: number; wcid: number; value: number; burden: number;
  int?: Record<number, number>; float?: Record<number, number>; spellIds?: number[]; activeSpellIds?: number[];
}
const PYREAL: LootSpec = { name: 'Pyreal', itemType: 0x40, wcid: 273, value: 500, burden: 0 };
const SCARAB: LootSpec = { name: 'Lead Scarab', itemType: 0x1000, wcid: 691, value: 10, burden: 4 };
const GOBLET: LootSpec = { name: 'Gold Goblet', itemType: 0x80, wcid: 9001, value: 3000, burden: 20 };
const URN: LootSpec = { name: 'Stone Urn', itemType: 0x80, wcid: 9002, value: 500, burden: 400 };
/** What the Starter preset takes of the usual corpse, and the one item it leaves. */
const USUAL = [PYREAL, SCARAB, GOBLET, URN];

interface Loot extends LootSpec { guid: number }
interface Monster { guid: number; hp: number; hostile: boolean; nextHit: number }

/** The game behind the FakeHost: everything here answers late, as a server does. */
class Game extends FakeHost {
  api!: AgentApi;
  worn = new Set<number>([SWORD, SHIELD]);
  /** What the shield slot held at the start: the shield, or the dual-wield blade. */
  off = SHIELD;
  /** How long a wield of the wand takes; past AgentApi.equip's 4 s it answers 'no answer' and lands later. */
  wandLag = LAG.wield;
  /** AutoWield takes the weapons off first: until the wand lands the hands are empty. */
  emptyHandsFirst = false;
  /**
   * The server refuses a wield asked for during a cast ("You're too busy!"): the client has shown it at once and rolls it
   * back, and does not itself wait for the cast.
   */
  busyWhileCasting = false;
  /** Wields the server refuses, by item, with its words. */
  refusals = new Map<number, string>();
  /** A refused wield leaves the main hand empty: the client took the wand off before it asked. */
  refusalEmptiesHand = false;
  /** Items the client shows in hand whose wield the server has not answered. */
  stuckPending = new Set<number>();
  /** Examinations the server never answers. */
  unanswered = new Set<number>();
  /** The inventory request the client is waiting on (one at a time). */
  request: string | null = null;
  overlaps: string[] = [];
  private pendingWield: number | null = null;
  private casting = false;
  private using = false;
  /** Until then the return animation of the last pick-up runs, and ACE has you busy. */
  private returnsAt = 0;
  /** Openings ACE refused "You're too busy!". */
  tooBusy = 0;
  corpses = new Map<number, Loot[]>();
  monsters = new Map<number, Monster>();
  /** Everything sent, with when. */
  log: Array<{ at: number; what: string }> = [];
  /** Casts that landed: spell and when. */
  landed: Array<{ at: number; spell: number }> = [];
  /** Items that arrived in the pack, with the corpse. */
  arrived: Array<{ at: number; name: string; guid: number; corpse: number }> = [];
  /** A pick the server refuses because the pack is full. */
  packFull = false;
  onArrive: ((i: Loot) => void) | null = null;
  onKill: (() => void) | null = null;
  private health = new Map<number, number>();
  private nextGuid = 0x80010000;
  private gameTimers: ReturnType<typeof setTimeout>[] = [];
  private swing: ReturnType<typeof setTimeout> | null = null;

  constructor(setup: GameSetup = {}) {
    super();
    if (setup.dual) { this.off = BLADE; this.worn = new Set([SWORD, BLADE]); }
    this.inventoryPending = (g) => this.pendingWield === g || this.stuckPending.has(g);
    this.busy = () => this.request !== null || (this.casting && !this.busyWhileCasting) || this.using;
    this.lineOfFire = () => ({ dist: 0, blockedAt: null });
    this.me.combatMode = 'peace';
    this.me.serverMode = 'peace' as never;
    for (const [g, it] of Object.entries(GEAR)) {
      this.appraised.push(Number(g));
      this.appraisalDatas.set(Number(g), { int: it.int, float: {}, string: {}, bool: {}, did: {}, spells: [] });
    }
    const answer = this.appraise;
    this.appraise = (g, quiet) => { if (!this.unanswered.has(g)) this.later(LAG.appraise, () => answer(g, quiet)); };
    const table = setup.dual ? new Map([...TABLE, [FLAME_BOLT, BOLT]]) : TABLE;
    (this as unknown as { spellTableData: () => unknown }).spellTableData = () => ({ spells: table });
    this.spells = () => [
      ...BUFFS.map((id) => { const s = TABLE.get(id)!; return { id, name: s.name, school: SCHOOL[s.school], level: 1, category: s.category, power: s.power, duration: s.duration, self: true, buff: true }; }),
      ...(setup.dual ? [{ id: FLAME_BOLT, name: BOLT.name, school: 'War', level: 1, category: BOLT.category, power: BOLT.power, duration: 0, self: false, buff: false }] : []),
    ];
    const skills: Array<[number, string]> = [[31, 'Creature Enchantment'], [32, 'Item Enchantment'], [33, 'Life Magic'], [44, 'Heavy Weapons']];
    if (setup.dual) skills.push([34, 'War Magic']);
    (this as unknown as { skillList: () => unknown[] }).skillList = () => skills.map(([id, name]) => ({ id, name, training: 'trained', base: 200, buffed: 200 }));
    this.wield = (g) => this.wieldItem(g);
    this.wieldAt = (g, mask) => {
      this.note(`wieldAt ${g.toString(16)} ${mask.toString(16)}`);
      return this.inventoryRequestOf(`wieldAt ${g.toString(16)}`, LAG.wield, () => {
        const refused = this.refusals.get(g) ?? (this.busyWhileCasting && this.casting ? "You're too busy!" : null)
          ?? (this.worn.has(WAND) ? `You must remove your Training Wand to wield the ${GEAR[g]!.name}` : null);
        if (refused) { this.api.pushChat(refused, 0); return; }
        this.mainHand.delete(g);
        this.worn.add(g);
        this.sync();
      });
    };
    this.placeItem = (g) => {
      this.note(`unwield ${g.toString(16)}`);
      return this.inventoryRequestOf(`unwield ${g.toString(16)}`, LAG.wield, () => { this.worn.delete(g); this.sync(); });
    };
    this.setCombatMode = (m) => {
      this.note(`mode ${m}`);
      // The client takes the stance at once; the server's own says so a moment later, or turns magic back with no caster.
      const before = this.me.combatMode;
      this.me.combatMode = m as never;
      this.later(LAG.mode, () => {
        if (m === 'magic' && !this.worn.has(WAND)) { this.me.combatMode = before; return; }
        this.me.serverMode = this.me.combatMode as never;
      });
    };
    this.cast = (id) => {
      this.note(`cast ${id}`);
      if (this.casting) { this.overlaps.push(`cast ${id} while casting`); return false; }
      this.casting = true;
      this.later(LAG.cast, () => {
        this.casting = false;
        if (this.me.combatMode !== 'magic' || !this.worn.has(WAND)) { this.api.pushChat('Your spell fizzled.', 0); return; }
        if (id === FLAME_BOLT) {
          const m = this.target ? this.monsters.get(this.target) : undefined;
          this.api.pushChat(`You cast ${BOLT.name} on Drudge Skulker`, 7);
          if (m && --m.hp <= 0) this.kill(m);
          return;
        }
        const s = TABLE.get(id)!;
        this.landed.push({ at: this.t, spell: id });
        this.api.pushChat(`You cast ${s.name} on yourself`, 7);
        this.buffs = [...this.buffs.filter((b) => b.spellId !== id), { spellId: id, name: s.name, remaining: s.duration }];
      });
      return true;
    };
    this.use = (g) => {
      this.note(`use ${g.toString(16)}`);
      if (!this.corpses.has(g)) return true;
      this.using = true;
      // ACE (Player_Use.HandleActionUseItem): a corpse other than the one you have open is refused while you are busy,
      // and a pick-up keeps you busy until its return animation ends, after the item is already in your pack.
      // The Use that shuts the open one is answered all the same.
      if (this.container?.guid !== g && this.t < this.returnsAt) {
        this.tooBusy++;
        this.later(LAG.use, () => {
          this.using = false;
          this.api.pushUseDone(29, 'YoureTooBusy', "You're too busy!");
          this.api.pushChat("You're too busy!", 0);
        });
        return true;
      }
      this.later(this.container?.guid === g ? LAG.shut : LAG.use, () => {
        this.using = false;
        this.container = this.container?.guid === g ? null : { guid: g, items: this.listing(g) };
      });
      return true;
    };
    this.pickUp = (g) => {
      this.note(`pickup ${g.toString(16)}`);
      // A pick-up asked for during the return animation is queued by ACE, not refused.
      return this.inventoryRequestOf(`pickup ${g.toString(16)}`, LAG.move + Math.max(0, this.returnsAt - this.t), () => this.move(g));
    };
    this.attack = (g, p, h) => {
      this.note(`attack ${g.toString(16)} ${p} ${h}`);
      if (this.pending) return;
      this.pending = true;
      this.swing = this.later(LAG.swing, () => {
        this.pending = false;
        const m = this.monsters.get(g);
        if (m) {
          // As a server does: each swing is told, and the target's health bar moves.
          this.api.pushChat('You slash Drudge Skulker for 5 points of slashing damage!', 0x15);
          if (--m.hp <= 0) this.kill(m);
        }
        this.api.pushAttackDone();
      });
    };
    // The shared fake's is typed as its constant, half health; here the bar moves with the swings.
    (this as unknown as { targetHealth: () => number | undefined }).targetHealth = () => (this.target ? this.healthOf(this.target) : undefined);
    this.cancelAttack = () => { this.note('cancel'); this.pending = false; if (this.swing) clearTimeout(this.swing); };
    this.sync();
  }

  private healthOf(g: number): number {
    const m = this.monsters.get(g);
    return m ? m.hp / this.health.get(g)! : 0;
  }

  private later(ms: number, f: () => void): ReturnType<typeof setTimeout> {
    const id = setTimeout(f, ms);
    this.gameTimers.push(id);
    return id;
  }
  private note(what: string): void { this.sent.push(what); this.log.push({ at: this.t, what }); }

  private inventoryRequestOf(what: string, ms: number, done: () => void): boolean {
    if (this.request) { this.overlaps.push(`${what} while ${this.request}`); return false; }
    this.request = what;
    this.later(ms, () => { this.request = null; done(); });
    return true;
  }

  /** A weapon or a wand takes the other out of the hand, and a wand the shield too (the client shows it at once). */
  private wieldItem(g: number): boolean {
    this.note(`wield ${g.toString(16)}`);
    if (this.request) { this.overlaps.push(`wield ${g.toString(16)} while ${this.request}`); return false; }
    // A double-click puts the blade in the main hand; only the drag onto the shield slot (wieldAt) puts it there.
    if (g === BLADE) this.mainHand.add(g);
    const maskOf = (x: number): number => (this.mainHand.has(x) ? EM_MELEE : GEAR[x]!.mask);
    const it = { ...GEAR[g]!, mask: maskOf(g) };
    if (g === SHIELD && this.worn.has(WAND)) { this.api.pushChat('You must remove your Training Wand to wield the Practice Shield', 0); return true; }
    const before = new Set(this.worn);
    if (it.mask & (EM_MELEE | EM_HELD)) for (const x of [...this.worn]) if (maskOf(x) & (EM_MELEE | EM_HELD)) this.worn.delete(x);
    if (g === WAND) for (const x of [...this.worn]) if (maskOf(x) & EM_SHIELD) this.worn.delete(x);
    const late = g === WAND && this.emptyHandsFirst;
    if (!late) this.worn.add(g);
    this.pendingWield = g;
    this.sync();
    const refused = this.refusals.get(g) ?? (this.busyWhileCasting && this.casting ? "You're too busy!" : null);
    return this.inventoryRequestOf(`wield ${g.toString(16)}`, g === WAND ? this.wandLag : LAG.wield, () => {
      this.pendingWield = null;
      // Refused: the client rolls its optimistic wield back.
      if (refused) { this.worn = before; if (this.refusalEmptiesHand) this.worn.delete(WAND); this.sync(); this.api.pushChat(refused, 0); return; }
      if (late) { this.worn.add(g); this.sync(); }
      // A wield in a combat stance takes the stance of what is now in hand.
      if (this.me.combatMode !== 'peace') this.me.combatMode = this.me.serverMode = (this.worn.has(WAND) ? 'magic' : 'melee') as never;
    });
  }

  /** Items the player moved by hand into the main hand (a dual-wield blade's row then says so). */
  mainHand = new Set<number>();

  /** The inventory as it stands: the gear, then what has been looted. */
  sync(): void {
    const looted = this.inv.filter((i) => !GEAR[i.guid]);
    const gear = Object.entries(GEAR).filter(([k]) => (Number(k) !== BLADE && Number(k) !== AXE) || this.off === BLADE).map(([k, { name, itemType, slot, mask, packFits, packValid }]) => {
      const guid = Number(k);
      if (this.worn.has(guid) && this.mainHand.has(guid)) return { guid, name, itemType, where: 'equipped', slot: 'MeleeWeapon', mask: EM_MELEE };
      return this.worn.has(guid) ? { guid, name, itemType, where: 'equipped', slot, mask } : { guid, name, itemType, where: 'main pack', fits: packFits ?? slot, validLocations: packValid ?? mask };
    });
    this.inv = [...gear, ...looted] as never;
  }

  private listing(corpse: number): NonNullable<FakeHost['container']>['items'] {
    return this.corpses.get(corpse)!.map((i) => ({ guid: i.guid, name: i.name, itemType: i.itemType, objectDescFlags: 0, wcid: i.wcid, value: i.value, burden: i.burden }));
  }

  private move(g: number): void {
    for (const [corpse, items] of this.corpses) {
      const it = items.find((i) => i.guid === g);
      if (!it) continue;
      if (this.packFull || this.freeSlots <= 0) { this.api.pushChat(`Unable to put ${it.name} into container`, 0); return; } // ACE's only line for it
      this.corpses.set(corpse, items.filter((i) => i !== it));
      this.inv.push({ guid: g, name: it.name, itemType: it.itemType, where: 'main pack', wcid: it.wcid, value: it.value, burden: it.burden } as never);
      this.freeSlots--;
      this.arrived.push({ at: this.t, name: it.name, guid: g, corpse });
      this.returnsAt = this.t + LAG.pickupReturn;
      if (this.container?.guid === corpse) this.container = { guid: corpse, items: this.listing(corpse) };
      this.onArrive?.(it);
    }
  }

  /** A corpse of `killer`'s with these things on it. */
  corpse(specs: LootSpec[] = USUAL, x = 80, y = 22, killer = 'Claude Test'): number {
    const guid = this.nextGuid++;
    this.add({ guid, name: 'Corpse of Drudge Skulker', objectDescFlags: 0x2000, x, y });
    this.appraisals.set(guid, `Corpse of Drudge Skulker\nKilled by ${killer}.`);
    this.corpses.set(guid, specs.map((s) => {
      const i = { ...s, guid: this.nextGuid++ };
      this.appraisals.set(i.guid, `${i.name}\nValue: ${i.value}\nBurden: ${i.burden}`);
      this.appraisalDatas.set(i.guid, {
        int: { 19: i.value, 5: i.burden, ...(i.int ?? {}) }, float: i.float ?? {}, string: {}, bool: {}, did: {}, spells: [],
        ...(i.spellIds ? { spellIds: i.spellIds } : {}), ...(i.activeSpellIds ? { activeSpellIds: i.activeSpellIds } : {}),
      });
      return i;
    }));
    return guid;
  }

  /** A monster `at` metres off. `hostile`: it hits you every LAG.hit. */
  monster(o: { at?: number; hp?: number; hostile?: boolean; loot?: LootSpec[] } = {}): number {
    const guid = this.nextGuid++;
    this.add({ guid, name: 'Drudge Skulker', itemType: 0x10, objectDescFlags: 0x10, x: 80, y: this.me.y + (o.at ?? 2) });
    this.health.set(guid, o.hp ?? 3);
    this.monsters.set(guid, { guid, hp: o.hp ?? 3, hostile: o.hostile ?? true, nextHit: this.t + 100 });
    if (o.loot) this.lootOf.set(guid, o.loot);
    return guid;
  }
  private lootOf = new Map<number, LootSpec[]>();

  private kill(m: Monster): void {
    this.monsters.delete(m.guid);
    this.dying.add(m.guid);
    this.onKill?.();
    const at = this.objs.get(m.guid)!;
    this.later(LAG.fall, () => {
      this.objs.delete(m.guid);
      this.later(LAG.corpse, () => { this.corpse(this.lootOf.get(m.guid) ?? USUAL, at.x, at.y); });
    });
  }

  /** What time does on its own: buffs run down and the hostile monsters hit. */
  advance(ms: number): void {
    for (const b of this.buffs) b.remaining -= ms / 1000;
    for (const m of this.monsters.values()) {
      if (!m.hostile || this.t < m.nextHit) continue;
      m.nextHit = this.t + LAG.hit;
      this.api.pushChat('Drudge Skulker hits you for 3 points of bludgeoning damage!', 0x15);
    }
  }

  buffsAt(remaining: number): void {
    this.buffs = BUFFS.map((spellId) => ({ spellId, name: TABLE.get(spellId)!.name, remaining }));
  }
}

const GEAR_AS_MAIN = (game: Game, guid: number) => { game.mainHand.add(guid); game.sync(); };
const STARTER: AutoPlayAssist = { buff: true, loot: LOOT_PRESETS.starter.rules };

describe('auto-play with Buff and Loot, end to end', () => {
  let game: Game;
  let api: AgentApi;
  let c: AutoPlayController;
  let lines: string[];
  let allLines: Set<string>;
  let said: string[];
  /** When something due last saw nothing sent, and the spells of idleness longer than 15 s. */
  let lastDone: number;
  let idle: string[];
  let sentSeen: number;
  /** What the test still expects auto-play to take (by name), for "something is due". */
  let wanted: Set<string>;
  let assistNow: AutoPlayAssist;
  let patrol: PatrolPlan | null;
  /** Off: the controller gets no frame (a hidden tab). */
  let frames: boolean;

  const rig = (setup: GameSetup = {}) => {
    game = new Game(setup);
    api = new AgentApi(game);
    game.api = api;
    lines = [];
    allLines = new Set();
    said = [];
    lastDone = 0;
    idle = [];
    sentSeen = 0;
    wanted = new Set(['Pyreal', 'Lead Scarab', 'Gold Goblet']);
    assistNow = { buff: false, loot: null };
    patrol = null;
    frames = true;
    const engage = createEngageFilter({ lineOfFire: (g) => game.lineOfFire!(g), petOwner: () => 0, now: () => game.t, rangeM: () => 8 });
    const gear = () => ({
      items: game.inv.map((i) => ({ ...i, ...(game.appraisalDatas.get(i.guid) ? { ints: game.appraisalDatas.get(i.guid)!.int, appraised: true } : {}) })) as never,
      quickBar: [], recipes: null,
    });
    c = new AutoPlayController({
      startRuntime: () => {}, routine: () => api.routine, patrolPlan: async () => patrol ?? { refused: 'no patrol here' }, threadState: () => 'outside', engage, engageRangeM: () => 8,
      loadout: async () => ({ items: gear().items, skills: api.skillList() }),
      gear: async () => gear(), gearNow: gear,
      equip: (g, slot) => api.equip(g, slot ?? null), unequip: (g) => api.unequip(g),
      say: (l) => { said.push(l); }, status: (l) => { lines = l; for (const x of l) allLines.add(x); }, now: () => game.t,
    });
  };
  beforeEach(() => { vi.useFakeTimers(); rig(); });
  afterEach(() => { api.routine.stop(); vi.useRealTimers(); });

  const due = (): boolean => {
    if (!c.state.fight) return false;
    if (game.monsters.size) return true;
    if (assistNow.loot && game.freeSlots > 2 && !game.packFull && [...game.corpses.values()].some((l) => l.some((i) => wanted.has(i.name)))) return true;
    return assistNow.buff && BUFFS.some((id) => (game.buffs.find((b) => b.spellId === id)?.remaining ?? 0) < 600);
  };

  const step = async (ms: number) => {
    for (let t = 0; t < ms; t += 100) {
      game.t += 100;
      await vi.advanceTimersByTimeAsync(100);
      game.advance(100);
      game.physics(100);
      api.tick();
      if (frames) c.tick({ teleporting: false });
      if (game.sent.length !== sentSeen || game.busy() || !due()) { lastDone = game.t; sentSeen = game.sent.length; }
      if (game.t - lastDone > 15_000) { idle.push(`idle from ${lastDone} to ${game.t}`); lastDone = game.t; }
    }
  };
  /** Steps until `done`, or fails with what was sent. */
  const until = async (done: () => boolean, ms: number, what: string) => {
    for (let t = 0; t < ms && !done(); t += 100) await step(100);
    expect(done(), `${what} ${state()}\n${trace()}`).toBe(true);
  };

  /** A switch press, stepped until it is handled: a start after a run cut short puts the weapons back first. */
  const press = async (attack: boolean, nav: boolean, assist: AutoPlayAssist = STARTER) => {
    assistNow = assist;
    let settled = false;
    const p = c.setRun(attack, nav, undefined, assist).then(() => { settled = true; });
    await step(1500);
    for (let t = 0; t < 20_000 && !settled; t += 100) await step(100);
    expect(settled, `the switch was never handled ${state()}`).toBe(true);
    await p;
  };
  const start = (assist: AutoPlayAssist = STARTER) => press(true, false, assist);
  /** The one-line summary a failed wait names: what is held, what was fought with, what the panel says. */
  const state = () => `[hands=${[...game.worn].map((g) => GEAR[g]!.name)} war=${casts().filter((s) => s === FLAME_BOLT).length} status=${lines[0]}]`;

  const hex = (g: number) => g.toString(16);
  const trace = () => `${game.log.map((l) => `${l.at} ${l.what}`).join('\n')}\n--- ${lines.join(' | ')}\n--- ${api.routine.history().join('\n')}`;
  const wieldsOf = (g: number) => game.log.filter((l) => l.what === `wield ${hex(g)}`);
  const casts = () => game.log.filter((l) => l.what.startsWith('cast ')).map((l) => Number(l.what.slice(5)));
  const picks = () => game.log.filter((l) => l.what.startsWith('pickup '));
  const uses = (g: number) => game.log.filter((l) => l.what === `use ${hex(g)}`);
  const inHands = () => [...game.worn].sort();
  const sorted = (a: number[]) => [...a].sort((x, y) => x - y);
  const left = (corpse: number) => game.corpses.get(corpse)!.map((i) => i.name);
  const corpsesDone = () => [...game.corpses.keys()].every((g) => left(g).every((n) => !wanted.has(n)) && game.container?.guid !== g);
  const up = () => game.landed.length;
  /** Sword and shield worn, and the server has said so. */
  const geared = () => game.worn.has(SWORD) && game.worn.has(SHIELD) && game.request === null;
  const armed = () => expect(inHands(), trace()).toEqual([SWORD, SHIELD].sort());

  /** What every run must hold, whatever its case. */
  const invariants = () => {
    expect(idle, `idle with something due\n${trace()}`).toEqual([]);
    const wields = game.log.filter((l) => /^wield(At)? /.test(l.what));
    const twice = wields.filter((w, i) => wields.slice(0, i).some((x) => x.what === w.what && w.at - x.at < 1000));
    expect(twice, `a wield sent twice within 1 s\n${trace()}`).toEqual([]);
    const empty: number[] = [];
    let out: number | null = null;
    for (const w of wields) {
      if (w.what === `wield ${hex(WAND)}`) out = w.at;
      else if (w.what === `wield ${hex(SWORD)}` && out !== null) {
        if (!game.landed.some((x) => x.at >= out! && x.at <= w.at)) empty.push(w.at);
        out = null;
      }
    }
    expect(empty.filter((t, i) => i >= 2 && t - empty[i - 2]! < 600_000), `over two empty wand and weapon pairs in 10 min\n${trace()}`).toEqual([]);
    expect(game.overlaps, trace()).toEqual([]);
  };

  it('1: buffs with the pack wand, sword and shield back, every kill looted by the preset, one wand and weapon pair', async () => {
    await start();
    await until(() => up() === 4 && geared(), 40_000, 'the buffs and the weapon back');
    const corpses: number[] = [];
    for (let k = 0; k < 3; k++) {
      const before = game.corpses.size;
      game.monster();
      await until(() => game.corpses.size > before, 30_000, `kill ${k + 1}`);
      corpses.push([...game.corpses.keys()].at(-1)!);
      await until(corpsesDone, 30_000, `corpse ${k + 1} looted`);
    }
    await step(5000);
    for (const g of corpses) expect(left(g), trace()).toEqual(['Stone Urn']);
    expect(game.arrived.map((a) => a.name)).toEqual(Array(3).fill(['Pyreal', 'Lead Scarab', 'Gold Goblet']).flat());
    expect(sorted(casts())).toEqual(sorted(BUFFS));
    expect(wieldsOf(WAND)).toHaveLength(1);
    expect(wieldsOf(SWORD)).toHaveLength(1);
    expect(game.log.filter((l) => l.what === `wieldAt ${hex(SHIELD)} ${hex(EM_SHIELD)}`)).toHaveLength(1);
    armed();
    expect(game.container).toBeNull();
    expect(lines).toContain(AUTO_STATUS.looted(9, 41));
    expect(lines.some((l) => /^Buffs: 4 up, next in \d+ min$/.test(l)), lines.join('|')).toBe(true);
    invariants();
  });

  it('1: three corpses side by side: all looted one after the other, none refused "too busy", no 30 s gap', async () => {
    game.buffsAt(1800);
    const three = [game.corpse([PYREAL], 79, 21), game.corpse([SCARAB], 80, 21), game.corpse([GOBLET], 81, 21)];
    await start();
    await until(corpsesDone, 60_000, 'all three looted');
    for (const g of three) expect(left(g), trace()).toEqual([]);
    const at = game.arrived.map((a) => a.at);
    expect(at).toHaveLength(3);
    expect(at[2]! - at[0]!, trace()).toBeLessThan(15_000);
    expect(game.tooBusy, trace()).toBe(0);
    invariants();
  });

  it('2: attacked mid-round with 5 to 10 minutes left: the weapon back, the fight, the corpse, then the rest with nothing recast', async () => {
    game.buffsAt(500);
    await start();
    await until(() => up() === 1, 30_000, 'the first buff');
    const hit = game.t;
    const m = game.monster();
    await until(() => wieldsOf(SWORD).length === 1, 6000, 'the sword back');
    
    await until(() => !game.monsters.has(m), 20_000, 'the fight won');
    const dead = game.t;
    await until(() => up() === 4 && corpsesDone() && geared(), 60_000, 'the corpse and the round');
    // The cast in flight may still go; none is begun while the monster lives.
    expect(game.log.filter((l) => l.what.startsWith('cast ') && l.at > hit + 500 && l.at < dead), trace()).toEqual([]);
    expect(sorted(casts())).toEqual(sorted(BUFFS));
    expect(left([...game.corpses.keys()][0]!)).toEqual(['Stone Urn']);
    expect(wieldsOf(WAND)).toHaveLength(2);
    armed();
    invariants();
  });

  it('2: a buff that waits for the fight says so: 500 s left, and a monster out of Monster Range casting at you', async () => {
    game.buffsAt(1800);
    await start();
    const m = game.monster({ at: 20, hostile: false });
    await step(1000);
    const castsAtYou = () => api.pushChat('Drudge Skulker casts Flame Bolt II on you', 7);
    castsAtYou();
    game.buffsAt(500);
    for (let i = 0; i < 6; i++) { await step(3000); castsAtYou(); }
    expect(lines, trace()).toContain(AUTO_STATUS.buffsHeld);
    expect(wieldsOf(WAND), trace()).toEqual([]);
    game.monsters.delete(m);
    game.objs.delete(m);
    await until(() => up() === 4 && geared(), 60_000, 'the round after the fight');
    armed();
  });

  it('2: attacked mid-round with buffs not on you: the round runs through, then the fight', async () => {
    await start();
    await until(() => up() === 1, 30_000, 'the first buff');
    const m = game.monster();
    await until(() => up() === 4, 30_000, 'the round under attack');
    expect(game.monsters.has(m)).toBe(true);
    expect(wieldsOf(SWORD).filter((w) => w.at < game.landed.at(-1)!.at), trace()).toEqual([]);
    await until(() => !game.monsters.has(m) && corpsesDone() && geared(), 60_000, 'the fight and the corpse');
    expect(sorted(casts())).toEqual(sorted(BUFFS));
    expect(wieldsOf(WAND)).toHaveLength(1);
    armed();
    invariants();
  });

  // The step that first sees a kill's corpse has only asked for its description: the corpse is stood for, or idle work
  // (a buff round here, a patrol leg below) goes first.
  for (const [mins, at, corpseFirst] of [[5, 200, false], [10, 500, true]] as const) {
    it(`3: under ${mins} minutes as a kill leaves its corpse, nothing else in range: the ${corpseFirst ? 'corpse first, then the buffs' : 'buffs first, then the corpse'}`, async () => {
      game.buffsAt(1800);
      await start();
      game.monster();
      game.onKill = () => { game.buffsAt(at); };
      await until(() => up() === 4 && game.corpses.size === 1 && corpsesDone() && geared(), 60_000, 'both');
      if (corpseFirst) expect(picks().at(-1)!.at, trace()).toBeLessThan(wieldsOf(WAND)[0]!.at);
      else expect(picks()[0]!.at, trace()).toBeGreaterThan(game.landed.at(-1)!.at);
      expect(left([...game.corpses.keys()][0]!)).toEqual(['Stone Urn']);
      armed();
      invariants();
    });
  }

  it('3: a corpse appears in the middle of a round, nothing in range: the round is not cut, the wand comes out once', async () => {
    await start();
    await until(() => up() === 1, 30_000, 'the first buff');
    const k = game.corpse();
    await until(() => up() === 4 && corpsesDone() && geared(), 60_000, 'both');
    expect(wieldsOf(WAND), trace()).toHaveLength(1);
    expect(picks()[0]!.at, trace()).toBeGreaterThan(game.landed.at(-1)!.at);
    expect(left(k)).toEqual(['Stone Urn']);
    armed();
    invariants();
  });

  it('3: under 5 minutes with a monster in range and a corpse waiting: the buffs before the attack, the corpse not lost', async () => {
    game.buffsAt(200);
    game.corpse();
    game.monster({ at: 6, hostile: false });
    await start();
    await until(() => up() === 4 && corpsesDone() && game.monsters.size === 0 && geared(), 90_000, 'all three');
    const attack = game.log.find((l) => l.what.startsWith('attack '))!;
    expect(game.landed.filter((x) => x.at <= attack.at).length, trace()).toBe(4);
    armed();
    invariants();
  });

  it('3: monsters keep coming while buffs are due: neither the buffs nor the corpses starve', async () => {
    game.buffsAt(200);
    await start({ buff: true, loot: STARTER.loot });
    for (let k = 0; k < 3; k++) {
      const before = game.corpses.size;
      game.monster();
      await until(() => game.corpses.size > before, 40_000, `kill ${k + 1}`);
    }
    await until(() => up() === 4 && corpsesDone() && geared(), 60_000, 'all');
    armed();
    invariants();
  });

  it('3: on patrol, a kill\'s corpse is looted before the next leg is walked', async () => {
    const o = toGlobal(HOLTBURG, 80, 20);
    const at = (dy: number) => mapCoordsText({ x: o.x, y: o.y + dy });
    patrol = { route: { name: 'Loop', mode: 'circular', points: [at(30), at(-30)] }, hold: { x: o.x, y: o.y, meters: 40 } };
    assistNow = STARTER;
    const p = c.setRun(true, true, undefined, STARTER);
    await vi.advanceTimersByTimeAsync(0);
    game.buffsAt(1800);
    const m = game.monster();
    // How far from where the monster fell the character strays before the first item is in the pack.
    let died: { x: number; y: number } | null = null;
    let strayed = 0;
    game.onKill = () => { died = { x: game.me.x, y: game.me.y }; };
    await step(1500);
    await p;
    for (let t = 0; t < 60_000 && !game.arrived.length; t += 100) {
      await step(100);
      if (died) strayed = Math.max(strayed, Math.hypot(game.me.x - (died as { x: number }).x, game.me.y - (died as { y: number }).y));
    }
    expect(game.monsters.has(m)).toBe(false);
    expect(game.arrived.length, trace()).toBeGreaterThan(0);
    expect(strayed, `walked ${strayed.toFixed(1)} m from the kill before looting it\n${trace()}`).toBeLessThan(4);
    invariants();
  });

  it('4: hit while looting: the loot breaks off, the fight comes first, the rest is taken after, and no round starts between', async () => {
    game.buffsAt(650);
    const many = [PYREAL, SCARAB, GOBLET, PYREAL, SCARAB, GOBLET, URN];
    const k = game.corpse(many);
    let monster = 0;
    let hit = 0;
    game.onArrive = () => { if (!monster) { hit = game.t; monster = game.monster({ loot: [PYREAL] }); game.buffsAt(500); } };
    await start();
    await until(() => monster !== 0 && !game.monsters.has(monster), 40_000, 'the fight');
    const dead = game.t;
    expect(picks().filter((p) => p.at > hit + 600 && p.at < dead), trace()).toEqual([]);
    await until(() => corpsesDone() && up() === 4 && geared(), 60_000, 'the rest of the corpse and the round');
    expect(left(k)).toEqual(['Stone Urn']);
    expect(picks().length).toBe(7);
    expect(new Set(picks().map((p) => p.what)).size).toBe(7);
    const lastOfFirst = Math.max(...game.arrived.filter((a) => a.corpse === k).map((a) => a.at));
    expect(wieldsOf(WAND)[0]!.at, trace()).toBeGreaterThan(lastOfFirst);
    armed();
    invariants();
  });

  /** Stop, then: the gear back and nothing more sent. */
  const stopped = async () => {
    c.stop('player');
    assistNow = { buff: false, loot: null };
    await step(8000);
    armed();
    expect(game.container, trace()).toBeNull();
    const n = game.sent.length;
    await step(30_000);
    expect(game.sent.slice(n), trace()).toEqual([]);
  };

  it('5: Stop with the wand wield still on its way: the gear comes back, and nothing after', async () => {
    await start();
    await until(() => wieldsOf(WAND).length === 1, 20_000, 'the wand asked for');
    await stopped();
    invariants();
  });

  it('5: Stop mid-round: the gear back, nothing after; started again, nothing is cast twice', async () => {
    await start();
    await until(() => up() === 1, 30_000, 'the first buff');
    await stopped();
    const before = casts().length;
    await start();
    await until(() => up() >= 4 && geared(), 40_000, 'the rest');
    await step(5000);
    expect(before, 'something was cast before the stop, and not all of it').toBeLessThan(4);
    expect(sorted(casts()), trace()).toEqual(sorted(BUFFS));
    armed();
    invariants();
  });

  it('5: Stop mid-loot: the corpse closed, nothing after; started again, nothing is taken twice', async () => {
    game.buffsAt(1800);
    const k = game.corpse([PYREAL, SCARAB, GOBLET, PYREAL, SCARAB, URN]);
    await start();
    await until(() => game.arrived.length === 1, 20_000, 'the first item');
    await stopped();
    expect(game.arrived.length).toBeLessThanOrEqual(2);
    await start();
    await until(corpsesDone, 30_000, 'the rest');
    await step(3000);
    expect(left(k)).toEqual(['Stone Urn']);
    expect(picks().length, trace()).toBe(5);
    expect(new Set(picks().map((p) => p.what)).size).toBe(5);
    invariants();
  });

  it('6: your own filter, chosen mid-run: the item-id rule and the buffed-weapon rule each take their item', async () => {
    const rule = (name: string, type: number, ...data: string[]) => {
      const body = data.map((d) => `${d}\r\n`).join('');
      return `${name}\r\n\r\n0;1;${type}\r\n${body.length}\r\n${body}`;
    };
    const text = `UTL\r\n1\r\n2\r\n${rule('token by id', 12, '4242', '218103808')}${rule('good blade', 2000, '40.5')}`;
    const bytes = new TextEncoder().encode(text);
    const loaded = await loadLootFilterFile({ name: 'mine.utl', size: bytes.length, arrayBuffer: async () => bytes.buffer as ArrayBuffer });
    if (!loaded.ok) throw new Error(loaded.message);
    expect(loaded.filter.unusable).toBe(0);
    const blade = (name: string, damage: number): LootSpec => ({ name, itemType: 0x1, wcid: 9100, value: 100, burden: 300, int: { 44: damage }, float: { 22: 0.5 }, spellIds: [2586, 1616], activeSpellIds: [1616] });
    const token: LootSpec = { name: 'Odd Token', itemType: 0x80, wcid: 4242, value: 1, burden: 1 };
    wanted = new Set(['Odd Token', 'Fine Blade']);
    game.buffsAt(1800);
    await start();
    c.setAssist({ buff: true, loot: loaded.filter.rules });
    assistNow = { buff: true, loot: loaded.filter.rules };
    game.monster({ loot: [PYREAL, token, blade('Fine Blade', 50), blade('Poor Blade', 10), GOBLET] });
    await until(() => game.corpses.size === 1 && corpsesDone(), 40_000, 'looted by the filter');
    await step(3000);
    expect(game.arrived.map((a) => a.name), trace()).toEqual(['Odd Token', 'Fine Blade']);
    invariants();
  });

  it('7: Buff and Loot off, asked or switched off, send exactly what a run without the settings sends', async () => {
    const scenario = async (how: 'absent' | 'off' | 'switched off') => {
      const p = how === 'absent' ? c.setRun(true, false)
        : how === 'off' ? c.setRun(true, false, undefined, { buff: false, loot: null })
          : c.setRun(true, false, undefined, STARTER);
      for (let i = 0; i < 100 && !api.routine.current(); i++) await vi.advanceTimersByTimeAsync(0);
      // Switched off before the engine has taken a step: the run carries both settings as false.
      if (how === 'switched off') c.setAssist({ buff: false, loot: null });
      const s = api.routine.profileSettings();
      expect([s.DreamWeaveBuffAssist, s.DreamWeaveLootAssist], how).toEqual(how === 'switched off' ? [false, false] : [undefined, undefined]);
      await p;
      await step(5000);
      game.corpse();
      for (let k = 0; k < 2; k++) {
        const before = game.corpses.size;
        game.monster();
        await until(() => game.corpses.size > before, 30_000, `kill ${k + 1}`);
        await step(5000);
      }
      await step(10_000);
      invariants();
      return game.log.map((l) => `${l.at} ${l.what}`);
    };
    const absent = await scenario('absent');
    expect(absent.length).toBeGreaterThan(0);
    expect(absent.filter((x) => !/ (attack|mode|cancel|height|power)\b/.test(x))).toEqual([]);
    for (const how of ['off', 'switched off'] as const) {
      api.routine.stop();
      vi.clearAllTimers();
      rig();
      expect(await scenario(how), how).toEqual(absent);
    }
  });

  it('8: the pack at 2 free slots mid-corpse: no further corpse is started, it says why, fights and buffs go on, and looting resumes', async () => {
    game.buffsAt(1800);
    game.freeSlots = 4;
    const first = game.corpse([PYREAL, SCARAB, URN]);
    await start();
    // Down to 2 free with the corpse open (the spec reserves the slots against starting a corpse, not against finishing one).
    game.onArrive = () => { game.freeSlots = 2; game.onArrive = null; };
    await until(() => game.arrived.length >= 1, 20_000, 'the first item');
    await step(8000);
    expect(game.container).toBeNull();
    const taken = game.arrived.length;
    const m = game.monster();
    await until(() => !game.monsters.has(m), 30_000, 'the fight goes on');
    game.buffsAt(200);
    await until(() => up() === 4 && geared(), 40_000, 'the buffs go on');
    await step(5000);
    expect(game.arrived.length, trace()).toBe(taken);
    expect(lines).toContain(AUTO_STATUS.lootPackFull);
    game.freeSlots = 20;
    await until(corpsesDone, 30_000, 'looting resumed');
    expect(left(first)).toEqual(['Stone Urn']);
    invariants();
  });

  it('8: the pack full on the second item: the corpse is kept, said, and finished when there is room', async () => {
    game.buffsAt(1800);
    game.freeSlots = 3;
    const k = game.corpse([PYREAL, SCARAB, GOBLET]);
    game.onArrive = () => { game.freeSlots = 0; game.onArrive = null; };
    await start();
    await until(() => game.arrived.length === 1, 20_000, 'the first item');
    // Each refused item is tried 3 times, about 3 s a try.
    await step(25_000);
    expect(game.container, trace()).toBeNull();
    expect(left(k)).toEqual(['Lead Scarab', 'Gold Goblet']);
    expect(lines).toContain(AUTO_STATUS.lootPackFull);
    const sends = picks().length;
    await step(20_000);
    expect(picks().length, trace()).toBe(sends);
    game.freeSlots = 20;
    await until(corpsesDone, 30_000, 'finished');
    invariants();
  });

  it('9: a corpse appears during a round, a monster in range that does not attack: looted past 8 s, the weapon back, no loop', async () => {
    await start();
    await until(() => up() === 1, 30_000, 'the first buff');
    const k = game.corpse();
    const appeared = game.t;
    const m = game.monster({ at: 6, hp: 40, hostile: false });
    let died = Infinity;
    game.onKill = () => { died = Math.min(died, game.t); };
    await until(() => up() === 4 && corpsesDone() && !game.monsters.has(m) && geared(), 180_000, 'all done');
    await step(10_000);
    expect(left(k)).toEqual(['Stone Urn']);
    // The corpse does not wait the long fight out (8 s, nothing near, nothing on you).
    expect(uses(k)[0]!.at, trace()).toBeGreaterThanOrEqual(appeared + 8000);
    expect(uses(k)[0]!.at, trace()).toBeLessThan(died);
    expect(sorted(casts()), trace()).toEqual(sorted(BUFFS));
    expect(wieldsOf(WAND).length, trace()).toBeLessThanOrEqual(2);
    expect(uses(k).length, trace()).toBeLessThanOrEqual(2);
    armed();
    invariants();
  });

  it('9: the corpse overdue in the middle of a round: looted, the round finished, the weapon back, no loop', async () => {
    // A round begun with nothing near and nothing under 5 minutes left: an overdue corpse still cuts that one.
    game.buffsAt(1800);
    const lag = LAG.cast;
    LAG.cast = 2900;
    try {
      await start();
      game.buffsAt(500);
      await until(() => wieldsOf(WAND).length === 1, 20_000, 'the wand asked for');
      const k = game.corpse();
      const m = game.monster({ at: 6, hp: 40, hostile: false });
      await until(() => up() === 4 && corpsesDone() && !game.monsters.has(m) && geared(), 180_000, 'all done');
      await step(10_000);
      expect(left(k)).toEqual(['Stone Urn']);
      const wand = wieldsOf(WAND)[0]!.at;
      expect(uses(k)[0]!.at, trace()).toBeGreaterThan(wand);
      expect(uses(k)[0]!.at, `the corpse came after the round, so it was not overdue in it\n${trace()}`).toBeLessThan(game.landed.at(-1)!.at);
      expect(sorted(casts()), trace()).toEqual(sorted(BUFFS));
      expect(wieldsOf(WAND).length, trace()).toBeLessThanOrEqual(2);
      armed();
      invariants();
    } finally { LAG.cast = lag; }
  });

  it('9: the corpse overdue in the middle of a round with under 5 minutes left: the round is finished first', async () => {
    game.buffsAt(1800);
    const m = game.monster({ at: 6, hp: 40, hostile: false });
    await start();
    await until(() => game.log.some((l) => l.what.startsWith('attack ')), 20_000, 'the fight');
    await step(8000);
    const k = game.corpse();
    game.buffsAt(200);
    let died = Infinity;
    game.onKill = () => { died = Math.min(died, game.t); };
    const lag = LAG.cast;
    LAG.cast = 2900;
    try {
      await until(() => up() === 4 && corpsesDone() && !game.monsters.has(m) && geared(), 180_000, 'all done');
      await step(10_000);
      expect(left(k)).toEqual(['Stone Urn']);
      expect(uses(k)[0]!.at, `the corpse cut the round\n${trace()}`).toBeGreaterThan(game.landed.at(-1)!.at);
      expect(uses(k)[0]!.at, `the corpse waited the fight out\n${trace()}`).toBeLessThan(died);
      expect(sorted(casts()), trace()).toEqual(sorted(BUFFS));
      expect(wieldsOf(WAND), trace()).toHaveLength(1);
      armed();
      invariants();
    } finally { LAG.cast = lag; }
  });

  it('9: the corpse overdue before anything in the round has landed: looted, and the buffs go out after', async () => {
    game.buffsAt(500);
    // Every cast fizzles until the corpse has been used: the corpse cuts the round with nothing landed.
    let k = 0;
    const send = game.cast!;
    game.cast = (id, target) => {
      if (k && uses(k).length) return send(id, target);
      game.log.push({ at: game.t, what: `cast ${id}` });
      setTimeout(() => api.pushChat('Your spell fizzled.', 0), LAG.cast);
      return true;
    };
    await start();
    await until(() => wieldsOf(WAND).length === 1, 20_000, 'the wand asked for');
    k = game.corpse();
    const m = game.monster({ at: 6, hp: 40, hostile: false });
    await until(() => up() === 4 && corpsesDone() && !game.monsters.has(m) && geared(), 180_000, 'all done');
    await step(10_000);
    expect(left(k)).toEqual(['Stone Urn']);
    const wand = wieldsOf(WAND)[0]!.at;
    expect(uses(k)[0]!.at, `the corpse came before the round\n${trace()}`).toBeGreaterThan(wand);
    expect(wieldsOf(SWORD).filter((x) => x.at > wand && x.at < uses(k)[0]!.at), `the sword was not put back for the corpse\n${trace()}`).toHaveLength(1);
    expect(game.landed.filter((x) => x.at <= uses(k)[0]!.at)).toEqual([]);
    armed();
    invariants();
  });

  // Owner report: swords in both hands at the start, buffs, then the buffing orb fought with as a war wand. Whatever is
  // held when auto-play starts is what it fights with; a caster brought out for buffs is only a buffing tool.
  describe('the weapons held at the start are the ones fought with', () => {
    const dual = () => { rig({ dual: true }); };
    const held = () => [SWORD, game.off].sort();
    const back = () => game.worn.has(SWORD) && game.worn.has(game.off) && game.request === null;
    const warCasts = () => casts().filter((s) => s === FLAME_BOLT);
    const attacks = () => game.log.filter((l) => l.what.startsWith('attack '));

    /** A monster after `what`: killed by the sword, no war spell cast, both weapons in hand. */
    const fightsWithSwords = async (what = 'the kill') => {
      const swings = attacks().length;
      const m = game.monster();
      await until(() => !game.monsters.has(m), 40_000, what);
      expect(warCasts(), `${what}: the wand fought\n${trace()}`).toEqual([]);
      expect(attacks().length, `${what}: no swing\n${trace()}`).toBeGreaterThan(swings);
      await until(back, 30_000, `${what}: the weapons`);
      expect(inHands(), trace()).toEqual(held());
      expect([AUTO_STATUS.fighting('Practice Sword', GEAR[game.off]!.name), AUTO_STATUS.patrolling('Practice Sword', GEAR[game.off]!.name)], trace()).toContain(lines[0]);
    };

    it('a plain start: the buff round, then the fight with both weapons', async () => {
      dual();
      await start();
      await until(() => up() === 4 && back(), 40_000, 'the buffs and the weapons back');
      await fightsWithSwords();
    });

    /** The real turn-on gather (gear.ts), over the fake game. */
    const realGather = () => {
      const g = createAutoGear({
        game: { examined: (x) => game.appraisalDatas.get(x)?.int ?? null, examine: (x) => { game.appraise!(x, true); }, sleep: (ms) => new Promise((r) => setTimeout(r, ms)) },
        rows: () => api.inventory() as never, quickBar: () => [], recipes: async () => null,
      });
      const deps = (c as unknown as { deps: AutoPlayDeps }).deps;
      deps.gear = () => g.gather();
      deps.gearNow = () => g.now();
    };

    for (const [what, lag] of [['never answered', null], ['answered after the gather', 8000]] as const) {
      it(`the main weapon's examination ${what}: it is still the weapon`, async () => {
        dual();
        realGather();
        const data = game.appraisalDatas.get(SWORD)!;
        game.appraisalDatas.delete(SWORD);
        game.appraised.splice(game.appraised.indexOf(SWORD), 1);
        game.unanswered.add(SWORD);
        if (lag !== null) setTimeout(() => { game.appraisalDatas.set(SWORD, data); }, lag);
        assistNow = STARTER;
        const p = c.setRun(true, false, undefined, STARTER);
        await step(10_000);
        await p;
        await until(() => up() === 4 && back(), 60_000, 'the buffs and the weapons back');
        await fightsWithSwords();
      });
    }

    const restarts: Array<[string, () => void]> = [
      ['Stop', () => c.stop('player')],
      ['a takeover', () => c.onMovementSource('key_down')],
    ];
    const moments: Array<[string, () => Promise<void>]> = [
      ['before the wand lands', async () => { game.emptyHandsFirst = true; game.wandLag = 3000; await start(); await until(() => wieldsOf(WAND).length === 1, 20_000, 'the wand asked for'); }],
      ['during a cast, the put-back refused as busy', async () => { game.busyWhileCasting = true; await start(); await until(() => casts().length === 1, 30_000, 'a cast'); }],
      ['just after a cast', async () => { await start(); await until(() => up() === 1, 30_000, 'the first buff'); }],
    ];
    for (const [how, stopIt] of restarts) {
      for (const [when, reach] of moments) {
        it(`${how} ${when}, then started again: the weapons, not the wand`, async () => {
          dual();
          await reach();
          stopIt();
          await step(200);
          await start();
          await until(() => up() === 4 && back(), 60_000, 'the buffs and the weapons back');
          await fightsWithSwords();
        });
      }
    }

    it('Nav turned on during the first gather: the weapons', async () => {
      dual();
      patrol = loop();
      assistNow = STARTER;
      const first = c.setRun(true, false, undefined, STARTER);
      const second = c.setRun(true, true, undefined, STARTER);
      await step(1500);
      await first;
      await second;
      await until(() => up() === 4 && back(), 60_000, 'the buffs and the weapons back');
      await fightsWithSwords();
    });

    const loop = (): PatrolPlan => {
      const o = toGlobal(HOLTBURG, 80, 20);
      const at = (dy: number) => mapCoordsText({ x: o.x, y: o.y + dy });
      return { route: { name: 'Loop', mode: 'circular', points: [at(8), at(-8)] }, hold: { x: o.x, y: o.y, meters: 40 } };
    };

    it('Nav turned on mid-round: the weapons', async () => {
      dual();
      patrol = loop();
      await start();
      await until(() => up() === 1, 30_000, 'the first buff');
      const p = c.setRun(true, true, undefined, STARTER);
      await step(1500);
      await p;
      await until(() => up() === 4 && back(), 60_000, 'the buffs and the weapons back');
      await fightsWithSwords();
    });

    it('Attack off (Nav only) and on again mid-round, the put-back refused as busy: the weapons', async () => {
      dual();
      patrol = loop();
      game.busyWhileCasting = true;
      await press(true, true);
      await until(() => casts().length === 1, 30_000, 'a cast');
      await press(false, true);
      await press(true, true);
      await until(() => up() === 4 && back(), 60_000, 'the buffs and the weapons back');
      await fightsWithSwords();
    });

    it('a stop whose main weapon comes back but whose second is refused, then started again: both', async () => {
      dual();
      await start();
      await until(() => up() === 1, 30_000, 'the first buff');
      game.refusals.set(BLADE, "You're too busy!");
      c.stop('player');
      await step(8000);
      expect(inHands(), trace()).toEqual([SWORD]);
      // Still refused as the run starts: the blade is part of the run all the same.
      await start();
      expect(lines[0], trace()).toBe(AUTO_STATUS.fighting('Practice Sword', 'Practice Blade'));
      game.refusals.clear();
      await until(() => up() === 4 && back(), 60_000, 'the buffs and the weapons back');
      await fightsWithSwords();
    });

    it('a stop whose main weapon is refused, then started again: the sword, not the wand', async () => {
      dual();
      await start();
      await until(() => up() === 1, 30_000, 'the first buff');
      game.refusals.set(SWORD, "You're too busy!");
      c.stop('player');
      await step(8000);
      expect(game.worn.has(WAND), trace()).toBe(true);
      await start();
      expect(lines[0], trace()).toBe(AUTO_STATUS.fighting('Practice Sword', 'Practice Blade'));
      game.refusals.clear();
      await until(() => up() === 4 && back(), 60_000, 'the buffs and the weapons back');
      await fightsWithSwords();
    });

    it('the wand wield ends with no answer and lands late: the weapons', async () => {
      dual();
      game.wandLag = 6000;
      await start();
      await until(() => up() === 4 && back(), 90_000, 'the buffs and the weapons back');
      await fightsWithSwords();
    });

    it('stopped while a wand wield with no answer is still on its way, then started again: the weapons', async () => {
      dual();
      game.wandLag = 6000;
      game.emptyHandsFirst = true;
      await start();
      await until(() => wieldsOf(WAND).length === 1, 20_000, 'the wand asked for');
      await step(4500);
      c.stop('player');
      // Later wields are answered in time; the one on its way still lands late.
      game.wandLag = LAG.wield;
      await start();
      await until(() => up() === 4 && back(), 90_000, 'the buffs and the weapons back');
      await fightsWithSwords();
    });

    it('monsters on you as the round ends: the swords are taken back, no war spell', async () => {
      dual();
      await start();
      await until(() => up() === 4, 40_000, 'the buffs');
      await fightsWithSwords('a monster as the round ends');
    });

    it('monsters on you and the sword refused as the round ends: still no war spell', async () => {
      dual();
      await start();
      await until(() => up() === 1, 30_000, 'the first buff');
      // The wand stays in hand: AgentApi.equip holds the sword until the packs or gear change or a minute passes.
      game.refusals.set(SWORD, CANNOT);
      await until(() => up() === 4, 40_000, 'the buffs');
      const m = game.monster();
      await step(20_000);
      expect(warCasts(), `the wand fought\n${trace()}`).toEqual([]);
      game.refusals.clear();
      await until(() => !game.monsters.has(m), 90_000, 'the fight');
      expect(warCasts(), `the wand fought\n${trace()}`).toEqual([]);
      await until(back, 30_000, 'the weapons');
    });

    it('the sword alone, refused as the round ends: the fight waits for it, no war spell', async () => {
      dual();
      game.worn = new Set([SWORD]);
      game.sync();
      await start();
      await until(() => up() === 1, 30_000, 'the first buff');
      game.refusals.set(SWORD, CANNOT);
      await until(() => up() === 4, 40_000, 'the buffs');
      const m = game.monster();
      await step(20_000);
      expect(warCasts(), `the wand fought\n${trace()}`).toEqual([]);
      game.refusals.clear();
      // The hold on the sword ends after a minute at the latest.
      await until(() => !game.monsters.has(m), 90_000, 'the fight');
      expect(warCasts(), `the wand fought\n${trace()}`).toEqual([]);
      expect(inHands(), trace()).toEqual([SWORD]);
    });

    it('stopped while the put-back still waits for the server, which then refuses it: the sword, not the wand', async () => {
      dual();
      game.worn = new Set([SWORD]);
      game.sync();
      await start();
      await until(() => up() === 1, 30_000, 'the first buff');
      game.refusals.set(SWORD, "You're too busy!");
      // The client shows the sword in hand at once; the server's refusal takes it back.
      await until(() => wieldsOf(SWORD).length === 1, 40_000, 'the put-back asked for');
      c.stop('player');
      await step(3000);
      game.refusals.clear();
      await start();
      expect(lines[0], trace()).toBe(AUTO_STATUS.fighting('Practice Sword'));
      await until(() => game.worn.has(SWORD) && game.request === null, 30_000, 'the sword back');
    });

    for (const buff of [false, true]) {
      it(`another weapon taken in hand since the stop is kept, Buff ${buff ? 'on' : 'off'}: the choice is not undone`, async () => {
        dual();
        await start();
        await until(() => up() === 1, 30_000, 'the first buff');
        game.refusals.set(SWORD, "You're too busy!");
        c.stop('player');
        await step(8000);
        expect(game.worn.has(WAND), trace()).toBe(true);
        game.refusals.clear();
        // The player puts the wand away and takes a third weapon.
        game.worn = new Set([AXE]);
        game.sync();
        await start({ buff, loot: null });
        expect(lines[0], trace()).toBe(AUTO_STATUS.fighting('Practice Axe'));
        await step(60_000);
        expect(inHands(), trace()).toEqual([AXE]);
        expect(lines[0], trace()).toBe(AUTO_STATUS.fighting('Practice Axe'));
      });
    }

    /** Stopped after the first buff, the weapons back in hand and confirmed. */
    const stoppedAndBack = async () => {
      dual();
      await start();
      await until(() => up() === 1, 30_000, 'the first buff');
      c.stop('player');
      await until(back, 30_000, 'the weapons put back');
      await step(3000);
    };
    /** What the player did with the hands since. */
    const nowHolding = (worn: number[], main: number[] = []) => {
      game.worn = new Set(worn);
      for (const g of main) game.mainHand.add(g);
      game.sync();
    };
    /** A run with the sword weapons as they stand: a minute on, the hands and the line are still these. */
    const keptAs = async (worn: number[], status: string) => {
      expect(lines[0], trace()).toBe(status);
      await step(60_000);
      expect(inHands(), trace()).toEqual([...worn].sort());
      expect(lines[0], trace()).toBe(status);
      const m = game.monster();
      await until(() => !game.monsters.has(m), 40_000, 'the kill');
      expect(inHands(), trace()).toEqual([...worn].sort());
    };

    it('the offhand moved to the main hand after a stop, started with Buff on: it is the weapon', async () => {
      await stoppedAndBack();
      nowHolding([BLADE], [BLADE]);
      await start();
      await keptAs([BLADE], AUTO_STATUS.fighting('Practice Blade'));
      expect(warCasts(), trace()).toEqual([]);
    });

    it('the offhand taken off after a stop: it stays off', async () => {
      await stoppedAndBack();
      nowHolding([SWORD]);
      await start();
      await keptAs([SWORD], AUTO_STATUS.fighting('Practice Sword'));
      expect(warCasts(), trace()).toEqual([]);
    });

    for (const buff of [false, true]) {
      it(`the weapons put down and the wand taken by hand after a stop, Buff ${buff ? 'on' : 'off'}: the run fights with the wand`, async () => {
        await stoppedAndBack();
        nowHolding([WAND]);
        const swings = attacks().length;
        await start({ buff, loot: null });
        await keptAs([WAND], AUTO_STATUS.fighting('Training Wand'));
        expect(warCasts().length, trace()).toBeGreaterThan(0);
        expect(attacks().length, trace()).toBe(swings);
      });
    }

    it('the offhand taken off after a stop with no frame drawn (a hidden tab): it stays off', async () => {
      dual();
      await start();
      await until(() => up() === 1, 30_000, 'the first buff');
      frames = false;
      c.stop('player');
      await until(back, 30_000, 'the weapons put back');
      await step(3000);
      nowHolding([SWORD]);
      frames = true;
      await start();
      await keptAs([SWORD], AUTO_STATUS.fighting('Practice Sword'));
    });

    it('a put-back the server confirms late is settled then: the offhand taken off afterwards stays off', async () => {
      dual();
      await start();
      await until(() => up() === 1, 30_000, 'the first buff');
      game.stuckPending.add(SWORD);
      c.stop('player');
      await step(12_000);
      game.stuckPending.clear();
      await step(3000);
      nowHolding([SWORD]);
      await start();
      await keptAs([SWORD], AUTO_STATUS.fighting('Practice Sword'));
    });

    it('a put-back shown in hand and never confirmed does not hold up the fight', async () => {
      dual();
      await start();
      await until(() => up() === 1, 30_000, 'the first buff');
      game.stuckPending.add(SWORD);
      await until(() => up() === 4, 40_000, 'the buffs');
      await step(20_000);
      const m = game.monster();
      await until(() => !game.monsters.has(m), 40_000, 'the kill while unconfirmed');
      expect(game.stuckPending.has(SWORD)).toBe(true);
      expect(attacks().length, trace()).toBeGreaterThan(0);
      expect(warCasts(), trace()).toEqual([]);
      expect(inHands(), trace()).toEqual(held());
      expect(lines[0], trace()).toBe(AUTO_STATUS.fighting('Practice Sword', 'Practice Blade'));
    });

    /** The buffs done, the sword refused at the end of the round, a monster waiting. */
    const refusedAtRoundEnd = async (emptyHand = false) => {
      dual();
      await start();
      await until(() => up() === 1, 30_000, 'the first buff');
      game.refusalEmptiesHand = emptyHand;
      game.refusals.set(SWORD, CANNOT);
      await until(() => up() === 4, 40_000, 'the buffs');
      const m = game.monster();
      await until(() => wieldsOf(SWORD).length > 0, 20_000, 'the sword asked for');
      return m;
    };
    const waitingLines = () => said.filter((l) => l.startsWith('[Auto] Auto Fight is waiting to wield'));

    it('one refusal that holds the wield: the sword is asked for again within seconds and the fight goes on', async () => {
      await refusedAtRoundEnd();
      const asked = wieldsOf(SWORD)[0]!.at;
      await step(1000);
      game.refusals.clear();
      await until(() => attacks().length > 0, 60_000, 'a swing');
      expect(attacks()[0]!.at - asked, trace()).toBeLessThan(8000);
      expect(warCasts(), trace()).toEqual([]);
      await until(back, 20_000, 'the weapons');
      expect(lines[0], trace()).toBe(AUTO_STATUS.fighting('Practice Sword', 'Practice Blade'));
      expect(waitingLines()).toEqual([]);
    });

    it('a lasting refusal: asked every few seconds and no oftener, no war spell, and said once', async () => {
      const m = await refusedAtRoundEnd();
      await step(200_000);
      expect(warCasts(), trace()).toEqual([]);
      expect(attacks(), trace()).toEqual([]);
      expect(game.worn.has(WAND), trace()).toBe(true);
      const asks = wieldsOf(SWORD).map((w) => w.at);
      expect(asks.length, trace()).toBeGreaterThan(20);
      expect(Math.min(...asks.slice(1).map((t, i) => t - asks[i]!)), trace()).toBeGreaterThanOrEqual(5000);
      expect(waitingLines()).toEqual([autoWeaponRefused('Practice Sword', CANNOT)]);
      expect(lines[0], trace()).toBe(AUTO_STATUS.fighting('Practice Sword', 'Practice Blade'));
      game.refusals.clear();
      await until(() => !game.monsters.has(m), 30_000, 'the fight once the wield is taken');
      expect(warCasts(), trace()).toEqual([]);
    });

    it('a refusal that leaves the main hand empty: the fight waits, no punching, then the sword', async () => {
      const m = await refusedAtRoundEnd(true);
      await step(30_000);
      expect(game.worn.has(SWORD) || game.worn.has(WAND), trace()).toBe(false);
      expect(attacks(), `punched with empty hands\n${trace()}`).toEqual([]);
      expect(warCasts(), trace()).toEqual([]);
      game.refusals.clear();
      await until(() => !game.monsters.has(m), 30_000, 'the fight');
      expect(attacks().length, trace()).toBeGreaterThan(0);
      await until(back, 20_000, 'the weapons');
      expect(lines[0], trace()).toBe(AUTO_STATUS.fighting('Practice Sword', 'Practice Blade'));
    });

    it('the second weapon refused with words that hold a wield: it is not left out for a minute', async () => {
      dual();
      await start();
      await until(() => up() === 1, 30_000, 'the first buff');
      game.refusals.set(BLADE, CANNOT);
      await until(() => up() === 4, 40_000, 'the buffs');
      await until(() => game.log.some((l) => l.what.startsWith(`wieldAt ${hex(BLADE)}`)), 20_000, 'the blade asked for');
      await step(1000);
      game.refusals.clear();
      await until(back, 8000, 'the blade within seconds');
    });

    it('one busy answer with a monster there: the sword is asked for again after about a second', async () => {
      dual();
      game.worn = new Set([SWORD]);
      game.sync();
      await start();
      await until(() => up() === 1, 30_000, 'the first buff');
      game.refusals.set(SWORD, "You're too busy!");
      await until(() => up() === 4, 40_000, 'the buffs');
      game.monster();
      await until(() => wieldsOf(SWORD).length === 1, 20_000, 'the sword asked for');
      await step(900);
      game.refusals.clear();
      const cleared = game.t;
      await until(() => attacks().length > 0, 30_000, 'a swing');
      expect(attacks()[0]!.at - cleared, trace()).toBeLessThan(2500);
      expect(warCasts(), trace()).toEqual([]);
    });

    for (const [what, isDual, off] of [['dual-wield weapon', true, BLADE], ['shield', false, SHIELD]] as const) {
      it(`the ${what} refused for good: the fight goes on with the sword, the ${what} asked seldom`, async () => {
        rig({ dual: isDual });
        await start();
        await until(() => up() === 1, 30_000, 'the first buff');
        game.refusals.set(off, `The ${GEAR[off]!.name} can't be wielded`);
        await until(() => up() === 4 && game.worn.has(SWORD) && game.request === null, 40_000, 'the sword back');
        const m = game.monster({ hp: 1000 });
        const asksOf = () => game.log.filter((l) => l.what.startsWith(`wieldAt ${hex(off)}`)).map((l) => l.at);
        let away = 0;
        for (let t = 0; t < 1400; t++) { await step(100); if (!game.worn.has(SWORD)) away++; }
        expect(away, `the sword left the hand\n${trace()}`).toBe(0);
        expect(attacks().length, trace()).toBeGreaterThan(5);
        expect(game.monsters.get(m)!.hp, trace()).toBeLessThan(960);
        const asks = asksOf();
        expect(asks.length, trace()).toBeGreaterThanOrEqual(3);
        expect(asks.length, trace()).toBeLessThanOrEqual(6);
        const gaps = asks.slice(1).map((t, i) => t - asks[i]!);
        expect(Math.min(...gaps), trace()).toBeGreaterThanOrEqual(5000);
        expect(Math.min(...gaps.slice(2)), trace()).toBeGreaterThanOrEqual(60_000);
        expect(lines[0], trace()).toBe(AUTO_STATUS.fighting('Practice Sword', GEAR[off]!.name));
        // Taken again, it goes back on.
        game.refusals.clear();
        await until(() => game.worn.has(off), 90_000, 'the second hand');
        expect(game.worn.has(SWORD), trace()).toBe(true);
      });
    }

    it('what the second weapon answered while the sword was refused does not leave it out afterwards', async () => {
      dual();
      await start();
      await until(() => up() === 1, 30_000, 'the first buff');
      game.refusals.set(SWORD, "You're too busy!");
      game.refusals.set(BLADE, "You're too busy!");
      for (let k = 0; k < 3; k++) {
        c.stop('player');
        await step(4000);
        await start();
        await step(2000);
      }
      game.refusals.clear();
      await until(back, 20_000, 'both weapons within seconds');
    });

    it('the second weapon moved to the main hand while the sword is still owed, Buff on: it stays there', async () => {
      dual();
      await start();
      await until(() => up() === 1, 30_000, 'the first buff');
      game.refusals.set(SWORD, "You're too busy!");
      c.stop('player');
      await step(8000);
      expect(game.worn.has(WAND), trace()).toBe(true);
      game.refusals.clear();
      nowHolding([BLADE], [BLADE]);
      await start();
      expect(lines[0], trace()).toBe(AUTO_STATUS.fighting('Practice Blade'));
      await until(() => up() === 4, 60_000, 'the round');
      await step(20_000);
      expect(inHands(), trace()).toEqual([BLADE]);
    });

    for (const reason of ['died', 'fault'] as const) {
      it(`a run stopped by the engine (${reason}) mid-round: what the player wore since is not undone`, async () => {
        dual();
        await start();
        await until(() => up() === 1, 30_000, 'the first buff');
        api.routine.stop(reason, reason);
        expect(c.state.fight).toBe(false);
        await step(5000);
        // The player takes both weapons in hand again, and later puts the second one away.
        nowHolding([SWORD, BLADE]);
        await step(3000);
        nowHolding([SWORD]);
        await start();
        await keptAs([SWORD], AUTO_STATUS.fighting('Practice Sword'));
      });
    }

    it('a still-refused weapon is said again by a new run, not by a restart for Nav', async () => {
      await refusedAtRoundEnd();
      await step(30_000);
      expect(waitingLines(), trace()).toHaveLength(1);
      patrol = loop();
      await press(true, true);
      await step(30_000);
      expect(waitingLines(), `said again by a restart\n${trace()}`).toHaveLength(1);
      c.stop('player');
      await step(3000);
      await start();
      await step(30_000);
      expect(waitingLines(), `not said by the new run\n${trace()}`).toHaveLength(2);
    });

    it('a put-back that lands while the loadout is gathered still counts at the pick', async () => {
      dual();
      game.emptyHandsFirst = true;
      game.wandLag = 3000;
      await start();
      await until(() => wieldsOf(WAND).length === 1, 20_000, 'the wand asked for');
      c.stop('player');
      // The next gather reads the hands at once (empty) and its loadout takes long: the wand lands and the weapons go back meanwhile.
      const deps = (c as unknown as { deps: AutoPlayDeps }).deps;
      const loadout = deps.loadout;
      deps.loadout = async () => { await new Promise((r) => setTimeout(r, 8000)); return loadout(); };
      await start();
      expect(lines[0], trace()).toBe(AUTO_STATUS.fighting('Practice Sword', 'Practice Blade'));
      deps.loadout = loadout;
      await until(() => up() === 4 && back(), 60_000, 'the buffs and the weapons back');
      await fightsWithSwords();
    });
  });
});

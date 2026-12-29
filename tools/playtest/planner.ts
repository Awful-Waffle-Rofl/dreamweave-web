/**
 * Quest-playtest planner: a guide plus the playbook's writer table in, a deterministic plan out. PURE: no I/O, no clock, no randomness, so a plan is
 * a function of (playbook, guide id, options) and its goldens never flake.
 *
 * A plan is what a later executor runs against a LOCAL or SIM shard: shard `/test` verbs (ACE `AutoTestCommands`), agent operations for the
 * browser bot (modelled here as data; the executor maps them), and waits. Per-step assertion order is an invariant, enforced by `planStep`:
 *   pre `assert step <guide> <step> notdone`  ->  the step's actions  ->  post `assert step <guide> <step> done` (the executor polls it).
 * An item is never given before its own step begins: every `give` lives in the actions of the step that needs it.
 *
 * Step modes (the enums are defined once, here):
 *   real      the step is completed by a path a player can take (talk, hand in, use, walk in); the agent does it.
 *   kill      completed by killing (`kill <wcid> [n]`, a server-side kill credit), not by an agent fight.
 *   shortcut  the shard writes the outcome (`stamp set`, `give` an item the quest would have yielded): the step's own mechanism is NOT exercised.
 *   skip      nothing is done: an optional step without `--optional`, or a `manual` step (only a later step being done passes it).
 *   gap       the planner cannot plan it (e.g. an `enter` step with no pin, npc, coordinate or landblock set).
 * Guide modes: `full` = every required step real or kill (the only mode that may later report "pass"); `wired` = no gap but at least one shortcut;
 * `partial-gap` = a gap step, with some real or kill step; `none` = no real or kill step at all.
 *
 * Decisions the task text left open (each is pinned by a test):
 *  - allOf: step mode = the worst leaf; `manual` leaves are ignored (they can never be done by an action); anyOf: the single best leaf by
 *    real > kill > shortcut > gap > skip, ties broken in favour of a leaf that is not `enter` (the organic path, e.g. "use the gem" over "teleport
 *    into the hub"), then by order.
 *  - `stamp` with `min` of 2 or more counts, so it is a `stamp set` shortcut; `min` 1 is the same as presence and plans like a plain stamp.
 *  - A writer whose trigger is Give or Refuse is only usable when the exporter names the item (`itemWcid`): there is nothing to give otherwise.
 *  - A wrapped step's actions are the flattened actions of its sub-steps (the inner guide's steps up to `through`), so the wrapper's own assertion
 *    can truly become true; the sub-steps are listed in `sub`, each with note 'unasserted' and no assertions. When the inner guide or `through`
 *    is missing from the playbook the wrapper is planned from its own `done` instead, with a note.
 *  - Latches (README "Step latches"): a required step whose condition holds latches at once and makes every earlier required step read done. After
 *    planning, a post-pass applies the effects of the setup and of each live step (`stamp set N n`, `give W n`, the item a Give/Refuse writer route hands over; NOT the stamp a writer writes, whose count is unknown)
 *    to the LATER required steps (the setup: to all of them). A hit drops the `pre` assertion of every required step it makes read done (note
 *    `latched-by:<step|setup>`) and the guide cannot be `full` (it reports `wired`). Before that, the planner passes over a writer route whose effects
 *    would hit (a Refuse writer keeps its item) in favour of the next one, ranking a bare Use/Portal ahead of a Give/Refuse within a tier.
 *    Writer side-effect stamps are deliberately unmodelled (the playbook has no write op, so a counter initialiser cannot be told from a plain stamp):
 *    the executor classifies the latches that result as `latched-unplanned`. A hasItem shortcut is `give ... ifMissing`, so its effect on the pack
 *    is max(existing, n), not a sum; unconditional gives (setup, hand-ins, writers) add.
 *  - Inside a wrapped step, a `wait` of SUBSTEP_WAIT_MS precedes every live detector-type sub-step (kill, enter, talk, hand-in) that is not the first:
 *    its row is only written once the earlier sub-steps are seen done, and sub-steps cannot be asserted.
 *  - A writer is a pack item only when the playbook knows its weenie type and it is in CARRIED_ITEM_TYPES; any other type (and an unknown wcid) is placed.
 *  - A skipped optional step and a manual step carry no pre assertion; a manual step's post assertion is `deferred` until the next step that is not
 *    skipped completes (or the guide completes, `until: null`).
 *
 * Strict planning (`PlanOptions.strict`, design: strict-playtest-design step 4). A strict plan has NO shortcut after the setup: nothing is given, teleported
 * to, stamped or killed by the shard once setup is over. Setup = reset, requires, the kit weapon (`weaponWcid`, when given), the `setupItems`, ONE `goto step` to the
 * first step (a first step with no place: `goto npc <giver>`, or no goto when the guide has no giver), `track`. An `enter` leaf walks the guide's set (`navto set` +
 * `travel`: the route goes through the portal); a stamp several placed copies of one writer write is ONE `navto npc W1,W2,..` and an agent action with `candidates`. Every in-step `goto` becomes `navto` + `travel` with NO fallback; a `kill` leaf or a Death writer becomes `fight`; an item a hand-in or a
 * Give/Refuse writer needs, or a hasItem leaf, is ACQUIRED (see `acquire`): held already, else a create source from a creature (`fightLoot`), else a
 * placed or generated pickup, else a `give:<npc>` source that must already be in the pack (else a `gap`); an item with no source at all is given in
 * SETUP and listed in `Plan.setupItems`. A leaf that has no real path (stampCount, a
 * stamp with no writer and no carrier) is a `gap`, never a `stamp set`. A strict plan with a gap is not run; the guide reports `partial-gap`. Strict
 * implies travel, pickups and includeOptional (a failed optional step fails the run, owner ruling).
 *
 * Combining (strict): an item every other route leaves a gap may be made by using one pack item on another, from the playbook's `recipes` (only recipes that
 * cannot fail are listed with parts) and `partSources` (see `combine`). Each part is acquired by the routes above, never by a setup give; a part may itself be
 * made, `MAX_RECIPE_DEPTH` recipes deep; one item's whole tree names each part once, and a part a recipe uses up leaves the pack. `planGuide` plans without
 * combining first and plans again with it only when that left a gap, so a guide that plans today plans the same.
 *
 * `Plan.final` and `Plan.notes` and `PlannedStep.sub` are additions to the minimal model: the closing `assert guide <id> complete`, planner remarks,
 * and the expanded sub-steps of a wrapper.
 */
import { parseLandblockId } from '../ac-agent/landblockId.ts';
import { isContainerSource, isEventOnlySpawn, isGroundSource } from './playbook.ts';
import type { Condition, ContainerLock, Guide, ItemSource, GuideStep, GuideTier, Pin, Playbook, Writer, WcidOrList } from './playbook.ts';

// ----------------------------------------------------------------------------------------------------------------------------------- model

export type StepMode = 'real' | 'kill' | 'shortcut' | 'skip' | 'gap';
export type GuideMode = 'full' | 'wired' | 'partial-gap' | 'none';
/** On a `walkUse`: the NPC hands over `item` for being used (the playbook's `talk` mark). `question`: the Yes/No window to answer Yes to; `stamps`: what the talk writes. */
export interface Talk { item: number; question?: string; stamps?: string[] }

export type AgentOp = 'walkUse' | 'give' | 'useItem' | 'useOn' | 'attack' | 'pickUp' | 'travel';
// fight and fightLoot are Action kinds, not AgentOps: see Action.

export interface Target {
  wcid: number;
  name?: string;
}

export type Action =
  /** A `/test` verb, without the `@test` prefix or `#seq`. `ifMissing`: the executor skips it when `assert item <wcid> [n]` already passes. */
  /** `mappedReward` (an `assert item` before a step that relies on an NPC's give-reward): the item's give source names the hand-in (`for`), so a miss may be a level/skill gate on the NPC's branch. */
  /** `topUp` (a setup `give <coin> <n>`, added by the executor for a plan that buys): give only what the pack is short of `n`. */
  | { kind: 'shard'; verb: string; ifMissing?: boolean; mappedReward?: true; topUp?: true }
  /**
   * A browser-bot operation. useOn: use the pack item `item` on the pack item `target` to make `result`, until the pack holds `need` of it. walkUse: walk to and use `target`. give: give `item` to `target`. useItem: use `target` from the pack. attack: attack
   * `target`. pickUp: pick up the ground item `target` (by wcid or name); its `fallback` is the exact Phase 1 action (a stamp set or a give ifMissing)
   * the executor runs when the pickup fails.
   * `expectStamp` (a stamp-leaf pickup): the server stamps only generator-spawned items (Player_Inventory ~1516-1530) and a `placed` source cannot be told
   * from a bare static spawn, so when the pickup succeeds but this stamp is still absent the executor runs the fallback too.
   * `ifMissing` (a hasItem pickup): the executor skips the pickup when `assert item <target.wcid> >=1` already passes (a preceding `wait` gives the
   * real path, a create or give source, time to deliver the item).
   * `candidates` (strict walkUse and give only; two or more, ABSENT for the usual one-writer shape): the stamp is written by several placed copies of one writer
   * (the same trigger, the same item), so the plan's `navto npc W1,W2,..` lets the SERVER walk to the copy closest by route and reply `wcid=<picked>`. `target` is
   * only the first candidate; the executor swaps it for the candidate the reply named, and fails the step when the reply names none or an unlisted one.
   */
  | { kind: 'agent'; op: Exclude<AgentOp, 'travel'>; target: Target; item?: Target; fallback?: Action; expectStamp?: string; ifMissing?: true; candidates?: Target[]; result?: Target; need?: number; talk?: Talk }
  /** Follow the route the preceding shard `navto` verb set up, for at most `timeoutMs`. `fallback` is the original shard `goto`, run when travel fails; ABSENT in a strict plan (a failed travel fails the run). `arriveIn` (strict `enter` leaves only): landblock ids of the guide's set the trip is FOR, so the trip is done the moment the body stands in one of them (the portal landing, or the walk entering), not at the server's one spot inside it. */
  | { kind: 'agent'; op: 'travel'; timeoutMs: number; fallback?: Action; arriveIn?: number[] }
  /**
   * Strict only. Fight `creature` (a wcid) until `count` of them are dead, through Auto Fight. Defined once, here.
   * The executor must have walked to the creature first (the plan puts `navto npc <creature>` + `travel` before it).
   */
  | { kind: 'fight'; creature: number; count: number }
  /**
   * Strict only. Fight `creature` and loot `item` (a wcid) from its corpses until the item is held or `cap` kills have been tried. Defined once, here.
   * `cap` is `lootCap(chance)`: 3 for a sure drop, else `max(12, ceil(3 / chance))`, 12 when the playbook has no chance.
   * `candidates` (two or more, ABSENT for the usual one-source shape): the item has several corpse-drop creatures and the plan's `navto npc W1,W2,..` lets the
   * SERVER pick the one whose copy is closest by route (it replies `wcid=<picked>`). Here `creature` is only the first candidate and `cap` the largest cap (the
   * guide's time budget); the executor narrows both to the candidate the navto reply named, and fails the step when the reply names none.
   * `chance` (ABSENT unless the drop is probabilistic, see `rolledChance`): the creature's drop chance, 0 < chance < 1. With it the executor may grant the item through the shard
   * after a looted corpse that did not hold it (owner ruling 2026-12-22: the kill and the loot are what the step checks, not the dice). Without it (a guaranteed drop, or no known
   * chance) nothing is ever granted. With `candidates` the chance is each candidate's own, and this field is absent.
   */
  | { kind: 'fightLoot'; creature: number; item: number; cap: number; candidates?: LootCandidate[]; chance?: number }
  /**
   * Strict only. Take `item` out of the container `container` (a chest: the playbook's generator that creates the item INSIDE itself), standing at it already (the plan puts
   * `navto npc <container>` + `travel` before it, so the baked spawn walk brings the body there). The executor finds the container beside the body, opens it (a locked one
   * first with a key in the pack, then a lockpick; neither: the step fails, saying what was missing) and takes the item, then reads the shard for it.
   * `lock` is the playbook's `containers` entry (what the data says of the lock; a hint for the report only, the server's answer decides). `expectStamp` as a stamp-leaf pickup's.
   */
  | { kind: 'takeFrom'; container: Target; item: Target; lock?: ContainerLock; expectStamp?: string }
  /**
   * Strict only. Buy ONE of `item` from the vendor `target`, standing at it already (the plan puts `navto npc <vendor>` + `travel` before it). The executor opens the
   * shop, reads price and currency from its window, buys once and reads the shard for the item. `candidates` (two or more sellers): as an agent action's, the server's
   * `navto` pick is the seller and `target` only the first of them.
   */
  | { kind: 'buy'; target: Target; item: Target; candidates?: Target[] }
  | { kind: 'wait'; ms: number };

/** One creature that drops a looted item, with the kill cap `lootCap` gives for ITS chance, and (probabilistic drops only) that chance. */
export interface LootCandidate {
  creature: number;
  cap: number;
  chance?: number;
}

export type Assertion =
  | { kind: 'none' }
  | { kind: 'step'; guideId: string; stepId: string; state: 'done' | 'notdone' }
  /** The step becomes done only when a later step does: assert it once step `until` has completed (null: once the guide has). */
  | { kind: 'deferred'; guideId: string; stepId: string; until: string | null }
  | { kind: 'guide'; guideId: string; state: 'complete' };

export interface PlannedStep {
  id: string;
  idx: number;
  mode: StepMode;
  optional: boolean;
  actions: Action[];
  pre: Assertion;
  post: Assertion;
  note?: string;
  /** A wrapped step's expanded inner steps (informational: their actions are already in this step's `actions`). */
  sub?: PlannedStep[];
  /** Set (true) only when the step's actions include a `travel` op: the step is travel-capable. */
  travel?: true;
  /** Set (true) only when the step's actions include a `pickUp` op: the step is pickup-capable. */
  pickup?: true;
}

export interface Plan {
  guideId: string;
  tier: GuideTier;
  setup: Action[];
  steps: PlannedStep[];
  mode: GuideMode;
  /** `assert guide <id> complete`, to run after the last step. */
  final: Assertion;
  notes: string[];
  /** Strict only: the items setup hands over because nothing in the playbook sources them (one entry per need), and the step that needs each. */
  setupItems?: SetupItem[];
  /** Strict only: why the guide is left out of automatic runs (`parkedReason`): a step's plan walks only to targets the playbook lists in `randomSpawns`. */
  parked?: string;
}

/** The reason a parked guide is skipped with; `name` is the target's (a creature or an object). */
export const parkedReason = (name: string): string => `parked: needs something that spawns only at random spots (${name})`;

/** `plan.setupItems` once per item (the first step that needs it): the count a report shows. Setup still gives one copy per need. */
export function distinctSetupItems(plan: Pick<Plan, 'setupItems'>): SetupItem[] {
  const seen = new Set<number>();
  return (plan.setupItems ?? []).filter((x) => !seen.has(x.wcid) && seen.add(x.wcid));
}

/** An item a strict plan gives in SETUP because the playbook has no source for it. */
export interface SetupItem {
  wcid: number;
  name: string | null;
  /** The step that needs it (a wrapped sub-step: the wrapper step). */
  step: string;
}

export interface PlanOptions {
  /** Plan optional steps as ordinary steps (the CLI's `--optional`); otherwise they are mode `skip`. */
  includeOptional?: boolean;
  /** Replace every in-step `goto npc|step|set|loc` with shard `navto` + agent `travel` (the goto rides along as the fallback). Setup gotos stay. Default false. */
  travel?: boolean;
  /** Plan stamp leaves with no usable writer, and hasItem leaves, as a ground pickup when the playbook knows a placed or generated source. Default false. */
  pickups?: boolean;
  /**
   * Strict plan (see the header): setup, then no shortcut. Implies `travel`, `pickups` and `includeOptional`. Default false.
   */
  strict?: boolean;
  /**
   * Set by `planGuide` itself, never by a caller: the second strict pass, where an item every other route leaves a gap may be made by using one pack item on
   * another (`combine`). The first pass runs without it, so a guide that plans today plans the same.
   */
  combine?: boolean;
  /** Strict, second pass: an item with no other route may be had by using the NPC that hands it over (`talkRoute`). The first pass runs without it. */
  talk?: boolean;
  /** Strict: the weapon the setup gives, chosen by the runner from the character's TRAINED skills. Absent: no kit give is planned (the executor splices the kit in once it has read the character's skills). */
  weaponWcid?: number;
  /**
   * Setup gains `reload lb <hex>[,<hex>..]` actions (`reloadLandblocks`, at most MAX_RELOAD_LB ids each): the server reloads the landblocks of what the plan kills, picks up or works and of its enter sets, so every attempt starts in a fresh
   * world (no corpse, no dead unique, no moved door from an earlier attempt). Strict plans only (the baked spawns that name the landblocks are passed to strict runs only). Default false here (a plan without it is the old plan); the CLI turns it on unless `--no-reload-lb`.
   */
  reloadLb?: boolean;
}

// -------------------------------------------------------------------------------------------------------------------------------- constants

/** Emote triggers the agent can cause by itself. */
const DIRECT_TRIGGERS: ReadonlySet<string> = new Set(['Use', 'Give', 'Refuse', 'Portal']);

/**
 * WeenieType numbers (ACE `Source/ACE.Entity/Enum/WeenieType.cs`, counted from `Undef = 0`; verified against origin/master) of things a player
 * CARRIES in the pack. A writer is a pack item (give it, then useItem) only when the playbook knows its type and it is in this set; every other
 * type, and an unknown wcid, is placed in the world (the agent walks to and uses it). Deliberately NOT in the set: Book 8 (signs and plaques are
 * placed books), Container 21 (chests and bags are indistinguishable), Corpse 14, Portal 7, Creature 10, Door 19, Chest 20, LifeStone 25,
 * Switch 26, House 53, SlumLord 55, Hook 56, Storage 57, BootSpot 58, HousePortal 59, Game 60, AllegianceBindstone 65 and the rest.
 */
export const CARRIED_ITEM_TYPES: ReadonlySet<number> = new Set([
  1, //  Generic
  2, //  Clothing
  3, //  MissileLauncher
  4, //  Missile
  5, //  Ammunition
  6, //  MeleeWeapon
  9, //  Coin
  18, // Food
  22, // Key
  23, // Lockpick
  28, // Healer
  29, // LightSource
  32, // SpellComponent
  34, // Scroll
  35, // Caster
  37, // ManaStone
  38, // Gem
  44, // CraftTool
  51, // Stackable
  54, // Deed
  62, // SkillAlterationDevice
  63, // AttributeTransferDevice
  67, // AugmentationDevice
  70, // PetDevice
]);

/** How long a `hasItem` shortcut waits for the real path to deliver the item before the shard gives it. */
export const HAS_ITEM_WAIT_MS = 5000;

/** Inside a wrapped step, the wait before a detector-type sub-step (kill, enter, talk, hand-in): its row is only written once the earlier sub-steps are seen done. */
export const SUBSTEP_WAIT_MS = 1500;

/** Strict: the kill cap of a `fightLoot` when the playbook gives no drop chance. */
export const LOOT_CAP_DEFAULT = 12;

/** The most wcids one `navto npc W1,W2,..` takes (the server refuses a longer list). */
export const MAX_NAVTO_WCIDS = 8;

/** Strict: the `create` destinations (ACE `DestinationType`) that put the item in the killer's reach from a corpse: 8, 9 and 10 (design, step 4 acquire rule 2). */
export const CORPSE_DESTINATIONS: ReadonlySet<number> = new Set([8, 9, 10]);

/** The weenie type of a Creature in the playbook's `weenies` table (ACE `WeenieType.Creature`). */
export const CREATURE_WEENIE_TYPE = 10;

/**
 * ACE's rule for which create-list rows `Creature.Die` puts on the corpse: `(DestinationType & Contain) != 0 || (Treasure != 0 && Wield == 0)`, with
 * Contain = 1, Wield = 2, Treasure = 8. Dest 10 (Wield | Treasure) is not on this create-list filter, but it has the Treasure bit, so the wielded-treasure path
 * drops it too, with `creatures_drop_createlist_wield` on or off (that config only adds Wield-only rows, dest 2). 10 stays in CORPSE_DESTINATIONS for strict
 * acquire and is not decided here. A row without the Treasure bit (Contain only: 1, 3, 5, 7) drops on every kill: the server rolls `chance` only for Treasure rows.
 */
export function aceCorpseCreateRow(destination: number): boolean {
  return (destination & 1) !== 0 || ((destination & 8) !== 0 && (destination & 2) === 0);
}

/**
 * Strict: is this `create` source a corpse drop the killer can loot? Destinations 8, 9 and 10 always are (the historic rule). Any other destination the ACE
 * rule puts on a corpse (a Contain bit: 1, 3, 5, 7, ...) counts only when the source weenie is a Creature: the same Contain bit on a container (a pack,
 * type 21) means "created inside the pack", which no kill delivers, so that stays a gap.
 */
export function isCorpseDrop(pb: Playbook, s: ItemSource): boolean {
  if (s.kind !== 'create' || typeof s.source !== 'number' || typeof s.destination !== 'number') return false;
  if (CORPSE_DESTINATIONS.has(s.destination)) return true;
  return aceCorpseCreateRow(s.destination) && pb.weenies?.[String(s.source)]?.type === CREATURE_WEENIE_TYPE;
}

/**
 * The generator weenie types whose spawn is a plain ground item a player can pick up: 1 (ACE `WeenieType.Generic`, the item and mix generators). Every other
 * type in the playbook is not: 20 (Chest) is behind a lock or a roll, 21 (Container: corpses, packs, shelves, the Pool of Lethe) holds the item inside,
 * and 10 (Creature: the Reward Giver and Exit Controller devices) hands it out by script. An untyped generator is not sure either.
 */
export const GROUND_GENERATOR_TYPES: ReadonlySet<number> = new Set([1]);

/** A generated item is a sure ground pickup only when its generator's type is in GROUND_GENERATOR_TYPES. */
function sureGenerator(pb: Playbook, generator: unknown): boolean {
  const t = pb.weenies?.[String(generator)]?.type;
  return t !== undefined && GROUND_GENERATOR_TYPES.has(t);
}

/** True when the playbook lists a SURE ground source for item `wcid`: a placed item, or a generated one from a Generic-typed generator. */
export function hasSureGround(pb: Playbook, wcid: number): boolean {
  return (pb.items?.[String(wcid)] ?? []).some((s) => s.kind === 'placed' || (s.kind === 'generated' && !isContainerSource(s) && sureGenerator(pb, s.source)));
}

/** A `create` row without the Treasure bit drops on every kill, so its `chance` (a shade there, not a probability) must not stretch the kill cap. */
const isRolledDrop = (d: ItemSource): boolean => ((d.destination as number) & 8) !== 0;
const dropCap = (d: ItemSource): number => lootCap(isRolledDrop(d) ? d.chance : 1);

/**
 * Strict: the chance of a PROBABILISTIC corpse drop, else undefined. Probabilistic is the same split `dropCap` makes: a rolled row (the Treasure bit, 8) whose `chance` is a
 * real probability, 0 < chance < 1. A Contain-only row drops on every kill; chance 1 is a sure drop; no chance, or one outside (0, 1] (a percentage, a typo) is unknown, and
 * an unknown chance is never granted for. The executor grants a missing item only for a drop that has a chance here.
 */
export function rolledChance(d: ItemSource): number | undefined {
  const c = d.chance;
  return isRolledDrop(d) && typeof c === 'number' && c > 0 && c < 1 ? c : undefined;
}
const lootChance = (d: ItemSource): { chance: number } | Record<string, never> => { const c = rolledChance(d); return c === undefined ? {} : { chance: c }; };

/**
 * Strict: the kill cap of a `fightLoot`. `chance === 1` (a sure drop): 3. Otherwise `max(12, ceil(3 / chance))`; LOOT_CAP_DEFAULT (12) when `chance` is
 * absent, above 1 (a percentage) or not a positive number. The floor of 12 keeps a spurious `notdropped` rare for a common item (30%: 0.7^12 is about 1.4%). A tiny epsilon keeps
 * float noise from adding a kill: `3 / 0.1` style quotients such as `3 / 0.3` are 10.000000000000002 in IEEE doubles.
 */
export function lootCap(chance: unknown): number {
  if (typeof chance !== 'number' || !(chance > 0) || chance > 1) return LOOT_CAP_DEFAULT;
  if (chance === 1) return 3;
  return Math.max(LOOT_CAP_DEFAULT, Math.ceil(3 / chance - 1e-9));
}

/**
 * The CEILING on one `navto` trip, not its expected length: how long the agent may follow a route, while it keeps making progress, before the executor
 * gives up and runs the fallback goto. A trip that stops making progress (no step done and no measurable move for the controller's 90 s window) fails sooner,
 * so a hung step still fails fast. Chosen at 600 s because the longest measured trip (5 steps, 731 m + 2 portals + 367 m, 2026-12-17) needs about 190 s and was
 * cut at the old fixed 120 s while moving the whole time. The layers below carry the same number: ac_travel's DEFAULT_TRAVEL_S and MAX_TRAVEL_S
 * (tools/ac-agent/tools.ts) and the page's DEFAULT_AGENT_TRAVEL_MS (agentTravel.ts); verify-playtest-travel-glue.ts pins that they agree.
 */
export const TRAVEL_TIMEOUT_MS = 600000;

/**
 * The `/test` verb strings the travel and pickup modes use. ONE place, so a change in the ACE grammar is a one-line edit here. `rest` is the argument
 * text of the original goto (`npc 123`, `step G s`, `set G key`, `loc ...`), reused verbatim.
 */
export const VERBS = {
  navto: (rest: string): string => `navto ${rest}`,
  navtoItem: (wcid: number): string => `navto item ${wcid}`,
  gotoItem: (wcid: number): string => `goto item ${wcid}`,
};

/** `goto` forms that have a `navto` twin. */
const TRAVEL_GOTO_RE = /^goto ((?:npc|step|set|loc) .*)$/;

const MODE_RANK: Record<StepMode, number> = { real: 4, kill: 3, shortcut: 2, gap: 1, skip: 0 };

/**
 * anyOf rank. A leaf that needs setup items (a shard-given item stands in for a real route) ranks below EVERY non-gap leaf without them, whatever the
 * modes, but above a gap and a skip: 1.5, between `gap` (1) and `shortcut` (2).
 */
const leafRank = (l: { mode: StepMode; setupItems: SetupItem[] }): number => (l.setupItems.length > 0 && MODE_RANK[l.mode] > MODE_RANK.gap ? 1.5 : MODE_RANK[l.mode]);

// ------------------------------------------------------------------------------------------------------------------------------- utilities

const shard = (verb: string, ifMissing?: boolean): Action => (ifMissing ? { kind: 'shard', verb, ifMissing: true } : { kind: 'shard', verb });
const first = (v: WcidOrList): number => (Array.isArray(v) ? v[0] : v);
const withCount = (verb: string, n: number | undefined): string => (n !== undefined && n > 1 ? `${verb} ${n}` : verb);

function target(pb: Playbook, wcid: number): Target {
  const name = pb.weenies[String(wcid)]?.name;
  return typeof name === 'string' && name !== '' ? { wcid, name } : { wcid };
}

/** A landblocks set's entries as landblock ids, read as the server reads them (`0x01E2` hex, a bare number decimal; see parseLandblockId); an entry that is neither is dropped. */
const setLandblocks = (set: readonly string[]): number[] => set.map(parseLandblockId).filter((n) => Number.isFinite(n));

/** A strict travel: follow the `navto` route, no fallback. */
const travelOnly = (): Extract<Action, { kind: 'agent'; op: 'travel' }> => ({ kind: 'agent', op: 'travel', timeoutMs: TRAVEL_TIMEOUT_MS });
const navtoTravel = (rest: string): Action[] => [shard(VERBS.navto(rest)), travelOnly()];

/** In-step gotos become `navto` + agent `travel` (the goto as fallback). Idempotent: a `navto` or an agent action never matches. */
function travelize(actions: Action[], strict = false): Action[] {
  const out: Action[] = [];
  for (const a of actions) {
    const m = a.kind === 'shard' ? TRAVEL_GOTO_RE.exec(a.verb) : null;
    if (a.kind === 'shard' && m) {
      out.push(shard(VERBS.navto(m[1])), strict ? travelOnly() : { kind: 'agent', op: 'travel', timeoutMs: TRAVEL_TIMEOUT_MS, fallback: a });
    } else out.push(a);
  }
  return out;
}

const hasAgentOp = (actions: Action[], op: AgentOp): boolean => actions.some((a) => a.kind === 'agent' && a.op === op);

/**
 * README "Locations": a step has a place when it has a pin, an npc, or exactly one coordinate pair in its text. A step without one takes
 * its first part that has one (`/test goto step` goes there), so such a step has a place too.
 */
const COORD_RE = /(\d+(?:\.\d+)?)\s*\u00b0?\s*([NS])\s*,?\s*(\d+(?:\.\d+)?)\s*\u00b0?\s*([EW])/g;
const hasOwnPlace = (s: Pick<GuideStep, 'pin' | 'npc' | 'text'>): boolean => s.pin !== undefined || s.npc !== undefined || (s.text.match(COORD_RE) ?? []).length === 1;
export function stepHasPlace(step: GuideStep): boolean {
  return hasOwnPlace(step) || (step.parts ?? []).some(hasOwnPlace);
}

function pinWcid(pin: Pin | undefined): number | null {
  return pin !== undefined && 'wcid' in pin ? pin.wcid : null;
}

function writerBase(w: Writer): string {
  return w.trigger.split(':')[0];
}

function isPlacedType(pb: Playbook, wcid: number): boolean {
  const info = pb.weenies[String(wcid)];
  return info === undefined || !CARRIED_ITEM_TYPES.has(info.type);
}

/**
 * A writer the agent can trigger: a direct trigger, and for Give/Refuse an item to hand over. Every other trigger the exporter emits (Death is
 * handled separately; PickUp and Wield have no agent operation yet; 38, Activation, Drop, HeartBeat, Scream, Vendor, WoundedTaunt, orphan, and any
 * value not seen yet) is simply not usable, so the stamp falls back to `stamp set`.
 */
function usable(w: Writer): boolean {
  const base = writerBase(w);
  if (!DIRECT_TRIGGERS.has(base)) return false;
  return base === 'Give' || base === 'Refuse' ? w.itemWcid !== null : true;
}

// ---------------------------------------------------------------------------------------------------------------------------- stamp writers

export type WriterRoute =
  /** The writer is placed in the world: goto it and walk/use it (Give/Refuse: hand it `writer.itemWcid` first). */
  | { via: 'placed'; writer: Writer }
  /** The writer is a carried item: give it to the pack, then use it. */
  | { via: 'item'; writer: Writer }
  /** The writer fires on death: kill it. */
  | { via: 'death'; writer: Writer };

/** Use and Portal need nothing from the pack; Give and Refuse hand over an item (an extra shard give, and a Refuse keeps the item in the pack). */
const needsItem = (w: Writer): boolean => writerBase(w) === 'Give' || writerBase(w) === 'Refuse';
const bareFirst = (list: Writer[]): Writer[] => [...list.filter((w) => !needsItem(w)), ...list.filter(needsItem)];

/**
 * Every writer route for stamp `name`, best first. Tiers, in order: writers on the step's own npc; any usable writer placed in the world; carried-item
 * Use writers; Death writers. Inside the first two tiers a bare Use/Portal comes before a Give/Refuse (cheaper, and no item left in the pack), stable by
 * the exporter's order otherwise. A route repeated by an earlier tier is dropped.
 */
export function stampRoutes(pb: Playbook, name: string, stepNpc: number | undefined): WriterRoute[] {
  const list = pb.writers[name.toLowerCase()] ?? [];
  const out: WriterRoute[] = [];
  const seen = new Set<Writer>();
  const add = (via: WriterRoute['via'], ws: Writer[]): void => {
    for (const writer of ws) if (!seen.has(writer)) { seen.add(writer); out.push({ via, writer }); }
  };
  if (stepNpc !== undefined) add('placed', bareFirst(list.filter((w) => w.wcid === stepNpc && usable(w))));
  add('placed', bareFirst(list.filter((w) => usable(w) && isPlacedType(pb, w.wcid))));
  add('item', list.filter((w) => writerBase(w) === 'Use' && !isPlacedType(pb, w.wcid)));
  add('death', list.filter((w) => writerBase(w) === 'Death'));
  return out;
}

/** The best route, or null when none applies (the caller then shortcuts with `stamp set`). */
export function chooseStampWriter(pb: Playbook, name: string, stepNpc: number | undefined): WriterRoute | null {
  return stampRoutes(pb, name, stepNpc)[0] ?? null;
}

// ------------------------------------------------------------------------------------------------------------------------------ side effects

/**
 * What an action leaves behind that a LATER step's condition could already be satisfied by (README "Step latches": a required step whose condition
 * holds latches at once and makes every earlier required step read done). `consumed`: the item is handed away again (a hand-in or a Give writer),
 * so it is not left in the pack for later steps; it still counts at the moment it arrives.
 */
export type Effect =
  | { kind: 'stamp'; name: string; n: number }
  /**
   * `ifMissing`: the give is skipped when the pack already holds `n`, so the pack ends with max(existing, n), not the sum.
   * `spend` (strict): `n` of an item ALREADY in the pack is handed away: the count drops (never below 0), nothing is added.
   */
  /**
   * `assumed` (strict): the item is ASSUMED to arrive, not seen to: an NPC's give-reward credited after a hand-in (see `giveRewards`). Plans may rely on it (and
   * assert it first), but a step ends early only when the done condition holds without it, or can be met by any one of several items.
   */
  | { kind: 'item'; wcid: number; n: number; consumed: boolean; ifMissing?: boolean; spend?: true; assumed?: true; unlock?: true };

interface State {
  stamps: Map<string, number>;
  items: Map<number, number>;
}

const emptyState = (): State => ({ stamps: new Map(), items: new Map() });
const cloneState = (st: State): State => ({ stamps: new Map(st.stamps), items: new Map(st.items) });

function applyEffects(st: State, effects: Effect[], keepConsumed: boolean): void {
  for (const e of effects) {
    if (e.kind === 'stamp') st.stamps.set(e.name.toLowerCase(), Math.max(st.stamps.get(e.name.toLowerCase()) ?? 0, e.n));
    else if (e.spend) st.items.set(e.wcid, Math.max(0, (st.items.get(e.wcid) ?? 0) - e.n));
    else if (keepConsumed || !e.consumed) {
      const have = st.items.get(e.wcid) ?? 0;
      st.items.set(e.wcid, e.ifMissing ? Math.max(have, e.n) : have + e.n);
    }
  }
}

/** Does `c` hold in `st`? Only the leaves effects can satisfy; kill, enter, talk, hand-in and manual never hold from effects. */
function holds(c: Condition, st: State): boolean {
  if ('stamp' in c) return (st.stamps.get(c.stamp.toLowerCase()) ?? 0) >= (c.min ?? 1);
  if ('stampCount' in c) return (st.stamps.get(c.stampCount.toLowerCase()) ?? 0) >= c.need;
  if ('hasItem' in c) return (st.items.get(c.hasItem) ?? 0) >= (c.count ?? 1);
  if ('allOf' in c) return c.allOf.every((x) => holds(x, st));
  if ('anyOf' in c) return c.anyOf.some((x) => holds(x, st));
  return false;
}

/** Indexes (> `after`) of the REQUIRED steps whose condition holds in `after` but did not in `before`. */
function newHits(guide: Guide, from: number, before: State, afterState: State): number[] {
  const out: number[] = [];
  for (let j = from; j < guide.steps.length; j++) {
    const gs = guide.steps[j];
    if (gs.optional === true || isManualOnly(gs.done)) continue;
    if (holds(gs.done, afterState) && !holds(gs.done, before)) out.push(j);
  }
  return out;
}

// -------------------------------------------------------------------------------------------------------------------------------- leaf plans

interface Ctx {
  pb: Playbook;
  /** The guide the assertions and `goto step` refer to (the wrapper's guide inside a wrapped step). */
  guide: Guide;
  /** The guide whose landblockSets resolve an `enter` key. */
  setsGuide: Guide;
  step: GuideStep;
  /** Inside a wrapped step: the wrapper step of the outer guide (`guide` is its guide). Its pin and `done` belong to the sub-step's target too. */
  wrapper?: GuideStep;
  /** The step id `goto step` names (the wrapper step inside a wrapped step). */
  gotoStepId: string;
  /** True when `goto step` has somewhere to go (own pin/npc/coordinate, or the wrapper's pin for a sub-step). */
  hasPlace: boolean;
  /** True when carrying out `effects` would make a later required step already hold (see Effect); a writer route that does is passed over. */
  latches?: (effects: Effect[]) => boolean;
  /** How many of item `wcid` the pack holds at this point of the plan (the setup and the earlier steps' effects). Strict acquisition reads it. */
  held: (wcid: number) => number;
  /** Strict: record a leaf's effects so a LATER leaf of the same step sees what an earlier one acquired (an allOf, a wrapper's sub-steps). */
  note: (effects: Effect[]) => void;
  /**
   * Strict: true when the step's OWN done condition is a pack check (`hasItem` leaves) that the step's earlier leaves have just made hold, though it did not hold
   * when the step began. An allOf inside the step stops planning its remaining leaves then: the assertion that decides the step is already met.
   */
  satisfied?: () => boolean;
  /** Strict: `held` without the assumed effects (what the plan has SEEN arrive). `acquire` asserts an item it relies on that is not in it. */
  heldCertain?: (wcid: number) => number;
  opts: PlanOptions;
  /** Set while the parts of a recipe are being acquired: the items being made above this one, the parts already claimed, and how many recipes deep. */
  tree?: { making: ReadonlySet<number>; claimed: Set<number> };
}

interface Leaf {
  /** The step is already done by an earlier step's own actions, so it cannot read notdone before it (`planStamp`, an `each` hand-in). */
  doneEarlier?: true;
  mode: StepMode;
  actions: Action[];
  notes: string[];
  /** False for an `enter` leaf: it teleports instead of exercising the quest's own mechanism (anyOf tie-break). */
  organic: boolean;
  /** What the actions leave behind (see Effect). */
  effects: Effect[];
  /** Strict: items the setup must give for this leaf. */
  setupItems: SetupItem[];
  /** Strict: the target that spawns only at random spots, when this leaf's plan walks to no target with a fixed place (`huntOnly`). */
  hunts?: number;
}

const leaf = (mode: StepMode, actions: Action[], notes: string[] = [], organic = true, effects: Effect[] = [], setupItems: SetupItem[] = []): Leaf => ({ mode, actions, notes, organic, effects, setupItems });
const stampEffect = (name: string, n = 1): Effect => ({ kind: 'stamp', name, n });

function stampSet(name: string, n?: number): Action {
  return shard(withCount(`stamp set ${name}`, n));
}

/** Both weenies are known by name and the names are the same: the only evidence the playbook has that two wcids are one NPC replicated. */
function sameName(pb: Playbook, a: number, b: number): boolean {
  const na = pb.weenies[String(a)]?.name;
  return na != null && na === pb.weenies[String(b)]?.name;
}

/**
 * The placed writers of stamp `name` that are copies of `w`: the same trigger, the same item to hand over, a placed type, and the same display name (two
 * different NPCs that share a stamp, a trigger and an item can differ in emotes and prerequisites the playbook does not carry), `w` first, each wcid once, in
 * the exporter's order. A zone with one copy per town (four Sentries, all taking the same Orb) lists them as separate writers.
 */
function placedSiblings(ctx: Ctx, name: string, w: Writer): Writer[] {
  const out: Writer[] = [w];
  for (const x of ctx.pb.writers[name.toLowerCase()] ?? []) {
    if (x.trigger !== w.trigger || x.itemWcid !== w.itemWcid || !isPlacedType(ctx.pb, x.wcid) || !sameName(ctx.pb, x.wcid, w.wcid)) continue;
    if (!out.some((o) => o.wcid === x.wcid)) out.push(x);
  }
  return out;
}

/** `placedSiblings`, cut to the MAX_NAVTO_WCIDS the server takes in one `navto npc` (`w` stays in). */
const placedCopies = (ctx: Ctx, name: string, w: Writer): Writer[] => placedSiblings(ctx, name, w).slice(0, MAX_NAVTO_WCIDS);

function routeLeaf(ctx: Ctx, name: string, route: WriterRoute): Leaf {
  const w = route.writer;
  const strict = ctx.opts.strict === true;
  // The stamp the writer writes is NOT an effect: the playbook carries no write op, so a SetQuestCompletions counter writer (which initialises a
  // kill counter) cannot be told from a StampQuest, and the count it leaves is unknown. Items are known exactly, so they are.
  switch (route.via) {
    case 'death':
      if (strict) return leaf('kill', [...navtoTravel(`npc ${w.wcid}`), { kind: 'fight', creature: w.wcid, count: 1 }]);
      return leaf('kill', [shard(`kill ${w.wcid}`)]);
    case 'item': {
      if (strict) {
        const got = acquire(ctx, w.wcid);
        if (got.gap !== null) return leaf('gap', [], [got.gap]);
        return leaf('real', [...got.actions, { kind: 'agent', op: 'useItem', target: target(ctx.pb, w.wcid) }], notesOf(got), true, [...(got.effects ?? []), ...(got.held ? [] : [{ kind: 'item' as const, wcid: w.wcid, n: 1, consumed: false }])], setupOf(got));
      }
      return leaf('real', [shard(`give ${w.wcid}`), { kind: 'agent', op: 'useItem', target: target(ctx.pb, w.wcid) }], [], true, [{ kind: 'item', wcid: w.wcid, n: 1, consumed: false }]);
    }
    case 'placed': {
      const base = writerBase(w);
      const actions: Action[] = [];
      // Strict, and the step names no npc of its own: the stamp's writer is the server's pick among its placed copies (see `placedCopies`).
      const copies = strict && ctx.step.npc === undefined ? placedCopies(ctx, name, w) : [w];
      const several = copies.length >= 2;
      const targets = copies.map((c) => target(ctx.pb, c.wcid));
      const toWriter = (): Action[] => (several ? navtoTravel(`npc ${copies.map((c) => c.wcid).join(',')}`) : [shard(`goto npc ${w.wcid}`)]);
      const withCandidates = (a: Extract<Action, { kind: 'agent'; target: Target }>): Action => (several ? { ...a, candidates: targets } : a);
      const effects: Effect[] = [];
      let setupItems: SetupItem[] = [];
      const notes: string[] = [];
      if (needsItem(w) && w.itemWcid !== null) {
        if (strict) {
          const got = acquire(ctx, w.itemWcid);
          if (got.gap !== null) return leaf('gap', [], [got.gap]);
          actions.push(...got.actions, ...toWriter(), withCandidates({ kind: 'agent', op: 'give', target: target(ctx.pb, w.wcid), item: target(ctx.pb, w.itemWcid) }));
          setupItems = setupOf(got);
          effects.push(...(got.effects ?? []));
          notes.push(...notesOf(got));
          if (got.held) { if (base === 'Give') effects.push({ kind: 'item', wcid: w.itemWcid, n: 1, consumed: true, spend: true }); }
          else effects.push({ kind: 'item', wcid: w.itemWcid, n: 1, consumed: base === 'Give' });
          // The NPC (any of the placed copies the navto may reach) hands back what its Give emote rewards: a later step can need that item.
          if (base === 'Give') effects.push(...giveRewards(ctx, copies.map((c) => c.wcid), w.itemWcid));
        } else {
          actions.push(shard(`give ${w.itemWcid}`), shard(`goto npc ${w.wcid}`), { kind: 'agent', op: 'give', target: target(ctx.pb, w.wcid), item: target(ctx.pb, w.itemWcid) });
          effects.push({ kind: 'item', wcid: w.itemWcid, n: 1, consumed: base === 'Give' });
        }
      } else {
        actions.push(...toWriter(), withCandidates({ kind: 'agent', op: 'walkUse', target: target(ctx.pb, w.wcid) }));
      }
      if (several && copies.length < placedSiblings(ctx, name, w).length) notes.push(`stamp ${name}: ${placedSiblings(ctx, name, w).length} placed copies of writer ${w.wcid}, the navto names only the first ${MAX_NAVTO_WCIDS}`);
      return leaf('real', actions, notes, true, effects, setupItems);
    }
  }
}

const setupOf = (got: Acquired): SetupItem[] => (got.setup === undefined ? [] : [got.setup]);
const notesOf = (got: Acquired): string[] => got.notes ?? [];

/** An item whose ONLY walkable route is a `give:<npc>`, with the hand-ins the playbook says earn it (`for`) and whether some give source of it names none. */
interface GiveOnly {
  wcid: number;
  /** The items whose hand-in to this NPC earns it (the playbook's `{ kind: 'give', source, for }`). */
  handed: ReadonlySet<number>;
  /** A give source of this NPC carries no `for`: which hand-in earns it, if any, is not known. */
  unmapped: boolean;
}

/**
 * The items whose ONLY walkable route is a `give:<npc>` from `npc` (one that also drops, spawns or sits in a chest is acquired that way), each with the hand-ins
 * the playbook maps to it. Cached per playbook: the answer does not depend on the step or on what the pack holds.
 */
// Keyed on the playbook object: `pb.items` must not change after the first strict plan of that playbook (the cache would keep the old answer).
const giveOnlyCache = new WeakMap<Playbook, Map<number, GiveOnly[]>>();
function giveOnlyItems(ctx: Ctx, npc: number): GiveOnly[] {
  let byNpc = giveOnlyCache.get(ctx.pb);
  if (byNpc === undefined) {
    byNpc = new Map();
    const none = { ...ctx, held: () => 0, heldCertain: undefined };
    for (const [wcid, sources] of Object.entries(ctx.pb.items ?? {})) {
      if (!sources.some((x) => x.kind === 'give') || acquire(none, Number(wcid), 1, true).giveOnly !== true) continue;
      const per = new Map<number, { handed: Set<number>; unmapped: boolean }>();
      for (const x of sources) {
        if (x.kind !== 'give' || typeof x.source !== 'number') continue;
        const e = per.get(x.source) ?? { handed: new Set<number>(), unmapped: false };
        if (typeof x.for === 'number') e.handed.add(x.for); else e.unmapped = true;
        per.set(x.source, e);
      }
      for (const [g, e] of per) byNpc.set(g, [...(byNpc.get(g) ?? []), { wcid: Number(wcid), ...e }]);
    }
    giveOnlyCache.set(ctx.pb, byNpc);
  }
  return byNpc.get(npc) ?? [];
}

/**
 * Strict: what an NPC hands back for the item `handed` given to it. Two rules, both credit the item as `assumed` (the consumer step asserts it first):
 *  - MAPPED: the playbook's give source carries `for` (`{ kind: 'give', source: <npc>, for: <handed item> }`, the NPC's Give emote for that item pays it, directly
 *    or through quest-keyed branch emotes): the item is credited after a hand-in of exactly `handed` to that NPC, and after no other;
 *  - UNMAPPED (a source with no `for`): which hand-in earns it is not known (a plain `give:<npc>` can be a Use or HeartBeat emote), so it is credited only when it
 *    cannot be any other item AND the playbook maps nothing else of this NPC: the NPC has exactly ONE give-only item, and it has no `for` source. An NPC with
 *    several, or with a mapped item beside a plain one, credits no plain item (a later step that needs one stays the give-rule gap, with a note naming the
 *    missing mapping).
 * A hand-in earns it, a talk does not.
 */
function giveRewards(ctx: Ctx, npcs: readonly number[], handed: number): Effect[] {
  const out: Effect[] = [];
  const credit = (wcid: number): void => { if (!out.some((e) => e.kind === 'item' && e.wcid === wcid)) out.push({ kind: 'item', wcid, n: 1, consumed: false, ifMissing: true, assumed: true }); };
  for (const npc of npcs) {
    const items = giveOnlyItems(ctx, npc);
    for (const i of items) if (i.handed.has(handed)) credit(i.wcid);
    if (items.length === 1 && items[0].handed.size === 0) credit(items[0].wcid);
  }
  return out;
}

/** Do the pack checks inside `c` hold for `held`? Only `hasItem` leaves can (a stamp, kill, enter or hand-in is not a pack fact), so any other leaf is false. */
function packSatisfies(c: Condition, held: Held): boolean {
  if ('hasItem' in c) return held(c.hasItem) >= (c.count ?? 1);
  if ('allOf' in c) return c.allOf.length > 0 && c.allOf.every((x) => packSatisfies(x, held));
  if ('anyOf' in c) return c.anyOf.some((x) => packSatisfies(x, held));
  return false;
}

// ----------------------------------------------------------------------------------------------------------------------------- strict acquire

interface Acquired {
  actions: Action[];
  /** The pack already holds the item: nothing was planned. */
  held: boolean;
  /** Why the item cannot be acquired for real (the step becomes a `gap`), or null. */
  gap: string | null;
  /** The playbook has no source for the item: setup gives it (the leaf lists it in `setupItems`). */
  setup?: SetupItem;
  /** Plan notes the acquisition earned (the leaf carries them into the step's notes): today only the cut of a long dropper list. */
  notes?: string[];
  /** The gap is the give rule's: the item's only route a plan can walk is a `give:<npc>` that was never earned (see `giveRewards`). */
  giveOnly?: true;
  /** What making the item does to the pack BEFORE it arrives: parts collected and consumed. The leaf that takes the item applies these first. */
  effects?: Effect[];
}

/** The most recipes chained to make one item. */
export const MAX_RECIPE_DEPTH = 4;

/** A pack item a recipe used up, remembered in the pack state under its negated wcid (no real item has one), so a later plan can tell "gone" from "never had". */
const usedUp = (wcid: number): number => -wcid;
/** The held key that says the plan has already talked to `npc` (below every `usedUp` key). */
const talkedTo = (npc: number): number => -(1_000_000_000 + npc);

/** The held key that counts the unlocks a plan has spent from key `wcid` (below every `talkedTo` key). */
const usesSpent = (wcid: number): number => -(2_000_000_000 + wcid);

/** The held key that records an `each` hand-in of `item` to `npc` earlier in the plan (below every other marker; wcids stay under 1e8). */
const eachHanded = (npc: number, item: number): number => -(npc * 100_000_000 + item + 3_000_000_000);

/** What opening a lock with a held `key` does to the pack: a key that is used up leaves it with its last use, so the next lock plans it again. */
function unlockWith(ctx: Ctx, key: number): Effect[] {
  const uses = ctx.pb.keyUses?.[String(key)];
  if (uses === undefined) return [];
  const spent = ctx.held(usesSpent(key));
  if (spent + 1 < uses) return [{ kind: 'item', wcid: usesSpent(key), n: 1, consumed: false }];
  return [{ kind: 'item', wcid: key, n: 1, consumed: true, spend: true, unlock: true }, ...(spent > 0 ? [{ kind: 'item', wcid: usesSpent(key), n: spent, consumed: true, spend: true } as Effect] : [])];
}

/** The playbook as a key is looked up in it: `keySources` under `items`. Cached per playbook. */
const keysViewCache = new WeakMap<Playbook, Playbook>();
function keysView(pb: Playbook): Playbook {
  let view = keysViewCache.get(pb);
  if (view === undefined) {
    view = { ...pb, items: { ...pb.keySources, ...pb.items } };
    keysViewCache.set(pb, view);
    keysViewCache.set(view, view);
  }
  return view;
}

/**
 * Why a runner cannot follow the route to a key: one of its walks is to a target the data has only while a world event runs, or nowhere at all (a target with no fixed
 * place but a random spawn is left to the parked-guide rule). Asked only for the keys `keySources` lists: an item `items` lists plans as it always has.
 */
function unwalkable(pb: Playbook, actions: readonly Action[]): string | null {
  if (pb.spawns === undefined) return null;
  for (const a of actions) {
    const walk = a.kind === 'shard' ? /^(?:navto|goto) (?:npc|item) ([0-9,]+)$/.exec(a.verb) : null;
    if (walk === null) continue;
    const wcids = walk[1]!.split(',').map(Number);
    const rows = wcids.map((w) => pb.spawns![String(w)] ?? []);
    if (rows.some((r) => r.some((s) => !isEventOnlySpawn(s)))) continue;
    const named = wcids.map((w) => `${w}${target(pb, w).name ? ` "${target(pb, w).name}"` : ''}`).join(', ');
    if (rows.some((r) => r.length > 0)) return `${named} is in the world only while an event runs`;
    if (!wcids.some((w) => pb.randomSpawns?.includes(w))) return `the data places ${named} nowhere`;
  }
  return null;
}

/** True when a route only gets its key by a dice roll the test would have to grant. */
const rollsForIt = (got: Acquired): boolean => got.actions.some((a) => a.kind === 'fightLoot' && (a.chance !== undefined || (a.candidates?.every((c) => c.chance !== undefined) ?? false)));

/**
 * The containers that hold `wcid`, in order: the first that opens with a certain key. A chest that needs a dice-roll key, or that cannot be opened at all, gives way
 * to a shop that sells the item.
 */
function chestRoute(ctx: Ctx, wcid: number, containers: readonly number[], sellers: () => number[], setupKey: boolean): Acquired {
  if (ctx.pb.keySources === undefined) return strictTakeFrom(ctx, wcid, containers[0]!, undefined, setupKey);
  const takes: Acquired[] = [];
  // The preferred chest was chosen by where it stands. Any other must stand in the world outside events, and a locked one must list its key.
  const usable = (c: number): boolean => {
    const lock = ctx.pb.containers?.[String(c)];
    if (lock?.locked === true && (lock.keys ?? []).length === 0) return false;
    return (ctx.pb.spawns?.[String(c)] ?? []).some((r) => !isEventOnlySpawn(r)) || ctx.pb.randomSpawns?.includes(c) === true;
  };
  for (const c of containers.filter((x, i) => i === 0 || usable(x))) {
    const took = strictTakeFrom(ctx, wcid, c, undefined, setupKey);
    if (took.gap === null && !rollsForIt(took)) return took;
    takes.push(took);
  }
  const shops = sellers();
  if (shops.length > 0) return strictBuy(ctx, wcid, shops);
  return takes.find((t) => t.gap === null) ?? takes[0]!;
}

/** A use that answers Yes to `question` (none: it answers No) gets what this `give` row hands over. */
const talkPays = (s: ItemSource, question: string | undefined): boolean => s.confirm !== true || (question !== undefined && s.question === question);

/** The items one use of `npc` hands over: every item with a `give` row of that NPC marked `talk` (the export marks them from one walk through its Use emote) that its Yes rule gets. */
function talkGives(pb: Playbook, npc: number, question: string | undefined): number[] {
  const out = new Set<number>();
  for (const map of [pb.items, pb.partSources])
    for (const [wcid, rows] of Object.entries(map ?? {})) if (rows.some((s) => s.kind === 'give' && s.talk === true && s.source === npc && talkPays(s, question))) out.add(Number(wcid));
  return [...out];
}

/** `routeOrMake`, and when that is a gap for an item an NPC hands over for being used, the talk (second strict pass only). Talking is never preferred to a route that plans. */
function acquire(ctx: Ctx, wcid: number, n = 1, scan = false): Acquired {
  const got = routeOrMake(ctx, wcid, n, scan);
  if (scan || ctx.opts.talk !== true || got.held || got.gap === null) return got;
  return talkRoute(ctx, wcid, n, got) ?? got;
}

/**
 * Use the NPC that hands `wcid` over (a `give` row marked `talk`) and, when the row is marked `confirm`, answer Yes. The NPC must stand in the world (a spawn row
 * that is not event-only). null when the playbook marks no such NPC; `got` with the reason added when it marks one the plan cannot use.
 */
function talkRoute(ctx: Ctx, wcid: number, n: number, got: Acquired): Acquired | null {
  const sources = (ctx.opts.combine === true ? partsView(ctx.pb) : ctx.pb).items?.[String(wcid)] ?? [];
  const rows = sources.filter((s) => s.kind === 'give' && s.talk === true && typeof s.source === 'number' && (s.confirm !== true || typeof s.question === 'string'));
  if (rows.length === 0 || n > 1) return null;
  // The talk is certain for a character who has not had it: an item a recipe already used up is not talked for twice.
  if (ctx.held(usedUp(wcid)) >= 1) return null;
  // The plan talks to an NPC once: many talks stamp the character, and a second use is not known to hand the item over again.
  const fresh = rows.filter((s) => ctx.held(talkedTo(s.source as number)) < 1);
  if (fresh.length === 0) return { ...got, gap: `${got.gap}; npc ${String(rows[0]!.source)} already handed item ${wcid} over earlier in the plan: the plan talks to an NPC once, and a second use is not known to give it again` };
  const row = fresh.find((s) => (ctx.pb.spawns?.[String(s.source)] ?? []).some((r) => !isEventOnlySpawn(r)));
  if (row === undefined) {
    const eventOnly = rows.some((s) => (ctx.pb.spawns?.[String(s.source)] ?? []).length > 0);
    return { ...got, gap: `${got.gap}; npc ${String(rows[0]!.source)} hands it over for being used, but the data places that npc ${eventOnly ? 'only while an event runs' : 'nowhere'}` };
  }
  const npc = row.source as number;
  const talk: Talk = { item: wcid, ...(row.confirm === true ? { question: row.question as string } : {}), ...(Array.isArray(row.stamps) && row.stamps.length > 0 ? { stamps: row.stamps as string[] } : {}) };
  // The mark and the NPC's other items travel in the leaf's effects, so a candidate leaf that is turned down leaves neither. The others are assumed: asserted before use.
  const effects: Effect[] = [
    { kind: 'item', wcid: talkedTo(npc), n: 1, consumed: false, ifMissing: true },
    ...talkGives(ctx.pb, npc, talk.question).filter((w) => w !== wcid).map((w): Effect => ({ kind: 'item', wcid: w, n: 1, consumed: false, ifMissing: true, assumed: true })),
  ];
  return { actions: [...navtoTravel(`npc ${npc}`), { kind: 'agent', op: 'walkUse', target: target(ctx.pb, npc), talk }], held: false, gap: null, effects };
}

/** What stands between a character and an NPC that hands an item over on use (the playbook's `needs` on a `give` row), in words. */
function needsText(pb: Playbook, needs: string): string {
  const [kind, value] = needs.split('=', 2);
  if (kind === 'stamp') return `wants the stamp ${value} first`;
  if (kind === 'item') return `wants item ${value}${target(pb, Number(value)).name ? ` "${target(pb, Number(value)).name}"` : ''} handed over first`;
  const words: Record<string, string> = { test: 'tests the level, a skill or a stat first', random: 'gives it only on a random roll', event: 'gives it only during an event', fellowship: 'wants a fellowship first', claim: 'gives it only once per claim', memory: 'gives it depending on what it remembers' };
  return words[kind!] ?? `wants something first (${needs})`;
}

/** `directRoute`, and when that is a gap for an item some recipe makes, the recipe (second strict pass only). Any other route that plans is kept. */
function routeOrMake(ctx: Ctx, wcid: number, n: number, scan: boolean): Acquired {
  const got = directRoute(ctx, wcid, n, scan);
  if (scan || ctx.opts.combine !== true || got.held) return got;
  if (got.gap === null && ctx.held(usedUp(wcid)) >= 1 && ctx.pb.pickupQuests?.[String(wcid)] !== undefined) {
    return { actions: [], held: false, gap: `item ${wcid}: a recipe used it up earlier, and its pickup quest ${ctx.pb.pickupQuests[String(wcid)]} can refuse a second one` };
  }
  return got.gap === null ? got : (combine(ctx, wcid, n) ?? got);
}

/** The playbook as the parts of a recipe are looked up in it: `partSources` under `items` (an item `items` lists keeps its own rows). Cached per playbook. */
const partsViewCache = new WeakMap<Playbook, Playbook>();
function partsView(pb: Playbook): Playbook {
  if (pb.partSources === undefined) return pb;
  let view = partsViewCache.get(pb);
  if (view === undefined) {
    view = { ...pb, items: { ...pb.partSources, ...pb.items }, partSources: undefined };
    partsViewCache.set(pb, view);
  }
  return view;
}

/** True when `c` cannot hold without `wcid` in the pack. */
function requiresItem(c: Condition, wcid: number): boolean {
  if ('hasItem' in c) return c.hasItem === wcid;
  if ('allOf' in c) return c.allOf.some((x) => requiresItem(x, wcid));
  return false;
}

/**
 * Make `wcid` by using one pack item on another, both acquired by the routes `acquire` already has (a part may itself be made, `MAX_RECIPE_DEPTH` recipes deep).
 * null when no recipe source is listed for it. Every part wcid is claimed at most once in one item's whole tree, so a plan never needs two copies it has not
 * planned. A part nothing sources is a gap, never a setup give. Of several ways, one with no kill to loot wins, then the playbook's order.
 */
function combine(ctx: Ctx, wcid: number, n: number): Acquired | null {
  const pb = partsView(ctx.pb);
  const ids = [...new Set((pb.items?.[String(wcid)] ?? []).filter((s) => s.kind === 'recipe' && typeof s.recipe === 'number').map((s) => s.recipe as number))];
  if (ids.length === 0 || pb.recipes === undefined) return null;
  const named = (w: number): string => `${w}${target(pb, w).name ? ` "${target(pb, w).name}"` : ''}`;
  const why: string[] = [];
  const made: Array<{ got: Acquired; claimed: ReadonlySet<number> }> = [];
  const tried = new Set<string>();
  const making = new Set([...(ctx.tree?.making ?? []), wcid]);
  for (const id of ids) {
    const r = pb.recipes[String(id)];
    if (r === undefined) { why.push(`recipe ${id} is not listed`); continue; }
    if (r.blocked !== undefined || r.pairs === undefined) { why.push(`recipe ${id}: ${r.blocked ?? 'no parts listed'}`); continue; }
    if (n > (r.makes ?? 1)) { why.push(`recipe ${id} makes ${r.makes ?? 1}, ${n} wanted`); continue; }
    if (making.size > MAX_RECIPE_DEPTH) { why.push(`more than ${MAX_RECIPE_DEPTH} recipes deep`); continue; }
    for (const [tool, onto] of r.pairs) {
      // The same two parts with the same use of each is one choice, whichever is used on which.
      const uses: Array<[number, number]> = [[tool, r.toolUse ?? 1], [onto, r.targetUse ?? 1]];
      const key = uses.map(([w, u]) => `${w}x${u}`).sort().join('+');
      if (tried.has(key)) continue;
      tried.add(key);
      if (tool === onto) { why.push(`recipe ${id} uses ${named(tool)} on a second copy of itself, not planned`); continue; }
      const loop = [tool, onto].find((w) => making.has(w));
      if (loop !== undefined) { why.push(`recipe ${id} loops back to ${named(loop)}`); continue; }
      const name = target(pb, tool).name;
      if (name !== undefined && name === target(pb, onto).name) { why.push(`recipe ${id}: both parts are named "${name}", the runner cannot tell them apart`); continue; }
      const claimed = new Set(ctx.tree?.claimed ?? []);
      const actions: Action[] = [];
      const effects: Effect[] = [];
      const notes: string[] = [];
      // A part's own collection is planned as if the parts claimed before it were still where they were: they are distinct wcids.
      const inner: Ctx = { ...ctx, pb, tree: { making, claimed } };
      let failed: string | null = null;
      for (const [part, use] of uses) {
        if (claimed.has(part)) { failed = `recipe ${id} needs ${named(part)} twice at once`; break; }
        claimed.add(part);
        if (use > 0 && (requiresItem(ctx.step.done, part) || (ctx.wrapper !== undefined && requiresItem(ctx.wrapper.done, part)))) { failed = `recipe ${id} uses up ${named(part)}, which this step also needs in the pack`; break; }
        const need = Math.max(1, use);
        const got = acquire(inner, part, need);
        if (got.gap !== null) { failed = `part ${got.gap}`; break; }
        if (got.setup !== undefined) { failed = `part ${named(part)}: the playbook lists no source for it`; break; }
        actions.push(...got.actions);
        notes.push(...(got.notes ?? []));
        effects.push(...(got.effects ?? []));
        if (!got.held) effects.push({ kind: 'item', wcid: part, n: need, consumed: use > 0 });
        else if (use > 0) effects.push({ kind: 'item', wcid: part, n: use, consumed: true, spend: true });
        if (use > 0) effects.push({ kind: 'item', wcid: usedUp(part), n: 1, consumed: false, ifMissing: true });
      }
      if (failed !== null) { why.push(failed); continue; }
      // The parts this tree claimed stay claimed for the siblings of the item above.
      actions.push({ kind: 'agent', op: 'useOn', item: target(pb, tool), target: target(pb, onto), result: target(pb, wcid), need: n });
      made.push({ got: { actions, held: false, gap: null, effects, ...(notes.length > 0 ? { notes } : {}) }, claimed });
    }
  }
  const best = made.find((m) => !m.got.actions.some((a) => a.kind === 'fightLoot')) ?? made[0];
  if (best !== undefined) {
    for (const w of best.claimed) ctx.tree?.claimed.add(w);
    return best.got;
  }
  return { actions: [], held: false, gap: `item ${named(wcid)}: cannot be made by combining: ${[...new Set(why)].join('; ')}` };
}

/** What the GUIDE says about how to get the target item of a step: the creature(s) it names that hold or drop it, or that the pin points at the item lying on the ground. */
export type StepSource = { kind: 'kill'; drops: ItemSource[] } | { kind: 'pickup' } | { kind: 'take'; container: number } | { kind: 'buy'; sellers: number[] } | null;

/** ACE WeenieType Vendor, and DestinationType Shop: a `create` row with that destination on a vendor is its shop stock. */
const VENDOR_WEENIE_TYPE = 12;
const SHOP_DESTINATION = 4;

/** The `create` rows of `sources` that are a vendor's shop stock. */
const shopRows = (pb: Playbook, sources: readonly ItemSource[]): ItemSource[] =>
  sources.filter((s) => s.kind === 'create' && s.destination === SHOP_DESTINATION && typeof s.source === 'number' && pb.weenies?.[String(s.source)]?.type === VENDOR_WEENIE_TYPE);

/** The condition leaves of `c`, allOf / anyOf flattened. */
function conditionLeaves(c: Condition, out: Condition[] = []): Condition[] {
  if ('allOf' in c) c.allOf.forEach((x) => conditionLeaves(x, out));
  else if ('anyOf' in c) c.anyOf.forEach((x) => conditionLeaves(x, out));
  else out.push(c);
  return out;
}

/** The landblock ids a step's pin sits in: a set pin reads the owning guide's set (`sets`), a wcid pin has none (a placed object, no coordinates). */
function pinLandblocks(pin: Pin | undefined, sets: Guide): number[] {
  if (pin === undefined || !('set' in pin)) return [];
  return setLandblocks(sets.landblockSets[pin.set] ?? []);
}

/** The landblock ids where item `wcid` lies on the ground for sure: its placed rows, and the spawn cells of a Generic-typed generator that makes it. */
function groundLandblocks(pb: Playbook, wcid: number): Set<number> {
  const out = new Set<number>();
  for (const s of pb.items?.[String(wcid)] ?? []) {
    if (s.kind === 'placed' && typeof s.landblock === 'string') out.add(parseLandblockId(s.landblock));
    else if (s.kind === 'generated' && !isContainerSource(s) && sureGenerator(pb, s.source)) {
      for (const sp of pb.spawns?.[String(s.source)] ?? []) {
        const cell = typeof sp.cell === 'string' ? Number.parseInt(sp.cell, 16) : Number.NaN;
        if (Number.isFinite(cell)) out.add(Math.floor(cell / 0x10000));
      }
    }
  }
  out.delete(Number.NaN);
  return out;
}

/**
 * Strict: how the GUIDE says to get item `wcid`, read from the step that wants it: the step itself, the wrapper step it sits in, and the through-step of the
 * guide a wrapper wraps. It applies only when one of those steps' `done` has a `hasItem` leaf for `wcid` (the guide names the target there); an item a hand-in
 * or a writer needs is not named by the step, so its source stays the playbook's call.
 *  - The step names a creature (a `kill` leaf, a creature `pin` wcid, or its `npc`) that the playbook lists as a corpse-drop source of the item: that creature
 *    holds it, so the plan kills it (`kill`, the matching create rows).
 *  - Else the step's pin names a CONTAINER that holds the item (a `pin` wcid that is a container source of the item in the playbook, a chest that generates
 *    it): the plan goes to the container, opens it and takes the item out (`take`). A named creature still wins (above); a step that pins a container and names
 *    no creature takes, even when the item has corpse-drop history.
 *  - Else the step's pin is the item (a `pin` wcid equal to `wcid`), or sits in a landblock where the item lies on the ground: the item is on the ground, so
 *    the plan picks it up (`pickup`), whatever create history the item has.
 *  - Else null: the guide names no source, and `acquire` keeps its historic order.
 */
export function stepSource(ctx: Pick<Ctx, 'pb' | 'guide' | 'setsGuide' | 'step' | 'wrapper'>, wcid: number): StepSource {
  const pb = ctx.pb;
  const steps: Array<{ step: GuideStep; sets: Guide }> = [{ step: ctx.step, sets: ctx.setsGuide }];
  if (ctx.wrapper !== undefined) steps.push({ step: ctx.wrapper, sets: ctx.guide });
  for (const w of [ctx.step, ctx.wrapper]) {
    const link = w?.guide;
    const inner = link === undefined ? undefined : pb.guides[link.id];
    const through = inner?.steps.find((x) => x.id === link?.through);
    if (inner !== undefined && through !== undefined && !steps.some((x) => x.step === through)) steps.push({ step: through, sets: inner });
  }
  if (!steps.some((x) => conditionLeaves(x.step.done).some((l) => 'hasItem' in l && l.hasItem === wcid))) return null;
  const named = new Set<number>();
  for (const { step } of steps) {
    for (const l of conditionLeaves(step.done)) if ('kill' in l) (Array.isArray(l.kill) ? l.kill : [l.kill]).forEach((k) => named.add(k));
    for (const w of [step.pin !== undefined && 'wcid' in step.pin ? step.pin.wcid : undefined, step.npc]) {
      if (w !== undefined && pb.weenies?.[String(w)]?.type === CREATURE_WEENIE_TYPE) named.add(w);
    }
  }
  const sources = pb.items?.[String(wcid)] ?? [];
  const drops = sources.filter((s) => isCorpseDrop(pb, s) && named.has(s.source as number));
  if (drops.length > 0) return { kind: 'kill', drops };
  const holders = new Set(sources.filter(isContainerSource).map((s) => s.source).filter((w): w is number => typeof w === 'number'));
  for (const { step } of steps) {
    if (step.pin !== undefined && 'wcid' in step.pin && holders.has(step.pin.wcid)) return { kind: 'take', container: step.pin.wcid };
  }
  // A step that names or pins a vendor whose shop lists the item buys it there.
  const sold = new Set(shopRows(pb, sources).map((s) => s.source as number));
  const sellers = new Set<number>();
  for (const { step } of steps) {
    for (const w of [step.pin !== undefined && 'wcid' in step.pin ? step.pin.wcid : undefined, step.npc]) if (w !== undefined && sold.has(w)) sellers.add(w);
  }
  if (sellers.size > 0) return { kind: 'buy', sellers: [...sellers] };
  const ground = groundLandblocks(pb, wcid);
  const hasGround = sources.some(isGroundSource);
  for (const { step, sets } of steps) {
    if (step.pin !== undefined && 'wcid' in step.pin && step.pin.wcid === wcid && hasGround) return { kind: 'pickup' };
    if (pinLandblocks(step.pin, sets).some((lb) => ground.has(lb))) return { kind: 'pickup' };
  }
  return null;
}

/** The landblock ids (the top 16 bits of a spawn cell) where creature `wcid` spawns in realm `realm` (the guide's); empty when the playbook has no spawn for it there. */
function spawnLandblocks(pb: Playbook, wcid: number, realm: number, liveOnly = false): Set<number> {
  const out = new Set<number>();
  for (const sp of pb.spawns?.[String(wcid)] ?? []) {
    if (sp.realm !== realm) continue;
    if (liveOnly && isEventOnlySpawn(sp)) continue;
    const m = /^0x([0-9a-fA-F]{8})$/.exec(sp.cell);
    if (m !== null) out.add(Number.parseInt(m[1].slice(0, 4), 16));
  }
  return out;
}

/** Whether creature `wcid` has at least one spawn in realm `realm` that is not event-only (the playbook's `eventOnly: true`: it exists only while a world event runs). */
function hasLiveSpawn(pb: Playbook, wcid: number, realm: number): boolean {
  return (pb.spawns?.[String(wcid)] ?? []).some((sp) => sp.realm === realm && !isEventOnlySpawn(sp));
}

/**
 * Strict: order the corpse-dropper candidates BEFORE `acquire` cuts them to MAX_NAVTO_WCIDS (the playbook order is a string sort, so the first 8 were arbitrary:
 * Dryreach kept two far Standard Bearers and dropped the Tumerok Major that spawns in the guide's own dungeon). Keys, strongest first, ties broken by wcid ascending:
 *  0. the creature has a LIVE spawn in the guide's realm: one not marked `eventOnly` (it exists only while a world event runs). A creature whose realm spawns are all event-only
 *     ranks after every creature with a live one, whatever the later keys say (Dryreach's Tumerok Guard, which spawns only in an event that is off);
 *  1. the creature has any `spawns` entry in the guide's realm (it exists in that world at all);
 *  2. one of its spawn landblocks (the live ones when it has any, else all) is in one of the guide's `landblockSets` (any set of the guide whose sets the step reads);
 *  3. the higher drop chance (a destination without the Treasure bit drops on every kill: 1).
 * Same members out as in; only the order changes.
 */
export function rankDroppers(ctx: Pick<Ctx, 'pb' | 'setsGuide'>, candidates: readonly LootCandidate[], drops: readonly ItemSource[]): LootCandidate[] {
  const inSet = new Set<number>();
  for (const set of Object.values(ctx.setsGuide.landblockSets)) for (const lb of setLandblocks(set)) inSet.add(lb);
  const realm = ctx.setsGuide.realm ?? 0;
  const chanceOf = (creature: number): number => {
    const d = drops.find((x) => x.source === creature);
    if (d === undefined) return 0;
    if (((d.destination as number) & 8) === 0) return 1;
    return typeof d.chance === 'number' && d.chance > 0 ? d.chance : 0;
  };
  const key = (c: LootCandidate) => {
    const live = hasLiveSpawn(ctx.pb, c.creature, realm);
    const lbs = spawnLandblocks(ctx.pb, c.creature, realm, live);
    return { live, placed: lbs.size > 0, inSet: [...lbs].some((lb) => inSet.has(lb)), chance: chanceOf(c.creature) };
  };
  const keyed = candidates.map((c) => ({ c, k: key(c) }));
  keyed.sort((a, b) => Number(b.k.live) - Number(a.k.live) || Number(b.k.placed) - Number(a.k.placed) || Number(b.k.inSet) - Number(a.k.inSet) || b.k.chance - a.k.chance || a.c.creature - b.c.creature);
  return keyed.map((x) => x.c);
}

/**
 * Strict: plan getting `n` of item `wcid` into the pack by a path a player can take. The guide step that wants the item decides first (`stepSource`): a creature it
 * names that drops the item is killed, an item its pin shows on the ground is picked up, and the create-list history below applies only when the guide names no source. In order:
 *  1. the pack already holds it (the setup or an earlier step): nothing to do;
 *  2. a `create` source from a creature whose destination is 8, 9 or 10, or any other destination ACE puts on a corpse (a Contain bit) when the source is a Creature (`isCorpseDrop`) and a ground source does not beat it (a Contain-only row, which drops on every kill, yields, like a rolled Treasure row, only to a SURE ground source: a placed one, or a generated one from a Generic-typed generator): walk to the creature, `fightLoot` (cap `lootCap(chance)`); with two or more different
 *     such creatures ONE `navto npc W1,W2,..` lets the server pick the closest by route, and the `fightLoot` carries `candidates` (resolved at run time);
 *  3. a placed or generated source: walk to the item and pick it up;
 *  4. a `give:<npc>` source: only usable when the item is already held (rule 1), so it is a gap here unless a shop sells the item;
 *     then a vendor's shop stock (`create`, destination Shop): walk to the seller and `buy` one (a seller the step names or pins is used before anything above but a
 *     named creature or container). Sellers are ordered as droppers are (`rankDroppers`: live spawns before event-only and unplaced ones);
 *  5. the playbook knows NO source at all: the item is given in SETUP (`setup`), so it is in the pack when the step runs;
 *     any other source the planner cannot walk (create elsewhere, treasure, recipe) is a gap.
 * More than one of an item that is not already held is a gap: `fightLoot` ends when one is held.
 */
function directRoute(ctx: Ctx, wcid: number, n: number, scan: boolean): Acquired {
  if (ctx.held(wcid) >= n) {
    // Held only because a hand-in is ASSUMED to have earned it (`giveRewards`): say so in the plan, so a reward the NPC does not give fails here, by name.
    if (ctx.heldCertain !== undefined && ctx.heldCertain(wcid) < n) {
      const mapped = (ctx.pb.items?.[String(wcid)] ?? []).some((x) => x.kind === 'give' && typeof x.for === 'number');
      return { actions: [mapped ? { kind: 'shard', verb: `assert item ${wcid} >=${n}`, mappedReward: true } : shard(`assert item ${wcid} >=${n}`)], held: true, gap: null };
    }
    return { actions: [], held: true, gap: null };
  }
  const label = `item ${wcid}${target(ctx.pb, wcid).name ? ` "${target(ctx.pb, wcid).name}"` : ''}`;
  if (n > 1) return { actions: [], held: false, gap: `${label}: strict plans acquire one at a time, ${n} wanted` };
  const sources = ctx.pb.items?.[String(wcid)] ?? [];
  // The historic destinations (8, 9, 10) beat a placed or generated source, as ever. A Contain-only create row from a Creature is a drop only when nothing
  // better is known: a ground source is walked and picked up, which is the plan that already worked before these rows counted.
  // A non-historic drop row (Contain-only rows drop on every kill; Treasure rows are rolled) yields only to a ground source that is a sure pickup: a placed
  // item, or a generated one whose generator is typed Generic (GROUND_GENERATOR_TYPES). A Chest, a Container, a Creature-typed device or an untyped
  // generator is not sure (the item is locked, held inside something, scripted or of unknown kind), so the kill stays the plan.
  const historic = sources.filter((s) => s.kind === 'create' && typeof s.source === 'number' && typeof s.destination === 'number' && CORPSE_DESTINATIONS.has(s.destination));
  const sureGround = hasSureGround(ctx.pb, wcid);
  // The guide decides first (`stepSource`): a creature the step names that drops the item is the plan, and an item the step's pin shows on the ground is picked
  // up, whatever create rows the playbook also lists (a row whose generator is nowhere in the world is dead content). Only a guide that names no source
  // leaves the choice to the historic order above.
  const guided = stepSource(ctx, wcid);
  if (guided?.kind === 'buy' && !scan) return strictBuy(ctx, wcid, guided.sellers);
  // The shops that sell it, the last real route before a gap. Not for the `scan` that finds give-only items (`giveOnlyItems`): an NPC's hand-back still comes before a purchase.
  const shopSellers = (): number[] => {
    const rows = scan ? [] : shopRows(ctx.pb, sources);
    const unranked = [...new Set(rows.map((s) => s.source as number))].map((creature): LootCandidate => ({ creature, cap: 0 }));
    return rankDroppers(ctx, unranked, rows).map((c) => c.creature);
  };
  if (guided?.kind === 'take') return chestRoute(ctx, wcid, [guided.container], shopSellers, false);
  const drops = guided?.kind === 'kill' ? guided.drops : guided?.kind === 'pickup' ? [] : historic.length > 0 ? historic : sources.filter((s) => isCorpseDrop(ctx.pb, s) && !sureGround);
  const drop = drops[0];
  // Several different droppers: the creature is the server's choice (`navto npc W1,W2` picks the copy with the cheapest route and replies `wcid=`), not the
  // first in playbook order, which can spawn only in landblocks far from the player (Bellows 12710, TrainingAcademy: 12703 only in 0x0363-0x0368).
  const candidates: LootCandidate[] = [];
  for (const d of drops) if (!candidates.some((c) => c.creature === d.source)) candidates.push({ creature: d.source as number, cap: dropCap(d), ...lootChance(d) });
  const notes: string[] = [];
  if (candidates.length > MAX_NAVTO_WCIDS && guided?.kind !== 'kill') {
    // The cut keeps the best droppers, not the first in playbook order; a creature the guide step names is never cut or ranked (the branch above).
    const ranked = rankDroppers(ctx, candidates, drops);
    candidates.length = 0;
    candidates.push(...ranked);
  }
  if (candidates.length > MAX_NAVTO_WCIDS) {
    // The server takes at most MAX_NAVTO_WCIDS wcids in one navto: the later droppers are never offered, so say so in the plan rather than cut silently.
    notes.push(`${label}: ${candidates.length} corpse droppers, the navto names only the first ${MAX_NAVTO_WCIDS} (dropped: ${candidates.slice(MAX_NAVTO_WCIDS).map((c) => c.creature).join(', ')})`);
    candidates.length = MAX_NAVTO_WCIDS;
  }
  if (candidates.length >= 2) {
    return {
      actions: [...navtoTravel(`npc ${candidates.map((c) => c.creature).join(',')}`), { kind: 'fightLoot', creature: candidates[0].creature, item: wcid, cap: Math.max(...candidates.map((c) => c.cap)), candidates }],
      held: false, gap: null, ...(notes.length > 0 ? { notes } : {}),
    };
  }
  if (drop !== undefined) {
    const creature = drop.source as number;
    return { actions: [...navtoTravel(`npc ${creature}`), { kind: 'fightLoot', creature, item: wcid, cap: dropCap(drop), ...lootChance(drop) }], held: false, gap: null };
  }
  if (sources.some(isGroundSource)) return { actions: strictPickup(ctx, wcid), held: false, gap: null };
  // No ground source, but a generator that creates the item INSIDE itself (a chest's contents): walk to the container, open it and take the item out. Which one when the data names
  // several: the first with a LIVE baked spawn (the client can walk there on its own; a row marked `eventOnly` exists only while a world event runs), else the first with any baked spawn,
  // else the first listed. No realm filter here (as before the eventOnly key), so a playbook without the key picks the same holder as ever.
  const holders = sources.filter(isContainerSource).map((s) => s.source).filter((w): w is number => typeof w === 'number');
  if (holders.length > 0) {
    const rows = (w: number) => ctx.pb.spawns?.[String(w)] ?? [];
    const holder = holders.find((w) => rows(w).some((r) => !isEventOnlySpawn(r))) ?? holders.find((w) => rows(w).length > 0) ?? holders[0];
    return chestRoute(ctx, wcid, [holder, ...holders.filter((w) => w !== holder)], shopSellers, true);
  }
  const sellers = shopSellers();
  if (sellers.length > 0) return strictBuy(ctx, wcid, sellers);
  const giver = sources.find((s) => s.kind === 'give');
  if (giver !== undefined) {
    const npc = typeof giver.source === 'number' ? giver.source : null;
    const mapped = sources.filter((s) => s.kind === 'give' && s.source === giver.source && typeof s.for === 'number').map((s) => s.for as number);
    const plain = sources.some((s) => s.kind === 'give' && s.source === giver.source && typeof s.for !== 'number');
    // A mapped item is paid for a named hand-in only: say which, so a plan that never hands it in fails here, by name.
    const forWhat = mapped.length > 0 && !plain ? ` for a hand-in of ${mapped.map((m) => `item ${m}`).join(' or ')}` : '';
    // An NPC that gives several items, this one with no hand-in mapping: no plain give is assumed (see `giveRewards`), whether the others are mapped or not.
    const several = !scan && npc !== null && (mapped.length === 0 || plain) && giveOnlyItems(ctx, npc).length > 1;
    const why = (several ? `; npc ${String(giver.source)} gives ${giveOnlyItems(ctx, npc!).length} such items and the playbook has no hand-in-to-reward mapping for this one, so no hand-in is assumed to earn it` : '')
      + [...new Set(sources.filter((s) => s.kind === 'give' && typeof s.needs === 'string').map((s) => `; used, npc ${String(s.source)} ${needsText(ctx.pb, s.needs as string)}`))].join('');
    return { actions: [], held: false, giveOnly: true, gap: `${label}: only given by npc ${String(giver.source)}${forWhat}, and it is not in the pack from an earlier step${why}` };
  }
  // Setup gives an item ONLY when the playbook knows no source at all. Any other source the planner cannot walk (a create with another destination, a
  // treasure drop, a recipe, a give that is not held) is a gap: the item has a real route, and the shard must not stand in for it.
  if (sources.length === 0) return { actions: [], held: false, gap: null, setup: { wcid, name: target(ctx.pb, wcid).name ?? null, step: ctx.gotoStepId } };
  return { actions: [], held: false, gap: `${label}: has sources the strict planner cannot walk (${[...new Set(sources.map((x) => x.kind))].join(', ')}), so it is a gap, not a setup give` };
}

/** Strict purchase: walk to the seller (several: one `navto npc` list, the server picks the nearest) and buy one; no fallback. `sellers` is in preference order. */
function strictBuy(ctx: Ctx, wcid: number, sellers: number[]): Acquired {
  const notes: string[] = [];
  if (sellers.length > MAX_NAVTO_WCIDS) notes.push(`item ${wcid}: ${sellers.length} sellers, the navto names only the first ${MAX_NAVTO_WCIDS} (dropped: ${sellers.slice(MAX_NAVTO_WCIDS).join(', ')})`);
  const offered = sellers.slice(0, MAX_NAVTO_WCIDS);
  const targets = offered.map((w) => target(ctx.pb, w));
  const buy: Action = { kind: 'buy', target: targets[0], item: target(ctx.pb, wcid), ...(targets.length >= 2 ? { candidates: targets } : {}) };
  return { actions: [...navtoTravel(`npc ${offered.join(',')}`), buy], held: false, gap: null, ...(notes.length > 0 ? { notes } : {}) };
}

/** `container:key` pairs whose key acquisition is being planned, so a key whose route leads back to the locked container is a gap, not a loop. */
const takesInProgress = new Set<string>();

/** Marks a take planned from a locked container with no key held or planned (the lock kept as a hint), for `gapShutParts`. A symbol: a copy of the action keeps it, the plan's JSON does not. */
const UNKEYED = Symbol('unkeyed take');
type TakeFrom = Extract<Action, { kind: 'takeFrom' }> & { [UNKEYED]?: true };

/**
 * Strict container take: walk to the container (`navto npc`, so the baked spawn walk applies) and take the item out of it; no fallback. A locked container that
 * lists keys needs one in the pack when the take runs (the executor opens with a key already held, or a lockpick), so the plan ACQUIRES a key first, by the same
 * rules as any item (`acquire`: the guide step, the ground, a container, a drop). The first listed key with a route wins; a key already held plans nothing. When no
 * listed key has a route the take is a GAP that names the container and every key with its reason: a take that cannot open is never planned. A lockpick is not
 * planned instead: the planner does not know the character's Lockpick skill, so the key is preferred, and a container with no listed keys keeps the lock as a hint only.
 * A key the playbook has NO source for is a setup give (see `acquire` rule 5). The guide-pinned take (`stepSource` `take`, `setupKey` false) treats that as no route, so the
 * gap names the key; the generator-chest path plans the old take with no setup give for the key.
 */
function strictTakeFrom(ctx: Ctx, wcid: number, container: number, expectStamp?: string, setupKey = true): Acquired {
  const lock = ctx.pb.containers?.[String(container)];
  const take: Action = { kind: 'takeFrom', container: target(ctx.pb, container), item: target(ctx.pb, wcid), ...(lock !== undefined ? { lock } : {}), ...(expectStamp !== undefined ? { expectStamp } : {}) };
  const walk = [...navtoTravel(`npc ${container}`), take];
  const keys = lock?.locked === true ? lock.keys ?? [] : [];
  // A recipe's part must really come out of its container, so a recipe never rests on a lock kept as a hint. That rule lives in this file alone (the exporter lists
  // the recipe either way): here inside a recipe tree, so another route can be chosen, and in `gapShutParts` for a part an earlier step collected.
  const hint = (): Acquired => { if (lock?.locked === true) (take as TakeFrom)[UNKEYED] = true; return { actions: walk, held: false, gap: null }; };
  const inRecipe = ctx.tree !== undefined;
  const shut = inRecipe && lock?.locked === true;
  const listsKeys = ctx.pb.keySources !== undefined;
  const inPack = keys.find((k) => ctx.held(k) >= 1);
  if (inPack !== undefined) {
    const assumed = listsKeys && ctx.heldCertain !== undefined && ctx.heldCertain(inPack) < 1;
    return { actions: assumed ? [shard(`assert item ${inPack} >=1`), ...walk] : walk, held: false, gap: null, ...(listsKeys ? { effects: unlockWith(ctx, inPack) } : {}) };
  }
  if (keys.length === 0 && !shut) return hint();
  const why: string[] = [];
  for (const k of keys) {
    // A key that is itself inside this container (or whose own route comes back here) cannot open it.
    const guard = `${container}:${k}`;
    if (takesInProgress.has(guard)) { why.push(`key ${k}: its own route comes back to this container`); continue; }
    takesInProgress.add(guard);
    let got: Acquired;
    try { got = acquire(listsKeys ? { ...ctx, pb: keysView(ctx.pb) } : ctx, k); } finally { takesInProgress.delete(guard); }
    // A key the playbook knows no source for would be a setup give (the shard standing in for the route): no route for a lock, so a gap.
    // The generator-chest path (`setupKey`): a key with no source stays what it was before keys were planned, a hint on the lock, with no setup give added.
    if (got.gap === null && got.setup !== undefined && setupKey && !inRecipe && !listsKeys) return hint();
    if (got.gap === null && got.setup === undefined) {
      const blocked = ctx.pb.keySources?.[String(k)] !== undefined ? unwalkable(ctx.pb, got.actions) : null;
      if (blocked !== null) { why.push(`key ${k}${target(ctx.pb, k).name ? ` "${target(ctx.pb, k).name}"` : ''}: ${blocked}`); continue; }
      const opened: Effect[] = [...(got.effects ?? []), { kind: 'item', wcid: k, n: 1, consumed: false, ifMissing: true }, ...unlockWith(ctx, k)];
      return { ...got, actions: [...got.actions, ...walk], held: false, ...(listsKeys ? { effects: opened } : {}) };
    }
    why.push(`key ${k}${target(ctx.pb, k).name ? ` "${target(ctx.pb, k).name}"` : ''}: ${got.gap ?? 'the playbook lists no source for it'}`);
  }
  return { actions: [], held: false, gap: `takeFrom ${container}${target(ctx.pb, container).name ? ` "${target(ctx.pb, container).name}"` : ''} for item ${wcid}: locked and ${keys.length === 0 ? 'no key is listed' : `no listed key has a route (${why.join('; ')})`}` };
}

/** Strict pickup: walk to the ground item and pick it up; no fallback. */
function strictPickup(ctx: Ctx, wcid: number, expectStamp?: string): Action[] {
  const pick: Action = { kind: 'agent', op: 'pickUp', target: target(ctx.pb, wcid) };
  if (expectStamp !== undefined) pick.expectStamp = expectStamp;
  return [shard(VERBS.navtoItem(wcid)), travelOnly(), pick];
}

/**
 * The carrier item for `stamp`, or null: among `carriers[stamp]` with a placed or generated source, a `generated` carrier beats a `placed` one (the server
 * stamps generator-spawned items only), then the lowest wcid. `skip` (strict): carriers it names are passed over. The strict planner skips a non-generated
 * carrier that `acquire` would kill for (a corpse-drop row beats a placed one, and the corpse is what stamps), which `pickupStampLeaf` then plans.
 */
export function pickCarrier(pb: Playbook, stamp: string, skip?: (wcid: number) => boolean): number | null {
  const list = pb.carriers?.[stamp.toLowerCase()] ?? [];
  let best: number | null = null;
  let bestGen = false;
  for (const w of list) {
    if (!hasGroundSource(pb, w)) continue;
    const gen = hasGeneratedSource(pb, w);
    if (skip?.(w)) continue;
    if (best === null || (gen && !bestGen) || (gen === bestGen && w < best)) { best = w; bestGen = gen; }
  }
  return best;
}

/** True when the playbook lists a `generated` source for item `wcid`: a generator-spawned item is stamped on pickup. */
function hasGeneratedSource(pb: Playbook, wcid: number): boolean {
  return (pb.items?.[String(wcid)] ?? []).some((s) => s.kind === 'generated');
}

/** True when the playbook lists a placed or generated source for item `wcid` (a ground item the agent can walk to and pick up). */
export function hasGroundSource(pb: Playbook, wcid: number): boolean {
  return (pb.items?.[String(wcid)] ?? []).some(isGroundSource);
}

/** A pickup leaf: walk to the item (`navto` + `travel`, or a teleporting `goto` when travel is off), pick it up; `fallback` is the Phase 1 action. */
function pickupActions(ctx: Ctx, wcid: number, fallback: Action, extra: { expectStamp?: string; ifMissing?: true; wait?: boolean } = {}): Action[] {
  const gotoItem = shard(VERBS.gotoItem(wcid));
  const walk: Action[] = ctx.opts.travel
    ? [shard(VERBS.navtoItem(wcid)), { kind: 'agent', op: 'travel', timeoutMs: TRAVEL_TIMEOUT_MS, fallback: gotoItem }]
    : [gotoItem];
  const pick: Action = { kind: 'agent', op: 'pickUp', target: target(ctx.pb, wcid), fallback };
  if (extra.expectStamp !== undefined) pick.expectStamp = extra.expectStamp;
  if (extra.ifMissing) pick.ifMissing = true;
  return [...(extra.wait ? [{ kind: 'wait', ms: HAS_ITEM_WAIT_MS } as Action] : []), ...walk, pick];
}

/**
 * Strict: a stamp whose only writers are `PickUp` emotes and which has no ground carrier `pickCarrier` takes. The server stamps a PickUp only when the item has
 * a `GeneratorId`, or when it is taken off a corpse that is not the picker's own (Player_Inventory VerifyQuest; the exporter says "PickUp means possible, never
 * guaranteed"), so a plan is accepted here only when it can stamp: it kills for the item (`fightLoot`), or it picks up an item with a `generated` source. A
 * placed-only item is not assumed to stamp (the playbook cannot tell a generator-controlled placement from a plain one; `pickCarrier` keeps the placed carriers
 * the observed TrainingAcademy run stamps). The writer's own wcid is the item (a PickUp writer carries no `itemWcid`); the candidates are `carriers[stamp]` and
 * every such writer, the first qualifying one wins. A gap, a setup give (never stamps) and a held item (cannot stamp again) all plan no actions and never qualify.
 * The leaf is the acquire actions (a pickup carries `expectStamp`) plus the stamp and the item (`ifMissing`, so a later hand-in of the item does not acquire
 * it a second time). Null when none qualifies, so the caller's gap stays a gap.
 */
function pickupStampLeaf(ctx: Ctx, name: string): Leaf | null {
  const candidates: number[] = [];
  const add = (w: number): void => { if (!candidates.includes(w)) candidates.push(w); };
  for (const w of ctx.pb.carriers?.[name.toLowerCase()] ?? []) add(w);
  for (const w of ctx.pb.writers[name.toLowerCase()] ?? []) if (writerBase(w) === 'PickUp' && w.itemWcid === null) add(w.wcid);
  for (const wcid of candidates) {
    const got = directRoute(ctx, wcid, 1, false);
    // A held item plans no actions but a held generated one would still pass the generated test below, so `held` is named. A setup give has no source at all.
    if (got.gap !== null || got.held) continue;
    if (!got.actions.some((a) => a.kind === 'fightLoot') && !hasGeneratedSource(ctx.pb, wcid)) continue;
    const actions = got.actions.map((a): Action => ((a.kind === 'agent' && a.op === 'pickUp') || a.kind === 'takeFrom' ? { ...a, expectStamp: name } : a));
    return leaf('real', actions, notesOf(got), true, [...(got.effects ?? []), stampEffect(name), { kind: 'item', wcid, n: 1, consumed: false, ifMissing: true }]);
  }
  return null;
}

function planStamp(ctx: Ctx, name: string, min: number | undefined): Leaf {
  if (ctx.opts.strict && min !== undefined && min > 1) return leaf('gap', [], [`stamp ${name} >= ${min}: no real path (strict plans never stamp)`]);
  if (min !== undefined && min > 1) return leaf('shortcut', [stampSet(name, min)], [], true, [stampEffect(name, min)]);
  // Every hand-in that writes this stamp was made by an earlier `each` step (an NPC that stamps once it has all its items): nothing is left to do, and there is
  // nothing to give again. The step's own check follows.
  const byHand = ctx.pb.writers[name.toLowerCase()] ?? [];
  if (ctx.opts.strict && byHand.length > 0 && byHand.every((w) => w.trigger === 'Give' && typeof w.itemWcid === 'number' && ctx.held(eachHanded(w.wcid, w.itemWcid)) >= 1)) {
    return { ...leaf('real', [], [`stamp ${name}: written by the hand-ins an earlier step made`], true, [stampEffect(name)]), doneEarlier: true };
  }
  const routes = stampRoutes(ctx.pb, name, ctx.step.npc);
  if (routes.length === 0) {
    const writers = ctx.pb.writers[name.toLowerCase()] ?? [];
    const notes = writers.length === 0 ? [] : [`stamp ${name}: no writer the agent can trigger (${[...new Set(writers.map(writerBase))].join('/')})`];
    if (ctx.opts.strict) {
      const carrier = pickCarrier(ctx.pb, name, (w) => !hasGeneratedSource(ctx.pb, w) && directRoute(ctx, w, 1, false).actions.some((a) => a.kind === 'fightLoot'));
      // `assumed`: the pack is not read here, so a later step that relies on the carrier asserts it is held first (and fails by name if it is not).
      // The pickup leaves the carrier in the pack: a later step that hands it in (or wants it) must not walk to the ground item and pick it up a second time
      // (Catacombs of the Forgotten, 2026-12-20: `return` re-planned `navto item` + `pickUp` of the jitte the `item` step already held, "can't be picked up").
      if (carrier !== null) return leaf('real', strictPickup(ctx, carrier, name), notes, true, [stampEffect(name), { kind: 'item', wcid: carrier, n: 1, consumed: false, ifMissing: true, assumed: true }]);
      const looted = pickupStampLeaf(ctx, name);
      if (looted !== null) return looted;
      return leaf('gap', [], [...notes, `stamp ${name}: no writer or carrier a player can use (strict plans never stamp)`]);
    }
    if (ctx.opts.pickups) {
      const carrier = pickCarrier(ctx.pb, name);
      if (carrier !== null) return leaf('shortcut', pickupActions(ctx, carrier, stampSet(name), { expectStamp: name }), notes, true, [stampEffect(name)]);
    }
    return leaf('shortcut', [stampSet(name)], notes, true, [stampEffect(name)]);
  }
  // The first route that does not satisfy a later step early; when every route does, the best one (the post-pass then flags the plan).
  const leaves = routes.map((r) => routeLeaf(ctx, name, r));
  // Strict: a route that needs no setup give beats one that does (a real fight over a shard-given item), then the usual order.
  const free = (l: Leaf): boolean => l.mode !== 'gap' && l.setupItems.length === 0;
  // Within the first class that has a route, a route that spends an item already held, then one with no kill to loot, beats the first of equals (`tieBetter`).
  const pick = (ok: (l: Leaf) => boolean): Leaf | undefined => {
    const all = leaves.filter(ok);
    const least = Math.min(...all.map(newness));
    const cands = all.filter((l) => newness(l) === least);
    let best = cands[0];
    for (const l of cands.slice(1)) if (l.mode === best.mode && tieBetter(ctx.pb, l, best)) best = l;
    return best;
  };
  return pick((l) => free(l) && !ctx.latches?.(l.effects)) ?? pick(free) ?? pick((l) => l.mode !== 'gap' && !ctx.latches?.(l.effects)) ?? pick((l) => l.mode !== 'gap') ?? leaves[0];
}

function planEnter(ctx: Ctx, key: string): Leaf {
  // Strict: `goto step` is a walk to the step's place (the portal's entrance), which stops short of the landblock the `enter` detector watches. The set's
  // route is the one the server's Nav carries through the portal into the set's landblock (`navto set` + travel), so a guide with the set walks that.
  // A set with no standing spot answers `ERR noplacement`: that failure stays loud, nothing falls back to the step.
  // The trip is FOR the set, not for the server's spot inside it: `arriveIn` (the set's landblocks, from the guide) ends the trip the moment the body stands in one, after
  // the portal or on the walk, instead of walking on to a spot that may sit behind doors only later steps open.
  // A set with no usable landblock id is a gap (the old plain travel would walk to the server's spot, the very failure this avoids, with no word of it).
  // The server's enter detector also needs the body in the GUIDE'S realm (`e.Realm == guide.Realm`), and the client does not know its realm (main.ts: "the player's
  // realm is not known client-side"), so a landblock match alone cannot say the step is done in a realm != 0 guide (the same landblock id may exist in realm 0): such a guide
  // keeps the plain travel (the server's spot), as before. A guide with no `realm` is realm 0.
  if (ctx.opts.strict === true && key in ctx.setsGuide.landblockSets) {
    const arriveIn = setLandblocks(ctx.setsGuide.landblockSets[key]);
    if (arriveIn.length === 0) return leaf('gap', [], [`enter ${key}: the guide's landblock set ${key} has no usable landblock id (${ctx.setsGuide.landblockSets[key].join(', ') || 'empty'})`], false);
    const travel = (ctx.setsGuide.realm ?? 0) === 0 ? { ...travelOnly(), arriveIn } : travelOnly();
    return leaf('real', [shard(VERBS.navto(`set ${ctx.setsGuide.id} ${key}`)), travel], [], false);
  }
  if (ctx.hasPlace) {
    const actions: Action[] = [shard(`goto step ${ctx.guide.id} ${ctx.gotoStepId}`)];
    const pw = pinWcid(ctx.step.pin);
    if (pw !== null) actions.push({ kind: 'agent', op: 'walkUse', target: target(ctx.pb, pw) });
    return leaf('real', actions, [], false);
  }
  if (key in ctx.setsGuide.landblockSets) return leaf('real', [shard(`goto set ${ctx.setsGuide.id} ${key}`)], [], false);
  return leaf('gap', [], [`enter ${key}: no pin, npc or coordinate, and the guide has no landblock set ${key}`], false);
}

/**
 * The target of `pb.randomSpawns` (no fixed place: only an `encounter` spot spawns it) that `actions` walk to with no walked target that has one, or undefined. It
 * judges what the plan DOES, one `navto|goto npc|item` walk at a time (`killTarget` and `leafBetter` are where a plan turns to a fixed place the guide also accepts).
 * A walked list counts when it names such a target and no target with a fixed place (`pb.spawns`); a target that spawns nowhere at all is no way on either.
 */
function huntOnly(pb: Playbook, actions: readonly Action[]): number | undefined {
  const random = new Set(pb.randomSpawns ?? []);
  for (const a of actions) {
    const m = a.kind === 'shard' ? /^(?:navto|goto) (?:npc|item) ([\d,]+)$/.exec(a.verb) : null;
    if (m === null) continue;
    const walked = m[1].split(',').map(Number);
    const hunted = walked.find((w) => random.has(w));
    if (hunted !== undefined && !walked.some((w) => (pb.spawns?.[String(w)]?.length ?? 0) > 0)) return hunted;
  }
  return undefined;
}

/** `planLeaf`, plus the strict `hunts` mark of a single condition (`allOf` combines its parts' marks and `anyOf` keeps its chosen part's, in `planLeaf`). */
function planCondition(ctx: Ctx, c: Condition): Leaf {
  const l = planLeaf(ctx, c);
  if (ctx.opts.strict !== true || 'allOf' in c || 'anyOf' in c) return l;
  const hunts = huntOnly(ctx.pb, l.actions);
  return hunts === undefined ? l : { ...l, hunts };
}

/** The creature a strict `kill` walks to: the first of the list, unless it spawns only at random spots and a later one has a fixed place (`pb.spawns`). */
function killTarget(pb: Playbook, kill: WcidOrList): number {
  const list = Array.isArray(kill) ? kill : [kill];
  if (pb.randomSpawns?.includes(list[0]) !== true) return list[0];
  return list.find((w) => (pb.spawns?.[String(w)]?.length ?? 0) > 0) ?? list[0];
}

/** True when a later step of the plan needs `wcid` (as it is, or as a part of an item it needs): a hand-in that accepts other items should not spend it. */
function neededLater(ctx: Ctx, wcid: number): boolean {
  const after = (g: Guide, s: GuideStep): GuideStep[] => g.steps.slice(g.steps.indexOf(s) + 1);
  let later = after(ctx.guide, ctx.wrapper ?? ctx.step);
  if (ctx.wrapper !== undefined) {
    // Inside a wrapped step: also the wrapped guide's steps up to `through`, and what the wrapper itself must hold.
    if (requiresItem(ctx.wrapper.done, wcid)) return true;
    const through = ctx.setsGuide.steps.findIndex((s) => s.id === ctx.wrapper!.guide!.through);
    later = [...ctx.setsGuide.steps.slice(ctx.setsGuide.steps.indexOf(ctx.step) + 1, through + 1), ...later];
  }
  const pb = partsView(ctx.pb);
  const isOrMakes = (item: number, depth = 0): boolean => item === wcid || (depth < MAX_RECIPE_DEPTH && (pb.items?.[String(item)] ?? []).some((src) =>
    src.kind === 'recipe' && (pb.recipes?.[String(src.recipe)]?.pairs ?? []).some((pair) => pair.some((part) => isOrMakes(part, depth + 1)))));
  const claims = (c: Condition): boolean => {
    if ('hasItem' in c) return isOrMakes(c.hasItem);
    // Any one of a list is enough for the step, so the item is needed only when every listed one is (or makes) it; with `each` every listed item is needed.
    if ('handIn' in c) {
      const list = Array.isArray(c.handIn) ? c.handIn : [c.handIn];
      return c.each === true ? list.some((w) => isOrMakes(w)) : list.every((w) => isOrMakes(w));
    }
    if ('stamp' in c) { const w = pb.writers[c.stamp.toLowerCase()] ?? []; return w.length > 0 && w.every((x) => x.itemWcid === wcid); }
    return 'allOf' in c && c.allOf.some(claims);
  };
  // The step's own other parts count by what they hold: not its stamps, which the hand-in being planned may write.
  const ownClaims = (c: Condition): boolean => ('allOf' in c ? c.allOf.some(ownClaims) : ('hasItem' in c || 'handIn' in c) && claims(c));
  return ownClaims(ctx.step.done) || later.some((s) => claims(s.done));
}

/** True when one of these NPCs pays for another accepted item with something a later step needs, and does not pay that for `wcid`. */
function paysLess(ctx: Ctx, npcs: readonly number[], accepted: readonly number[], wcid: number): boolean {
  return Object.entries(partsView(ctx.pb).items ?? {}).some(([reward, rows]) => {
    const paidFor = rows.flatMap((s) => (s.kind === 'give' && typeof s.for === 'number' && npcs.includes(s.source as number) ? [s.for] : []));
    return ctx.held(Number(reward)) < 1 && !paidFor.includes(wcid) && paidFor.some((w) => accepted.includes(w)) && neededLater(ctx, Number(reward));
  });
}

/**
 * The item a strict hand-in gives: of those it accepts, the first the plan has seen arrive, no later step needs and whose reward is not the lesser one; with none, the
 * first listed. The playbook does not say which of several NPCs takes which item, so the held one may be offered to an NPC that refuses it.
 */
function handInItem(ctx: Ctx, items: WcidOrList, npc: WcidOrList): number {
  const list = Array.isArray(items) ? items : [items];
  const npcs = Array.isArray(npc) ? npc : [npc];
  return list.find((w) => (ctx.heldCertain?.(w) ?? 0) >= 1 && !neededLater(ctx, w) && !paysLess(ctx, npcs, list, w)) ?? list[0];
}

/**
 * The keys a leaf's own actions get on the way: one that an NPC it USES hands over for being used (a `talk` row), or pays for the item it HANDS IN (a `for` row).
 * Only keys `keySources` lists, so no other item's plan changes. Assumed, so the pack is asserted before the key is relied on. A talk NPC hands its key over once:
 * none for an NPC the plan already talked to, and the credit records the talk. A key the leaf's own effects already count (it fetched it, and may have used it up)
 * is not credited on top.
 */
function keyCredits(ctx: Ctx, actions: readonly Action[], own: readonly Effect[]): Effect[] {
  const pb = ctx.pb;
  if (pb.keySources === undefined) return [];
  const counted = new Set(own.flatMap((e) => (e.kind === 'item' ? [e.wcid] : [])));
  const out: Effect[] = [];
  for (const a of actions) {
    if (a.kind !== 'agent' || (a.op !== 'walkUse' && a.op !== 'give')) continue;
    const npc = a.target.wcid;
    // A talk leaf carries its own mark already; a use that is not a talk must not follow an earlier one.
    const spent = a.op === 'walkUse' && ctx.held(talkedTo(npc)) >= 1;
    if (spent) continue;
    // A use with no Yes rule answers No, and one with a rule answers Yes to that question only.
    const question = a.op === 'walkUse' ? a.talk?.question : undefined;
    for (const [key, rows] of Object.entries(pb.keySources)) {
      const earned = rows.some((s) => s.kind === 'give' && s.source === npc && (a.op === 'walkUse' ? s.talk === true && talkPays(s, question) : s.for === a.item?.wcid));
      if (!earned || counted.has(Number(key))) continue;
      out.push({ kind: 'item', wcid: Number(key), n: 1, consumed: false, ifMissing: true, assumed: true });
      if (a.op !== 'walkUse') continue;
      // the use counts as the plan's one talk with this NPC, so whatever else it hands over is counted with it
      out.push({ kind: 'item', wcid: talkedTo(npc), n: 1, consumed: false, ifMissing: true });
      for (const w of talkGives(pb, npc, question)) if (!counted.has(w)) out.push({ kind: 'item', wcid: w, n: 1, consumed: false, ifMissing: true, assumed: true });
    }
  }
  return out;
}

function planLeaf(ctx: Ctx, c: Condition): Leaf {
  const leafPlan = planSingle(ctx, c);
  const credits = leafPlan.mode === 'gap' ? [] : keyCredits(ctx, leafPlan.actions, leafPlan.effects);
  return credits.length === 0 ? leafPlan : { ...leafPlan, effects: [...leafPlan.effects, ...credits] };
}

/**
 * A hand-in that takes every listed item (`each`): all of them are got first, each by the routes a single item has, then given one at a time, a wait between.
 * A gap in any one of them is the step's gap and names the item: no partial plan.
 */
function planEachHandIn(ctx: Ctx, items: readonly number[], npcs: WcidOrList): Leaf {
  const wanted = [...new Set(items)];
  const npc = first(npcs);
  const give = (item: number): Action => ({ kind: 'agent', op: 'give', target: target(ctx.pb, npc), item: target(ctx.pb, item) });
  const gives = wanted.flatMap((w, i): Action[] => (i === 0 ? [give(w)] : [{ kind: 'wait', ms: SUBSTEP_WAIT_MS }, give(w)]));
  if (!ctx.opts.strict) {
    return leaf('real', [...wanted.map((w) => shard(`give ${w}`)), shard(`goto npc ${npc}`), ...gives], [], true, wanted.map((w): Effect => ({ kind: 'item', wcid: w, n: 1, consumed: true })));
  }
  // What the items got so far add to the pack, on a copy: the caller notes this leaf's effects itself.
  const more = new Map<number, number>();
  const moreCertain = new Map<number, number>();
  const held: Held = (w) => ctx.held(w) + (more.get(w) ?? 0);
  const heldCertain: Held | undefined = ctx.heldCertain === undefined ? undefined : (w) => ctx.heldCertain!(w) + (moreCertain.get(w) ?? 0);
  const addAll = noteInto(more, held);
  const addCertain = heldCertain === undefined ? undefined : noteInto(moreCertain, heldCertain);
  const inner: Ctx = { ...ctx, held, ...(heldCertain !== undefined ? { heldCertain } : {}) };
  const label = (w: number): string => `item ${w}${target(ctx.pb, w).name ? ` "${target(ctx.pb, w).name}"` : ''}`;
  const gaps: string[] = [];
  const got = wanted.map((w) => {
    const a = acquire(inner, w);
    if (a.gap !== null) { gaps.push(a.gap.startsWith(label(w)) ? `each hand-in: ${a.gap}` : `each hand-in, ${label(w)}: ${a.gap}`); return a; }
    const effects: Effect[] = [...(a.effects ?? []), ...(a.held ? [] : [{ kind: 'item', wcid: w, n: 1, consumed: false, ifMissing: true } as Effect])];
    addAll(effects);
    addCertain?.(effects.filter((e) => !(e.kind === 'item' && e.assumed === true)));
    return a;
  });
  if (gaps.length === 0) gaps.push(...wanted.filter((w) => held(w) < 1).map((w) => `each hand-in, ${label(w)}: used up getting another of the items`));
  if (gaps.length > 0) return leaf('gap', [], gaps);
  const handed = got.map((a, i): Effect => ({ kind: 'item', wcid: wanted[i], n: 1, consumed: true, ...(a.held ? { spend: true as const } : {}) }));
  return leaf('real', [...got.flatMap((a) => a.actions), shard(`goto npc ${npc}`), ...gives], got.flatMap((a) => notesOf(a)), true,
    [...got.flatMap((a) => a.effects ?? []), ...handed, ...wanted.map((w): Effect => ({ kind: 'item', wcid: eachHanded(npc, w), n: 1, consumed: false, ifMissing: true })),
      ...wanted.flatMap((w) => giveRewards(ctx, [npc], w))], got.flatMap((a) => setupOf(a)));
}

function planSingle(ctx: Ctx, c: Condition): Leaf {
  if ('stamp' in c) return planStamp(ctx, c.stamp, c.min);
  if ('stampCount' in c && ctx.opts.strict) return leaf('gap', [], [`stampCount ${c.stampCount} >= ${c.need}: no real path (strict plans never stamp)`]);
  if ('stampCount' in c) return leaf('shortcut', [stampSet(c.stampCount, c.need)], [], true, [stampEffect(c.stampCount, c.need)]);
  if ('hasItem' in c && ctx.opts.strict) {
    const n = c.count ?? 1;
    const got = acquire(ctx, c.hasItem, n);
    if (got.gap !== null) return leaf('gap', [], [got.gap]);
    return leaf('real', got.actions, notesOf(got), true, [...(got.effects ?? []), { kind: 'item', wcid: c.hasItem, n, consumed: false, ifMissing: true }], setupOf(got));
  }
  if ('hasItem' in c) {
    if (ctx.opts.pickups && (c.count ?? 1) === 1 && hasGroundSource(ctx.pb, c.hasItem)) {
      // The Phase 1 wait stays when the item also has a create or give source: that real path may deliver it while the wait runs, and ifMissing skips the pickup.
      const wait = (ctx.pb.items?.[String(c.hasItem)] ?? []).some((s) => s.kind === 'create' || s.kind === 'give');
      return leaf('shortcut', pickupActions(ctx, c.hasItem, shard(`give ${c.hasItem}`, true), { ifMissing: true, wait }), [], true, [{ kind: 'item', wcid: c.hasItem, n: 1, consumed: false, ifMissing: true }]);
    }
    return leaf('shortcut', [{ kind: 'wait', ms: HAS_ITEM_WAIT_MS }, shard(withCount(`give ${c.hasItem}`, c.count), true)], [], true, [{ kind: 'item', wcid: c.hasItem, n: c.count ?? 1, consumed: false, ifMissing: true }]);
  }
  if ('kill' in c && ctx.opts.strict) {
    const creature = killTarget(ctx.pb, c.kill);
    return leaf('kill', [...navtoTravel(`npc ${creature}`), { kind: 'fight', creature, count: c.need }]);
  }
  if ('kill' in c) return leaf('kill', [shard(withCount(`kill ${first(c.kill)}`, c.need))]);
  if ('talk' in c) {
    const npc = first(c.talk);
    return leaf('real', [shard(`goto npc ${npc}`), { kind: 'agent', op: 'walkUse', target: target(ctx.pb, npc) }]);
  }
  if ('handIn' in c && c.each === true) return planEachHandIn(ctx, Array.isArray(c.handIn) ? c.handIn : [c.handIn], c.npc);
  if ('handIn' in c) {
    const item = ctx.opts.strict ? handInItem(ctx, c.handIn, c.npc) : first(c.handIn);
    const npc = first(c.npc);
    if (ctx.opts.strict) {
      const got = acquire(ctx, item);
      if (got.gap !== null) return leaf('gap', [], [got.gap]);
      return leaf('real', [...got.actions, shard(`goto npc ${npc}`), { kind: 'agent', op: 'give', target: target(ctx.pb, npc), item: target(ctx.pb, item) }], notesOf(got), true, [...(got.effects ?? []), got.held ? { kind: 'item', wcid: item, n: 1, consumed: true, spend: true } : { kind: 'item', wcid: item, n: 1, consumed: true }, ...giveRewards(ctx, [npc], item)], setupOf(got));
    }
    return leaf('real', [shard(`give ${item}`), shard(`goto npc ${npc}`), { kind: 'agent', op: 'give', target: target(ctx.pb, npc), item: target(ctx.pb, item) }], [], true, [{ kind: 'item', wcid: item, n: 1, consumed: true }]);
  }
  if ('enter' in c) return planEnter(ctx, c.enter);
  if ('manual' in c) return leaf('skip', []);
  if ('allSteps' in c) return leaf('gap', [], ['allSteps is not a step condition']);
  if ('allOf' in c) {
    // Sequential, so a later leaf sees the items an earlier one acquires (strict `acquire` reads `ctx.held`).
    // A leaf is not planned once the step's own done condition already holds from the leaves before it (strict only): see `Ctx.satisfied`.
    const leaves: Leaf[] = [];
    let unplanned = 0;
    for (const x of c.allOf) {
      if (leaves.length > 0 && ctx.satisfied?.() === true) { unplanned = c.allOf.length - leaves.length; break; }
      const l = planCondition(ctx, x);
      ctx.note(l.effects);
      leaves.push(l);
    }
    if (unplanned > 0) leaves[leaves.length - 1] = { ...leaves[leaves.length - 1], notes: [...leaves[leaves.length - 1].notes, `${unplanned} later part${unplanned === 1 ? '' : 's'} of this allOf not planned: the step's own done condition already holds`] };
    const live = leaves.filter((l) => l.mode !== 'skip');
    const actions = leaves.flatMap((l) => l.actions);
    const notes = leaves.flatMap((l) => l.notes);
    const effects = leaves.flatMap((l) => l.effects);
    const setupItems = leaves.flatMap((l) => l.setupItems);
    if (live.length === 0) return leaf('skip', actions, notes, true, effects, setupItems);
    const worst = live.reduce((a, b) => (MODE_RANK[b.mode] < MODE_RANK[a.mode] ? b : a));
    const hunts = leaves.find((l) => l.hunts !== undefined)?.hunts;
    return { ...leaf(worst.mode, actions, notes, live.every((l) => l.organic), effects, setupItems), ...(hunts !== undefined ? { hunts } : {}) };
  }
  // anyOf: the single best leaf; the first of equals, except that a non-enter leaf beats an enter leaf of the same mode, then fewer setup gives, then a leaf
  // that spends an item already held, then a leaf with no kill to loot (see `leafBetter`).
  const leaves = c.anyOf.map((x) => planCondition(ctx, x));
  let best = leaves[0];
  for (const l of leaves.slice(1)) if (leafBetter(ctx.pb, l, best)) best = l;
  return best;
}

/** True when leaf `l` is strictly better than `best` for an anyOf: of two that can run and are alike in needing setup items, the one with no hunt (`Leaf.hunts`); else higher rank; else organic over enter; else fewer setup gives; else it spends an item already held; else it has no `fightLoot`. */
function leafBetter(pb: Playbook, l: Leaf, best: Leaf): boolean {
  const runs = (x: Leaf): boolean => x.mode !== 'gap' && x.mode !== 'skip';
  // A route that needs neither combining nor talking is kept over one that does, and combining over talking.
  if (runs(l) && runs(best) && newness(l) !== newness(best)) return newness(l) < newness(best);
  // Only between options alike in needing setup items: a hunting option must not lose to one a strict run passes on a given item.
  const given = (x: Leaf): boolean => x.setupItems.length > 0;
  if (runs(l) && runs(best) && given(l) === given(best) && (l.hunts === undefined) !== (best.hunts === undefined)) return l.hunts === undefined;
  if (leafRank(l) !== leafRank(best)) return leafRank(l) > leafRank(best);
  if (l.organic !== best.organic) return l.organic;
  if (l.setupItems.length !== best.setupItems.length) return l.setupItems.length < best.setupItems.length;
  return tieBetter(pb, l, best);
}

/**
 * Equal-rank tie-break: a leaf that spends an item already held beats one that does not; then an ITEM route with no `fightLoot` (the pack already holds what it
 * hands in, or it picks the item up from a sure ground source) beats one that kills for a drop. A `Use` / `walkUse` writer is not an item route: it stamps whatever its
 * emote stamps, so it never wins a tie on being kill-free, and a kill never loses one to it either (first of equals).
 */
function tieBetter(pb: Playbook, l: Leaf, best: Leaf): boolean {
  // Using a key up on a lock is not spending an item already held: it must not make a chest beat a route with no lock.
  const spends = (x: Leaf): boolean => x.effects.some((e) => e.kind === 'item' && e.spend === true && e.unlock !== true);
  if (spends(l) !== spends(best)) return spends(l);
  const kills = (x: Leaf): boolean => x.actions.some((a) => a.kind === 'fightLoot');
  // An item route hands in or picks up an item, with no kill: the pack holds it already (no actions, or a give of it: a Refuse writer's held item leaves no
  // `spend` effect, since the NPC returns it), or a pickup from a SURE ground source. A pickup from an untyped or non-ground generator is not one: it may be
  // a chest, and the kill it would replace is the known route. A leaf that only talks to an NPC (`walkUse`, `useItem`) is not one.
  const pickUps = (x: Leaf) => x.actions.filter((a) => a.kind === 'agent' && a.op === 'pickUp');
  const sure = (a: Action): boolean => a.kind === 'agent' && 'target' in a && hasSureGround(pb, a.target.wcid);
  const itemRoute = (x: Leaf): boolean => !kills(x) && pickUps(x).every(sure)
    && (x.actions.length === 0 || pickUps(x).length > 0 || x.actions.some((a) => a.kind === 'agent' && a.op === 'give'));
  if (kills(best) && itemRoute(l)) return true;
  return false;
}

/** How far a leaf goes beyond the routes a first pass has: 2 when it talks an item out of an NPC, 1 when it combines, else 0. */
function newness(l: Leaf): number {
  if (l.actions.some((a) => a.kind === 'agent' && a.op === 'walkUse' && a.talk !== undefined)) return 2;
  return l.actions.some((a) => a.kind === 'agent' && a.op === 'useOn') ? 1 : 0;
}

function isManualOnly(c: Condition): boolean {
  if ('manual' in c) return true;
  if ('allOf' in c) return c.allOf.every(isManualOnly);
  if ('anyOf' in c) return c.anyOf.every(isManualOnly);
  return false;
}

// ----------------------------------------------------------------------------------------------------------------------------------- steps

const NO_ASSERT: Assertion = { kind: 'none' };
const stepAssert = (guideId: string, stepId: string, state: 'done' | 'notdone'): Assertion => ({ kind: 'step', guideId, stepId, state });

function worstOf(modes: StepMode[]): StepMode {
  const live = modes.filter((m) => m !== 'skip');
  if (live.length === 0) return 'skip';
  return live.reduce((a, b) => (MODE_RANK[b] < MODE_RANK[a] ? b : a));
}

interface PlannedWithMeta {
  step: PlannedStep;
  manual: boolean;
  /** What the step's actions leave behind (a wrapped step: its live sub-steps' together). */
  effects: Effect[];
  /** Strict: items setup must give for this step. */
  setupItems: SetupItem[];
  /** Strict: `Leaf.hunts` of this step. */
  hunts?: number;
}

type Latches = (effects: Effect[]) => boolean;
type Held = (wcid: number) => number;

/** True when a leaf of `c` is a detector (kill, enter, talk, hand-in): its row is only written while the step is reachable. */
function hasDetector(c: Condition): boolean {
  if ('allOf' in c) return c.allOf.some(hasDetector);
  if ('anyOf' in c) return c.anyOf.some(hasDetector);
  return 'kill' in c || 'enter' in c || 'talk' in c || 'handIn' in c;
}

function planStep(pb: Playbook, guide: Guide, idx: number, opts: PlanOptions, latches: Latches, held: Held, heldCertain: Held = held): PlannedWithMeta {
  const gs = guide.steps[idx];
  const optional = gs.optional === true;
  const base = { id: gs.id, idx, optional };
  if (optional && !opts.includeOptional) {
    return { step: { ...base, mode: 'skip', actions: [], pre: NO_ASSERT, post: NO_ASSERT, note: 'optional (skipped)' }, manual: false, effects: [], setupItems: [] };
  }
  if (isManualOnly(gs.done)) {
    // The post assertion is filled in by planGuide once the next live step is known.
    return { step: { ...base, mode: 'skip', actions: [], pre: NO_ASSERT, post: NO_ASSERT, note: 'manual' }, manual: true, effects: [], setupItems: [] };
  }
  // What this step has acquired so far, on top of what the pack held when it began (see Ctx.note).
  const local = new Map<number, number>();
  const heldHere: Held = (wcid) => held(wcid) + (local.get(wcid) ?? 0);
  // The same, counting only what the plan has SEEN arrive (no `assumed` effect): the early stop of an allOf and the assert before a consumer read it.
  const localCertain = new Map<number, number>();
  const heldHereCertain: Held = (wcid) => heldCertain(wcid) + (localCertain.get(wcid) ?? 0);
  const noteAll = noteInto(local, heldHere);
  const noteCertain = noteInto(localCertain, heldHereCertain);
  const note = (effects: Effect[]): void => { noteAll(effects); noteCertain(effects.filter((e) => !(e.kind === 'item' && e.assumed === true))); };
  const alreadyDone = packSatisfies(gs.done, held);
  // Stop early only on certain satisfaction: the done condition holds from items seen to arrive, or it is an anyOf (any ONE of the items ends it).
  const satisfied = opts.strict === true ? (): boolean => !alreadyDone && (packSatisfies(gs.done, heldHereCertain) || ('anyOf' in gs.done && packSatisfies(gs.done, heldHere))) : undefined;
  const ctx: Ctx = { pb, guide, setsGuide: guide, step: gs, gotoStepId: gs.id, hasPlace: stepHasPlace(gs), latches, held: heldHere, note, ...(satisfied !== undefined ? { satisfied } : {}), ...(opts.strict === true ? { heldCertain: heldHereCertain } : {}), opts };
  const notes: string[] = [];
  let sub: PlannedStep[] | undefined;
  let mode: StepMode | null = null;
  let actions: Action[] = [];
  let effects: Effect[] = [];
  let setupItems: SetupItem[] = [];
  let hunts: number | undefined;
  let doneEarlier = false;

  const wrap = gs.guide !== undefined ? expandWrapped(pb, guide, gs, opts, latches, heldHere, note, satisfied, heldHereCertain) : null;
  if (wrap !== null && 'sub' in wrap) {
    const live = wrap.sub.filter((s) => s.step.mode !== 'skip');
    if (live.length > 0) {
      sub = wrap.sub.map((s) => s.step);
      mode = worstOf(live.map((s) => s.step.mode));
      live.forEach((s, i) => {
        if (i > 0 && s.detector) actions.push({ kind: 'wait', ms: SUBSTEP_WAIT_MS });
        actions.push(...s.step.actions);
        effects.push(...s.effects);
        setupItems.push(...s.setupItems);
        hunts ??= s.hunts;
      });
      notes.push(`wraps ${gs.guide!.id} through ${gs.guide!.through}`);
    } else notes.push(`wrapped guide ${gs.guide!.id} has no live step through ${gs.guide!.through}`);
  } else if (wrap !== null) notes.push(wrap.missing);
  if (mode === null) {
    const l = planCondition(ctx, gs.done);
    mode = l.mode;
    actions = l.actions;
    effects = l.effects;
    setupItems = l.setupItems;
    hunts = l.hunts;
    doneEarlier = l.doneEarlier === true;
    notes.push(...l.notes);
  }
  if (opts.travel) actions = travelize(actions, opts.strict === true);
  const step: PlannedStep = { ...base, mode, actions, pre: doneEarlier ? NO_ASSERT : stepAssert(guide.id, gs.id, 'notdone'), post: stepAssert(guide.id, gs.id, 'done') };
  if (hasAgentOp(actions, 'travel')) step.travel = true;
  if (hasAgentOp(actions, 'pickUp')) step.pickup = true;
  if (sub !== undefined) step.sub = sub;
  if (notes.length > 0) step.note = notes.join('; ');
  return { step, manual: false, effects, setupItems, ...(hunts !== undefined ? { hunts } : {}) };
}

interface PlannedSub {
  step: PlannedStep;
  effects: Effect[];
  setupItems: SetupItem[];
  detector: boolean;
  hunts?: number;
}

/**
 * The `Ctx.note` of one step: item effects a leaf leaves behind are added to `local` (what the step has acquired so far), a `spend` is taken off it,
 * and an `ifMissing` effect tops the count up to `n`. Consumed items (handed away again in the same leaf) net to nothing.
 */
function noteInto(local: Map<number, number>, heldHere: Held): (effects: Effect[]) => void {
  return (effects) => {
    for (const e of effects) {
      if (e.kind !== 'item') continue;
      const have = heldHere(e.wcid);
      if (e.spend) local.set(e.wcid, (local.get(e.wcid) ?? 0) - Math.min(e.n, have));
      else if (e.consumed) continue;
      else local.set(e.wcid, (local.get(e.wcid) ?? 0) + (e.ifMissing ? Math.max(0, e.n - have) : e.n));
    }
  };
}

/** The inner guide's steps up to `through`, planned as unasserted sub-steps; or why that is not possible. */
function expandWrapped(pb: Playbook, outer: Guide, wrapper: GuideStep, opts: PlanOptions, latches: Latches, held: Held, note: (effects: Effect[]) => void, satisfied?: () => boolean, heldCertain?: Held): { sub: PlannedSub[] } | { missing: string } {
  const link = wrapper.guide!;
  const inner = pb.guides[link.id];
  if (inner === undefined) return { missing: `wrapped guide ${link.id} is not in the playbook` };
  const through = inner.steps.findIndex((s) => s.id === link.through);
  if (through < 0) return { missing: `wrapped guide ${link.id} has no step ${link.through}` };
  const sub: PlannedSub[] = [];
  for (let i = 0; i <= through; i++) {
    const is = inner.steps[i];
    const optional = is.optional === true;
    const id = `${wrapper.id}/${is.id}`;
    const common = { id, idx: i, optional, pre: NO_ASSERT, post: NO_ASSERT };
    if (optional && !opts.includeOptional) {
      sub.push({ step: { ...common, mode: 'skip', actions: [], note: 'unasserted' }, effects: [], setupItems: [], detector: false });
      continue;
    }
    // Rows for a wrapped guide live under the wrapper, so `goto step` can only name the wrapper step (README D2); lint gives it a pin.
    const ctx: Ctx = { pb, guide: outer, setsGuide: inner, step: is, wrapper, gotoStepId: wrapper.id, hasPlace: stepHasPlace(is) || stepHasPlace(wrapper), latches, held, note, ...(satisfied !== undefined ? { satisfied } : {}), ...(opts.strict === true && heldCertain !== undefined ? { heldCertain } : {}), opts };
    const l = planCondition(ctx, is.done);
    note(l.effects);
    sub.push({ step: { ...common, mode: l.mode, actions: opts.travel ? travelize(l.actions, opts.strict === true) : l.actions, note: ['unasserted', ...l.notes].join('; ') }, effects: l.effects, setupItems: l.setupItems, detector: hasDetector(is.done), ...(l.hunts !== undefined ? { hunts: l.hunts } : {}) });
  }
  return { sub };
}

// ------------------------------------------------------------------------------------------------------------------------------------ setup

/** Actions that satisfy `requires` (the run-start gate): stamp leaves set, hasItem leaves given. Leaves the shard cannot write are skipped with a note. */
function planRequires(conds: Condition[], notes: string[]): { actions: Action[]; effects: Effect[] } {
  const actions: Action[] = [];
  const effects: Effect[] = [];
  const walk = (c: Condition): void => {
    if ('stamp' in c) {
      actions.push(stampSet(c.stamp, c.min));
      effects.push(stampEffect(c.stamp, c.min ?? 1));
    } else if ('stampCount' in c) {
      actions.push(stampSet(c.stampCount, c.need));
      effects.push(stampEffect(c.stampCount, c.need));
    } else if ('hasItem' in c) {
      actions.push(shard(withCount(`give ${c.hasItem}`, c.count)));
      effects.push({ kind: 'item', wcid: c.hasItem, n: c.count ?? 1, consumed: false });
    } else if ('allOf' in c) c.allOf.forEach(walk);
    else if ('anyOf' in c) walk(c.anyOf[0]);
    else notes.push(`requires: cannot set up ${Object.keys(c)[0]}`);
  };
  conds.forEach(walk);
  return { actions, effects };
}

// ---------------------------------------------------------------------------------------------------------------------------------- guides

/** `latched`: a step's pre assertion had to be dropped because an earlier action satisfies it early, so the guide cannot report `full`. */
export function classifyGuide(steps: ReadonlyArray<Pick<PlannedStep, 'mode'>>, latched = false, strict = false): GuideMode {
  const live = steps.filter((s) => s.mode !== 'skip');
  // A strict plan with a gap is never run: it is `partial-gap` even when no other step is real (the gap names what is missing).
  if (strict && live.some((s) => s.mode === 'gap')) return 'partial-gap';
  if (!live.some((s) => s.mode === 'real' || s.mode === 'kill')) return 'none';
  if (live.some((s) => s.mode === 'gap')) return 'partial-gap';
  if (latched || live.some((s) => s.mode === 'shortcut')) return 'wired';
  return 'full';
}

/** Turns a step that uses a part taken behind a lock with no key (by any step) into a gap that names the container and its keys: the runner could not open it. */
function gapShutParts(pb: Playbook, steps: PlannedStep[]): void {
  const shut = new Map<number, TakeFrom>();
  for (const a of steps.flatMap((st) => st.actions)) if (a.kind === 'takeFrom' && (a as TakeFrom)[UNKEYED] === true) shut.set(a.item.wcid, a);
  if (shut.size === 0) return;
  const named = (w: number): string => `${w}${target(pb, w).name ? ` "${target(pb, w).name}"` : ''}`;
  for (const st of steps) {
    const takes = st.actions.flatMap((a) => (a.kind === 'agent' && a.op === 'useOn' ? [a.item?.wcid, a.target.wcid] : [])).map((w) => shut.get(w ?? 0));
    const why = [...new Set(takes.flatMap((t) => (t === undefined ? [] : [
      `recipe part ${named(t.item.wcid)} is behind takeFrom ${named(t.container.wcid)}: locked and ${t.lock?.keys?.length ? `no key is held or planned (keys ${t.lock.keys.map(named).join(', ')})` : 'no key is listed'}`,
    ])))];
    if (why.length === 0) continue;
    st.mode = 'gap';
    st.actions = [];
    st.note = why.join('; ');
  }
}

/** True when the playbook marks any item as had by talking; cached per playbook (an older export marks none). */
const talkCache = new WeakMap<Playbook, boolean>();
function marksTalk(pb: Playbook): boolean {
  let marked = talkCache.get(pb);
  if (marked === undefined) {
    marked = [pb.items, pb.partSources, pb.keySources].some((m) => Object.values(m ?? {}).some((list) => list.some((s) => s.talk === true)));
    talkCache.set(pb, marked);
  }
  return marked;
}

export function planGuide(pb: Playbook, guideId: string, options: PlanOptions = {}): Plan {
  // Two passes, so combining can only ever fill a gap: a guide that plans with no gap today is returned as planned without it. The second pass replaces a plan
  // with gaps when it leaves no more of them (its gap notes also say why an item could not be made).
  const plain = planOnce(pb, guideId, { ...options, combine: false });
  const gaps = (p: Plan): number => p.steps.filter((s) => s.mode === 'gap').length;
  if (options.strict !== true || (pb.recipes === undefined && !marksTalk(pb)) || gaps(plain) === 0) return plain;
  const combined = planOnce(pb, guideId, { ...options, combine: true, talk: true });
  return gaps(combined) <= gaps(plain) ? combined : plain;
}

function planOnce(pb: Playbook, guideId: string, options: PlanOptions): Plan {
  const guide = pb.guides[guideId];
  if (guide === undefined) throw new Error(`guide ${guideId} is not in the playbook`);
  const strict = options.strict === true;
  // Without `items` every unsourced item looks sourceless and would be given in setup: a strict plan on such a playbook proves nothing.
  if (strict && (pb.schema < 2 || pb.items === undefined)) throw new Error('strict planning needs a schema 2 playbook with items (this one has none: every item would be given in setup)');
  const opts: PlanOptions = strict ? { ...options, travel: true, pickups: true, includeOptional: true } : options;
  const notes: string[] = [];

  const req = planRequires(guide.requires, notes);
  const setup: Action[] = [shard(`reset quests ${guide.id}`), shard('reset inv'), ...req.actions];
  const reloadAt = setup.length - req.actions.length; // right after `reset inv`
  // Strict: a weapon the character can use, when the runner supplied one. Setup is the only place a strict plan gives anything; the items nothing in the
  // playbook sources (`setupItems`) are added after the steps are planned, before the goto.
  if (strict && opts.weaponWcid !== undefined) setup.push(shard(`give ${opts.weaponWcid}`));
  const setupTail: Action[] = [];
  if (guide.untrackOnLeave || strict) {
    // Strict: the server answers `goto step` for a step with no place (no pin, npc or one coordinate pair) with `ERR noplacement`, which fails the setup. Such a
    // guide starts at its giver when it has one, and where the character stands when it has none. (A non-strict untrackOnLeave goto is left as it was.)
    const first = guide.steps[0];
    if (!strict || stepHasPlace(first)) setupTail.push(shard(`goto step ${guide.id} ${first.id}`));
    else if (guide.giver != null) setupTail.push(shard(`goto npc ${guide.giver.wcid}`));
  }
  setupTail.push(shard(`track ${guide.id}`));

  // Plan the steps in order, tracking what the setup and the earlier steps leave behind, so a stamp writer whose side effects (a Refuse writer keeps
  // the item) would satisfy a later step early is passed over for another writer.
  const retained = emptyState();
  applyEffects(retained, req.effects, false);
  const held: Held = (wcid) => retained.items.get(wcid) ?? 0;
  // The pack as the plan has SEEN it: the same effects without the assumed ones (an NPC's reward credited after a hand-in).
  const retainedCertain = emptyState();
  applyEffects(retainedCertain, req.effects, false);
  const heldCertain: Held = (wcid) => retainedCertain.items.get(wcid) ?? 0;
  const planned: PlannedWithMeta[] = [];
  for (let i = 0; i < guide.steps.length; i++) {
    const latches: Latches = (effects) => {
      const after = cloneState(retained);
      applyEffects(after, effects, true);
      return newHits(guide, i + 1, retained, after).length > 0;
    };
    const p = planStep(pb, guide, i, opts, latches, held, heldCertain);
    planned.push(p);
    applyEffects(retained, p.effects, false);
    applyEffects(retainedCertain, p.effects.filter((e) => !(e.kind === 'item' && e.assumed === true)), false);
  }

  // A manual step is done only once a later step is: defer its post assertion to the next step that is not skipped.
  planned.forEach((p, i) => {
    if (!p.manual) return;
    const next = planned.slice(i + 1).find((q) => q.step.mode !== 'skip');
    p.step.post = { kind: 'deferred', guideId: guide.id, stepId: p.step.id, until: next ? next.step.id : null };
  });

  // Latch post-pass (README "Step latches"). Walk the sources in order: the setup, then each live step. When a source's effects make a later REQUIRED
  // step j hold, that step latches at once and every required step before it reads done too, so their `pre ... notdone` could never pass. Those
  // pre assertions are dropped, noted `latched-by:<source>`, and the guide cannot be `full`. (The setup is checked against every step, a step against
  // the steps after it.)
  let latched = false;
  const flag = (from: number, j: number, source: string): void => {
    for (let i = from; i <= j; i++) {
      const st = planned[i].step;
      if (planned[i].manual || st.optional || st.mode === 'skip' || st.pre.kind === 'none') continue;
      st.pre = NO_ASSERT;
      st.note = [st.note, `latched-by:${source}`].filter((x) => x).join('; ');
      latched = true;
    }
  };
  const seen = emptyState();
  const sources: Array<{ from: number; source: string; effects: Effect[] }> = [{ from: 0, source: 'setup', effects: req.effects }];
  planned.forEach((p, i) => sources.push({ from: i + 1, source: p.step.id, effects: p.step.mode === 'skip' ? [] : p.effects }));
  for (const src of sources) {
    const after = cloneState(seen);
    applyEffects(after, src.effects, true);
    for (const j of newHits(guide, src.from, seen, after)) flag(src.from, j, src.source);
    applyEffects(seen, src.effects, false);
  }
  if (latched) notes.push('latch: an earlier action satisfies a later step early, see the latched-by notes');

  const steps = planned.map((p) => p.step);
  if (strict) {
    gapShutParts(pb, steps);
    for (const st of steps) {
      if (st.mode !== 'gap') continue;
      // A wrapped step's reason lives in its sub-steps: name each gap sub-step with its own note.
      const gaps = (st.sub ?? []).filter((x) => x.mode === 'gap');
      if (gaps.length === 0) notes.push(`strict gap at step ${st.id}: ${st.note ?? 'no real path'}`);
      else for (const g of gaps) notes.push(`strict gap at step ${g.id}: ${(g.note ?? 'no real path').replace(/^unasserted; ?/, '')}`);
    }
  }
  const setupItems = planned.flatMap((p) => p.setupItems);
  if (options.reloadLb === true && strict) {
    const reload = reloadLandblocks(pb, guide, steps.flatMap((st) => st.actions));
    if (reload !== null) {
      const chunks: Action[] = [];
      for (let i = 0; i < reload.length; i += MAX_RELOAD_LB) chunks.push(shard(`reload lb ${reload.slice(i, i + MAX_RELOAD_LB).join(',')}`));
      setup.splice(reloadAt, 0, ...chunks);
    }
  }
  if (strict) for (const it of setupItems) setup.push(shard(`give ${it.wcid}`));
  setup.push(...setupTail);
  const hunted = planned.find((p) => p.hunts !== undefined)?.hunts;
  const parked = hunted === undefined ? {} : { parked: parkedReason(pb.weenies[String(hunted)]?.name ?? `wcid ${hunted}`) };
  return { ...parked, guideId: guide.id, tier: guide.tier, setup, steps, mode: classifyGuide(steps, latched, strict), final: { kind: 'guide', guideId: guide.id, state: 'complete' }, notes, ...(strict ? { setupItems } : {}) };
}

// ---------------------------------------------------------------------------------------------------------------------------- reload landblocks

/** The most landblocks one `reload lb` takes (WaffleACE #2736 answers `ERR badargs` above it): a longer list is several actions. */
export const MAX_RELOAD_LB = 16;

/** `navto|goto item W`: the item wcid a shard verb walks to to pick up. */
function itemVerbWcid(verb: string): number | null {
  const m = /^(?:navto|goto) item (\d+)$/.exec(verb.trim());
  return m === null ? null : Number(m[1]);
}

/** WeenieType numbers of the people a guide talks to or hands items to (ACE WeenieType: Creature 10, Vendor 12): they do not die or move, so they need no reset. */
const PEOPLE_TYPES: ReadonlySet<number> = new Set([10, 12]);

/**
 * The landblocks (4 hex digits, upper case, sorted) a plan resets, or null when there is nothing to reload. What a reload is for is what an earlier attempt can have changed:
 * things that die (a creature the plan kills: a `fight` or `fightLoot` creature and candidates, an `attack` target), things that move or are taken (an item it picks up: `navto|goto item`,
 * a `pickUp` target) and objects it works (a `walkUse` target whose playbook weenie is known and is not a person: a lever, door, chest). Their baked spawn rows (`pb.spawns`, the guide's
 * realm only) give the landblocks. Talk and give NPCs add nothing (a reload empties a landblock and refills it over the following ticks, which would race a talk step in a town).
 * The landblocks of every `landblockSets` entry named by a `goto|navto set <guide> <key>` action are included. Null for a guide in a realm other than 0 (the verb reloads the base world only).
 */
export function reloadLandblocks(pb: Playbook, guide: Guide, actions: readonly Action[]): string[] | null {
  const realm = guide.realm ?? 0;
  if (realm !== 0) return null;
  const wcids = new Set<number>();
  const sets: Array<{ guideId: string; key: string }> = [];
  for (const a of actions) {
    if (a.kind === 'shard') {
      const item = itemVerbWcid(a.verb);
      if (item !== null) wcids.add(item);
      const m = /^(?:navto|goto) set (\S+) (\S+)$/.exec(a.verb.trim());
      if (m !== null) sets.push({ guideId: m[1], key: m[2] });
    } else if (a.kind === 'fight') wcids.add(a.creature);
    else if (a.kind === 'fightLoot') { wcids.add(a.creature); for (const c of a.candidates ?? []) wcids.add(c.creature); }
    else if (a.kind === 'takeFrom') { wcids.add(a.container.wcid); wcids.add(a.item.wcid); }
    else if (a.kind === 'agent' && (a.op === 'pickUp' || a.op === 'attack')) { wcids.add(a.target.wcid); for (const c of a.candidates ?? []) wcids.add(c.wcid); }
    else if (a.kind === 'agent' && a.op === 'walkUse') {
      const objects = [a.target, ...(a.candidates ?? [])].filter((t) => { const type = pb.weenies[String(t.wcid)]?.type; return type !== undefined && !PEOPLE_TYPES.has(type); });
      for (const t of objects) wcids.add(t.wcid);
    }
  }
  const out = new Set<string>();
  for (const w of wcids) {
    for (const sp of pb.spawns?.[String(w)] ?? []) {
      if (sp.realm !== realm) continue;
      const m = /^0x([0-9a-fA-F]{8})$/.exec(sp.cell);
      if (m !== null) out.add(m[1].slice(0, 4).toUpperCase());
    }
  }
  for (const { guideId, key } of sets) {
    for (const lb of pb.guides[guideId]?.landblockSets[key] ?? []) {
      const m = /^(?:0x)?([0-9a-fA-F]{4})$/.exec(lb);
      if (m !== null) out.add(m[1].toUpperCase());
    }
  }
  return out.size === 0 ? null : [...out].sort();
}

// ------------------------------------------------------------------------------------------------------------------------------- selection

export interface Selection {
  ids?: string[];
  all?: boolean;
  tier?: GuideTier;
}

/** The guide ids a selection names, sorted for `all` and `tier`, in the given order for `ids`. Throws on an unknown id. */
export function selectGuides(pb: Playbook, sel: Selection): string[] {
  if (sel.ids !== undefined) {
    const unknown = sel.ids.filter((id) => pb.guides[id] === undefined);
    if (unknown.length > 0) throw new Error(`not in the playbook: ${unknown.join(', ')}`);
    return [...sel.ids];
  }
  const ids = Object.keys(pb.guides).sort();
  if (sel.tier !== undefined) return ids.filter((id) => pb.guides[id].tier === sel.tier);
  if (sel.all) return ids;
  throw new Error('select guides with ids, all or tier');
}

export function planGuides(pb: Playbook, ids: string[], opts: PlanOptions = {}): Plan[] {
  return ids.map((id) => planGuide(pb, id, opts));
}

// --------------------------------------------------------------------------------------------------------------------------------- coverage

export interface CoverageRow {
  guideId: string;
  tier: GuideTier;
  mode: GuideMode;
  steps: number;
  counts: Record<StepMode, number>;
  /** The plan is parked (`Plan.parked`): a run skips it, whatever its mode and counts say. */
  parked?: true;
  /** Steps with a travel route (only present when the plan was made with `travel`). */
  travel?: number;
  /** Steps with a ground pickup (only present when the plan was made with `pickups`). */
  pickups?: number;
}

export function coverageRow(plan: Plan): CoverageRow {
  return coverageRowFor(plan, {});
}

/**
 * `coverageRow` plus the travel / pickups counts. `opts` are the options the plan was made with: a column exists only for the mode that was on, so the
 * default table is unchanged. (A separate function, not an optional second parameter of `coverageRow`, because `plans.map(coverageRow)` would pass it the index.)
 */
export function coverageRowFor(plan: Plan, opts: PlanOptions): CoverageRow {
  const counts: Record<StepMode, number> = { real: 0, kill: 0, shortcut: 0, skip: 0, gap: 0 };
  for (const s of plan.steps) counts[s.mode]++;
  const row: CoverageRow = { guideId: plan.guideId, tier: plan.tier, mode: plan.mode, steps: plan.steps.length, counts };
  if (plan.parked !== undefined) row.parked = true;
  if (opts.travel) row.travel = plan.steps.filter((s) => s.travel === true).length;
  if (opts.pickups) row.pickups = plan.steps.filter((s) => s.pickup === true).length;
  return row;
}

// ------------------------------------------------------------------------------------------------------------------------------- rendering

export function describeAction(a: Action): string {
  switch (a.kind) {
    case 'shard':
      return `shard ${a.verb}${a.ifMissing ? ' (if missing)' : ''}`;
    case 'wait':
      return `wait ${a.ms}ms`;
    case 'fight':
      return `fight ${a.creature} x${a.count}`;
    case 'fightLoot':
      if (a.candidates !== undefined) return `fightLoot one of ${a.candidates.map((c) => c.creature).join(', ')} for ${a.item} (cap ${a.candidates.map((c) => c.cap).join(' | ')} by the picked one)`;
      return `fightLoot ${a.creature} for ${a.item} (cap ${a.cap})`;
    case 'buy':
      return `buy ${a.item.wcid}${a.item.name ? ` "${a.item.name}"` : ''} from ${a.candidates !== undefined ? `one of ${a.candidates.map((c) => c.wcid).join(', ')}` : `${a.target.wcid}${a.target.name ? ` "${a.target.name}"` : ''}`}`;
    case 'takeFrom':
      return `takeFrom ${a.container.wcid}${a.container.name ? ` "${a.container.name}"` : ''} the item ${a.item.wcid}${a.item.name ? ` "${a.item.name}"` : ''}${a.lock === undefined ? '' : ` (${a.lock.locked ? 'locked' : 'unlocked'}${a.lock.resistLockpick !== undefined ? `, pick ${a.lock.resistLockpick}` : ''}${a.lock.keys !== undefined ? `, keys ${a.lock.keys.join('/')}` : ''})`}${a.expectStamp !== undefined ? ` (expects stamp ${a.expectStamp})` : ''}`;
    case 'agent': {
      if (a.op === 'travel') {
        const inSet = a.arriveIn === undefined ? '' : ` [arrive in landblocks ${a.arriveIn.map((n) => `0x${n.toString(16).toUpperCase().padStart(4, '0')}`).join(',')}]`;
        return a.fallback === undefined ? `agent travel (${a.timeoutMs}ms)${inSet}` : `agent travel (${a.timeoutMs}ms) [fallback: ${describeAction(a.fallback)}]${inSet}`;
      }
      const fb = `${a.ifMissing ? ' (if missing)' : ''}${a.expectStamp !== undefined ? ` (expects stamp ${a.expectStamp})` : ''}${a.fallback ? ` [fallback: ${describeAction(a.fallback)}]` : ''}`;
      const t = a.candidates !== undefined
        ? `one of ${a.candidates.map((c) => c.wcid).join(', ')}${a.target.name ? ` "${a.target.name}"` : ''}`
        : `${a.target.wcid}${a.target.name ? ` "${a.target.name}"` : ''}`;
      if (a.talk !== undefined) return `agent ${a.op} ${t} for item ${a.talk.item}${a.talk.question !== undefined ? ' (answer Yes)' : ''}`;
      if (a.op === 'useOn' && a.item && a.result) return `agent useOn ${a.item.wcid}${a.item.name ? ` "${a.item.name}"` : ''} on ${t} makes ${a.result.wcid}${a.result.name ? ` "${a.result.name}"` : ''}${(a.need ?? 1) > 1 ? ` x${a.need}` : ''}`;
      if (a.item) return `agent ${a.op} ${a.item.wcid}${a.item.name ? ` "${a.item.name}"` : ''} -> ${t}${fb}`;
      return `agent ${a.op} ${t}${fb}`;
    }
  }
}

/** The `/test` verb that checks an assertion, or null when it is not a direct check (none, deferred). */
export function assertionVerb(a: Assertion): string | null {
  switch (a.kind) {
    case 'step':
      return `assert step ${a.guideId} ${a.stepId} ${a.state}`;
    case 'guide':
      return `assert guide ${a.guideId} complete`;
    default:
      return null;
  }
}

export function describeAssertion(a: Assertion): string {
  if (a.kind === 'none') return '-';
  if (a.kind === 'deferred') return `deferred: ${a.stepId} is done once ${a.until === null ? 'the guide completes' : `step ${a.until} is done`}`;
  return assertionVerb(a)!;
}

/** A plan as indented text lines (the golden format). */
export function planLines(plan: Plan): string[] {
  const out: string[] = [`${plan.guideId} tier=${plan.tier} mode=${plan.mode}`];
  if (plan.parked !== undefined) out.push(`  ${plan.parked}`);
  out.push('  setup:');
  for (const a of plan.setup) out.push(`    ${describeAction(a)}`);
  const stepLines = (s: PlannedStep, pad: string): void => {
    out.push(`${pad}[${s.idx}] ${s.id} ${s.mode}${s.optional ? ' optional' : ''}${s.note ? `  (${s.note})` : ''}`);
    out.push(`${pad}    pre  ${describeAssertion(s.pre)}`);
    for (const a of s.actions) out.push(`${pad}    ${describeAction(a)}`);
    out.push(`${pad}    post ${describeAssertion(s.post)}`);
    for (const x of s.sub ?? []) stepLines(x, `${pad}    `);
  };
  for (const s of plan.steps) stepLines(s, '  ');
  out.push(`  final ${describeAssertion(plan.final)}`);
  for (const n of plan.notes) out.push(`  note: ${n}`);
  return out;
}

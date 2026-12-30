/**
 * Playbook v1 (schema 2 adds `carriers` and `items`, below): the file an ACE exporter writes for the quest-playtest runner (the contract is fixed by the exporter; this module only reads it).
 *
 *   { "schema": 1, "guidesSha": "<16 hex>",
 *     "guides":  { "<guideId>": <the guide JSON exactly as in Content/quest-guides/<id>.json> },
 *     "dropped": [ { "file": "...", "reason": "..." } ],
 *     "writers": { "<stamp name lowercased>": [ { "wcid", "trigger", "itemWcid", "itemName" } ] },
 *     "weenies": { "<wcid>": { "type": <WeenieType number>, "name": "..." | null } }   (not every wcid is present),
 *     schema 2 only: "carriers": { "<stamp lowercased>": [<itemWcid>] }, "items": { "<wcid>": [ { "kind": ..., ... } ],
 *     optional (schema stays 2; absent in an older playbook): "pickupQuests": { "<itemWcid>": "<quest the item's pickup stamps>" },
 *     "leverDoors": { "<door guid>": { "wcid", "reset", "openers": [ { "guid", "wcid", "kind": "use"|"walk", "cell", "x", "y", "z", "via": [guid] } ], "skipped" }
 *     | { "leafOf": <parent door guid> } },
 *     "spawns": { "<wcid>": [ { "cell": "0x01E2012F", "x", "y", "z", "realm", "via": "direct"|"generator", "gen"?: <generator wcid>, "respawnS"?: <seconds> } ] } }
 *
 * `randomSpawns` is optional (an older playbook has none): the wcids (creatures and objects) with no fixed place, spawned only by a world `encounter` spot that rolls one of several. A strict
 * plan whose only way on is to walk to one is `parked` (planner.ts `huntOnly`) and a run records it skipped.
 * `spawns` is optional (an older playbook has none and plays exactly as before): every place a creature or NPC of that wcid appears in the world, `cell` the obj_Cell_Id
 * as a hex string and `x`, `y`, `z` landblock-local metres (the frame of `leverDoors` openers), so a run walks there with its own walker (spawn-walk.ts). `respawnS` (optional, seconds) is the WORST-CASE time until the creature is back
 * after it died (generator delay plus regeneration interval); it is absent when unknown and when the creature never respawns, and absent means no wait.
 * A spawn may carry `eventOnly: true` (WaffleACE #2798): it exists only while a world event runs and is in the file because its creature has no other spawn. A run prefers live spawns (planner.ts `rankDroppers`, spawn-walk.ts `spawnPool`, `liveNavto`) and walks to an event-only one only when no live one exists.
 * `containers` is optional (an older playbook has none): the lock of each container that holds an item, `{ "<wcid>": { "locked": true, "resistLockpick"?: 150, "keys"?: [<key wcid>] } }`. A container is the `source` of a
 * `generated` item source whose `"where"` has the Contain bit (8) and neither Specific (4) nor Scatter (2), ACE's order (the generator profile creates the item INSIDE it, a chest's contents); any other `generated` source is a ground item. The planner walks to the
 * container's `spawns` entry and takes the item out (`takeFrom`); the lock is a hint for the report, the server's answer decides.
 * The guide schema is `Content/quest-guides/README.md` in ACE. This file types and validates the part a planner reads (ids, steps, conditions,
 * pins, landblock sets, requires, untrackOnLeave, tier). Keys the planner never reads are not checked, because the ACE server is the authority
 * on the full schema and a playbook only holds guides that already loaded there.
 *
 * `parsePlaybook` / `validatePlaybook` are pure. `loadPlaybookFile` is the only function here that touches the disk.
 */
import { readFileSync } from 'node:fs';

// ---------------------------------------------------------------------------------------------------------------------------------- types

/** A wcid, or a list of wcids (kill / handIn / talk accept either). */
export type WcidOrList = number | number[];

/** The closed set of guide conditions (README "Conditions"), as parsed. A leaf has exactly one of these keys (plus its modifiers). */
export type Condition =
  | { stamp: string; min?: number }
  | { stampCount: string; need: number }
  | { hasItem: number; count?: number }
  | { allOf: Condition[] }
  | { anyOf: Condition[] }
  | { manual: true }
  | { kill: WcidOrList; need: number }
  | { enter: string }
  /** A list means any one of its items; with `each`, every one of them, given one at a time (README "Each item handed in"). */
  | { handIn: WcidOrList; npc: WcidOrList; each?: boolean }
  | { talk: WcidOrList }
  | { allSteps: true };

/** A step location: a placed object by wcid, a set-relative cell, or an absolute cell. */
export type Pin =
  | { wcid: number }
  | { set: string; cell: string; x: number; y: number; z: number }
  | { cell: string; x: number; y: number; z: number; realm?: number };

/** One part of a step whose `done` is an allOf: part i is child i. */
export interface GuidePart {
  id: string;
  text: string;
  npc?: number;
  pin?: Pin;
  via?: Pin[];
}

export interface GuideStep {
  id: string;
  text: string;
  done: Condition;
  npc?: number;
  pin?: Pin;
  via?: Pin[];
  parts?: GuidePart[];
  optional?: boolean;
  bypassable?: boolean;
  guided?: boolean;
  /** A wrapped step: the inner guide's steps up to and including `through` are its sub-steps. */
  guide?: { id: string; through: string };
}

export type GuideTier = 'A' | 'B' | 'C';

export interface Guide {
  id: string;
  title: string;
  tier: GuideTier;
  giver?: { wcid: number; name?: string } | null;
  requires: Condition[];
  landblockSets: Record<string, string[]>;
  untrackOnLeave?: string | null;
  realm?: number;
  steps: GuideStep[];
  complete: Condition;
}

export interface Writer {
  wcid: number;
  /** The emote trigger kind: `Use`, `Give`, `Refuse`, `Portal`, `Death`, `PickUp`, `Wield`, ... */
  trigger: string;
  itemWcid: number | null;
  itemName: string | null;
}

export interface WeenieInfo {
  type: number;
  /** A display name, or null (the exporter never sends the internal class name, and may not know every wcid). */
  name: string | null;
}

/**
 * One way to obtain an item (schema 2). Known kinds: create{source,destination}, placed{landblock}, generated{source}, treasure{source,profile},
 * give{source, for?} (`for`: the item whose hand-in to `source` earns this one; absent when no hand-in is known to), recipe{recipe}; any other kind is passed through as {kind, detail}. Only `kind` is validated.
 */
export interface ItemSource {
  kind: string;
  [field: string]: unknown;
}

/** ACE RegenLocationType.Contain: a generator profile with this bit creates its item INSIDE the generator (a chest's contents), not on the ground. */
export const REGEN_CONTAIN = 0x08;
/** ACE RegenLocationType.Scatter (2) | Specific (4): GeneratorProfile.Spawn checks Specific, then Scatter, then Contain, so a profile with either of those bits spawns its item on the ground, Contain or not. */
export const REGEN_GROUND = 0x06;

/** A `generated` source whose profile puts the item inside the generator (the export's `where` has the Contain bit and neither Specific nor Scatter: ACE's order, so Contain|Specific = 12 is on the ground): the item is taken out of a container, not picked up. */
export const isContainerSource = (s: ItemSource): boolean => s.kind === 'generated' && typeof s.where === 'number' && Number.isInteger(s.where) && (s.where & REGEN_CONTAIN) !== 0 && (s.where & REGEN_GROUND) === 0;

/** A source a player can walk to and pick up from the ground: a placed object or a generator's spawn that does not hold the item inside itself. */
export const isGroundSource = (s: ItemSource): boolean => s.kind === 'placed' || (s.kind === 'generated' && !isContainerSource(s));

/**
 * One crafting recipe as the exporter lists it (optional `recipes`, keyed by the recipe id of a `{ kind: 'recipe' }` source). Either a recipe that CANNOT FAIL, with
 * `pairs` of [item used, item it is used on] (both pack items), how many of each one use consumes (`toolUse`, `targetUse`; 0 = kept) and how many of the result it
 * `makes`; or `blocked`, the reason the exporter refuses it (a skill roll, requirement rows, a target that is not a pack item, ...). The client judges nothing
 * about the recipe itself: success and consumption are the server's rules, applied by the exporter.
 */
export interface Recipe {
  pairs?: Array<[number, number]>;
  toolUse?: number;
  targetUse?: number;
  makes?: number;
  blocked?: string;
}

export interface Playbook {
  schema: 1 | 2;
  guidesSha: string;
  guides: Record<string, Guide>;
  dropped: Array<{ file: string; reason: string }>;
  /** Keyed by the stamp name, lowercased. */
  writers: Record<string, Writer[]>;
  /** Keyed by the wcid as a decimal string. */
  weenies: Record<string, WeenieInfo>;
  /** Schema 2: stamp name (lowercased) -> the item wcids that write it when picked up. Absent in a schema 1 playbook. */
  carriers?: Record<string, number[]>;
  /** Schema 2: item wcid (decimal string) -> its sources. A wanted wcid absent here has an unknown source; an empty list means no sources. */
  items?: Record<string, ItemSource[]>;
  /** Optional: recipe id (decimal string) -> how it is made (see `Recipe`). Absent in an older playbook, whose recipe sources stay gaps. */
  recipes?: Record<string, Recipe>;
  /**
   * Optional: item wcid -> sources, for recipe parts that `items` does not list. Read only while planning a combination, never by the give-only or hand-in
   * rules, so listing a part cannot change how any other item is planned.
   */
  partSources?: Record<string, ItemSource[]>;
  /**
   * OPTIONAL: where the keys of the exported containers come from, for the keys `items` does not list (`[]`: nothing is known to produce it). Its PRESENCE says the
   * playbook lists key sources, and only then does a strict plan treat a chest whose key cannot be had as a gap; without it a plan is what it always was.
   */
  keySources?: Record<string, ItemSource[]>;
  /** OPTIONAL: the uses of each key that unlocking uses up (absent: it is never used up). */
  keyUses?: Record<string, number>;
  /**
   * Optional (absent in an older playbook, which then behaves exactly as before): item wcid (decimal string) -> the quest the item's Quest string stamps when
   * it is picked up while generator-controlled or from any corpse that is not the picker's own, a creature's corpse included (ACE Player_Inventory.VerifyQuest). Already cut at the first '@' the way the server
   * stamps it; a spent one-time quest or a running timer refuses the next pickup, so a rerun erases it (run-data.ts gateStampReader).
   */
  pickupQuests?: Record<string, string>;
  /**
   * Optional (absent in an older playbook, which then behaves exactly as before): every door in the world that a lever, button or pressure plate opens, by guid, with what opens
   * it (ACE QuestGuidesPlaybookCommand). Offline test-tooling data: a strict run that stops at such a door reads it (lever-doors.ts); nothing here is asked of the server or shown to a player.
   */
  leverDoors?: LeverDoorMap;
  /**
   * Optional (absent in an older playbook, which then behaves exactly as before): wcid -> every place it appears. A strict run that stands in an area holding a spawn of the
   * target walks to it with the client's own walker instead of asking the server's `navto` (spawn-walk.ts); a creature absent at its spawn waits for a respawn of `respawnS` seconds.
   */
  spawns?: SpawnMap;
  /** Schema 2, optional: wcids that only an `encounter` spot spawns (no fixed place). Absent in an older playbook. */
  randomSpawns?: number[];
  /**
   * Optional (absent in an older playbook, which then has no container locks): the lock of each container (wcid) that holds an item, i.e. the `source` of a `generated` item source with
   * `where` 8. Where the container stands is its `spawns` entry.
   */
  containers?: Record<string, ContainerLock>;
}

/**
 * The lock of a container that holds an item. `locked` is the weenie's own Locked bool (the lock it is created with). `resistLockpick` (absent when none) the Lockpick skill a pick needs
 * (ACE cannot pick a lock with none, or with 9999 and up). `keys` (absent when none) the Key weenie wcids whose code is the container's lock code. Hints only: the server's answer decides.
 */
export interface ContainerLock { locked: boolean; resistLockpick?: number; keys?: number[] }

/**
 * One thing that opens a lever door: a switch to Use (`kind: 'use'`) or a pressure plate to walk onto (`kind: 'walk'`, never Used). `cell` is the obj_Cell_Id and `x`, `y`,
 * `z` the landblock_instance origin (landblock-local metres); `via` lists the guids between it and the door, nearest the door first (empty for a direct link).
 */
export interface LeverOpener {
  guid: number;
  wcid: number;
  kind: 'use' | 'walk';
  cell: number;
  x: number;
  y: number;
  z: number;
  via: number[];
}

/** A door only a lever, button or plate opens. `openers` are sorted by straight-line distance to the door (empty: every one was a trap, `skipped`); `reset` is the seconds before it shuts again. */
export interface LeverDoorEntry { wcid: number; reset: number; openers: LeverOpener[]; skipped: number }

/** The second leaf of a double door: opened by whatever opens its parent door (the parent's guid, decimal in the map's key). */
export interface LeverLeaf { leafOf: number }

/** The playbook's `leverDoors`: door guid (decimal string) -> its entry, or a leaf's pointer to the parent door. */
export type LeverDoorMap = Record<string, LeverDoorEntry | LeverLeaf>;

/**
 * One place a wcid appears in the world (WaffleACE #2734): `via: 'direct'` is a placement of the weenie itself, `'generator'` a spot of a generator (`gen` its wcid) that spawns it.
 * `cell` is the obj_Cell_Id as a hex string (`0x01E2012F`); `x`, `y`, `z` are landblock-local metres; `realm` the realm id the spawn lives in (0 = the base world).
 * `respawnS`: worst-case seconds until the creature is back once it died (generator delay plus regeneration interval); ABSENT when unknown or when it never respawns (never read as 0).
 * `eventOnly` (WaffleACE #2798): the spawn exists only while some world event is running, and was kept because that creature has no other spawn. ABSENT means a live spawn (the old
 * playbooks carry no key); only `true` marks one. A walk prefers live spawns and falls back to event-only ones when no live one exists.
 */
export interface PlaybookSpawn { cell: string; x: number; y: number; z: number; realm: number; via: 'direct' | 'generator'; gen?: number; respawnS?: number; eventOnly?: boolean }

/** Whether this spawn exists only while a world event runs (`eventOnly: true`); absent or false is a live spawn. */
export const isEventOnlySpawn = (s: PlaybookSpawn): boolean => s.eventOnly === true;

/** The playbook's `spawns`: wcid (decimal string) -> its places. */
export type SpawnMap = Record<string, PlaybookSpawn[]>;

export const isLeverLeaf = (e: LeverDoorEntry | LeverLeaf): e is LeverLeaf => 'leafOf' in e;

export class PlaybookError extends Error {
  readonly issues: string[];
  constructor(issues: string[]) {
    super(`invalid playbook (${issues.length} problem${issues.length === 1 ? '' : 's'}):\n  - ${issues.join('\n  - ')}`);
    this.name = 'PlaybookError';
    this.issues = issues;
  }
}

// ----------------------------------------------------------------------------------------------------------------------------- validation

const ID_RE = /^[A-Za-z0-9_-]{1,48}$/;
const SHA_RE = /^[0-9a-f]{16}$/;
const MAX_DEPTH = 4;
const MAX_STEPS = 32;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const isPosInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v > 0;

function wcidOrList(v: unknown): v is WcidOrList {
  return isPosInt(v) || (Array.isArray(v) && v.length > 0 && v.every(isPosInt));
}

/** Validate one condition, appending problems to `out`. `depth` is 1 for a top-level condition (a leaf is depth 1). */
function checkCondition(c: unknown, path: string, depth: number, out: string[]): void {
  if (!isObj(c)) { out.push(`${path}: a condition must be an object`); return; }
  if (depth > MAX_DEPTH) { out.push(`${path}: nested deeper than ${MAX_DEPTH}`); return; }
  const kinds = ['stamp', 'stampCount', 'hasItem', 'allOf', 'anyOf', 'manual', 'kill', 'enter', 'handIn', 'talk', 'allSteps'].filter((k) => k in c);
  if (kinds.length !== 1) { out.push(`${path}: a condition has exactly one kind, found ${kinds.length === 0 ? 'none' : kinds.join('+')}`); return; }
  const kind = kinds[0];
  switch (kind) {
    case 'stamp':
      if (typeof c.stamp !== 'string' || c.stamp === '') out.push(`${path}.stamp: a non-empty string is required`);
      if ('min' in c && !isPosInt(c.min)) out.push(`${path}.min: a positive integer is required`);
      return;
    case 'stampCount':
      if (typeof c.stampCount !== 'string' || c.stampCount === '') out.push(`${path}.stampCount: a non-empty string is required`);
      if (!isPosInt(c.need)) out.push(`${path}.need: a positive integer is required`);
      return;
    case 'hasItem':
      if (!isPosInt(c.hasItem)) out.push(`${path}.hasItem: a wcid (positive integer) is required`);
      if ('count' in c && !isPosInt(c.count)) out.push(`${path}.count: a positive integer is required`);
      return;
    case 'allOf':
    case 'anyOf': {
      const list = c[kind];
      if (!Array.isArray(list) || list.length === 0) { out.push(`${path}.${kind}: a non-empty array is required`); return; }
      list.forEach((child, i) => checkCondition(child, `${path}.${kind}[${i}]`, depth + 1, out));
      return;
    }
    case 'manual':
      if (c.manual !== true) out.push(`${path}.manual: must be true`);
      return;
    case 'kill':
      if (!wcidOrList(c.kill)) out.push(`${path}.kill: a wcid or a non-empty wcid list is required`);
      if (!isPosInt(c.need)) out.push(`${path}.need: a positive integer is required`);
      return;
    case 'enter':
      if (typeof c.enter !== 'string' || c.enter === '') out.push(`${path}.enter: a landblockSets key is required`);
      return;
    case 'handIn':
      if (!wcidOrList(c.handIn)) out.push(`${path}.handIn: a wcid or a non-empty wcid list is required`);
      if (!wcidOrList(c.npc)) out.push(`${path}.npc: a wcid or a non-empty wcid list is required`);
      if (c.each !== undefined && typeof c.each !== 'boolean') out.push(`${path}.each: must be true or false`);
      if (c.each === true && !(Array.isArray(c.handIn) && new Set(c.handIn).size >= 2)) out.push(`${path}.each: handIn must list two or more different wcids`);
      return;
    case 'talk':
      if (!wcidOrList(c.talk)) out.push(`${path}.talk: a wcid or a non-empty wcid list is required`);
      return;
    case 'allSteps':
      if (c.allSteps !== true) out.push(`${path}.allSteps: must be true`);
      return;
  }
}

function checkPin(p: unknown, path: string, out: string[]): void {
  if (!isObj(p)) { out.push(`${path}: a location must be an object`); return; }
  if ('wcid' in p) {
    if (!isPosInt(p.wcid)) out.push(`${path}.wcid: a positive integer is required`);
    return;
  }
  if (typeof p.cell !== 'string' || p.cell === '') out.push(`${path}.cell: a cell string is required`);
  for (const k of ['x', 'y', 'z']) if (typeof p[k] !== 'number') out.push(`${path}.${k}: a number is required`);
  if ('set' in p && typeof p.set !== 'string') out.push(`${path}.set: a string is required`);
}

function checkPart(p: unknown, path: string, out: string[]): void {
  if (!isObj(p)) { out.push(`${path}: a part must be an object`); return; }
  if (typeof p.id !== 'string' || !ID_RE.test(p.id)) out.push(`${path}.id: must match ${ID_RE}`);
  if (typeof p.text !== 'string') out.push(`${path}.text: a string is required`);
  if (p.npc !== undefined && !isPosInt(p.npc)) out.push(`${path}.npc: a wcid is required`);
  if (p.pin !== undefined) checkPin(p.pin, `${path}.pin`, out);
  if (p.via !== undefined) {
    if (!Array.isArray(p.via)) out.push(`${path}.via: an array is required`);
    else p.via.forEach((v, j) => checkPin(v, `${path}.via[${j}]`, out));
  }
}

function checkGuide(key: string, g: unknown, out: string[]): void {
  const at = `guides.${key}`;
  if (!isObj(g)) { out.push(`${at}: a guide must be an object`); return; }
  if (g.id !== key) out.push(`${at}.id: is ${JSON.stringify(g.id)} but the playbook key is ${JSON.stringify(key)}`);
  if (typeof g.id !== 'string' || !ID_RE.test(g.id)) out.push(`${at}.id: must match ${ID_RE}`);
  if (typeof g.title !== 'string') out.push(`${at}.title: a string is required`);
  if (g.tier !== 'A' && g.tier !== 'B' && g.tier !== 'C') out.push(`${at}.tier: must be A, B or C`);
  if (g.requires !== undefined) {
    if (!Array.isArray(g.requires)) out.push(`${at}.requires: an array is required`);
    else g.requires.forEach((c, i) => checkCondition(c, `${at}.requires[${i}]`, 1, out));
  }
  let sets: Obj = {};
  if (g.landblockSets !== undefined) {
    if (!isObj(g.landblockSets)) out.push(`${at}.landblockSets: an object of string arrays is required`);
    else {
      sets = g.landblockSets;
      for (const [k, v] of Object.entries(sets)) if (!Array.isArray(v) || !v.every((x) => typeof x === 'string')) out.push(`${at}.landblockSets.${k}: an array of strings is required`);
    }
  }
  if (g.untrackOnLeave != null && (typeof g.untrackOnLeave !== 'string' || !(g.untrackOnLeave in sets))) out.push(`${at}.untrackOnLeave: must name a landblockSets key`);
  if (g.realm !== undefined && !(typeof g.realm === 'number' && Number.isInteger(g.realm) && g.realm >= 0)) out.push(`${at}.realm: a non-negative integer is required`);
  if (g.giver != null && !(isObj(g.giver) && isPosInt(g.giver.wcid))) out.push(`${at}.giver: needs a wcid`);
  if (g.complete === undefined) out.push(`${at}.complete: is required`);
  else checkCondition(g.complete, `${at}.complete`, 1, out);

  if (!Array.isArray(g.steps) || g.steps.length < 1 || g.steps.length > MAX_STEPS) { out.push(`${at}.steps: an array of 1-${MAX_STEPS} steps is required`); return; }
  const seen = new Set<string>();
  g.steps.forEach((s, i) => {
    const sp = `${at}.steps[${i}]`;
    if (!isObj(s)) { out.push(`${sp}: a step must be an object`); return; }
    if (typeof s.id !== 'string' || !ID_RE.test(s.id)) out.push(`${sp}.id: must match ${ID_RE}`);
    else if (seen.has(s.id)) out.push(`${sp}.id: duplicate step id ${JSON.stringify(s.id)}`);
    else seen.add(s.id);
    if (typeof s.text !== 'string') out.push(`${sp}.text: a string is required`);
    if (s.done === undefined) out.push(`${sp}.done: is required`);
    else checkCondition(s.done, `${sp}.done`, 1, out);
    if (s.npc !== undefined && !isPosInt(s.npc)) out.push(`${sp}.npc: a wcid is required`);
    if (s.pin !== undefined) checkPin(s.pin, `${sp}.pin`, out);
    if (s.via !== undefined) {
      if (!Array.isArray(s.via)) out.push(`${sp}.via: an array is required`);
      else s.via.forEach((p, j) => checkPin(p, `${sp}.via[${j}]`, out));
    }
    if (s.parts !== undefined) {
      if (!Array.isArray(s.parts)) out.push(`${sp}.parts: an array is required`);
      else s.parts.forEach((p, j) => checkPart(p, `${sp}.parts[${j}]`, out));
    }
    for (const flag of ['optional', 'bypassable', 'guided']) if (s[flag] !== undefined && typeof s[flag] !== 'boolean') out.push(`${sp}.${flag}: a boolean is required`);
    if (s.guide !== undefined) {
      if (!isObj(s.guide) || typeof s.guide.id !== 'string' || typeof s.guide.through !== 'string') out.push(`${sp}.guide: needs string id and through`);
    }
  });
}

/** Every problem found in `v` as a playbook, or an empty list. Does not throw. */
export function playbookIssues(v: unknown): string[] {
  const out: string[] = [];
  if (!isObj(v)) return ['the playbook must be a JSON object'];
  if (v.schema !== 1 && v.schema !== 2) out.push(`schema: expected 1 or 2, found ${JSON.stringify(v.schema)}`);
  if (typeof v.guidesSha !== 'string' || !SHA_RE.test(v.guidesSha)) out.push('guidesSha: expected 16 lowercase hex characters');

  if (!isObj(v.guides)) out.push('guides: an object keyed by guide id is required');
  else for (const [k, g] of Object.entries(v.guides)) checkGuide(k, g, out);

  if (!Array.isArray(v.dropped)) out.push('dropped: an array is required');
  else v.dropped.forEach((d, i) => {
    if (!isObj(d) || typeof d.file !== 'string' || typeof d.reason !== 'string') out.push(`dropped[${i}]: needs string file and reason`);
  });

  if (!isObj(v.writers)) out.push('writers: an object keyed by lowercased stamp name is required');
  else for (const [stamp, list] of Object.entries(v.writers)) {
    if (stamp !== stamp.toLowerCase()) out.push(`writers.${stamp}: the key must be lowercase`);
    if (!Array.isArray(list)) { out.push(`writers.${stamp}: an array is required`); continue; }
    list.forEach((w, i) => {
      const wp = `writers.${stamp}[${i}]`;
      if (!isObj(w)) { out.push(`${wp}: a writer must be an object`); return; }
      if (!isPosInt(w.wcid)) out.push(`${wp}.wcid: a positive integer is required`);
      if (typeof w.trigger !== 'string' || w.trigger === '') out.push(`${wp}.trigger: a non-empty string is required`);
      if (w.itemWcid !== null && w.itemWcid !== undefined && !isPosInt(w.itemWcid)) out.push(`${wp}.itemWcid: a wcid or null is required`);
      if (w.itemName !== null && w.itemName !== undefined && typeof w.itemName !== 'string') out.push(`${wp}.itemName: a string or null is required`);
    });
  }

  if (!isObj(v.weenies)) out.push('weenies: an object keyed by wcid is required');
  else for (const [wcid, w] of Object.entries(v.weenies)) {
    if (!/^[1-9][0-9]*$/.test(wcid)) out.push(`weenies.${wcid}: the key must be a decimal wcid`);
    if (!isObj(w) || typeof w.type !== 'number' || !Number.isInteger(w.type) || (w.name !== null && w.name !== undefined && typeof w.name !== 'string')) out.push(`weenies.${wcid}: needs an integer type and a string or null name`);
  }

  if (v.carriers !== undefined) {
    if (!isObj(v.carriers)) out.push('carriers: an object keyed by lowercased stamp name is required');
    else for (const [stamp, list] of Object.entries(v.carriers)) {
      if (stamp !== stamp.toLowerCase()) out.push(`carriers.${stamp}: the key must be lowercase`);
      if (!Array.isArray(list) || !list.every(isPosInt)) out.push(`carriers.${stamp}: an array of wcids (positive integers) is required`);
    }
  }
  if (v.items !== undefined) {
    if (!isObj(v.items)) out.push('items: an object keyed by wcid is required');
    else for (const [wcid, list] of Object.entries(v.items)) {
      if (!/^[1-9][0-9]*$/.test(wcid)) out.push(`items.${wcid}: the key must be a decimal wcid`);
      if (!Array.isArray(list)) { out.push(`items.${wcid}: an array of sources is required`); continue; }
      list.forEach((src, i) => {
        if (!isObj(src) || typeof src.kind !== 'string' || src.kind === '') out.push(`items.${wcid}[${i}]: a source must be an object with a string kind`);
        else if (src.kind === 'give' && src.for !== undefined && !isPosInt(src.for)) out.push(`items.${wcid}[${i}].for: a positive integer (the handed item's wcid) is required`);
      });
    }
  }
  if (v.recipes !== undefined) {
    if (!isObj(v.recipes)) out.push('recipes: an object keyed by recipe id is required');
    else for (const [id, r] of Object.entries(v.recipes)) {
      if (!isObj(r)) { out.push(`recipes.${id}: an object is required`); continue; }
      if (r.blocked !== undefined) { if (typeof r.blocked !== 'string' || r.blocked === '') out.push(`recipes.${id}.blocked: a non-empty string is required`); continue; }
      if (!Array.isArray(r.pairs) || r.pairs.length === 0 || !r.pairs.every((p) => Array.isArray(p) && p.length === 2 && p.every(isPosInt))) out.push(`recipes.${id}.pairs: a non-empty array of [used, on] wcid pairs is required`);
      for (const k of ['toolUse', 'targetUse', 'makes'] as const) {
        const n = r[k];
        if (typeof n !== 'number' || !Number.isInteger(n) || n < (k === 'makes' ? 1 : 0)) out.push(`recipes.${id}.${k}: an integer of at least ${k === 'makes' ? 1 : 0} is required`);
      }
    }
  }
  if (v.partSources !== undefined) {
    if (!isObj(v.partSources)) out.push('partSources: an object keyed by wcid is required');
    else for (const [wcid, list] of Object.entries(v.partSources)) {
      if (!Array.isArray(list) || !list.every((src) => isObj(src) && typeof src.kind === 'string' && src.kind !== '')) out.push(`partSources.${wcid}: an array of sources, each with a string kind, is required`);
    }
  }
  if (v.keySources !== undefined) {
    if (!isObj(v.keySources)) out.push('keySources: an object keyed by wcid is required');
    else for (const [wcid, list] of Object.entries(v.keySources)) {
      if (!Array.isArray(list) || !list.every((src) => isObj(src) && typeof src.kind === 'string' && src.kind !== '')) out.push(`keySources.${wcid}: an array of sources, each with a string kind, is required`);
    }
  }
  if (v.keyUses !== undefined && !(isObj(v.keyUses) && Object.values(v.keyUses).every(isPosInt))) out.push('keyUses: an object of positive integers keyed by key wcid is required');
  if (v.pickupQuests !== undefined) {
    if (!isObj(v.pickupQuests)) out.push('pickupQuests: an object keyed by item wcid is required');
    else for (const [wcid, q] of Object.entries(v.pickupQuests)) {
      if (!/^[1-9][0-9]*$/.test(wcid)) out.push(`pickupQuests.${wcid}: the key must be a decimal wcid`);
      if (typeof q !== 'string' || q.trim() === '') out.push(`pickupQuests.${wcid}: a non-empty quest name is required`);
    }
  }
  if (v.leverDoors !== undefined) checkLeverDoors(v.leverDoors, out);
  if (v.spawns !== undefined) checkSpawns(v.spawns, out);
  if (v.containers !== undefined) checkContainers(v.containers, out);
  if (v.randomSpawns !== undefined && !(Array.isArray(v.randomSpawns) && v.randomSpawns.every(isPosInt))) out.push('randomSpawns: an array of wcids (positive integers) is required');
  return out;
}

const isGuid = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v > 0;
const isFiniteNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

const SPAWN_CELL_RE = /^0x[0-9a-fA-F]{8}$/;

function checkSpawns(m: unknown, out: string[]): void {
  if (!isObj(m)) { out.push('spawns: an object keyed by wcid is required'); return; }
  for (const [wcid, list] of Object.entries(m)) {
    const at = `spawns.${wcid}`;
    if (!/^[1-9][0-9]*$/.test(wcid)) out.push(`${at}: the key must be a decimal wcid`);
    if (!Array.isArray(list)) { out.push(`${at}: an array of spawns is required`); continue; }
    list.forEach((sp, i) => {
      const op = `${at}[${i}]`;
      if (!isObj(sp)) { out.push(`${op}: a spawn must be an object`); return; }
      if (typeof sp.cell !== 'string' || !SPAWN_CELL_RE.test(sp.cell)) out.push(`${op}.cell: a hex cell id like 0x01E2012F is required`);
      for (const k of ['x', 'y', 'z']) if (!isFiniteNum(sp[k])) out.push(`${op}.${k}: a number is required`);
      if (typeof sp.realm !== 'number' || !Number.isInteger(sp.realm) || sp.realm < 0) out.push(`${op}.realm: a non-negative integer is required`);
      if (sp.via !== 'direct' && sp.via !== 'generator') out.push(`${op}.via: must be "direct" or "generator"`);
      if (sp.gen !== undefined && !isPosInt(sp.gen)) out.push(`${op}.gen: a generator wcid (positive integer) is required`);
      if (sp.respawnS !== undefined && !(isFiniteNum(sp.respawnS) && sp.respawnS > 0)) out.push(`${op}.respawnS: a positive number of seconds is required when present`);
      if (sp.eventOnly !== undefined && typeof sp.eventOnly !== 'boolean') out.push(`${op}.eventOnly: a boolean is required when present`);
    });
  }
}

function checkContainers(m: unknown, out: string[]): void {
  if (!isObj(m)) { out.push('containers: an object keyed by wcid is required'); return; }
  for (const [wcid, c] of Object.entries(m)) {
    const at = `containers.${wcid}`;
    if (!/^[1-9][0-9]*$/.test(wcid)) out.push(`${at}: the key must be a decimal wcid`);
    if (!isObj(c)) { out.push(`${at}: an entry must be an object`); continue; }
    if (typeof c.locked !== 'boolean') out.push(`${at}.locked: a boolean is required`);
    if (c.resistLockpick !== undefined && !(isFiniteNum(c.resistLockpick) && c.resistLockpick >= 0)) out.push(`${at}.resistLockpick: a non-negative number is required when present`);
    if (c.keys !== undefined && !(Array.isArray(c.keys) && c.keys.every(isPosInt))) out.push(`${at}.keys: an array of key wcids is required when present`);
  }
}

function checkLeverDoors(m: unknown, out: string[]): void {
  if (!isObj(m)) { out.push('leverDoors: an object keyed by door guid is required'); return; }
  for (const [key, e] of Object.entries(m)) {
    const at = `leverDoors.${key}`;
    if (!/^[1-9][0-9]*$/.test(key)) out.push(`${at}: the key must be a decimal guid`);
    if (!isObj(e)) { out.push(`${at}: an entry must be an object`); continue; }
    if ('leafOf' in e) {
      if (!isGuid(e.leafOf)) out.push(`${at}.leafOf: a door guid (positive integer) is required`);
      continue;
    }
    if (!isPosInt(e.wcid)) out.push(`${at}.wcid: a positive integer is required`);
    if (!isFiniteNum(e.reset) || e.reset < 0) out.push(`${at}.reset: a number of seconds (0 or more) is required`);
    if (typeof e.skipped !== 'number' || !Number.isInteger(e.skipped) || e.skipped < 0) out.push(`${at}.skipped: a non-negative integer is required`);
    if (!Array.isArray(e.openers)) { out.push(`${at}.openers: an array is required`); continue; }
    e.openers.forEach((o, i) => {
      const op = `${at}.openers[${i}]`;
      if (!isObj(o)) { out.push(`${op}: an opener must be an object`); return; }
      if (!isGuid(o.guid)) out.push(`${op}.guid: a guid (positive integer) is required`);
      if (!isPosInt(o.wcid)) out.push(`${op}.wcid: a positive integer is required`);
      if (o.kind !== 'use' && o.kind !== 'walk') out.push(`${op}.kind: must be "use" or "walk"`);
      if (!isPosInt(o.cell)) out.push(`${op}.cell: a cell id (positive integer) is required`);
      for (const k of ['x', 'y', 'z']) if (!isFiniteNum(o[k])) out.push(`${op}.${k}: a number is required`);
      if (!Array.isArray(o.via) || !o.via.every(isGuid)) out.push(`${op}.via: an array of guids is required`);
    });
  }
}

/** Validate `v` and return it typed, with `requires` / `landblockSets` defaults filled and writer item fields normalised to null. Throws PlaybookError. */
export function validatePlaybook(v: unknown): Playbook {
  const issues = playbookIssues(v);
  if (issues.length > 0) throw new PlaybookError(issues);
  const raw = v as Obj;
  const guides: Record<string, Guide> = {};
  for (const [k, g] of Object.entries(raw.guides as Record<string, Obj>)) {
    guides[k] = { ...(g as unknown as Guide), requires: (g.requires as Condition[] | undefined) ?? [], landblockSets: (g.landblockSets as Record<string, string[]> | undefined) ?? {} };
  }
  const writers: Record<string, Writer[]> = {};
  for (const [k, list] of Object.entries(raw.writers as Record<string, Obj[]>)) {
    writers[k] = list.map((w) => ({ wcid: w.wcid as number, trigger: w.trigger as string, itemWcid: (w.itemWcid as number | null | undefined) ?? null, itemName: (w.itemName as string | null | undefined) ?? null }));
  }
  const pb: Playbook = { schema: raw.schema as 1 | 2, guidesSha: raw.guidesSha as string, guides, dropped: raw.dropped as Playbook['dropped'], writers, weenies: raw.weenies as Playbook['weenies'] };
  if (raw.carriers !== undefined) pb.carriers = raw.carriers as Record<string, number[]>;
  if (raw.items !== undefined) pb.items = raw.items as Record<string, ItemSource[]>;
  if (raw.recipes !== undefined) pb.recipes = raw.recipes as Record<string, Recipe>;
  if (raw.partSources !== undefined) pb.partSources = raw.partSources as Record<string, ItemSource[]>;
  if (raw.keySources !== undefined) pb.keySources = raw.keySources as Record<string, ItemSource[]>;
  if (raw.keyUses !== undefined) pb.keyUses = raw.keyUses as Record<string, number>;
  if (raw.pickupQuests !== undefined) pb.pickupQuests = raw.pickupQuests as Record<string, string>;
  if (raw.leverDoors !== undefined) pb.leverDoors = raw.leverDoors as LeverDoorMap;
  if (raw.spawns !== undefined) pb.spawns = raw.spawns as SpawnMap;
  if (raw.randomSpawns !== undefined) pb.randomSpawns = raw.randomSpawns as number[];
  if (raw.containers !== undefined) pb.containers = raw.containers as Record<string, ContainerLock>;
  return pb;
}

/** Parse playbook JSON text and validate it. Throws PlaybookError (a JSON syntax error is reported as an issue). */
export function parsePlaybook(text: string): Playbook {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch (e) {
    throw new PlaybookError([`not valid JSON: ${(e as Error).message}`]);
  }
  return validatePlaybook(v);
}

/** Read and validate a playbook file. The one disk access in this module. */
export function loadPlaybookFile(path: string): Playbook {
  return parsePlaybook(readFileSync(path, 'utf8'));
}

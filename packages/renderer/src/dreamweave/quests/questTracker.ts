/**
 * DreamWeave quest tracker feed, v1 and v2 wire (browser side, no UI).
 *
 * v2 (ACE Docs/WebClient/quest-tracker-v2.md) adds a quest block tail (levels, kind, reward summary), a log entry tail
 * (kind, MaxSolvesReached), kind 3 QuestStarted, kind 4 Stamps and request op 8 List. The header's version field says which
 * one a session speaks; v1 data is filled with defaults (kind 'unknown', reward status 'unknown', levels 0) so callers
 * never branch on the version.
 *
 * v3 (ACE Docs/WebClient/quest-tracker-v3.md) adds kind 5 CatalogState, kind 6 CatalogChunk, kind 7 Status and request ops 9 and 10:
 * the static guide catalog (cached by hash, questCatalog.ts) plus a per-character status indexed by catalog position.
 *
 * v7 adds request op 11 RandomFiltered (a Random under the list's reward filter); every server message is byte-identical to v6
 * apart from the header version.
 *
 * v8 (ACE Docs/WebClient/quest-tracker-v8.md) adds kind 8 KillTasks: the character's kill tasks as rows, a whole list first and then
 * only the rows that changed. The catalog, its hash and the tracker body are those of v6.
 *
 * v9 (ACE Docs/WebClient/quest-tracker-v9.md) adds kind 9 RandomOffer: a Random is answered with the picked quest for the player to accept
 * (by Track), and the tracked quest does not change. Everything else is v8.
 *
 * v11 (ACE Docs/WebClient/quest-tracker-v11.md) appends completedAtUnix (u32, 0 when not complete or unknown) to each status record; the
 * record says its own length, and later fields may follow. It also adds request op 13 Amounts and kind 10 Amounts: the reward amounts per
 * catalog position, asked for only while the list is sorted by one. Every other body is that of v10.
 *
 * The v1 contract is frozen in the ACE repo at Docs/WebClient/quest-tracker-v1.md:
 *  - C2S 0x4457000C QuestTrackerSubscribe: u32 version, u32 flags (0);
 *  - S2C 0x4457000D QuestTrackerUpdate: a 12-byte header, then a body by kind (0 Tracker, 1 Log, 2 Disabled);
 *  - C2S 0x4457000E QuestTrackerRequest: u32 version, u8 op (1 Track, 2 Untrack, 3 Random, 4 Log, 5 Done, 6 MarkStep, 7 UnmarkStep), u8 reserved, u16 page, string questId.
 * Later ops: 8 List (v2), 9 Catalog and 10 Status (v3), 11 RandomFiltered (v7).
 * ClientConnection delivers every message it does not know as a generic 'message' event
 * ({ type: 'direct', opcode, payload } with the opcode consumed), so the parser takes the payload only.
 *
 * Every block and entry starts with a u16 length counting the bytes after it. The reader reads the fields it knows
 * INSIDE that span and then skips to the end of it, so a later version may append fields to a tail.
 *
 * The payload is untrusted: every failure is a typed result, never a throw, and no read goes past the buffer or
 * past the enclosing block. Pure: no DOM, no network, no clock.
 */

export const QUEST_TRACKER_SUBSCRIBE = 0x4457000c;
export const QUEST_TRACKER_UPDATE = 0x4457000d;
export const QUEST_TRACKER_REQUEST = 0x4457000e;
/** The version field of every Request (all ops alike). */
export const QUEST_TRACKER_VERSION = 1;
/** The highest wire version this reader parses; the Subscribe carries it and the server answers in min(client, server). */
export const QUEST_TRACKER_WIRE_VERSION = 11;
/** v8 kind 8 caps. */
export const MAX_KILL_TASK_ROWS = 256;
export const MAX_KILL_TASK_COUNTERS = 8;
export const MAX_KILL_TASK_ID_BYTES = 48;
export const MAX_KILL_TASK_NAME_BYTES = 64;
export const MAX_KILL_TASK_TEXT_BYTES = 160;
export const MAX_KILL_TASK_LABEL_BYTES = 48;
/** flags, stamps, xp, luminance, noteValue. */
const MIN_AMOUNT_RECORD = 18;
/** v9 kind 9: the offered title's cap. */
export const MAX_OFFER_TITLE_BYTES = 64;
export const MAX_STAMP_ROWS = 64;
export const MAX_REWARD_LINES = 4;
/** v4 entry tail: at most this many requiresGuides ids, each at most this many bytes. */
export const MAX_REQUIRES_GUIDES = 4;
export const MAX_REQUIRES_GUIDE_ID_BYTES = 48;

export const MAX_TRACKER_STEPS = 32;
export const MAX_LOG_ENTRIES = 256;
export const MAX_QUEST_ID_BYTES = 48;

const HEADER_BYTES = 12;
/** state, flags, three times, counterCount, reserved, then four empty strings. */
const MIN_KILL_TASK_ROW = 16 + 4 * 2;
/** flags, tier, currentStep, reserved, availableAtUnix, then four empty strings. */
const MIN_QUEST_BLOCK = 8 + 4 * 2;
/** state, flags, text length. */
const MIN_STEP = 4;
const MAX_SUB_ID_BYTES = 48;
const MAX_SUB_TITLE_BYTES = 64;
/** mode, flags, cellId, xyz, realmId, then two empty strings. */
const MIN_PIN = 20 + 2 * 2;
/** flags, tier, levelMin, levelRec, levelMax, giverWcid, three empty strings, rewardStatus, rewardFlags, categories, lineCount. */
const MIN_CATALOG_ENTRY = 12 + 3 * 2 + 7;
/** flags, kindGroup, availableAtUnix. */
const MIN_STATUS_RECORD = 6;
/** flags, tier, levelMin, levelMax, availableAtUnix, then two empty strings. */
const MIN_LOG_ENTRY = 10 + 2 * 2;
export const NO_CURRENT_STEP = 0xff;

export type QuestTier = 0 | 1 | 2 | 3;
export type StepState = 'todo' | 'current' | 'done' | 'hidden';
export type PinMode = 'beam' | 'indoor' | 'unreachable';

export interface TrackerQuest {
  hasQuest: boolean;
  exclusive: boolean;
  complete: boolean;
  cooldown: boolean;
  attributed: boolean;
  guideMissing: boolean;
  /** v5 quest block bit7: the tracked guide is seasonal and its event is not On. Raw: an in-progress run carries it; show the note only while not complete. Never set below v5. */
  seasonClosed?: boolean;
  /** Quest block bit6: the guide finishes manually and is not complete yet, so the overlay may offer "Mark complete" (op 5). Old servers never set it. */
  manualFinish: boolean;
  /** 0 none, 1 A (curated), 2 B (imported), 3 C (stub). */
  tier: QuestTier;
  /** Zero-based index into the steps; null when the wire says 0xFF (none). */
  currentStep: number | null;
  /** When the quest can be done again (server unix seconds); 0 none. */
  availableAtUnix: number;
  questId: string;
  title: string;
  wikiUrl: string;
  attribution: string;
  /** v2 tail; 0 when the guide has none (and for every v1 message). */
  levelMin: number;
  levelMax: number;
  /** v2 tail; 'unknown' for v1 and for a kind byte this reader does not know. */
  kind: QuestKind;
  reward: QuestReward;
}
export type QuestKind = 'unknown' | 'once' | 'daily' | 'repeatable';
export type RewardStatus = 'pending' | 'derived' | 'unknown';
export interface QuestReward {
  /** 'unknown' means nothing could be derived: show "Reward not listed", never "no reward". 'pending' means a summary is still being computed. */
  status: RewardStatus;
  /** flags bit0 / bit1 / bit2. */
  random: boolean;
  varies: boolean;
  partial: boolean;
  /** At most 4 lines. */
  lines: string[];
}
/** The v3 reward-summary category mask (`QuestRewardCategory` on the server); 0 when Pending or Unknown. */
export type RewardCategories = number;
export interface TrackerStep {
  state: StepState;
  optional: boolean;
  /** Step flags bit7: a guided optional step. It can be the current step; its Mark (op 6) means Skip and Unmark (op 7) means Unskip. Never set by an older server. */
  guided: boolean;
  manual: boolean;
  /** Step flags bit4: the server would accept op 6 (MarkStep) for this step now. Old servers never set it; never set on a Hidden step. */
  markable: boolean;
  /** Step flags bit5: the step is done because the player marked it, so op 7 (UnmarkStep) may be offered. Never set on a Hidden step. */
  marked: boolean;
  /** Step flags bit6: finishing this step earns a quest stamp. Never set on a Hidden step. */
  earnsStamp: boolean;
  /** Present only when the Counter flag was set. */
  counter: { have: number; need: number } | null;
  /** Unsigned 32-bit wcid; present only when the Npc flag was set. */
  npcWcid: number | null;
  /** Empty for a Hidden step. */
  text: string;
}
export interface TrackerPin {
  mode: PinMode;
  gated: boolean;
  routeWaypoint: boolean;
  otherRealm: boolean;
  /** Unsigned 32-bit full cell id. */
  cellId: number;
  /** Landblock-local metres, as in pins-v1. */
  x: number;
  y: number;
  z: number;
  realmId: number;
  label: string;
  place: string;
  /** Not on the wire: a route leg's pin at a walk's bend has this many metres of walk past it (nav/navWaypoint.ts). */
  beyondM?: number;
}
/** v11 kind 10: what a quest pays, for the list's Order by. 0 is none; the flags say "up to". */
export interface QuestAmounts { xp: number; luminance: number; noteValue: number; stamps: number; xpUpTo: boolean; luminanceUpTo: boolean; notesUpTo: boolean }
export interface LogEntry {
  primary: boolean;
  started: boolean;
  complete: boolean;
  cooldown: boolean;
  exclusive: boolean;
  eligible: boolean;
  tier: QuestTier;
  /** 0 when the guide has none. */
  levelMin: number;
  levelMax: number;
  availableAtUnix: number;
  questId: string;
  title: string;
  /** v2 entry tail; 'unknown' for v1. */
  kind: QuestKind;
  /** v2 entry tail flags2 bit0: the character holds the solve limit of the guide's cooldown stamp. False for v1. */
  maxSolvesReached: boolean;
  /** v3 only (catalog + status merge): the guide's reward summary and giver; absent on v1/v2 entries. */
  reward?: QuestReward;
  categories?: RewardCategories;
  giverName?: string;
  levelRec?: number;
  /** v9 catalog tail: the top of the recommended range, 0 for none. Absent below v3. */
  levelRecMax?: number;
  /** v3 only: the server's status group (kindGroup bits 2-3); the list uses it instead of recomputing. */
  group?: 'progress' | 'notStarted' | 'repeatable' | 'complete';
  /** v11 only (status record): when the quest was last completed; 0 when not complete or unknown. */
  completedAtUnix?: number;
  /** v11 only (kind 10): absent until the list has asked for the amounts and they arrived. */
  amounts?: QuestAmounts;
  /** v4 only (status bit6): Locked for this character. A complete entry is never shown as locked, whatever this says. */
  locked?: boolean;
  /** v4 only (catalog entry tail): guide ids that name the prerequisite chain. */
  requiresGuides?: string[];
  /** v5 only (catalog entry tail): the guide is seasonal; the window (UTC unix seconds) only when the server sent one. Absent: all-year, or below v5. */
  season?: QuestSeason;
  /** v5 only (status bit7): seasonal, event not On, not started and not complete. The client never recomputes it. */
  outOfSeason?: boolean;
}
/** One v3 catalog entry: the character-independent fields of a guide plus its reward summary. */
export interface CatalogEntry {
  exclusive: boolean;
  hasCooldown: boolean;
  hasReset: boolean;
  tier: QuestTier;
  levelMin: number;
  levelRec: number;
  /** v9 entry tail (after the season tail): the top of the recommended range, whose low end is `levelRec`. 0 for none or when not sent. */
  levelRecMax: number;
  levelMax: number;
  giverWcid: number;
  questId: string;
  title: string;
  giverName: string;
  reward: QuestReward;
  categories: RewardCategories;
  /** v4 entry tail: the guide ids that explain the gate (file order, at most 4); absent on v3. An id may name a guide the catalog does not hold. */
  requiresGuides?: string[];
  /** v5 entry tail: present when the guide is seasonal (seasonKind 1 or 2); the window only for kind 2. Absent on v3/v4 and for an all-year guide. */
  season?: QuestSeason;
}
/** One v3 status record (6 bytes, 10 or more from v11; the reader steps by recordLength), for the catalog entry at the same position. */
export interface StatusRecord {
  primary: boolean;
  started: boolean;
  complete: boolean;
  cooldown: boolean;
  eligible: boolean;
  maxSolvesReached: boolean;
  kind: QuestKind;
  group: 'progress' | 'notStarted' | 'repeatable' | 'complete';
  availableAtUnix: number;
  /** v11: when the quest was last completed; 0 when not complete or unknown. Absent below v11. */
  completedAtUnix?: number;
  /** v4 status flags bit6: the guide is Locked for this character. Never recomputed by the client; absent on v3. */
  locked?: boolean;
  /** v5 status flags bit7: seasonal, event not On, not started, not complete. Never recomputed by the client; absent below v5. */
  outOfSeason?: boolean;
}
/** Kind 3 body: a guide the character has just begun (never the tracked quest). v2 only. */
export interface QuestStarted { questId: string; title: string; levelMin: number; kind: QuestKind }
export interface StampLadderRow {
  /** Stamps needed. */
  threshold: number;
  reached: boolean;
  gem: boolean;
  gemClaimed: boolean;
  /** Weapon crate tier, 0 for none. */
  crate: 0 | 1 | 2 | 3;
  crateClaimed: boolean;
  /** A Drift Pack comes with this rung. */
  pack: boolean;
  packClaimed: boolean;
  /** Can be empty on a rung that pays only a crate or a pack. */
  label: string;
}
/** Kind 4 body: the quest stamp milestone ladder. v2 only. */
export interface StampsState {
  ownCount: number;
  accountTotal: number;
  /** The account high-water mark the ladder is counted from. */
  highWater: number;
  /** Header flags bit0: the milestone system is on. */
  enabled: boolean;
  rows: StampLadderRow[];
}

/** A seasonal guide (v5 catalog tail). `window` is display only (UTC unix seconds, start < end); the gate is the live event. */
export interface QuestSeason { window?: { startUnix: number; endUnix: number } }

export type QuestWireVersion = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11;
/** v8 row state. A state this reader does not know reads 'gone'. */
export type KillTaskState = 'gone' | 'notTaken' | 'inProgress' | 'ready' | 'turnedIn' | 'onCooldown' | 'readyAgain';
export interface KillTaskCounter { have: number; need: number; label: string }
export interface KillTaskRow {
  /** The guide id, or '#' and the counter's stamp for a row no guide knows. */
  id: string;
  state: KillTaskState;
  /** Any one counter reaching its need is enough (else all are needed). */
  anyCounter: boolean;
  /** NavRequest op 3 has a place to route to. */
  directions: boolean;
  noGuide: boolean;
  /** Flags bit3: this change answers a Track or a Random, so bring the row into view. On that one change only; the store takes it off. */
  asked?: boolean;
  /** Server unix seconds, 0 none or unknown (all three). */
  touchedAtUnix: number;
  turnedInAtUnix: number;
  availableAtUnix: number;
  title: string;
  npc: string;
  text: string;
  counters: KillTaskCounter[];
}
/**
 * v6: the inner guide's steps of the current wrapped step (3a, 3b, ...). Always null below v6, and null when the block is empty or damaged.
 * v10: `anyOrder` (the block holds the parts of one step, done in any order) and `placeMask` (bit i: sub-step i is open and has a place).
 * The parser gives false and 0 below v10.
 */
export interface TrackerSubSteps { parentStep: number; currentSub: number | null; innerQuestId: string; innerTitle: string; steps: TrackerStep[]; anyOrder?: boolean; placeMask?: number }
/** v6 MarkStep/UnmarkStep `page` for a sub-step: the wrapped step's index in the low byte, subIndex + 1 in the high byte. */
export function subStepPage(stepIndex: number, subIndex: number): number {
  return (stepIndex & 0xff) | (((subIndex + 1) & 0xff) << 8);
}
export interface QuestTrackerTracker { version: QuestWireVersion; kind: 'tracker'; serverNowUnix: number; quest: TrackerQuest; steps: TrackerStep[]; pin: TrackerPin | null; subSteps: TrackerSubSteps | null }
export interface QuestTrackerLog { version: QuestWireVersion; kind: 'log'; serverNowUnix: number; page: number; pages: number; entries: LogEntry[] }
export interface QuestTrackerDisabled { version: QuestWireVersion; kind: 'disabled'; serverNowUnix: number }
export interface QuestTrackerStarted { version: 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11; kind: 'started'; serverNowUnix: number; started: QuestStarted }
export interface QuestTrackerStamps { version: 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11; kind: 'stamps'; serverNowUnix: number; stamps: StampsState }
/** Kind 5. `hash` is the 8 hash bytes as 16 lowercase hex characters (wire order); '0000000000000000' is never a real hash. */
export interface QuestTrackerCatalogState { version: 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11; kind: 'catalogState'; serverNowUnix: number; hash: string; guideCount: number; rewardsPending: boolean }
/** Kind 6. `raw[i]` is entry i exactly as sent (length prefix included): the catalog hash covers those bytes. */
export interface QuestTrackerCatalogChunk { version: 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11; kind: 'catalogChunk'; serverNowUnix: number; hash: string; chunkIndex: number; chunkCount: number; totalGuides: number; entries: CatalogEntry[]; raw: Uint8Array[] }
/** Kind 7. Record i is for catalog position firstIndex + i. */
export interface QuestTrackerStatus { version: 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11; kind: 'status'; serverNowUnix: number; hash: string; firstIndex: number; total: number; records: StatusRecord[] }
/** Kind 9's body: the quest a Random picked, for the player to accept. */
export interface RandomOffer {
  exclusive: boolean;
  /** Needs a fellowship. */
  group: boolean;
  /** Accepting it lists it as a kill task and leaves the tracked quest alone. */
  killTask: boolean;
  /** The same offer sent again because its reward summary is ready now. */
  update: boolean;
  /** 0 for none. */
  recommended: number;
  /** The top of the recommended range, 0 when there is none. */
  recommendedMax: number;
  questId: string;
  title: string;
  levelMin: number;
  levelMax: number;
  kind: QuestKind;
  reward: QuestReward;
}
export interface QuestTrackerAmounts { version: 11; kind: 'amounts'; serverNowUnix: number; hash: string; firstIndex: number; total: number; records: QuestAmounts[] }
export interface QuestTrackerRandomOffer { version: 9 | 10 | 11; kind: 'randomOffer'; serverNowUnix: number; offer: RandomOffer }
/** Kind 8. `parts` 0: a change (rows to add or replace by id, Gone rows to drop). Else message `part` of a whole list of `parts`. */
export interface QuestTrackerKillTasks { version: 8 | 9 | 10 | 11; kind: 'killTasks'; serverNowUnix: number; part: number; parts: number; rows: KillTaskRow[] }
export type QuestTrackerUpdate = QuestTrackerTracker | QuestTrackerLog | QuestTrackerDisabled | QuestTrackerStarted | QuestTrackerStamps
  | QuestTrackerCatalogState | QuestTrackerCatalogChunk | QuestTrackerStatus | QuestTrackerKillTasks | QuestTrackerRandomOffer | QuestTrackerAmounts;

export type QuestTrackerErrorReason = 'too_short' | 'version' | 'kind' | 'count' | 'truncated' | 'entry' | 'utf8';
export interface QuestTrackerError { reason: QuestTrackerErrorReason; detail: string }
export type QuestTrackerParse = { ok: true; msg: QuestTrackerUpdate } | { ok: false; error: QuestTrackerError };

export type QuestTrackerOp = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13;
export const OP_TRACK = 1;
export const OP_UNTRACK = 2;
export const OP_RANDOM = 3;
export const OP_LOG = 4;
/** Finishes the tracked guide when its completion is manual. Send it only while the quest block's ManualFinish flag is set: an old server drops it. */
export const OP_DONE = 5;
/** Marks one step done by hand: `page` carries the zero-based step index, `questId` the tracked quest. Send it only for a step whose Markable flag (bit4) is set: an old server drops it. */
export const OP_MARK_STEP = 6;
/** Takes a player's mark off one step: same fields as op 6. Send it only for a step whose Marked flag (bit5) is set. */
export const OP_UNMARK_STEP = 7;
/** v2: asks for the whole catalog as ONE Log update (page 0, pages 1, up to 256 entries). Send it only after a v2 header: an old server drops it. */
export const OP_LIST = 8;
/** v3: CatalogRequest, with the known catalog hash as an 8-byte tail (0 = none held). Send it only after a version 3 header: an older server drops it. */
export const OP_CATALOG = 9;
/** v3: StatusRequest, with the held catalog hash as an 8-byte tail. Send it only after a version 3 header. */
export const OP_STATUS = 10;
/** v7: a Random limited to a reward mask and the list's search text, picked by the server. Send it only after a version 7 header. */
export const OP_RANDOM_FILTERED = 11;
/** v10: chooses the current part of an any-order step: `page` is subStepPage(stepIndex, partIndex), `questId` the tracked quest. Send it only after a version 10 header. */
export const OP_CHOOSE_PART = 12;
/** v11: AmountsRequest, the same body as StatusRequest. Send it only after a version 11 header. */
export const OP_AMOUNTS = 13;
export const NO_HASH = '0000000000000000';
/** Most entries a catalog chunk may claim (the guide count is a u16). */
export const MAX_CHUNK_ENTRIES = 0xffff;

/** The C2S Subscribe body (without the opcode): u32 version, u32 flags 0, little-endian. */
export function buildSubscribe(version = QUEST_TRACKER_VERSION): Uint8Array {
  const b = new Uint8Array(8);
  const v = new DataView(b.buffer);
  v.setUint32(0, version >>> 0, true);
  v.setUint32(4, 0, true);
  return b;
}

/** Cuts a string to at most `maxBytes` of UTF-8 on a code point boundary and returns the bytes. */
function utf8Truncated(s: string, maxBytes: number): Uint8Array {
  const all = new TextEncoder().encode(s);
  if (all.length <= maxBytes) return all;
  let n = maxBytes;
  while (n > 0 && (all[n] & 0xc0) === 0x80) n--; // never end in the middle of a character
  return all.subarray(0, n);
}

/**
 * The C2S Request body (without the opcode): u32 version, u8 op, u8 0, u16 page, u16 idLen, id bytes.
 * `questId` is cut to 48 bytes on a code point boundary (the server does the same). `page` is clamped to a u16.
 */
export function buildRequest(op: QuestTrackerOp, page = 0, questId = ''): Uint8Array {
  const id = utf8Truncated(questId, MAX_QUEST_ID_BYTES);
  const b = new Uint8Array(10 + id.length);
  const v = new DataView(b.buffer);
  v.setUint32(0, QUEST_TRACKER_VERSION, true);
  v.setUint8(4, op);
  v.setUint8(5, 0);
  v.setUint16(6, Number.isFinite(page) ? Math.min(0xffff, Math.max(0, Math.floor(page))) : 0, true);
  v.setUint16(8, id.length, true);
  b.set(id, 10);
  return b;
}

/**
 * The C2S body of op 9, 10 or 13: the 10-byte v1 request body (version field 1, page 0, empty id) then the 8 hash bytes.
 * `hash` is 16 hex characters; anything else is sent as 0 (nothing held).
 */
export function buildHashRequest(op: typeof OP_CATALOG | typeof OP_STATUS | typeof OP_AMOUNTS, hash: string): Uint8Array {
  const b = new Uint8Array(18);
  b.set(buildRequest(op), 0);
  if (/^[0-9a-f]{16}$/.test(hash)) for (let i = 0; i < 8; i++) b[10 + i] = parseInt(hash.slice(i * 2, i * 2 + 2), 16);
  return b;
}

/**
 * The C2S body of op 11: the request body with the search text in the id field (cut to 48 bytes, may be empty; page 0), then
 * u32 rewardMask (bit 31 may be set).
 */
export function buildRandomFilteredRequest(search: string, rewardMask: number): Uint8Array {
  const head = buildRequest(OP_RANDOM_FILTERED, 0, search);
  const b = new Uint8Array(head.length + 4);
  b.set(head, 0);
  new DataView(b.buffer).setUint32(head.length, rewardMask >>> 0, true);
  return b;
}

const hex8 = (bytes: Uint8Array, at: number): string => {
  let s = '';
  for (let i = 0; i < 8; i++) s += bytes[at + i].toString(16).padStart(2, '0');
  return s;
};

const bad = (reason: QuestTrackerErrorReason, detail: string): { ok: false; error: QuestTrackerError } => ({ ok: false, error: { reason, detail } });
const KINDS: QuestKind[] = ['unknown', 'once', 'daily', 'repeatable'];
const toKind = (n: number): QuestKind => KINDS[n] ?? 'unknown';
const REWARD_STATUSES: RewardStatus[] = ['pending', 'derived', 'unknown'];
const toTier = (n: number): QuestTier => (n >= 1 && n <= 3 ? (n as QuestTier) : 0);
const STEP_STATES: StepState[] = ['todo', 'current', 'done', 'hidden'];
const PIN_MODES: Record<number, PinMode> = { 1: 'beam', 2: 'indoor', 3: 'unreachable' };

/** A bounded cursor: every read checks against `end`, and a failed read throws a Fail the parser turns into a result. */
class Fail extends Error {
  constructor(readonly reason: QuestTrackerErrorReason, readonly detail: string) { super(detail); }
}
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
class Cursor {
  pos: number;
  constructor(private readonly dv: DataView, private readonly bytes: Uint8Array, start: number, readonly end: number, private readonly what: string) { this.pos = start; }
  private need(n: number): void {
    if (this.pos + n > this.end) throw new Fail('entry', `${this.what}: needs ${n} bytes at ${this.pos}, ${this.end - this.pos} remain`);
  }
  remaining(): number { return this.end - this.pos; }
  u8(): number { this.need(1); return this.dv.getUint8(this.pos++); }
  u16(): number { this.need(2); const v = this.dv.getUint16(this.pos, true); this.pos += 2; return v; }
  u32(): number { this.need(4); const v = this.dv.getUint32(this.pos, true); this.pos += 4; return v; }
  f32(): number { this.need(4); const v = this.dv.getFloat32(this.pos, true); this.pos += 4; return v; }
  str(maxBytes = Infinity): string {
    const n = this.u16();
    if (n > maxBytes) throw new Fail('entry', `${this.what}: string of ${n} bytes exceeds ${maxBytes}`);
    this.need(n);
    let s: string;
    try {
      s = decoder.decode(this.bytes.subarray(this.pos, this.pos + n));
    } catch {
      throw new Fail('utf8', `${this.what}: invalid UTF-8`);
    }
    this.pos += n;
    return s;
  }
}

/** Reads a u16 length at `pos` and returns the span [start, end) after it, checked against the buffer. */
function span(dv: DataView, bytes: Uint8Array, pos: number, min: number, what: string): { start: number; end: number } {
  if (pos + 2 > bytes.length) throw new Fail('truncated', `${what}: missing length`);
  const len = dv.getUint16(pos, true);
  const start = pos + 2;
  const end = start + len;
  if (end > bytes.length) throw new Fail('truncated', `${what}: needs ${len} bytes, ${bytes.length - start} remain`);
  if (len < min) throw new Fail('entry', `${what}: length ${len} below ${min}`);
  return { start, end };
}

/** Parses an S2C QuestTrackerUpdate body (the bytes after the opcode). Never throws. */
export function parseQuestTrackerUpdate(bytes: Uint8Array): QuestTrackerParse {
  try {
    return parse(bytes);
  } catch (e) {
    if (e instanceof Fail) return bad(e.reason, e.detail);
    return bad('entry', `unexpected: ${e instanceof Error ? e.message : String(e)}`);
  }
}

function parse(bytes: Uint8Array): QuestTrackerParse {
  if (!(bytes instanceof Uint8Array)) return bad('too_short', 'not a byte array');
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // The version is checked first whenever it is readable, so a future-version message shorter than the v1 header
  // still reports 'version' rather than 'too_short'.
  let version: QuestWireVersion = 1;
  if (bytes.length >= 4) {
    const v = dv.getUint32(0, true);
    if (v !== 1 && v !== 2 && v !== 3 && v !== 4 && v !== 5 && v !== 6 && v !== 7 && v !== 8 && v !== 9 && v !== 10 && v !== 11) return bad('version', `unsupported version ${v}`);
    version = v;
  }
  if (bytes.length < HEADER_BYTES) return bad('too_short', `header needs ${HEADER_BYTES} bytes`);
  const kindByte = dv.getUint8(4);
  const count = dv.getUint16(6, true);
  const serverNowUnix = dv.getUint32(8, true);
  switch (kindByte) {
    case 2:
      return { ok: true, msg: { version, kind: 'disabled', serverNowUnix } }; // bytes after the header are ignored
    case 0:
      if (count > MAX_TRACKER_STEPS) return bad('count', `count ${count} exceeds ${MAX_TRACKER_STEPS}`);
      return { ok: true, msg: parseTracker(dv, bytes, count, serverNowUnix, version) };
    case 1:
      if (count > MAX_LOG_ENTRIES) return bad('count', `count ${count} exceeds ${MAX_LOG_ENTRIES}`);
      return { ok: true, msg: parseLog(dv, bytes, count, serverNowUnix, version) };
    case 3:
      if (version < 2) return bad('kind', 'kind 3 needs version 2');
      return { ok: true, msg: parseStarted(dv, bytes, serverNowUnix, version as 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11) };
    case 4:
      if (version < 2) return bad('kind', 'kind 4 needs version 2');
      if (count > MAX_STAMP_ROWS) return bad('count', `count ${count} exceeds ${MAX_STAMP_ROWS}`);
      return { ok: true, msg: parseStamps(dv, bytes, count, serverNowUnix, version as 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11) };
    case 5:
      if (version < 3) return bad('kind', 'kind 5 needs version 3');
      return { ok: true, msg: parseCatalogState(dv, bytes, serverNowUnix, version as 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11) };
    case 6:
      if (version < 3) return bad('kind', 'kind 6 needs version 3');
      if (count > MAX_CHUNK_ENTRIES) return bad('count', `count ${count} exceeds ${MAX_CHUNK_ENTRIES}`);
      return { ok: true, msg: parseCatalogChunk(dv, bytes, count, serverNowUnix, version as 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11) };
    case 7:
      if (version < 3) return bad('kind', 'kind 7 needs version 3');
      return { ok: true, msg: parseStatus(dv, bytes, count, serverNowUnix, version as 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11) };
    case 8:
      if (version < 8) return bad('kind', 'kind 8 needs version 8');
      if (count > MAX_KILL_TASK_ROWS) return bad('count', `count ${count} exceeds ${MAX_KILL_TASK_ROWS}`);
      return { ok: true, msg: parseKillTasks(dv, bytes, count, serverNowUnix, version as 8 | 9 | 10 | 11) };
    case 9:
      if (version < 9) return bad('kind', 'kind 9 needs version 9');
      if (count !== 1) return bad('count', `count ${count} is not 1`);
      return { ok: true, msg: parseRandomOffer(dv, bytes, serverNowUnix, version as 9 | 10 | 11) };
    case 10:
      if (version < 11) return bad('kind', 'kind 10 needs version 11');
      return { ok: true, msg: parseAmounts(dv, bytes, count, serverNowUnix) };
    default:
      return bad('kind', `unknown kind ${kindByte}`);
  }
}

/** Kind 10: the status header shape, then one record per catalog position. */
function parseAmounts(dv: DataView, bytes: Uint8Array, count: number, serverNowUnix: number): QuestTrackerAmounts {
  if (bytes.length < HEADER_BYTES + 13) throw new Fail('truncated', 'amounts: needs 13 body bytes');
  const hash = hex8(bytes, HEADER_BYTES);
  const firstIndex = dv.getUint16(HEADER_BYTES + 8, true);
  const total = dv.getUint16(HEADER_BYTES + 10, true);
  const recordLength = dv.getUint8(HEADER_BYTES + 12);
  if (recordLength < MIN_AMOUNT_RECORD) throw new Fail('entry', `amounts record length ${recordLength} below ${MIN_AMOUNT_RECORD}`);
  const start = HEADER_BYTES + 13;
  if (start + count * recordLength > bytes.length) throw new Fail('truncated', `amounts: ${count} records of ${recordLength} bytes do not fit`);
  const records: QuestAmounts[] = [];
  for (let i = 0; i < count; i++) {
    const at = start + i * recordLength;
    const f = dv.getUint8(at);
    // A u64 as a number: past MAX_SAFE_INTEGER it is held at that, far beyond any reward.
    const xp = dv.getUint32(at + 6, true) * 0x1_0000_0000 + dv.getUint32(at + 2, true);
    records.push({
      xpUpTo: (f & 1) !== 0, luminanceUpTo: (f & 2) !== 0, notesUpTo: (f & 4) !== 0, stamps: dv.getUint8(at + 1),
      xp: Math.min(xp, Number.MAX_SAFE_INTEGER), luminance: dv.getUint32(at + 10, true), noteValue: dv.getUint32(at + 14, true),
    });
  }
  return { version: 11, kind: 'amounts', serverNowUnix, hash, firstIndex, total, records };
}

function parseCatalogState(dv: DataView, bytes: Uint8Array, serverNowUnix: number, version: 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11): QuestTrackerCatalogState {
  if (bytes.length < HEADER_BYTES + 11) throw new Fail('truncated', 'catalog state: needs 11 bytes');
  return {
    version, kind: 'catalogState', serverNowUnix, hash: hex8(bytes, HEADER_BYTES),
    guideCount: dv.getUint16(HEADER_BYTES + 8, true), rewardsPending: (dv.getUint8(HEADER_BYTES + 10) & 1) !== 0,
  };
}

/** Reads one catalog entry at `pos` (its u16 length first); returns it, its exact bytes, and where the next one starts. */
/**
 * `tail`: true reads the v4 requiresGuides tail after the reward lines (a v4 session); 'ifPresent' reads it only when bytes remain in
 * the entry (a cached run, whose session version is not known); false is a v3 entry, which has none.
 * `season`: true reads the v5 season tail after the requiresGuides ids (a v5 entry); never combined with 'ifPresent', since a record
 * of unknown version cannot tell a season tail from nothing (the cache stores the wire version of every v5 run).
 * The v9 recommendedMax follows the season tail and is read only when the season kind was known and 2 bytes are left in the entry.
 */
export function readCatalogEntry(dv: DataView, bytes: Uint8Array, pos: number, what: string, tail: boolean | 'ifPresent' = false, season = false): { entry: CatalogEntry; raw: Uint8Array; next: number } {
  const sp = span(dv, bytes, pos, MIN_CATALOG_ENTRY, what);
  const c = new Cursor(dv, bytes, sp.start, sp.end, what);
  const flags = c.u8();
  const tier = toTier(c.u8());
  const levelMin = c.u16();
  const levelRec = c.u16();
  const levelMax = c.u16();
  const giverWcid = c.u32() >>> 0;
  const questId = c.str();
  const title = c.str();
  const giverName = c.str();
  const status = REWARD_STATUSES[c.u8()] ?? 'unknown';
  const rflags = c.u8();
  const categories = c.u32() >>> 0;
  const lineCount = c.u8();
  const lines: string[] = [];
  for (let i = 0; i < lineCount; i++) {
    const line = c.str();
    if (lines.length < MAX_REWARD_LINES) lines.push(line);
  }
  let requiresGuides: string[] | undefined;
  if (tail === true || (tail === 'ifPresent' && c.remaining() > 0)) {
    const n = c.u8();
    if (n > MAX_REQUIRES_GUIDES) throw new Fail('entry', `${what}: requiresCount ${n} exceeds ${MAX_REQUIRES_GUIDES}`);
    requiresGuides = [];
    for (let i = 0; i < n; i++) requiresGuides.push(c.str(MAX_REQUIRES_GUIDE_ID_BYTES));
  }
  let seasonInfo: QuestSeason | undefined;
  let levelRecMax = 0;
  if (season) {
    const kind = c.u8();
    if (kind === 1) seasonInfo = {};
    else if (kind === 2) seasonInfo = { window: { startUnix: c.u32() >>> 0, endUnix: c.u32() >>> 0 } };
    // Any other kind is undefined by the contract: read no bytes for it (the entry is skipped by its length) and show no season.
    if (kind <= 2 && c.remaining() >= 2) levelRecMax = c.u16();
  }
  return {
    entry: {
      exclusive: (flags & 1) !== 0, hasCooldown: (flags & 2) !== 0, hasReset: (flags & 4) !== 0, tier, levelMin, levelRec, levelRecMax, levelMax, giverWcid, questId, title, giverName, categories,
      reward: { status, random: (rflags & 1) !== 0, varies: (rflags & 2) !== 0, partial: (rflags & 4) !== 0, lines }, ...(requiresGuides ? { requiresGuides } : {}),
      ...(seasonInfo ? { season: seasonInfo } : {}),
    },
    // A copy: the hash covers exactly these bytes, and the caller may hold them past the lifetime of the packet buffer.
    raw: bytes.slice(pos, sp.end),
    next: sp.end,
  };
}

function parseCatalogChunk(dv: DataView, bytes: Uint8Array, count: number, serverNowUnix: number, version: 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11): QuestTrackerCatalogChunk {
  if (bytes.length < HEADER_BYTES + 14) throw new Fail('truncated', 'catalog chunk: needs 14 body bytes');
  const hash = hex8(bytes, HEADER_BYTES);
  const chunkIndex = dv.getUint16(HEADER_BYTES + 8, true);
  const chunkCount = dv.getUint16(HEADER_BYTES + 10, true);
  const totalGuides = dv.getUint16(HEADER_BYTES + 12, true);
  if (chunkCount < 1 || chunkIndex >= chunkCount) throw new Fail('entry', `catalog chunk ${chunkIndex} of ${chunkCount}`);
  let pos = HEADER_BYTES + 14;
  const entries: CatalogEntry[] = [];
  const raw: Uint8Array[] = [];
  for (let i = 0; i < count; i++) {
    const r = readCatalogEntry(dv, bytes, pos, `catalog entry ${i}`, version >= 4, version >= 5);
    entries.push(r.entry);
    raw.push(r.raw);
    pos = r.next;
  }
  return { version, kind: 'catalogChunk', serverNowUnix, hash, chunkIndex, chunkCount, totalGuides, entries, raw };
}

const GROUPS: StatusRecord['group'][] = ['progress', 'notStarted', 'repeatable', 'complete'];

function parseStatus(dv: DataView, bytes: Uint8Array, count: number, serverNowUnix: number, version: 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11): QuestTrackerStatus {
  if (bytes.length < HEADER_BYTES + 13) throw new Fail('truncated', 'status: needs 13 body bytes');
  const hash = hex8(bytes, HEADER_BYTES);
  const firstIndex = dv.getUint16(HEADER_BYTES + 8, true);
  const total = dv.getUint16(HEADER_BYTES + 10, true);
  const recordLength = dv.getUint8(HEADER_BYTES + 12);
  if (recordLength < MIN_STATUS_RECORD) throw new Fail('entry', `status record length ${recordLength} below ${MIN_STATUS_RECORD}`);
  const start = HEADER_BYTES + 13;
  if (start + count * recordLength > bytes.length) throw new Fail('truncated', `status: ${count} records of ${recordLength} bytes do not fit`);
  const records: StatusRecord[] = [];
  for (let i = 0; i < count; i++) {
    const at = start + i * recordLength; // a reader steps by recordLength, so a later version may append fields
    const f = dv.getUint8(at);
    const kg = dv.getUint8(at + 1);
    records.push({
      primary: (f & 1) !== 0, started: (f & 2) !== 0, complete: (f & 4) !== 0, cooldown: (f & 8) !== 0, eligible: (f & 16) !== 0, maxSolvesReached: (f & 32) !== 0,
      kind: toKind(kg & 3), group: GROUPS[(kg >> 2) & 3], availableAtUnix: dv.getUint32(at + 2, true),
      ...(version >= 4 ? { locked: (f & 64) !== 0 } : {}), // bit 6 only counts on a v4 session; a v3 server never sets it
      ...(version >= 5 ? { outOfSeason: (f & 128) !== 0 } : {}), // bit 7 only counts on a v5 session
      ...(version >= 11 && recordLength >= 10 ? { completedAtUnix: dv.getUint32(at + 6, true) } : {}),
    });
  }
  return { version, kind: 'status', serverNowUnix, hash, firstIndex, total, records };
}

function parseTracker(dv: DataView, bytes: Uint8Array, count: number, serverNowUnix: number, version: QuestWireVersion): QuestTrackerTracker {
  let pos = HEADER_BYTES;

  const qb = span(dv, bytes, pos, MIN_QUEST_BLOCK, 'quest block');
  const q = new Cursor(dv, bytes, qb.start, qb.end, 'quest block');
  const qflags = q.u8();
  const tier = toTier(q.u8());
  const cur = q.u8();
  q.u8(); // reserved
  const availableAtUnix = q.u32();
  const quest: TrackerQuest = {
    hasQuest: (qflags & 1) !== 0,
    exclusive: (qflags & 2) !== 0,
    complete: (qflags & 4) !== 0,
    cooldown: (qflags & 8) !== 0,
    attributed: (qflags & 16) !== 0,
    guideMissing: (qflags & 32) !== 0,
    manualFinish: (qflags & 64) !== 0,
    tier,
    currentStep: cur === NO_CURRENT_STEP ? null : cur,
    availableAtUnix,
    questId: q.str(),
    title: q.str(),
    wikiUrl: q.str(),
    attribution: q.str(),
    levelMin: 0,
    levelMax: 0,
    kind: 'unknown',
    reward: { status: 'unknown', random: false, varies: false, partial: false, lines: [] },
  };
  if (version >= 2) readQuestTail(q, quest);
  if (version >= 5) quest.seasonClosed = (qflags & 128) !== 0; // bit 7 only counts on a v5 session; absent below v5
  pos = qb.end; // skips any unknown tail of the quest block

  const steps: TrackerStep[] = [];
  for (let i = 0; i < count; i++) {
    const sp = span(dv, bytes, pos, MIN_STEP, `step ${i}`);
    steps.push(readStep(new Cursor(dv, bytes, sp.start, sp.end, `step ${i}`)));
    pos = sp.end;
  }

  // The pin block: a length of 0 means no pin and nothing follows; it is always sent after the steps.
  if (pos + 2 > bytes.length) throw new Fail('truncated', 'pin block: missing length');
  let pin: TrackerPin | null = null;
  if (dv.getUint16(pos, true) !== 0) {
    // The pin block is bounds-checked against the buffer (a length past the end is truncated), but anything wrong
    // INSIDE it (a mode this reader does not know, a short block, bad UTF-8) costs only the pin: the block is
    // skipped by its length and the quest and steps are kept.
    const pb = span(dv, bytes, pos, 0, 'pin block');
    try {
      if (pb.end - pb.start >= MIN_PIN) pin = readPin(new Cursor(dv, bytes, pb.start, pb.end, 'pin block'));
    } catch (e) {
      if (!(e instanceof Fail)) throw e;
    }
  }
  // v6: the sub-steps block, after the pin block. A length of 0 means none. The block is bounds-checked against the
  // buffer like the pin block, but damage INSIDE it costs only the sub-steps.
  let subSteps: TrackerSubSteps | null = null;
  if (version >= 6) {
    pos += 2 + dv.getUint16(pos, true); // the pin block's length was validated above
    const sb = span(dv, bytes, pos, 0, 'sub-steps block');
    if (sb.end > sb.start) {
      try {
        subSteps = readSubSteps(dv, bytes, sb.start, sb.end, steps.length, version);
      } catch (e) {
        if (!(e instanceof Fail)) throw e;
      }
    }
  }
  return { version, kind: 'tracker', serverNowUnix, quest, steps, pin, subSteps };
}

/** One step in the v1 step layout (state, flags, Counter and Npc fields, text); shared by the step list and the v6 sub-steps. */
function readStep(c: Cursor): TrackerStep {
  const state = STEP_STATES[c.u8()] ?? 'hidden'; // a state this reader cannot show is only a placeholder
  const flags = c.u8();
  const counter = (flags & 1) !== 0 ? { have: c.u16(), need: c.u16() } : null;
  const npcWcid = (flags & 8) !== 0 ? c.u32() >>> 0 : null;
  const text = c.str();
  // A hidden step reveals nothing, whatever the bytes carried: blank text, no counter, no npc.
  const hidden = state === 'hidden';
  return {
    state, optional: (flags & 2) !== 0, manual: (flags & 4) !== 0,
    markable: !hidden && (flags & 16) !== 0, marked: !hidden && (flags & 32) !== 0, earnsStamp: !hidden && (flags & 64) !== 0, guided: !hidden && (flags & 2) !== 0 && (flags & 128) !== 0,
    counter: hidden ? null : counter, npcWcid: hidden ? null : npcWcid, text: hidden ? '' : text,
  };
}

/** The v6 sub-steps block body: parentStep, currentSub (0xFF = none), subCount 1 to 32, flags (reserved below v10), inner id and title, length-prefixed steps, then (v10) u32 placeMask. */
function readSubSteps(dv: DataView, bytes: Uint8Array, start: number, end: number, headerSteps: number, version: QuestWireVersion): TrackerSubSteps {
  const c = new Cursor(dv, bytes, start, end, 'sub-steps block');
  const parentStep = c.u8();
  const cs = c.u8();
  const subCount = c.u8();
  const flags = c.u8(); // reserved below v10
  if (parentStep >= headerSteps) throw new Fail('entry', `sub-steps block: parentStep ${parentStep} at or above ${headerSteps} steps`);
  if (subCount < 1 || subCount > MAX_TRACKER_STEPS) throw new Fail('entry', `sub-steps block: subCount ${subCount} outside 1 to ${MAX_TRACKER_STEPS}`);
  if (cs !== NO_CURRENT_STEP && cs >= subCount) throw new Fail('entry', `sub-steps block: currentSub ${cs} at or above ${subCount}`);
  const innerQuestId = c.str(MAX_SUB_ID_BYTES);
  const innerTitle = c.str(MAX_SUB_TITLE_BYTES);
  const steps: TrackerStep[] = [];
  let pos = c.pos;
  for (let i = 0; i < subCount; i++) {
    if (pos + 2 > end) throw new Fail('entry', `sub-step ${i}: missing length`);
    const len = dv.getUint16(pos, true);
    if (pos + 2 + len > end) throw new Fail('entry', `sub-step ${i}: length ${len} past the block`);
    if (len < MIN_STEP) throw new Fail('entry', `sub-step ${i}: length ${len} below ${MIN_STEP}`);
    steps.push(readStep(new Cursor(dv, bytes, pos + 2, pos + 2 + len, `sub-step ${i}`)));
    pos += 2 + len;
  }
  let placeMask = 0;
  if (version >= 10) {
    if (pos + 4 > end) throw new Fail('entry', 'sub-steps block: missing placeMask');
    placeMask = dv.getUint32(pos, true) >>> 0; // bytes after it are ignored
  }
  return { parentStep, currentSub: cs === NO_CURRENT_STEP ? null : cs, innerQuestId, innerTitle, steps, anyOrder: version >= 10 && (flags & 1) !== 0, placeMask };
}

type QuestTail = Pick<TrackerQuest, 'levelMin' | 'levelMax' | 'kind' | 'reward'>;

/** The v2 quest block tail: levels, kind, reward summary. A kind or status byte this reader does not know degrades to 'unknown'. */
function readQuestTail(q: Cursor, quest: QuestTail): void {
  quest.levelMin = q.u16();
  quest.levelMax = q.u16();
  quest.kind = toKind(q.u8());
  const status = REWARD_STATUSES[q.u8()] ?? 'unknown';
  const flags = q.u8();
  const lineCount = q.u8();
  const lines: string[] = [];
  for (let i = 0; i < lineCount; i++) {
    const line = q.str();
    if (lines.length < MAX_REWARD_LINES) lines.push(line);
  }
  quest.reward = { status, random: (flags & 1) !== 0, varies: (flags & 2) !== 0, partial: (flags & 4) !== 0, lines };
}

function parseStarted(dv: DataView, bytes: Uint8Array, serverNowUnix: number, version: 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11): QuestTrackerStarted {
  // Self-delimiting like every other block: a u16 length, then the fields; bytes a later version appends are skipped.
  const sp = span(dv, bytes, HEADER_BYTES, 0, 'quest started');
  const c = new Cursor(dv, bytes, sp.start, sp.end, 'quest started');
  const questId = c.str();
  const title = c.str();
  const levelMin = c.u16();
  const kind = toKind(c.u8());
  return { version, kind: 'started', serverNowUnix, started: { questId, title, levelMin, kind } };
}

function parseStamps(dv: DataView, bytes: Uint8Array, count: number, serverNowUnix: number, version: 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11): QuestTrackerStamps {
  const c = new Cursor(dv, bytes, HEADER_BYTES, bytes.length, 'stamps');
  const ownCount = c.u32();
  const accountTotal = c.u32();
  const highWater = c.u32();
  const enabled = (c.u8() & 1) !== 0;
  let pos = c.pos;
  const rows: StampLadderRow[] = [];
  for (let i = 0; i < count; i++) {
    const sp = span(dv, bytes, pos, 5, `stamp row ${i}`);
    const r = new Cursor(dv, bytes, sp.start, sp.end, `stamp row ${i}`);
    const threshold = r.u32();
    const flags = r.u8();
    rows.push({
      threshold, reached: (flags & 1) !== 0, gem: (flags & 2) !== 0, gemClaimed: (flags & 4) !== 0,
      crate: ((flags & 0x18) >> 3) as 0 | 1 | 2 | 3, crateClaimed: (flags & 0x20) !== 0,
      pack: (flags & 0x40) !== 0, packClaimed: (flags & 0x80) !== 0, label: r.str(),
    });
    pos = sp.end; // a reader skips to the end of a row by rowLength
  }
  return { version, kind: 'stamps', serverNowUnix, stamps: { ownCount, accountTotal, highWater, enabled, rows } };
}

// An other-realm target arrives as mode 'unreachable' with otherRealm true (label 'In another realm'), never as a beam or indoor pin.
function readPin(c: Cursor): TrackerPin | null {
  const mode = PIN_MODES[c.u8()];
  const flags = c.u8();
  const cellId = c.u32() >>> 0;
  const x = c.f32();
  const y = c.f32();
  const z = c.f32();
  const realmId = c.u16();
  const label = c.str();
  const place = c.str();
  if (!mode) return null;
  return { mode, gated: (flags & 1) !== 0, routeWaypoint: (flags & 2) !== 0, otherRealm: (flags & 4) !== 0, cellId, x, y, z, realmId, label, place };
}

function parseLog(dv: DataView, bytes: Uint8Array, count: number, serverNowUnix: number, version: QuestWireVersion): QuestTrackerLog {
  if (bytes.length < HEADER_BYTES + 4) throw new Fail('truncated', 'log: missing page and pages');
  const page = dv.getUint16(HEADER_BYTES, true);
  const pages = dv.getUint16(HEADER_BYTES + 2, true);
  let pos = HEADER_BYTES + 4;
  const entries: LogEntry[] = [];
  for (let i = 0; i < count; i++) {
    const sp = span(dv, bytes, pos, MIN_LOG_ENTRY, `log entry ${i}`);
    const c = new Cursor(dv, bytes, sp.start, sp.end, `log entry ${i}`);
    const f = c.u8();
    const entry: LogEntry = {
      primary: (f & 1) !== 0,
      started: (f & 2) !== 0,
      complete: (f & 4) !== 0,
      cooldown: (f & 8) !== 0,
      exclusive: (f & 16) !== 0,
      eligible: (f & 32) !== 0,
      tier: toTier(c.u8()),
      levelMin: c.u16(),
      levelMax: c.u16(),
      availableAtUnix: c.u32(),
      questId: c.str(),
      title: c.str(),
      kind: 'unknown',
      maxSolvesReached: false,
    };
    if (version >= 2) {
      entry.kind = toKind(c.u8());
      entry.maxSolvesReached = (c.u8() & 1) !== 0;
    }
    entries.push(entry);
    pos = sp.end;
  }
  return { version, kind: 'log', serverNowUnix, page, pages, entries };
}

const KILL_TASK_STATES: KillTaskState[] = ['gone', 'notTaken', 'inProgress', 'ready', 'turnedIn', 'onCooldown', 'readyAgain'];

/** Kind 9: one length-prefixed block; its quest fields end in the v2 quest tail, and bytes a later version appends are skipped. */
function parseRandomOffer(dv: DataView, bytes: Uint8Array, serverNowUnix: number, version: 9 | 10 | 11): QuestTrackerRandomOffer {
  const sp = span(dv, bytes, HEADER_BYTES, 0, 'random offer');
  const c = new Cursor(dv, bytes, sp.start, sp.end, 'random offer');
  const flags = c.u8();
  const recommended = c.u16();
  const recommendedMax = c.u16();
  const questId = c.str(MAX_QUEST_ID_BYTES);
  const title = c.str(MAX_OFFER_TITLE_BYTES);
  const tail: QuestTail = { levelMin: 0, levelMax: 0, kind: 'unknown', reward: { status: 'unknown', random: false, varies: false, partial: false, lines: [] } };
  readQuestTail(c, tail);
  return {
    version, kind: 'randomOffer', serverNowUnix,
    offer: { exclusive: (flags & 1) !== 0, group: (flags & 2) !== 0, killTask: (flags & 4) !== 0, update: (flags & 8) !== 0, recommended, recommendedMax, questId, title, ...tail },
  };
}

function parseKillTasks(dv: DataView, bytes: Uint8Array, count: number, serverNowUnix: number, version: 8 | 9 | 10 | 11): QuestTrackerKillTasks {
  if (bytes.length < HEADER_BYTES + 2) throw new Fail('truncated', 'kill tasks: missing part and parts');
  const part = dv.getUint8(HEADER_BYTES);
  const parts = dv.getUint8(HEADER_BYTES + 1);
  if (parts > 0 && part >= parts) throw new Fail('entry', `kill tasks: part ${part} of ${parts}`);
  let pos = HEADER_BYTES + 2;
  const rows: KillTaskRow[] = [];
  for (let i = 0; i < count; i++) {
    const sp = span(dv, bytes, pos, MIN_KILL_TASK_ROW, `kill task ${i}`);
    rows.push(readKillTaskRow(new Cursor(dv, bytes, sp.start, sp.end, `kill task ${i}`)));
    pos = sp.end; // a reader skips to the end of a row by its length
  }
  return { version, kind: 'killTasks', serverNowUnix, part, parts, rows };
}

function readKillTaskRow(c: Cursor): KillTaskRow {
  const state = KILL_TASK_STATES[c.u8()] ?? 'gone';
  const flags = c.u8();
  const touchedAtUnix = c.u32();
  const turnedInAtUnix = c.u32();
  const availableAtUnix = c.u32();
  const counterCount = c.u8();
  c.u8(); // reserved
  if (counterCount > MAX_KILL_TASK_COUNTERS) throw new Fail('count', `kill task: ${counterCount} counters exceed ${MAX_KILL_TASK_COUNTERS}`);
  const id = c.str(MAX_KILL_TASK_ID_BYTES);
  const title = c.str(MAX_KILL_TASK_NAME_BYTES);
  const npc = c.str(MAX_KILL_TASK_NAME_BYTES);
  const text = c.str(MAX_KILL_TASK_TEXT_BYTES);
  const counters: KillTaskCounter[] = [];
  for (let i = 0; i < counterCount; i++) counters.push({ have: c.u16(), need: c.u16(), label: c.str(MAX_KILL_TASK_LABEL_BYTES) });
  return { id, state, anyCounter: (flags & 1) !== 0, directions: (flags & 2) !== 0, noGuide: (flags & 4) !== 0, ...(flags & 8 ? { asked: true } : {}), touchedAtUnix, turnedInAtUnix, availableAtUnix, title, npc, text, counters };
}

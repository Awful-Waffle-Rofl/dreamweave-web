/**
 * The locked-door ladder of the shared walker (AgentApi.walkTo), in the owner's order, one try at a time, each try's own result waited for:
 *
 *  1. learn the lock state from the server's answer ("The door is locked!"; the walker's lockedDoors remembers it) - done by the caller;
 *  2. KEYS: every pack item the server treats as a key, in pack order, each used on the door and answered before the next goes out;
 *  3. LOCKPICK: a lockpick, only with the Lockpick skill trained, at most {@link MAX_PICK_TRIES} tries, each answered before the next;
 *  4. a door only a lever or switch opens is the walker's own `notByHand` case (it never gets here);
 *  5. nothing opened it: the ladder ends at once, saying what is missing.
 *
 * What the client can know, checked against ACE (Source/ACE.Server):
 *  - a key's code and a door's lock code are NOT sent to the client: PropertyString.KeyCode (13) and LockCode (12) carry no
 *    [AssessmentProperty] (Enum/Properties/PropertyString.cs), so no code can be matched; a key is tried and the server's answer decides;
 *  - the candidates are the items the server treats as keys: ItemType.Key (0x4000). Lockpicks carry that ItemType too (ACE world: all 468
 *    Key weenies and all 10 Lockpick weenies have ItemType 0x4000), and a lockpick alone carries ObjectDescriptionFlag.Lockpick (0x20000,
 *    Lockpick.cs:29), so that flag tells a pick from a key; the word "key" in a name is never the test;
 *  - a wrong key costs nothing (Lock.cs UnlockerHelper.UseUnlocker: IncorrectKey sends only UseDone KeyDoesntFitThisLock; the key is not
 *    consumed, ConsumeUnlocker runs only on a success or a failed pick), a key that unlocks loses one use ("Your key has N uses left." /
 *    "Your key is used up." when Structure reaches 0), and a failed pick loses one use of the pick ("You have failed to pick the lock.  It is
 *    still locked.  Your lockpicks have N uses left.").
 *
 * The server's answers, by line (UnlockerHelper.ConsumeUnlocker, UseUnlocker; WeenieErrorText.ts):
 *   unlocked, key       "The <door> has been unlocked."
 *   unlocked, pick      "You have successfully picked the lock!  It is now unlocked."
 *   wrong key           UseDone KeyDoesntFitThisLock          "The key doesn't fit this lock."
 *   failed pick         "You have failed to pick the lock.  It is still locked."
 *   pick, untrained     UseDone YouArentTrainedInLockpicking  "You aren't trained in lockpicking!"
 *   key or pick refused UseDone YouCannotLockOrUnlockThat     "You can't lock or unlock that!"  (a door with no lock code takes no key;
 *                       a lock with no ResistLockpick, or 9999 and up, cannot be picked: LockHelper.IsPickable)
 *   already unlocked    UseDone LockAlreadyUnlocked           "The lock is already unlocked."
 *   door is open        UseDone YouCannotLockWhatIsOpen       "You can't lock or unlock what is open!"
 */
import type { AgentItem } from './types.ts';

/** ACE ItemType.Key: what the server treats as a key (and every lockpick, too). */
export const ITEM_TYPE_KEY = 0x4000;
/** ACE ObjectDescriptionFlag.Lockpick: set on a lockpick alone (Lockpick.cs). */
export const OBJECT_DESC_LOCKPICK = 0x20000;
/** Pick tries one door gets, all picks together. */
export const MAX_PICK_TRIES = 5;
/** How long one try's answer is waited for (ms): the server first walks you to the door, then answers. */
export const UNLOCK_ANSWER_MS = 10_000;
/** While the client's use is still in flight (busy), silence is not declared before this (ms): ACE's own walk to the door may take 15 s (SERVER_MOVETO_MS) before it answers. */
export const UNLOCK_BUSY_MAX_MS = 20_000;
/** The whole ladder for one door gives up after this long (ms). */
export const UNLOCK_TOTAL_MS = 90_000;
/** After the short step of an unanswered use, this long (ms) for the step to be made and the server to drop its own walk, then the same use once more. */
export const UNLOCK_STEP_SETTLE_MS = 1_500;
/** Why an unlock or a loot ends when the server never answered a use. */
export const USE_NEVER_ANSWERED = 'a use was never answered';

const KEY_UNLOCKED = /has been unlocked/i;
const PICK_UNLOCKED = /successfully picked the lock/i;
/** ACE Key.cs: a key at Structure 0 is deleted and the use answered UseDone YouCannotUseThatItem. It is spent, not a lock that takes no key. */
const SPENT = /cannot use that item/i;
const WRONG_KEY = /key doesn't fit this lock/i;
const PICK_FAILED = /failed to pick the lock/i;
const UNTRAINED = /aren't trained in lockpicking/i;
const CANNOT = /can't lock or unlock that/i;
const ALREADY = /lock is already unlocked/i;
const OPEN = /can't lock or unlock what is open/i;
const TOO_BUSY = /too busy/i;

export interface UnlockEnv {
  now(): number;
  /** The client's own use-in-flight state (a use is busy from its send to the server's UseDone). */
  busy(): boolean;
  /** What you carry, in pack order. */
  inventory(): AgentItem[];
  /** The Lockpick skill's training; null when the client cannot say (the server's answer then decides). */
  lockpickTraining(): 'untrained' | 'trained' | 'specialized' | null;
  /** Sends the use of `source` on `target`; false when the client refused to send it (another use still waits for the server). */
  useWithTarget(source: number, target: number): boolean;
  /** The newest event number now. */
  seq(): number;
  /** Chat lines and refusals since an event number (text only: the server's own words). */
  texts(since: number): string[];
  /** One short step (a movement key held a moment): it ends a walk or turn the server left hanging. Absent: no step, no second try. */
  shortStep?(): void;
}

export type UnlockStatus =
  | { kind: 'waiting' }
  /** `by` is the item that unlocked it (null: it was found already unlocked or open). `silent`: the server said nothing; the door is tried open to find out. */
  | { kind: 'unlocked'; by: { guid: number; name: string; pick: boolean } | null; silent?: boolean; open?: boolean; message: string }
  /** `unanswered`: the server never answered a use (the client still waits for its UseDone), so nothing is known about the lock. */
  | { kind: 'failed'; missing: string; message: string; unanswered?: boolean };

type Outcome = 'unlocked' | 'spent' | 'wrong-key' | 'pick-failed' | 'untrained' | 'cannot' | 'already' | 'open' | 'busy';

interface Pending { item: AgentItem; pick: boolean; at: number; seq: number; outcome?: Outcome; outAt?: number; steppedAt?: number; retried?: boolean }

export class DoorUnlocker {
  private readonly startedAt: number;
  private phase: 'keys' | 'picks' = 'keys';
  private pending: Pending | null = null;
  private readonly learnedPicks = new Set<number>();
  private readonly keyNames: string[] = [];
  private pickTries = 0;
  private keyRefused: boolean;
  private unpickable = false;
  private untrained = false;
  private busyRetries = 0;
  private notSent = 0;
  private sawAnyPick = false;

  /**
   * @param door the locked door
   * @param prefer the item that unlocked this door before (a door that locks itself again takes its key first)
   * @param skip items the server REFUSED on this door (wrong key, a spent key, a lock that takes no key): a lock does not change, so the caller keeps them for the session
   * @param silent items that answered nothing: kept by the caller for this walk only (a slow server's right key must not be struck off for good)
   * @param keyRefused the server already said this lock takes no key (an earlier walk)
   */
  constructor(
    private readonly env: UnlockEnv,
    /** `plain`: the door's own name as ACE words it in "The <name> has been unlocked." (a key's success line must name it). */
    private readonly door: { guid: number; name: string; plain?: string },
    private readonly prefer?: number,
    private readonly skip: Set<number> = new Set(),
    private readonly silent: Set<number> = new Set(),
    keyRefused = false,
  ) {
    this.startedAt = env.now();
    this.keyRefused = keyRefused;
  }

  /** The server said this lock takes no key at all (the caller remembers it for the door). */
  get lockTakesNoKey(): boolean { return this.keyRefused; }

  private unlockedBy(t: string): boolean {
    if (PICK_UNLOCKED.test(t)) return true;
    return KEY_UNLOCKED.test(t) && (!this.door.plain || t.toLowerCase().includes(this.door.plain.toLowerCase()));
  }

  private isPick(i: AgentItem): boolean { return ((i.objectDescFlags ?? 0) & OBJECT_DESC_LOCKPICK) !== 0 || this.learnedPicks.has(i.guid); }
  private isUnlocker(i: AgentItem): boolean { return ((i.itemType ?? 0) & ITEM_TYPE_KEY) !== 0 && i.where !== 'equipped'; }

  private read(p: Pending): Outcome | null {
    let found: Outcome | null = null;
    for (const t of this.env.texts(p.seq)) {
      if (this.unlockedBy(t)) return 'unlocked';
      if (SPENT.test(t)) found = 'spent';
      if (WRONG_KEY.test(t)) found = 'wrong-key';
      else if (PICK_FAILED.test(t)) found = 'pick-failed';
      else if (UNTRAINED.test(t)) found = 'untrained';
      else if (CANNOT.test(t)) found = 'cannot';
      else if (ALREADY.test(t)) found = found ?? 'already';
      else if (OPEN.test(t)) found = found ?? 'open';
      else if (TOO_BUSY.test(t)) found = found ?? 'busy';
    }
    return found;
  }

  step(): UnlockStatus {
    const now = this.env.now();
    if (now - this.startedAt > UNLOCK_TOTAL_MS) return this.fail('no answer within the ladder\'s time');
    const p = this.pending;
    if (p) {
      if (!p.outcome) {
        const out = this.read(p);
        if (out) { p.outcome = out; p.outAt = now; }
      }
      if (p.outcome) {
        // The answer is in; the use's own UseDone follows within the tick. Wait it out before anything else is sent.
        if (this.env.busy() && now - (p.outAt ?? now) < UNLOCK_BUSY_MAX_MS) return { kind: 'waiting' };
        this.pending = null;
        const done = this.apply(p, p.outcome);
        if (done) return done;
      } else if (p.steppedAt !== undefined || now - p.at > (this.env.busy() ? UNLOCK_BUSY_MAX_MS : UNLOCK_ANSWER_MS)) {
        // Still in flight after 20 s: never answered. Nothing is known about the lock, so it is never reported unlocked.
        if (p.steppedAt !== undefined || this.env.busy()) return this.stuck(p, now);
        // Said nothing, and the client's use is over (not busy: the server answered, in no words): the
        // item is not tried again this walk (not struck off for the session), and a key that was silent may have worked, so the door itself is
        // tried.
        this.pending = null;
        this.silent.add(p.item.guid);
        if (p.pick) this.pickTries++;
        else {
          this.keyNames.push(p.item.name);
          return { kind: 'unlocked', by: { guid: p.item.guid, name: p.item.name, pick: false }, silent: true, message: `${p.item.name} on ${this.door.name}: the server said nothing; trying the door` };
        }
      } else return { kind: 'waiting' };
    }
    if (this.env.busy()) return { kind: 'waiting' };
    return this.next();
  }

  /** A use the server never answered: one short step and the same use once more; a second silence (or no way to try again) ends the unlock. */
  private stuck(p: Pending, now: number): UnlockStatus {
    if (p.steppedAt === undefined) {
      if (p.retried || !this.env.shortStep) return this.unanswered(p);
      this.env.shortStep();
      p.steppedAt = now;
      return { kind: 'waiting' };
    }
    if (now - p.steppedAt < UNLOCK_STEP_SETTLE_MS) return { kind: 'waiting' };
    // The client may refuse a use while the first still waits for its UseDone: that ends it too.
    // A pick is not sent again: the first may have run and failed with only its answer lost, and a second would cost another use.
    if (p.pick || !this.env.useWithTarget(p.item.guid, this.door.guid)) return this.unanswered(p);
    // The first send's event number is kept, so a late answer to it still counts.
    this.pending = { item: p.item, pick: p.pick, at: now, seq: p.seq, retried: true };
    return { kind: 'waiting' };
  }

  private unanswered(p: Pending): UnlockStatus {
    this.pending = null;
    this.silent.add(p.item.guid);
    return { kind: 'failed', unanswered: true, missing: USE_NEVER_ANSWERED, message: `${p.item.name} on ${this.door.name}: ${USE_NEVER_ANSWERED}` };
  }

  private apply(p: Pending, out: Outcome): UnlockStatus | null {
    const by = { guid: p.item.guid, name: p.item.name, pick: p.pick };
    switch (out) {
      case 'unlocked': return { kind: 'unlocked', by, message: `${p.item.name} ${p.pick ? 'picked' : 'unlocked'} ${this.door.name}` };
      case 'already': return { kind: 'unlocked', by: null, message: `${this.door.name} was already unlocked` };
      case 'open': return { kind: 'unlocked', by: null, open: true, message: `${this.door.name} is open` };
      case 'busy':
        // Not an answer about the lock: the same try again (a few times).
        if (++this.busyRetries > 5) return this.fail('the server kept answering "too busy"');
        return null;
      case 'spent':
        // A key with no uses left (Key.cs deletes it at Structure 0): not tried again; says nothing about the lock.
        this.skip.add(p.item.guid);
        return null;
      case 'wrong-key':
        // A key the server rejected. (A lockpick never answers this.)
        this.keyNames.push(p.item.name);
        this.skip.add(p.item.guid);
        return null;
      case 'pick-failed':
        // A pick: the item is one (learned for the rest of the ladder even when it carried no flag), the try is spent.
        this.learnedPicks.add(p.item.guid);
        this.pickTries++;
        return null;
      case 'untrained':
        this.learnedPicks.add(p.item.guid);
        this.untrained = true;
        return null;
      case 'cannot':
        // From a key: the lock takes no key at all (no lock code). From a pick: the lock cannot be picked (ResistLockpick absent or >= 9999).
        if (p.pick) this.unpickable = true;
        else { this.keyRefused = true; this.keyNames.push(p.item.name); this.skip.add(p.item.guid); }
        return null;
    }
  }

  private next(): UnlockStatus {
    const all = this.env.inventory().filter((i) => this.isUnlocker(i));
    if (this.phase === 'keys') {
      const keys = all.filter((i) => !this.isPick(i) && !this.skip.has(i.guid) && !this.silent.has(i.guid));
      if (this.prefer !== undefined) keys.sort((a, b) => Number(b.guid === this.prefer) - Number(a.guid === this.prefer));
      if (!this.keyRefused && keys.length) return this.send(keys[0], false);
      this.phase = 'picks';
    }
    const picks = all.filter((i) => this.isPick(i));
    if (picks.length) this.sawAnyPick = true;
    if (this.unpickable || this.untrained || !picks.length) return this.fail();
    if (this.env.lockpickTraining() === 'untrained') { this.untrained = true; return this.fail(); }
    if (this.pickTries >= MAX_PICK_TRIES) return this.fail();
    return this.send(picks[0], true);
  }

  private send(item: AgentItem, pick: boolean): UnlockStatus {
    const seq = this.env.seq();
    if (!this.env.useWithTarget(item.guid, this.door.guid)) {
      // The client would not send it (another use still waits for the server): next tick, a bounded number of times.
      if (++this.notSent > 50) return this.fail('your client would not send the use (another use of yours never finished)');
      return { kind: 'waiting' };
    }
    this.notSent = 0;
    this.pending = { item, pick, at: this.env.now(), seq };
    return { kind: 'waiting' };
  }

  private fail(why?: string): UnlockStatus {
    const parts: string[] = [];
    if (this.keyRefused) parts.push("this lock takes no key (the server refused every key on it with \"You can't lock or unlock that!\")");
    else if (this.keyNames.length) parts.push(`no key that fits (tried ${this.keyNames.join(', ')}; the key doesn't fit this lock)`);
    else parts.push('no key in your pack');
    if (this.unpickable) parts.push('it cannot be picked (a lock only its key opens)');
    else if (this.untrained) parts.push('you are not trained in Lockpick');
    else if (!this.sawAnyPick) parts.push('no lockpick in your pack');
    else if (this.pickTries >= MAX_PICK_TRIES) parts.push(`${this.pickTries} picks failed and it is still locked`);
    if (why) parts.push(why);
    const missing = parts.join('; ');
    return { kind: 'failed', missing, message: `${this.door.name} is locked and nothing you carry opens it: ${missing}` };
  }
}

const PROP_BOOL_LOCKED = 3;
/** ResistLockpick: the lock's difficulty (ACE sends it only while the door or chest is locked, AppraiseInfo). */
const PROP_INT_RESIST_LOCKPICK = 38;
/** AppraisalLockpickSuccessPercent: your chance, sent only for a locked one (and on GDLE only with Lockpick trained). */
const PROP_INT_LOCKPICK_SUCCESS_PERCENT = 173;
/**
 * What the door's appraisal says about its lock: locked (Locked, or a success chance, which only a locked one has),
 * and the lock's difficulty (ResistLockpick) when known. Before 2026-11-17 the difficulty was read from 173, the
 * success percent, so VTank's skill-versus-difficulty test compared your skill with your own chance; and GDLE,
 * which sends ResistLockpick on unlocked doors too, would have read every such door as locked.
 */
export function doorLock(data: { int?: Record<number, number>; bool?: Record<number, boolean> } | null): { locked: boolean; difficulty?: number } {
  if (!data) return { locked: false };
  const flag = data.bool?.[PROP_BOOL_LOCKED];
  const locked = flag === true || (flag === undefined && data.int?.[PROP_INT_LOCKPICK_SUCCESS_PERCENT] !== undefined);
  const difficulty = locked ? data.int?.[PROP_INT_RESIST_LOCKPICK] : undefined;
  return { locked, ...(difficulty !== undefined ? { difficulty } : {}) };
}

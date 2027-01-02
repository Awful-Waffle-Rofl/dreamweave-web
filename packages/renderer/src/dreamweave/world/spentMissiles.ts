/**
 * Spent projectiles. On a hit ACE sends SetState (Ethereal, IgnoreCollisions, NoDraw, Cloaked, lights off), PlayScript Explode and VectorUpdate 0,
 * sends nothing more, and destroys the object 5 s later (ACE SpellProjectile.ProjectileImpact). Until then the client keeps stepping the object and
 * its emitters. With `ServerObjectManager.spentMissiles` on, a spent projectile is dropped as soon as it has nothing left to show or sound, and its
 * guid is remembered so the server's later messages for it are neither queued nor revived. What is not proven finished stays for the server's delete.
 */
import { PhysicsState } from '@ac/shared';
import { pagePerfSwitch } from '../perf/perfSwitch.js';
import type { ObjectRecord } from '@ac/world-geom/records/objectRecord.js';

/** On by default in DreamWeave: nothing visible or audible changes, only the cost. */
export const SPENT_MISSILES_DREAMWEAVE_DEFAULT = true;

/** `?spentmissiles=`: spent projectiles are dropped before the server deletes them. */
export const spentMissilesOn: () => boolean = pagePerfSwitch('spentmissiles', SPENT_MISSILES_DREAMWEAVE_DEFAULT);

/** Frame seconds a projectile has been spent before it may go. */
export const SPENT_AFTER_S = 1;
/** Frame seconds between two looks at one spent projectile's effects. */
export const SPENT_ASK_EVERY_S = 0.25;
/** Frame seconds a dropped guid is remembered when the server never speaks of it again. */
export const DROPPED_REMEMBER_S = 60;

const SPENT_STATE = PhysicsState.NoDraw | PhysicsState.Ethereal;

/**
 * Hit and stopped: not drawn, not collided with, and the server left it no velocity. A Gravity body (an arc) is stopped by the server too, but this
 * client's own fall adds vel.z back each step, so its vel.z is not asked.
 */
export function isSpent(physicsState: number, vel: { x: number; y: number; z: number }): boolean {
  return (physicsState & SPENT_STATE) === SPENT_STATE && vel.x === 0 && vel.y === 0
    && (vel.z === 0 || (physicsState & PhysicsState.Gravity) !== 0);
}

/** What of the object itself holds it back, apart from its scripts and emitters: a held item. No light does: a hidden projectile's goes out at the hit. */
export function missileStillShows(obj: { record?: ObjectRecord }): boolean {
  return (obj.record?.held.length ?? 0) > 0;
}

/** What is asked of an emitter (ParticleSystem). One that cannot answer `isQuietAtRest` counts as not finished. */
export interface SpentEmitter {
  readonly isDone: boolean;
  readonly isDisposed: boolean;
  readonly isStopped: boolean;
  readonly activeCount: number;
  readonly isQuietAtRest?: boolean;
}

/**
 * None of `emitters` can draw again: each is done, disposed, or empty and unable to emit while its object stands still. `moving`: the object turns
 * (omega) or falls, so an emitter's origin may still move and only a stopped one counts.
 */
export function emittersFinished(emitters: Iterable<SpentEmitter> | undefined, moving: boolean): boolean {
  if (emitters === undefined) return true;
  for (const e of emitters) {
    if (e.isDone || e.isDisposed) continue;
    if (moving ? e.isStopped && e.activeCount === 0 : e.isQuietAtRest === true) continue;
    return false;
  }
  return true;
}

/** One manager's spent projectiles: which are being watched, and which guids it dropped. Times are the manager's frame clock, in seconds. */
export class SpentMissiles {
  /** Projectiles dropped so far. */
  drops = 0;
  /** Found finished in this frame's walk over the projectiles; the manager drops them after it. */
  readonly due: number[] = [];
  private now = 0;
  private nextPrune = 0;
  /** Spent projectile to the time of the next look at it. */
  private readonly watching = new Map<number, number>();
  /** Dropped guid to its instance stamp and the time it was dropped, oldest first. */
  private readonly memory = new Map<number, { instance: number | undefined; at: number }>();

  constructor(private readonly isNewer: (a: number, b: number) => boolean) {}

  /** How many dropped guids are remembered. */
  get remembered(): number { return this.memory.size; }

  frame(now: number): void {
    this.now = now;
    if (now < this.nextPrune) return;
    this.nextPrune = now + 1;
    for (const [guid, m] of this.memory) {
      if (now - m.at < DROPPED_REMEMBER_S) break;
      this.memory.delete(guid);
    }
  }

  /**
   * True when the projectile has been spent for SPENT_AFTER_S and its effects are due to be looked at. `vertical`: its vel.z is not 0. A Gravity
   * body lying on the ground has one only every other frame (the fall adds it, the contact takes it away), so a look that finds one waits a frame:
   * one still there means the body is falling. Without the wait an even number of frames between looks could land on the same frame every time.
   */
  ready(guid: number, spent: boolean, vertical = false): boolean {
    if (!spent) {
      this.watching.delete(guid);
      return false;
    }
    const at = this.watching.get(guid);
    if (at === undefined) {
      this.watching.set(guid, this.now + SPENT_AFTER_S);
      return false;
    }
    if (this.now < at) return false;
    if (vertical && at > 0) {
      this.watching.set(guid, 0); // due at once: the next frame looks, whatever it finds
      return false;
    }
    this.watching.set(guid, this.now + SPENT_ASK_EVERY_S);
    return true;
  }

  remember(guid: number, instance: number | undefined): void {
    this.drops++;
    this.watching.delete(guid);
    this.memory.delete(guid);
    this.memory.set(guid, { instance, at: this.now });
  }

  /** Whether `guid` was dropped here and is still remembered (`frame` expires them). */
  has(guid: number): boolean {
    return this.memory.has(guid);
  }

  /**
   * A server message for `guid`: true when it is for a projectile dropped here (not a newer instance, which waits for its CreateObject as always).
   * `deleting`: it is the DeleteObject, which ends the memory.
   */
  message(guid: number, instance: number | undefined, deleting: boolean): boolean {
    const m = this.memory.get(guid);
    if (m === undefined) return false;
    if (instance !== undefined && m.instance !== undefined && this.isNewer(instance, m.instance)) return false;
    if (deleting) this.memory.delete(guid);
    return true;
  }

  /** A CreateObject for `guid`: it is an object again. */
  forget(guid: number): void { this.memory.delete(guid); }

  /** The projectile left the table some other way. */
  untrack(guid: number): void { this.watching.delete(guid); }

  stopWatching(): void { this.watching.clear(); }

  clear(): void {
    this.watching.clear();
    this.memory.clear();
    this.due.length = 0;
  }
}

/**
 * Set the switch on a ServerObjectManager: main.ts at start-up, and acDebug.setSpentMissiles in a running page (null = the page's own value). Off, no
 * projectile is dropped; the guids already dropped stay remembered, so their late messages still queue nothing.
 */
export function installSpentMissiles(som: { spentMissiles: boolean; droppedMissiles: SpentMissiles }, on: boolean | null = null): boolean {
  som.spentMissiles = on ?? spentMissilesOn();
  if (!som.spentMissiles) som.droppedMissiles.stopWatching();
  return som.spentMissiles;
}

/** The object blob gate's `droppedByUs` (world/ObjectBlobGate.ts), asking whichever manager `manager` answers with when a message comes. */
export function droppedByUsGate(
  manager: () => { droppedMissiles: SpentMissiles } | null | undefined,
): (guid: number, instanceSequence: number | undefined, deleting: boolean) => boolean {
  return (guid, instanceSequence, deleting) => manager()?.droppedMissiles.message(guid, instanceSequence, deleting) === true;
}

/** What main.ts knows about a spent projectile that the manager does not. */
export interface SpentMissileHost<O> {
  objects: { droppedMissiles: SpentMissiles; missileEffectsDone: ((obj: O, moving: boolean) => boolean) | null };
  /** The PhysicsScript player. */
  scripts: { effectsFinished(anchor: ObjectRecord, moving: boolean): boolean };
  /** The client's queue of messages by guid. */
  messages: { has(guid: number): boolean; discards: ((guid: number) => boolean) | null };
  /** Guids the player has selected: a selection is not taken away early. */
  selected(): number;
  target(): number | null;
}

export function wireSpentMissiles<O extends { guid: number; record?: ObjectRecord }>(host: SpentMissileHost<O>): void {
  const { objects, scripts, messages } = host;
  messages.discards = (guid) => objects.droppedMissiles.has(guid);
  objects.missileEffectsDone = (obj, moving) => obj.record !== undefined && obj.guid !== host.selected() && obj.guid !== host.target()
    && !messages.has(obj.guid) && scripts.effectsFinished(obj.record, moving);
}

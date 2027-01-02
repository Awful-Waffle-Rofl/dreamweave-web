/**
 * BUG.object-blobs-dropped-before-create — the SmartBox object-message
 * handlers queue a message they cannot apply yet instead of dropping it.
 *
 * Retail (reference/client-eol, decomp): HandleDeleteObject @ 00451ea0,
 * HandleObjDescEvent @ 00453340, HandleSetState @ 004533e0,
 * HandleVectorUpdate @ 00453480, HandlePickupEvent @ 00453530,
 * HandleParentEvent @ 004535d0 and UnpackPositionEvent @ 004542c0 each look
 * the object up and compare the message's instance stamp with the object's
 * update_times[INSTANCE_TS]. No object, or an object OLDER than the message
 * (its new CreateObject is still on the way), and the message goes to
 * CObjectMaint::QueueBlobForObject @ 005092d0 (returning NETBLOB_QUEUED);
 * SmartBox::ProcessObjectNetBlobs @ 00454b20 replays the queue when the
 * object is created, and the null placeholder holding it is destroyed after
 * NONVISIBLE_OBJECT_DESTRUCTION_TIME if it never is. HandleParentEvent
 * checks the holder against the stamp (it is the holder's instance) and
 * queues on whichever of the holder and the item is missing.
 *
 * An object NEWER than the message gets NETBLOB_OLD_INSTANCE: the message
 * is dropped (equal stamps apply it).
 *
 * Pre-fix every one of these returned early for an unknown guid: e.g. ACE
 * sends a wielded item's ParentEvent before its CreateObject
 * (BUG.wielded-item-left-behind-on-teleport), and a DeleteObject racing a
 * CreateObject was lost, leaving the object in the world.
 *
 * BUG.released-object-revive-behind-gate - an object ObjectMaint let go of
 * (25 s out of sight) is "no object" here too, so the gate would queue every
 * later message for it, and ACE, which still counts it as known, sends no
 * CreateObject to end the wait. Retail has no such case: ACE is not retail's
 * server, and the retail queue would simply expire. So the gate asks the
 * owner to re-make a released object BEFORE it decides (deps.reviveReleased),
 * for the messages that mean the server still tracks it (position, movement,
 * state, ObjDesc, vector, a ParentEvent's holder, a create's parent), and to
 * forget the kept record for a DeleteObject. A revive inside the handler
 * itself, after the gate, was unreachable for exactly these guids.
 */
import type { ServerMessageHandlers } from '../network/ServerMessageHandler.js';

/** The handlers whose message targets one object and carries its instance stamp. */
export const OBJECT_BLOB_HANDLERS = [
  'onObjectDelete', 'onUpdatePosition', 'onMovementEvent', 'onSetState',
  'onObjDescEvent', 'onPickupEvent', 'onVectorUpdate',
] as const satisfies ReadonlyArray<keyof ServerMessageHandlers>;

/**
 * What the gate does with a message for a guid it has no object for, before it
 * queues: `revive` re-makes an object ObjectMaint let go (the server still
 * counts it as known); `forget` drops the kept record (the server deleted it).
 * Absent: queue only (retail's behaviour).
 */
export type UnknownGuidAction = 'revive' | 'forget';

/** Per handler: what a message for a guid with no object first does (see {@link UnknownGuidAction}). */
const UNKNOWN_GUID_ACTION: Partial<Record<(typeof OBJECT_BLOB_HANDLERS)[number], UnknownGuidAction>> = {
  onObjectDelete: 'forget',
  onUpdatePosition: 'revive',
  onMovementEvent: 'revive',
  onSetState: 'revive',
  onObjDescEvent: 'revive',
  onVectorUpdate: 'revive',
};

export interface ObjectBlobGate {
  /**
   * Queue `replay` for `guid` and return true when the message cannot be
   * applied now (no object, an older instance than `instanceSequence`, or
   * earlier messages for it still queued), or return true WITHOUT queuing
   * when the message names an older instance than the object
   * (NETBLOB_OLD_INSTANCE: dropped); false = apply it now.
   */
  defer(guid: number, instanceSequence: number | undefined, replay: () => void, onUnknown?: UnknownGuidAction): boolean;
  /**
   * HandleCreateObject @ 00454c80's first test: a CreateObject whose
   * PhysicsDesc parent is not known yet is queued ON THE PARENT, whole, and
   * replayed when the parent is created. True = queued.
   */
  deferUntilKnown(guid: number, replay: () => void): boolean;
}

/**
 * Wrap the object-message handlers so each first asks `gate` whether to
 * defer; a deferred message re-enters the wrapped handler on replay (and is
 * asked again, so a still-missing holder re-queues a ParentEvent).
 */
export function gateObjectHandlers(handlers: ServerMessageHandlers, gate: ObjectBlobGate): ServerMessageHandlers {
  const out: ServerMessageHandlers = { ...handlers };
  for (const key of OBJECT_BLOB_HANDLERS) {
    const inner = handlers[key] as ((d: { guid: number; instanceSequence?: number }) => void) | undefined;
    if (!inner) continue;
    const onUnknown = UNKNOWN_GUID_ACTION[key];
    const wrapped = (d: { guid: number; instanceSequence?: number }): void => {
      if (gate.defer(d.guid, d.instanceSequence, () => wrapped(d), onUnknown)) return;
      inner(d);
    };
    (out as Record<string, unknown>)[key] = wrapped;
  }
  const parent = handlers.onParentEvent;
  if (parent) {
    const wrappedParent: NonNullable<ServerMessageHandlers['onParentEvent']> = (d) => {
      // HandleParentEvent: the stamp is the HOLDER's instance (ACE
      // GameMessageParentEvent writes creature.Sequences ObjectInstance), so
      // the holder is checked with it; then the item need only exist.
      if (gate.defer(d.creatureGuid, d.instanceSequence, () => wrappedParent(d), 'revive')) return;
      if (gate.defer(d.wieldedGuid, undefined, () => wrappedParent(d))) return;
      parent(d);
    };
    out.onParentEvent = wrappedParent;
  }
  return out;
}

/** What the gate needs to know about the client's objects. */
export interface ObjectBlobGateDeps {
  /** The queue (PendingPlayScripts — one per client, so an object's messages keep their order). */
  queue: {
    queue(guid: number, replay: () => void, now: number, ready?: () => boolean): void;
    has(guid: number): boolean;
  };
  /** The world record's instance stamp: a number, undefined when it has none, null when there is no world record. */
  worldInstance(guid: number): number | undefined | null;
  /** True for an object the client knows without a world record (ourselves, our pack, an open chest's contents). */
  knownWithoutWorldRecord(guid: number): boolean;
  /**
   * Re-make an object ObjectMaint let go of (and the items it held) through the
   * create path, so it has a world record again; true when one was made.
   * `instanceSequence` is the message's stamp: one that differs from the kept
   * record's (older, or newer and so waiting for its own create) re-makes
   * nothing. Absent: no revive.
   */
  reviveReleased?(guid: number, instanceSequence?: number): boolean;
  /**
   * True when the message is for a projectile the client dropped ahead of the server (dreamweave/world/spentMissiles.ts): it applies to nothing, so it
   * is neither queued nor revived. `deleting`: the DeleteObject, which still runs its handler (the host's own bookkeeping).
   */
  droppedByUs?(guid: number, instanceSequence: number | undefined, deleting: boolean): boolean;
  /** Drop the kept record of a released object (the server deleted it; an older instance's delete keeps it). Absent: nothing kept. */
  forgetReleased?(guid: number, instanceSequence?: number): void;
  isNewer(a: number, b: number): boolean;
  now(): number;
  /** A message dropped as NETBLOB_OLD_INSTANCE (its stamp, the object's) — logged by the owner. */
  dropped?(guid: number, instanceSequence: number, current: number): void;
}

/** The SmartBox handlers' queue-or-apply decision (see the header). */
export function createObjectBlobGate(deps: ObjectBlobGateDeps): ObjectBlobGate {
  return {
    deferUntilKnown: (guid, replay) => {
      if (deps.worldInstance(guid) !== null || deps.knownWithoutWorldRecord(guid)) return false;
      // A create that names a released parent: the server still tracks it.
      if (deps.reviveReleased?.(guid) && deps.worldInstance(guid) !== null) return false;
      deps.queue.queue(guid, replay, deps.now());
      return true;
    },
    defer: (guid, instanceSequence, replay, onUnknown) => {
      let instance = deps.worldInstance(guid);
      if (instance === null) {
        if (deps.knownWithoutWorldRecord(guid)) return false;
        if (deps.droppedByUs?.(guid, instanceSequence, onUnknown === 'forget')) return onUnknown !== 'forget';
        // The delete itself still queues below, as retail's QueueBlobForObject does: only the kept record goes.
        if (onUnknown === 'forget') deps.forgetReleased?.(guid, instanceSequence);
        // The revive runs the create path, whose replay of what was queued
        // for the guid comes first, so the order of arrival holds.
        else if (onUnknown === 'revive' && deps.reviveReleased?.(guid, instanceSequence)) instance = deps.worldInstance(guid);
      }
      if (instance === null) {
        deps.queue.queue(guid, replay, deps.now());
        return true;
      }
      // Earlier messages for this object are still waiting: keep the order.
      if (deps.queue.has(guid)) {
        deps.queue.queue(guid, replay, deps.now());
        return true;
      }
      // A message for a NEWER instance waits for that instance's CreateObject.
      if (instanceSequence !== undefined && instance !== undefined && deps.isNewer(instanceSequence, instance)) {
        deps.queue.queue(guid, replay, deps.now(), () => {
          const cur = deps.worldInstance(guid);
          return cur !== null && (cur === undefined || !deps.isNewer(instanceSequence, cur));
        });
        return true;
      }
      // NETBLOB_OLD_INSTANCE — every handler above drops a message for an
      // OLDER instance than the object it finds. A landblock respawn on the
      // AC1999 server re-mints its static guids at a newer instance, so the
      // previous instance's DeleteObject, queued before the new CreateObject
      // (or arriving after it), must not release the new one: applying it
      // removed every door, sign and NPC of the tutorial dungeon right after
      // a login (BUG.ac1999-world-objects-missing-after-login).
      if (instanceSequence !== undefined && instance !== undefined && deps.isNewer(instance, instanceSequence)) {
        deps.dropped?.(guid, instanceSequence, instance);
        return true;
      }
      return false;
    },
  };
}

/**
 * DreamWeave ctrl+click quick move: what main.ts's server-message handlers tell the container queue. Kept out of the
 * monolith so the call order is importable and testable (dreamweave/input/quickMoveQueue.ts is the queue itself).
 */
import { WEENIE_ERROR_YOURE_TOO_BUSY } from './quickMoveQueue.js';

/** The slice of GameUI the hooks call. */
export interface QuickMoveHookSink {
  quickMoveFailed(guid: number, errorType: number): void;
  quickMoveBusy(): void;
  itemRequestAnswered(guid: number): void;
}

/**
 * A 0x00A0 InventoryServerSaveFailed. The queue hears of the failure BEFORE the request is answered: itemRequestAnswered
 * settles the queue's in-flight move as a success, which would turn a busy refusal into a drop with no retry.
 * `objectId` is the object the failed request resolved to (0 when none).
 */
export function reportInventorySaveFailed(sink: QuickMoveHookSink, itemGuid: number, errorType: number, objectId: number): void {
  sink.quickMoveFailed(itemGuid, errorType);
  if (objectId) sink.itemRequestAnswered(objectId);
}

/** A WeenieError: YoureTooBusy carries no guid, so the queue remembers it for the save failure that follows. */
export function noteWeenieErrorForQuickMove(sink: Pick<QuickMoveHookSink, 'quickMoveBusy'>, errorType: number): void {
  if (errorType === WEENIE_ERROR_YOURE_TOO_BUSY) sink.quickMoveBusy();
}

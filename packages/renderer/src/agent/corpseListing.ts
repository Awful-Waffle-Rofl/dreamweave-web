/**
 * What a loot does with the listing of a container it has just seen open (AgentApi.loot, phase 'open').
 *
 * The container counts as open when its ViewContents message (0x196) arrives, and that message carries guids only. Each
 * item's name comes later in its own CreateObject (OpenContainerTracker.items() says "???" until then). A loot that
 * filters by name on the first tick therefore finds nothing, answers "nothing matching /re/ (N items)" and takes
 * nothing, though the item it wanted is in the list (a sure-drop Key on a rat corpse; a wasp wing: 2026-12-19). So the
 * decision waits while the names the outcome depends on are missing, and not a tick longer than that.
 *
 * Pure: the caller passes the clock (`state.now`) and the time it first saw the listing (`state.since`).
 */
import { isUnresolvedItemName } from '../world/OpenContainerTracker.ts';

/** The longest a listing's names are waited for, counted from the first tick the listing is seen (ms). */
export const LOOT_NAME_WAIT_MS = 3000;

/** The part of a listed item the decision reads. */
export interface ListedItem { guid: number; name: string }

/**
 * How the loot picks from the listing:
 * - `re`: the name filter (null = every item, which needs no names to be chosen);
 * - `decide`: a per-item rule (the player's loot rules) is applied to the items taken, and it reads their names.
 */
export interface ListingFilter { re: RegExp | null; decide: boolean }

export interface ListingState {
  /** The clock now (ms). */
  now: number;
  /** When the listing was first seen (ms): the wait for names is counted from here. */
  since: number;
}

export type CorpseListingPlan<T extends ListedItem> =
  /** A name the outcome depends on is still missing and the cap has not passed: look again next tick. */
  | { kind: 'wait' }
  /** These are to be tried, in listing order. `unnamed` counts the items still without a name (taken or left, by the filter). */
  | { kind: 'take'; queue: T[]; unnamed: number }
  /** Nothing to take: the listing is empty, or every name is known and none matches. */
  | { kind: 'none'; unnamed: number }
  /** The cap passed with names still missing and nothing nameable to take. */
  | { kind: 'unnamed'; unnamed: number };

/**
 * Decide the listing. Returns `wait` only while (a) some item's name is unresolved and (b) the outcome could still change
 * with it: with a name filter or a per-item rule, always (a missing name may be a match, or the rule reads each name).
 * Without either (no filter, no rule) the names only label the report, so nothing waits. A listing whose names are all
 * resolved, and an empty one, is decided on the first call.
 */
export function planCorpseListing<T extends ListedItem>(items: readonly T[], filter: ListingFilter, state: ListingState): CorpseListingPlan<T> {
  if (!items.length) return { kind: 'none', unnamed: 0 };
  const missing = items.filter((i) => isUnresolvedItemName(i.name)).length;
  // A name filter can only be tested against a name; with none it keeps every item (the names then only label the report).
  const matching = filter.re ? items.filter((i) => !isUnresolvedItemName(i.name) && filter.re!.test(i.name)) : items.slice();
  // With a filter or a rule, a missing name may still turn out to be a match (a Gold Key behind a Key), so all of them are waited for, not
  // only the first match. `unnamed` counts what the loot leaves behind for want of a name: nothing when it needs none.
  const needsNames = missing > 0 && (filter.decide || filter.re !== null);
  const leftBehind = filter.decide || filter.re !== null ? missing : 0;
  if (!needsNames) return matching.length ? { kind: 'take', queue: matching, unnamed: leftBehind } : { kind: 'none', unnamed: leftBehind };
  if (state.now - state.since < LOOT_NAME_WAIT_MS) return { kind: 'wait' };
  // The cap passed. What has a name goes on (a rule never sees "???"); with nothing nameable to take the loot says so.
  const ready = matching.filter((i) => !isUnresolvedItemName(i.name));
  return ready.length ? { kind: 'take', queue: ready, unnamed: leftBehind } : { kind: 'unnamed', unnamed: leftBehind };
}

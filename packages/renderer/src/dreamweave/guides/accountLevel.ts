/**
 * Guides & news: the highest level on the account, as the front door's summaries said it. Set by the door, cleared on
 * sign out, read in the game (a new-player clip is not offered past its `maxLevel`).
 *
 * Two kinds of "no number": the door was not used (a login that skipped it: the character's own level stands in), and
 * the door signed an account in but its level is not known, for example Play before the summaries arrived (no
 * new-player clip is offered until it is).
 */
import { NEW_PLAYER_BELOW_LEVEL } from './contract.js';

let best: number | null = null;
let signedIn = false;

/** The door has an account signed in; `n` is its best level, null while not known. */
export function setAccountBestLevel(n: number | null): void { best = n; signedIn = true; }
/** Signed out, or no door at all. */
export function clearAccountLevel(): void { best = null; signedIn = false; }
export function accountBestLevel(): number | null { return best; }
export function accountFromDoor(): boolean { return signedIn; }

/** Characters the creator made on this page: level 1 until a summary says otherwise. */
const created = new Set<number>();
export function characterCreated(guid: number): void { created.add(guid); }

type Summaries = { characters: readonly { guid: number; level: number }[] } | null | undefined;

/** One character's level; null when not known. */
export function characterLevel(guid: number, summaries: Summaries): number | null {
  return summaries?.characters.find((c) => c.guid === guid)?.level ?? (created.has(guid) ? 1 : null);
}

/**
 * The highest level among the characters that are not being deleted; null when it is not certain. A character whose
 * level is not known could be the highest, unless another one is past the new-player levels already.
 */
export function bestLevel(slots: readonly { guid: number; deleted: boolean }[], summaries: Summaries): number | null {
  const levels = slots.filter((s) => !s.deleted).map((s) => characterLevel(s.guid, summaries));
  const known = levels.filter((l): l is number => l !== null);
  if (!known.length) return null;
  const top = Math.max(...known);
  return known.length === levels.length || top >= NEW_PLAYER_BELOW_LEVEL ? top : null;
}

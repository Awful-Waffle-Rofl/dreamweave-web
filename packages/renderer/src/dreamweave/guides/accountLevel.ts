/**
 * Guides & news: the highest level on the account, as the front door's summaries said it. Set by the door, cleared on
 * sign out, read in the game (a new-player clip is not offered past its `maxLevel`).
 *
 * Two kinds of "no number": the door was not used (a login that skipped it: the character's own level stands in), and
 * the door signed an account in but its level is not known, for example Play before the summaries arrived (no
 * new-player clip is offered until it is).
 */
let best: number | null = null;
let signedIn = false;

/** The door has an account signed in; `n` is its best level, null while not known. */
export function setAccountBestLevel(n: number | null): void { best = n; signedIn = true; }
/** Signed out, or no door at all. */
export function clearAccountLevel(): void { best = null; signedIn = false; }
export function accountBestLevel(): number | null { return best; }
export function accountFromDoor(): boolean { return signedIn; }

/** The highest level among the characters that are not being deleted; null when none is known. */
export function bestLevel(
  slots: readonly { guid: number; deleted: boolean }[],
  summaries: { characters: readonly { guid: number; level: number }[] } | null | undefined,
): number | null {
  const live = new Set(slots.filter((s) => !s.deleted).map((s) => s.guid));
  const levels = (summaries?.characters ?? []).filter((c) => live.has(c.guid)).map((c) => c.level);
  return levels.length ? Math.max(...levels) : null;
}

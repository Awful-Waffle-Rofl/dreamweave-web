/**
 * Guides & news: the highest level among the account's characters, as the front door's summaries told it. Null when the
 * door has not said (a login that skipped it): the character's own level is used then (clipEngine.ts).
 */
let best: number | null = null;

export function accountBestLevel(): number | null {
  return best;
}

export function setAccountBestLevel(n: number | null): void {
  best = n !== null && Number.isFinite(n) && n > 0 ? n : null;
}

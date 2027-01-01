/**
 * Guides & news: the highest level on the signed-in account, as the front door's summaries said it. Set by the door,
 * cleared on sign out, read in the game (a new-player clip is not offered past its `maxLevel`).
 */
let best: number | null = null;

export function setAccountBestLevel(n: number | null): void { best = n; }
export function accountBestLevel(): number | null { return best; }

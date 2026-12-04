/**
 * The staff read for DreamWeave-only commands (/perfview): PlayerState.isPsr (the IsPsr bool) or the login description's IsAdmin / IsArch
 * ("PlayerIsPSRLead", main.ts `playerIsPsrLead`). Both are written only while the server sends the key, and the server REMOVES a false
 * bool rather than sending it, so a character switch on the same page must clear them explicitly (teardownWorldState).
 */

/** Clears the staff flags a session leaves behind: PlayerState.isPsr here, and the returned false is the new `playerIsPsrLead`. */
export function clearStaffFlags(state: { isPsr: boolean }): boolean {
  state.isPsr = false;
  return false;
}

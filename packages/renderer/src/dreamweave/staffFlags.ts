/**
 * The staff read for DreamWeave-only commands (/perfview): PlayerState.isPsr (the IsPsr bool) or the login description's IsAdmin / IsArch
 * ("PlayerIsPSRLead", main.ts `playerIsPsrLead`). Both are written only while the server sends the key, and the server REMOVES a false
 * bool rather than sending it, so a character switch on the same page must clear them explicitly (teardownWorldState).
 */
import { PropertyBool } from '@ac/shared';

/**
 * A login's PlayerDescription is authoritative for the staff flags: IsPsr is the server's key to send or REMOVE, so a missing key is false
 * (not "keep what the page had"). Returns the new `playerIsPsrLead` (PlayerDesc::PlayerIsPSRLead @ 00592fe0: IsAdmin 0x2c or IsArch 0x2d).
 */
export function applyStaffFlagsFromDesc(state: { isPsr: boolean }, desc: { propertiesBool: ReadonlyMap<number, boolean> }): boolean {
  state.isPsr = desc.propertiesBool.get(PropertyBool.IsPsr) ?? false;
  return !!desc.propertiesBool.get(PropertyBool.IsAdmin) || !!desc.propertiesBool.get(PropertyBool.IsArch);
}

/** Clears the staff flags a session leaves behind: PlayerState.isPsr here, and the returned false is the new `playerIsPsrLead`. */
export function clearStaffFlags(state: { isPsr: boolean }): boolean {
  state.isPsr = false;
  return false;
}

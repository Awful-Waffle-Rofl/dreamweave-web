/**
 * DreamWeave boot gate (plan r2 step 6): before webAC's patch_check, decide from state.json whether the
 * player's game files are ready. Never decides from file presence: a file can exist while incomplete or
 * after a failed hash (invariant 3), so the verdict is bootReadiness() over the validated state.
 *
 * Order is fixed: sweep (clean stale spools and leftover import copies), read state, readiness. Not ready:
 * the first-run screen runs until it reports done, then readiness is checked AGAIN (a screen that claims
 * success without the state agreeing does not let the boot through).
 */
import { bootReadiness, type DatStateV1 } from './state.js';
import type { CommandResult } from './types.js';

export interface BootGateDeps {
  sweep(): Promise<CommandResult>;
  readState(): Promise<DatStateV1 | null>;
  /** Show the first-run screen; resolves when the player finished getting the files. */
  showFirstRun(): Promise<void>;
}

/** Resolves once the required game files are ready. Returns whether the first-run screen was shown. */
export async function runBootGate(deps: BootGateDeps): Promise<{ firstRun: boolean }> {
  try { await deps.sweep(); } catch { /* a failed sweep only leaves scratch files; readiness decides */ }
  if (bootReadiness(await deps.readState()).ready) return { firstRun: false };
  for (;;) {
    await deps.showFirstRun();
    if (bootReadiness(await deps.readState()).ready) return { firstRun: true };
  }
}

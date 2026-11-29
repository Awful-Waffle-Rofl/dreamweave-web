/**
 * DreamWeave F5 (plan r2 step 9): main.ts's one hook point for one-click return and claim.
 *
 * Every export is a no-op outside the DreamWeave edition, and while no AccountSource is bound (the state
 * of this branch: step 8 owns the credential store and has not merged here).
 *
 * TODO(step 8 wiring, orchestrator): once packages/renderer/src/dreamweave/onboarding/accountStore.ts is on
 * main, rename ./accountSourceReal.ts.example to ./accountSourceReal.ts and make `boundSource()` below return
 * its `realAccountSource` (import it here). That is the ONLY change needed; main.ts already calls everything in
 * this file. (Step 8's creator runs inside the boot gate, so a new record exists before returnFilesReady() reads it.)
 */
import { edition, isDreamWeave } from '../edition.js';
import { ReturnController } from './returnController.js';
import type { LoginFailure, StoredLoginRefusal } from './returnPlan.js';
import type { AccountRecordLike, AccountSource } from './types.js';

/** TODO(step 8 wiring): return the real source (see the header). Null until then. */
let injected: AccountSource | null = null;
function boundSource(): AccountSource | null { return injected; }

/** Test seam: the source the next controller is built with (the real one is bound in boundSource()). */
export function setReturnSourceForTest(source: AccountSource | null): void { injected = source; controller = null; }

let controller: ReturnController | null = null;
const ctl = (): ReturnController | null => {
  if (!isDreamWeave()) return null;
  return (controller ??= new ReturnController({ server: edition(), source: boundSource() }));
};

/** Test hook: back to a fresh controller. */
export function resetReturnWiring(): void { controller = null; injected = null; }

/** The boot gate resolved: the game files are ready. Reads the stored account. */
export async function returnFilesReady(): Promise<void> {
  const c = ctl();
  if (!c) return;
  c.noteFilesReady();
  await c.prepare();
}

/** The stored login to use instead of showing the launcher, once per page load; null otherwise. */
export function returnTakeAutoLogin(): AccountRecordLike | null { return ctl()?.takeAutoLogin() ?? null; }

/** The launcher is about to be shown: a login that follows is the player's own. Also shows the banner. */
export function returnLauncherShown(): void {
  const c = ctl();
  if (!c) return;
  c.noteManualLogin();
  void c.refreshBanner();
}

/** The message and prefill for a refused stored login (bad credentials only), or null. */
export function returnLoginFailed(f: LoginFailure): StoredLoginRefusal | null { return ctl()?.onLoginFailure(f) ?? null; }

export function returnPrefillAccount(): string | null { return ctl()?.prefillAccount() ?? null; }
export function returnRefreshBanner(): void { void ctl()?.refreshBanner(); }
export function returnHideBanner(): void { ctl()?.hideBanner(); }

/** A login was accepted (character list received): refreshes a stale stored password after a refused stored login. */
export function returnLoginAccepted(username: string, password: string): void { void ctl()?.loginAccepted(username, password); }

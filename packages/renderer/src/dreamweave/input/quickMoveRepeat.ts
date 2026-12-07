/**
 * Ctrl+click quick move: the same-item repeat guard.
 *
 * A burst of fast ctrl+clicks on DIFFERENT items must all move (the browser keeps counting `MouseEvent.detail` up
 * for rapid clicks near one spot, so `detail` says nothing about intent). What a second click on the SAME item within
 * a short window is, is a double-click or a stutter: moving it twice would double a buy, re-add a list entry or
 * race a pickup. So a quick move runs unless the same guid already ran one less than `QUICK_MOVE_REPEAT_MS` ago.
 *
 * One exception, decided by the caller (`mayRepeat`): a stacked ware on the player's mule vendor stays in the list
 * with a smaller count after each withdrawal, so repeated clicks on it are legitimate.
 *
 * The clock is injected so the guard is unit-testable without GameUI.
 */

/** A second quick move on the same guid inside this window is dropped. */
export const QUICK_MOVE_REPEAT_MS = 500;

/**
 * The mule vendor's weenie class id (a /mule "Personal Vendor"). ACE Source/ACE.Server/Entity/AccountVault/
 * MuleSummonHandler.cs:43 `MuleVendorWcid`. A cosmetic mule form keeps it: MuleFormBody.CloneWithDonorBody sets
 * `WeenieClassId = mule.WeenieClassId` on the clone (MuleFormBody.cs, "Still the MULE's identity").
 */
export const MULE_VENDOR_WCID = 1003150;

/** True when the open vendor object is the player's mule. */
export function isMuleVendorWcid(wcid: number | undefined): boolean {
  return wcid === MULE_VENDOR_WCID;
}

export class QuickMoveRepeatGuard {
  private readonly last = new Map<number, number>();

  constructor(private readonly now: () => number = () => Date.now()) {}

  /**
   * Whether a quick move on `guid` may run now; records it when it does. A blocked click does not refresh the
   * window. `mayRepeat` lets the same guid through inside the window (it is still recorded). No guid: always runs.
   */
  allow(guid: number | undefined, mayRepeat = false): boolean {
    if (!guid) return true;
    const t = this.now();
    const prev = this.last.get(guid);
    if (!mayRepeat && prev !== undefined && t - prev >= 0 && t - prev < QUICK_MOVE_REPEAT_MS) return false;
    this.last.set(guid, t);
    if (this.last.size > 64) {
      for (const [g, at] of this.last) if (t - at >= QUICK_MOVE_REPEAT_MS) this.last.delete(g);
    }
    return true;
  }

  reset(): void { this.last.clear(); }
}

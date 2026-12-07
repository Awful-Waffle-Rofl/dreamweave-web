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

/** Two buy clicks this close (px) count as the same spot on screen. */
export const QUICK_MOVE_SAME_SPOT_PX = 4;

export interface QuickMoveClickPos { x: number; y: number }

export interface QuickMovePermit {
  /** The same guid may repeat inside the window (a stacked mule ware). */
  mayRepeat?: boolean;
  /**
   * A shop buy (not a mule stack): a click on ANY guid at the same screen spot as the last recorded buy, inside the
   * window, is dropped. ACE re-sends ApproachVendor after a buy and the list shifts, so the second click of a
   * double-click would otherwise buy the neighbouring ware.
   */
  positional?: boolean;
  pos?: QuickMoveClickPos;
}

export class QuickMoveRepeatGuard {
  private readonly last = new Map<number, number>();
  private lastBuy: { at: number; pos: QuickMoveClickPos } | null = null;

  constructor(private readonly now: () => number = () => Date.now()) {}

  /** Whether a quick move on `guid` may run now. Records nothing: call `record` once the action actually ran. No guid: always. */
  permits(guid: number | undefined, opts: QuickMovePermit = {}): boolean {
    if (!guid) return true;
    const key = guid >>> 0;
    const t = this.now();
    const prev = this.last.get(key);
    if (!opts.mayRepeat && prev !== undefined && t - prev >= 0 && t - prev < QUICK_MOVE_REPEAT_MS) return false;
    if (opts.positional && opts.pos && this.lastBuy) {
      const dt = t - this.lastBuy.at;
      if (dt >= 0 && dt < QUICK_MOVE_REPEAT_MS
        && Math.abs(opts.pos.x - this.lastBuy.pos.x) <= QUICK_MOVE_SAME_SPOT_PX
        && Math.abs(opts.pos.y - this.lastBuy.pos.y) <= QUICK_MOVE_SAME_SPOT_PX) return false;
    }
    return true;
  }

  /** The quick move on `guid` ran: arm the window. `positional` + `pos` also arm the same-spot buy rule. */
  record(guid: number | undefined, opts: QuickMovePermit = {}): void {
    if (!guid) return;
    const t = this.now();
    this.last.set(guid >>> 0, t);
    if (opts.positional && opts.pos) this.lastBuy = { at: t, pos: opts.pos };
    if (this.last.size > 64) {
      for (const [g, at] of this.last) if (t - at >= QUICK_MOVE_REPEAT_MS) this.last.delete(g);
    }
  }

  reset(): void { this.last.clear(); this.lastBuy = null; }
}

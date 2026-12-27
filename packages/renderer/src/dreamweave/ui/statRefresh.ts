/**
 * What a change of the player's buffed stats sets off, split by who needs it when.
 *
 * Buffs land and expire in bursts: one use of the Shard of First Light sends 59 MagicUpdateEnchantment messages, and 30 minutes later the
 * server sends 59 removals in one heartbeat. Repainting the open character panel on each of them (about 15 ms a time) held the page at
 * under 10 fps for a second. So a change only moves the numbers the next physics step reads (carry capacity, run rate), and the panels
 * are repainted once, by the frame step, however many changes came in since the last frame.
 */
export interface StatRefreshHost {
  /** Carry capacity and run rate: applied with the change itself. */
  applyMovement(): void;
  /** Copy the player's state into the panel data (GameUI.syncFromPlayerState). The frame step does it too, just before the flush. */
  sync(): void;
  /** Repaint what shows the panel data. */
  repaint(): void;
}

export class StatRefresh {
  private stale = false;

  constructor(private readonly host: StatRefreshHost) {}

  /** A buffed stat may have moved: an enchantment, an attribute, one of the stat-mod PropertyInts. */
  statsChanged(): void {
    this.host.applyMovement();
    this.stale = true;
  }

  /**
   * XP, a skill or a vital moved: nothing the movement maths reads. The data is synced per message, not per frame: a raise is
   * recognised by its own step in the unassigned XP (raiseInFlight.ts), and a kill's XP in the same frame would hide that step.
   */
  panelChanged(): void {
    this.host.sync();
    this.stale = true;
  }

  /** Once per frame: repaint if anything changed since the last one. */
  flushStatRefresh(): void {
    if (!this.stale) return;
    this.stale = false;
    this.host.repaint();
  }
}

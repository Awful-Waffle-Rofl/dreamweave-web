/**
 * DreamWeave quest stamps, the wiring over the quest tracker store: the Quests window's Stamps tab, the count of waiting
 * rewards (folded title and HUD icon) and the milestone notices for the pop-up. main.ts calls `createStamps` once.
 */
import { setQuestsIconBadge } from '../reportissue/ReportIssueForm.js';
import type { StampsState } from './questTracker.js';
import { StampsTab } from './StampsTab.js';
import { StampNotices, waitingRewards, type StampNotice, type StampReward } from './stampRewards.js';

export interface StampsWiringDeps {
  /** The quest tracker store: `subscribe` runs after every revision. */
  store: { readonly stamps: StampsState | null; subscribe(fn: () => void): unknown };
  /** The Quests HUD icon, or null before the HUD is built. */
  icon(): HTMLElement | null;
  /** A milestone was passed during play. */
  notice(n: StampNotice): void;
  /** What typing /mp does. */
  goMarketplace(): void;
}

export function createStamps(doc: Document, deps: StampsWiringDeps) {
  const tab = new StampsTab(doc, { stamps: () => deps.store.stamps, goMarketplace: () => deps.goMarketplace() });
  const notices = new StampNotices();
  let held: { waiting: readonly StampReward[]; version: number } = { waiting: [], version: 0 };
  const badge = (): void => {
    const icon = deps.icon();
    if (icon) setQuestsIconBadge(icon, held.waiting.length);
  };
  // Every revision, a cleared store included: a frame could skip the "no state" that makes the next one a silent baseline.
  deps.store.subscribe(() => {
    const s = deps.store.stamps;
    held = { waiting: waitingRewards(s), version: held.version + 1 };
    const n = notices.next(s);
    if (n) deps.notice(n);
    badge();
  });
  return {
    tab,
    waiting: () => held,
    /** For the HUD: call once the icon exists. */
    badge,
    endSession(): void { notices.reset(); tab.reset(); },
  };
}

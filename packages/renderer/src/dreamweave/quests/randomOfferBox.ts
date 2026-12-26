/**
 * DreamWeave Random quest offer box (wire v9): what a die picked, with Accept, another die and a close button. It sits beside the
 * window whose die was pressed (Quest List or Quests & Pins) and follows it. The tracked quest changes only on Accept, which is the
 * Quest List's Track path (killTasks.track). Also here: every die press, which below v9 behaves as it did before this box existed.
 * The box is not saved between sessions and is not draggable. Server text reaches the page only through textContent.
 */
import type { ChatOpacityOptions } from '../../ui/FloatyChatModel.js';
import { clampWindowPosition } from '../../ui/FloatyWindowModel.js';
import { ZLayer, zLayer } from '../../ui/ZIndexRegistry.js';
import { QUESTS_PINS_DEFAULT_DX, QUESTS_PINS_DEFAULT_DY } from '../ui/snap/snapModel.js';
import { WindowOpacity, windowBackgroundAlpha } from '../ui/windowOpacity.js';
import { QUEST_LOG_ROOT_ID } from './QuestLogPanel.js';
import { QUESTS_PINS_ROOT_ID } from './QuestsPinsPanel.js';
import { REWARD_PENDING_TEXT, REWARD_UNKNOWN_TEXT, rewardHintOf } from './questListModel.js';
import { rewardTip } from './questsPinsModel.js';
import type { RandomOffer } from './questTracker.js';
import { filteredRandomDeps, type QuestTrackerFeed } from './questTrackerFeed.js';
import type { QuestTrackerStore } from './questTrackerStore.js';
import { asRandomQuestButton } from './randomQuestButton.js';

export const RANDOM_OFFER_ROOT_ID = 'dw-random-offer';
export const RANDOM_OFFER_TITLE = 'Random quest';
export const RANDOM_OFFER_AGAIN_TEXT = 'Pick another quest';
export const RANDOM_OFFER_WIDTH = 240;
export const RANDOM_OFFER_GAP = 8;
/** The first wire version whose server answers a Random with an offer. */
export const RANDOM_OFFER_WIRE_VERSION = 9;
/** How long an offer is still taken as the answer to a die press; a later one is treated as from the chat command. */
export const RANDOM_OFFER_PRESS_MS = 30_000;
/** With nothing seen to move, how often the open box measures again anyway. */
export const RANDOM_OFFER_REMEASURE_MS = 200;
const STYLE_ID = 'dw-random-offer-style';

/**
 * Where the box goes beside its window: tops aligned, on the window's right with a gap, on its left when the right side has no room,
 * and always inside the viewport. Pure.
 */
export function placeOfferBox(
  anchor: { left: number; top: number; right: number }, box: { w: number; h: number }, viewport: { w: number; h: number },
): { x: number; y: number } {
  const right = anchor.right + RANDOM_OFFER_GAP;
  const x = right + box.w <= viewport.w ? right : anchor.left - RANDOM_OFFER_GAP - box.w;
  return clampWindowPosition(x, anchor.top, box.w, box.h, viewport.w, viewport.h);
}

export function recommendedText(o: Pick<RandomOffer, 'recommended' | 'recommendedMax'>): string | null {
  if (o.recommended <= 0) return null;
  return o.recommendedMax > o.recommended ? `Recommended levels ${o.recommended}-${o.recommendedMax}` : `Recommended level ${o.recommended}`;
}

export interface RandomOfferDeps {
  store: Pick<QuestTrackerStore, 'takeOffer' | 'offerEpoch' | 'wireVersion' | 'disabled'>;
  feed: Pick<QuestTrackerFeed, 'random' | 'randomFiltered' | 'supportsRandomFiltered'>;
  /** The Quest List's Track path (false: not sent), and what a die press tells it below v9. */
  killTasks: { track(questId: string): boolean; randomSent(sent: boolean): void };
  now(): number;
  /** The HUD is hidden: the box hides with it. */
  hudHidden(): boolean;
  windowOpacity?(): ChatOpacityOptions;
}

/** The window a die was pressed in; null for an offer with neither window open. */
type Anchor = 'list' | 'pins' | null;
/** A die: the window it is in, and how to ask again with the same filter. */
interface Die { anchor: Anchor; send(): boolean }

const ANCHOR_IDS = { list: QUEST_LOG_ROOT_ID, pins: QUESTS_PINS_ROOT_ID } as const;

function css(): string {
  const r = `#${RANDOM_OFFER_ROOT_ID}`;
  return `
${r}{position:fixed;width:${RANDOM_OFFER_WIDTH}px;max-height:100vh;overflow-y:auto;box-sizing:border-box;padding:8px 10px;display:flex;flex-direction:column;gap:6px;
  background:#16140a;border:1px solid #c9a04a;border-radius:8px;box-shadow:0 6px 24px rgba(0,0,0,.6);color:#e9e1c8;font:13px/1.35 Inter,system-ui,sans-serif;user-select:none}
${r} .dwro-head{display:flex;justify-content:space-between;gap:6px;color:#b9ae8a;font-size:12px}
${r} .dwro-x{flex:none;background:none;border:0;padding:0;width:16px;color:#b9ae8a;font:inherit;cursor:pointer}
${r} .dwro-title{font-weight:600;color:#e4cc83;overflow-wrap:anywhere}
${r} .dwro-note{color:#b9ae8a;font-size:12px}
${r} .dwro-lines{margin:0;padding-left:18px;overflow-wrap:anywhere;user-select:text}
${r} .dwro-hint{color:#b9ae8a;font-size:11px;font-style:italic}
${r} .dwro-actions{display:flex;gap:4px;margin-top:2px}
${r} .dwro-btn{background:#16140a;color:#e4cc83;border:1px solid #c9a04a;border-radius:6px;padding:3px 8px;font:inherit;font-size:12px;cursor:pointer}
${r} .dwro-accept{flex:1;background:#c9a04a;color:#16140a;font-weight:700}
${r} button:focus-visible{outline:2px solid #e4cc83;outline-offset:1px}
`;
}

export function createRandomOffer(doc: Document, host: HTMLElement, deps: RandomOfferDeps) {
  let root: HTMLElement | null = null;
  let opacity: WindowOpacity | null = null;
  let shown: RandomOffer | null = null;
  /** The die behind the box shown: its window, and what its own die sends. */
  let die: Die | null = null;
  /** The latest press, with how many presses still have no offer. */
  let pressed: (Die & { until: number; owed: number }) | null = null;
  /** Where the box was last put; null before it has been. */
  let spot: { x: number; y: number } | null = null;
  /** What was seen at the last measure, all read without layout: the window's element and inline geometry, and the viewport. */
  let seen: { beside: HTMLElement | null; key: string; atMs: number } | null = null;
  let epoch = deps.store.offerEpoch;

  const offers = (): boolean => (deps.store.wireVersion ?? 0) >= RANDOM_OFFER_WIRE_VERSION;
  /** A die press on a v9 session: it only sends. Nothing opens until the server's offer arrives. */
  const press = (from: Die): boolean => {
    const sent = from.send();
    if (sent) {
      const owed = pressed && deps.now() <= pressed.until ? pressed.owed : 0;
      pressed = { anchor: from.anchor, send: from.send, until: deps.now() + RANDOM_OFFER_PRESS_MS, owed: owed + 1 };
    }
    return sent;
  };

  const close = (): void => {
    root?.remove();
    root = null;
    opacity = null;
    shown = null;
    die = null;
    spot = null;
    seen = null;
  };

  const el = (tag: string, cls: string, text?: string): HTMLElement => {
    const e = doc.createElement(tag);
    e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  };
  const btn = (key: string, cls: string, label: string, fn: () => void): HTMLButtonElement => {
    const b = el('button', cls, label) as HTMLButtonElement;
    b.type = 'button';
    b.dataset.key = key;
    b.addEventListener('click', fn);
    return b;
  };

  const accept = (): void => {
    if (shown && deps.killTasks.track(shown.questId)) close(); // refused: the box stays for another try
  };
  const again = (): void => {
    if (die) press(die);
  };

  const render = (o: RandomOffer): void => {
    if (!root) return;
    const x = btn('close', 'dwro-x', 'x', close);
    x.title = 'Close';
    x.setAttribute('aria-label', 'Close');
    const head = el('div', 'dwro-head');
    head.append(el('span', '', RANDOM_OFFER_TITLE), x);
    const parts: HTMLElement[] = [head, el('div', 'dwro-title', o.title)];
    const level = recommendedText(o);
    if (level !== null) parts.push(el('div', 'dwro-note dwro-level', level));
    if (o.group) parts.push(el('div', 'dwro-note dwro-group', 'Group quest'));
    parts.push(el('div', 'dwro-rewards', 'Rewards'));
    const tip = rewardTip(o.reward); // dim: nothing is known
    const lines = tip.dim ? [REWARD_UNKNOWN_TEXT] : o.reward.status === 'pending' ? [REWARD_PENDING_TEXT] : tip.lines;
    const list = el('ul', 'dwro-lines');
    for (const l of lines) list.appendChild(el('li', '', l));
    parts.push(list);
    const hint = rewardHintOf(o.reward);
    if (hint !== null) parts.push(el('div', 'dwro-hint', hint));
    const actions = el('div', 'dwro-actions');
    actions.append(btn('accept', 'dwro-btn dwro-accept', 'Accept', accept), asRandomQuestButton(btn('again', 'dwro-btn dwro-again', '', again), RANDOM_OFFER_AGAIN_TEXT));
    parts.push(actions);
    // A redraw must not drop the keyboard focus out of the box.
    const active = doc.activeElement as HTMLElement | null;
    const key = active && root.contains(active) ? active.dataset.key : undefined;
    root.replaceChildren(...parts);
    if (key) root.querySelector<HTMLElement>(`[data-key="${key}"]`)?.focus();
    opacity?.apply();
    seen = null; // its size may have changed
  };

  const open = (): void => {
    if (root) return;
    if (!doc.getElementById(STYLE_ID)) {
      const style = doc.createElement('style');
      style.id = STYLE_ID;
      style.textContent = css();
      (doc.head ?? doc.body).appendChild(style);
    }
    root = el('div', '');
    root.id = RANDOM_OFFER_ROOT_ID;
    root.style.zIndex = zLayer(ZLayer.PANEL_BASE); // the quest windows' layer; added after them, so it draws over them
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-label', RANDOM_OFFER_TITLE);
    root.setAttribute('aria-live', 'polite'); // before it is filled: a new offer is announced
    // Only a key typed with the focus inside the box arrives here.
    root.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      close();
    });
    host.appendChild(root);
    opacity = new WindowOpacity(root, (engaged) => windowBackgroundAlpha(deps.windowOpacity?.() ?? {}, engaged));
  };

  /**
   * Beside its window while that is open; where it was once the window closes; the Quests & Pins default spot with no window at all.
   * Always inside the viewport. It reads layout only after a redraw, when what it can see without layout changed, or every
   * RANDOM_OFFER_REMEASURE_MS; it writes the position only when that changes.
   */
  const place = (): void => {
    if (!root) return;
    const w = doc.defaultView;
    const viewport = { w: w?.innerWidth ?? 1024, h: w?.innerHeight ?? 768 };
    const beside = die?.anchor ? doc.getElementById(ANCHOR_IDS[die.anchor]) : null;
    const s = beside?.style;
    const key = `${viewport.w},${viewport.h},${s?.left},${s?.top},${s?.width},${s?.marginLeft}`;
    const nowMs = deps.now();
    if (seen && seen.beside === beside && seen.key === key && nowMs - seen.atMs < RANDOM_OFFER_REMEASURE_MS) return;
    seen = { beside, key, atMs: nowMs };
    const box = { w: root.offsetWidth || RANDOM_OFFER_WIDTH, h: root.offsetHeight };
    const at = beside
      ? placeOfferBox(beside.getBoundingClientRect(), box, viewport)
      : clampWindowPosition(spot?.x ?? QUESTS_PINS_DEFAULT_DX, spot?.y ?? QUESTS_PINS_DEFAULT_DY, box.w, box.h, viewport.w, viewport.h);
    if (spot && spot.x === at.x && spot.y === at.y) return;
    spot = at;
    root.style.left = `${at.x}px`;
    root.style.top = `${at.y}px`;
  };

  const take = (o: RandomOffer): void => {
    if (o.update) {
      if (shown?.questId !== o.questId) return; // the box is closed or has moved on
    } else {
      const answered = pressed && deps.now() <= pressed.until ? pressed : null;
      if (!answered || --answered.owed <= 0) pressed = null;
      // No press behind it: the chat command, which asks with no filter.
      const anchor: Anchor = doc.getElementById(QUESTS_PINS_ROOT_ID) ? 'pins' : doc.getElementById(QUEST_LOG_ROOT_ID) ? 'list' : null;
      die = answered ? { anchor: answered.anchor, send: answered.send } : { anchor, send: () => deps.feed.random() };
      if (!answered) spot = null; // its own die with the window closed: the box stays under the pointer
      seen = null;
    }
    shown = o;
    open();
    render(o);
  };

  const legacyFiltered = filteredRandomDeps(deps.feed as QuestTrackerFeed, () => deps.killTasks.randomSent(true));

  return {
    /** The Quest List's die deps. */
    listDeps: {
      random(): void {
        if (offers()) press({ anchor: 'list', send: () => deps.feed.random() });
        else deps.killTasks.randomSent(deps.feed.random()); // the pick may be a kill task
      },
      randomFiltered(search: string, rewardMask: number): boolean {
        if (offers()) return press({ anchor: 'list', send: () => deps.feed.randomFiltered(search, rewardMask) });
        return legacyFiltered.randomFiltered(search, rewardMask);
      },
      supportsRandomFiltered: legacyFiltered.supportsRandomFiltered,
    },
    /** The Quests & Pins die. */
    pinsRandom(): void {
      if (offers()) press({ anchor: 'pins', send: () => deps.feed.random() });
      else deps.feed.random();
    },
    refreshOpacity: (): void => opacity?.apply(),
    /** The per-frame hook: takes a new offer, follows the window, hides with the HUD. */
    update(): void {
      if (deps.store.offerEpoch !== epoch) { // Disabled since the last frame, whatever came after it
        epoch = deps.store.offerEpoch;
        pressed = null;
        close();
      }
      const o = deps.store.takeOffer();
      if (o) take(o);
      if (!root) return;
      if (deps.store.disabled || !offers()) { close(); return; }
      const hidden = deps.hudHidden();
      const display = hidden ? 'none' : '';
      if (root.style.display !== display) root.style.display = display;
      if (!hidden) place();
    },
    /** The world session ended. */
    endSession(): void {
      pressed = null;
      close();
    },
  };
}
export type RandomOfferController = ReturnType<typeof createRandomOffer>;

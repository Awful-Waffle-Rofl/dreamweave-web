/**
 * The item hover popover's controller: connects the marked HUD cells, the hover machine, the appraisal cache, the
 * model builder and the view.
 *
 *  - ONE delegated `pointermove` on the HUD root finds the marked cell under the pointer (`closest`), and calls
 *    `machine.enter(cellKey)` on EVERY move over a marked cell (the machine's host contract). A move over anything else,
 *    or the pointer leaving the HUD, is `leave()`.
 *  - A cached reply renders at once; a missing or stale one sends a QUIET appraisal (no Examine window). One request in
 *    flight per guid and four per second overall (appraisalCache.ts); a reply for a guid no longer hovered just fills the
 *    cache.
 *  - Shift (keydown / keyup / the pointer's shiftKey, cleared on window blur) re-renders expanded. Nothing here consumes
 *    a key: Shift is also the walk key.
 *  - Drag start, a press on the HUD, window blur and the mouse leaving the window feed the machine; `examineOpened()` is called by the host
 *    when the Examine window shows.
 *
 * Everything the host owns (appraisal sender, model builder, icon, clock) comes in through `deps`, so the whole path
 * runs on a simulated DOM with a fake clock.
 */
import type { IdentifyResponseData } from '../../../network/ServerMessageHandler.js';
import { createAppraisalCache, createAppraisalRequester, type AppraisalCache, type AppraisalRequester } from './appraisalCache.js';
import { createHoverMachine, type HoverMachine } from './hoverMachine.js';
import { readItemPopoverCell, setItemPopoverOwnsTooltips, type ItemPopoverSurface } from './markCell.js';
import { placePopover } from './placement.js';
import type { PopoverModel } from './popoverModel.js';
import { POPOVER_WIDTH_PX, refreshItemPopoverFade, renderItemPopover, updateItemPopover } from './popoverView.js';
import { onItemPopoverChange, type ItemPopoverSettings } from './settings.js';

/** The footer hint (shown only while spell descriptions are folded away). */
export const ITEM_POPOVER_SHIFT_HINT = 'Hold Shift for spell details';
/** A popover still waiting this long for its reply shows "Appraisal failed" (the client may have dropped the request). */
export const ITEM_POPOVER_FAIL_AFTER_MS = 4000;

export interface ItemPopoverControllerDeps {
  /** HUD container: the delegated pointer root. */
  root: HTMLElement;
  /** Window-level events (keydown, keyup, blur). */
  win: Window;
  /** Document: dragstart, the mouse leaving the page, and where the popover is attached (`body`). */
  doc: Document;
  now(): number;
  schedule(fn: () => void, ms: number): () => void;
  settings(): ItemPopoverSettings;
  hudScale(): number;
  /** Sends the quiet appraisal (the radar pattern). Only called through the cache's request rules. */
  send(guid: number): void;
  /** False while a request must not go out (the Examine window holds ACE's one appraisal target, or the player asked for this one). */
  canRequest(guid: number): boolean;
  /** The model for a reply, or null when it is not an item page. */
  build(guid: number, data: IdentifyResponseData): PopoverModel | null;
  /** Title and icon image of the item for the loading and failed states and the model's card. */
  describe(guid: number, data?: IdentifyResponseData): { title: string; iconUrl: string | null };
}

export interface ItemPopoverController {
  /** A reply arrived (any reply, the player's own examine included): fills the cache, redraws a popover waiting on it. */
  onAppraisal(data: IdentifyResponseData): void;
  /** The Examine window just showed (owner decision: the hovered cell stays latched, other items still show). */
  examineOpened(): void;
  /** The session ended: drop every cached reply and the popover. */
  reset(): void;
  dispose(): void;
  /** Test and diagnostics access. */
  readonly machine: HoverMachine;
  readonly cache: AppraisalCache<IdentifyResponseData>;
  readonly requester: AppraisalRequester;
  /** The attached card, or null. */
  element(): HTMLElement | null;
}

export function createItemPopoverController(deps: ItemPopoverControllerDeps): ItemPopoverController {
  const { root, win, doc } = deps;
  const cache = createAppraisalCache<IdentifyResponseData>({ now: deps.now });
  const requester = createAppraisalRequester({ now: deps.now, send: deps.send });
  let settings = deps.settings();
  let shift = false;
  let current: { guid: number; surface: ItemPopoverSurface } | null = null;
  let anchor: HTMLElement | null = null;
  let el: HTMLElement | null = null;
  let cancelRetry: (() => void) | null = null;
  let cancelFail: (() => void) | null = null;

  const keyOf = (guid: number, surface: ItemPopoverSurface): string => `${surface}:${guid}`;
  const parseKey = (key: string): { guid: number; surface: ItemPopoverSurface } => {
    const i = key.indexOf(':');
    return { surface: key.slice(0, i) as ItemPopoverSurface, guid: Number(key.slice(i + 1)) };
  };

  const clearTimers = (): void => {
    cancelRetry?.(); cancelRetry = null;
    cancelFail?.(); cancelFail = null;
  };

  /** The marked cell for the current popover: the last one the pointer entered, or its rebuilt twin. */
  const resolveAnchor = (): HTMLElement | null => {
    if (!current) return null;
    if (anchor && anchor.isConnected) return anchor;
    const found = root.querySelector(`[data-ac-item-guid="${current.guid}"][data-ac-item-surface="${current.surface}"]`);
    anchor = (found as HTMLElement | null) ?? null;
    return anchor;
  };

  const detach = (): void => {
    if (el) { el.remove(); el = null; }
  };

  const place = (card: HTMLElement): void => {
    const a = resolveAnchor();
    if (!a) { detach(); return; }
    const scale = deps.hudScale();
    const view = doc.defaultView ?? win;
    const viewport = { width: view.innerWidth, height: view.innerHeight };
    card.style.transformOrigin = 'left top';
    card.style.transform = scale === 1 ? '' : `scale(${scale})`;
    const rect = a.getBoundingClientRect();
    const p = placePopover({
      anchor: { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom },
      popover: { width: card.offsetWidth || POPOVER_WIDTH_PX, height: card.offsetHeight },
      viewport, hudScale: scale,
    });
    card.style.left = `${p.left}px`;
    card.style.top = `${p.top}px`;
    refreshItemPopoverFade(card);
  };

  const draw = (content: PopoverModel | 'loading' | 'failed', info: { title: string; iconUrl: string | null }): void => {
    const view = doc.defaultView ?? win;
    const scale = deps.hudScale();
    const hasGroups = content !== 'loading' && content !== 'failed' && content.spells.groups.some((g) => g.entries.length > 0);
    const opts = {
      expanded: shift,
      hint: !shift && hasGroups ? ITEM_POPOVER_SHIFT_HINT : undefined,
      maxHeight: (view.innerHeight * 0.7) / scale,
      iconUrl: info.iconUrl,
      title: info.title,
    };
    if (el && el.isConnected) updateItemPopover(el, content, opts);
    else {
      el = renderItemPopover(content, opts, doc);
      doc.body.appendChild(el);
    }
    place(el);
  };

  const ensureRequest = (): void => {
    if (!current) return;
    const { guid } = current;
    const entry = cache.get(guid);
    if (entry?.fresh) return;
    if (!deps.canRequest(guid)) return;
    const v = requester.request(guid);
    if (!v.sent && v.reason === 'rate') {
      cancelRetry?.();
      cancelRetry = deps.schedule(() => { cancelRetry = null; ensureRequest(); }, v.retryInMs);
    }
  };

  /** Shows what we know now for the current cell and asks for what is missing. A failure here must never reach the game. */
  const present = (): void => {
    try { presentNow(); } catch (err) { console.warn('[AC] item popover:', err); detach(); }
  };
  const presentNow = (): void => {
    if (!current) return;
    const { guid } = current;
    const entry = cache.get(guid);
    if (entry) {
      const model = deps.build(guid, entry.data);
      if (!model) { detach(); return; }
      cancelFail?.(); cancelFail = null;
      draw(model, deps.describe(guid, entry.data));
      ensureRequest();
      return;
    }
    // Refused and nothing cached: the title-only card, so the hover still answers (the name tooltip is replaced).
    if (!deps.canRequest(guid)) { draw('failed', deps.describe(guid)); return; }
    draw('loading', deps.describe(guid));
    ensureRequest();
    if (!cancelFail) {
      cancelFail = deps.schedule(() => {
        cancelFail = null;
        if (current && current.guid === guid && !cache.get(guid)) draw('failed', deps.describe(guid));
      }, ITEM_POPOVER_FAIL_AFTER_MS);
    }
  };

  const machine = createHoverMachine({
    now: deps.now,
    schedule: deps.schedule,
    dwellMs: settings.dwellMs,
    show(key) {
      current = parseKey(key);
      present();
    },
    hide() {
      clearTimers();
      current = null;
      detach();
    },
  });

  const setShift = (on: boolean): void => {
    if (shift === on) return;
    shift = on;
    if (current && el) present();
  };

  const onPointerMove = (e: Event): void => {
    if (!settings.enabled) return;
    setShift((e as PointerEvent).shiftKey === true);
    const target = e.target as Element | null;
    const cell = target?.closest?.('[data-ac-item-guid]') as HTMLElement | null;
    const mark = cell ? readItemPopoverCell(cell) : null;
    if (!cell || !mark) { machine.leave(); return; }
    anchor = cell;
    machine.enter(keyOf(mark.guid, mark.surface));
  };
  const onPointerLeave = (): void => { machine.leave(); };
  const onKey = (e: Event): void => { setShift((e as KeyboardEvent).shiftKey === true); };
  const onBlur = (e: Event): void => {
    if (e.target !== win) return; // a capture-phase blur also fires for every element losing focus
    shift = false;
    machine.windowBlur();
  };
  const onDragStart = (): void => { machine.dragStart(); };
  // A press (a click that consumes or moves the item, the start of a drag) hides the card until the next pointer move.
  const onPress = (): void => { machine.dragStart(); };
  const onMouseLeftWindow = (): void => { machine.mouseLeftWindow(); };

  root.addEventListener('pointermove', onPointerMove);
  root.addEventListener('pointerleave', onPointerLeave);
  root.addEventListener('pointerdown', onPress, true);
  win.addEventListener('keydown', onKey, true);
  win.addEventListener('keyup', onKey, true);
  win.addEventListener('blur', onBlur, true);
  doc.addEventListener('dragstart', onDragStart, true);
  doc.documentElement.addEventListener('mouseleave', onMouseLeftWindow);

  const applySettings = (s: ItemPopoverSettings): void => {
    settings = { enabled: s.enabled, dwellMs: s.dwellMs };
    setItemPopoverOwnsTooltips(settings.enabled);
    machine.setDwell(settings.dwellMs);
    if (!settings.enabled) machine.windowBlur();
  };
  const unsubscribe = onItemPopoverChange(applySettings);
  setItemPopoverOwnsTooltips(settings.enabled);

  return {
    onAppraisal(data) {
      const guid = data.guid >>> 0;
      cache.put(guid, data);
      requester.settled(guid);
      if (current && current.guid === guid) present();
    },
    examineOpened() { machine.examineOpened(); },
    reset() {
      cache.clear();
      requester.clear();
      shift = false;
      machine.windowBlur();
    },
    dispose() {
      unsubscribe();
      root.removeEventListener('pointermove', onPointerMove);
      root.removeEventListener('pointerleave', onPointerLeave);
      root.removeEventListener('pointerdown', onPress, true);
      win.removeEventListener('keydown', onKey, true);
      win.removeEventListener('keyup', onKey, true);
      win.removeEventListener('blur', onBlur, true);
      doc.removeEventListener('dragstart', onDragStart, true);
      doc.documentElement.removeEventListener('mouseleave', onMouseLeftWindow);
      machine.windowBlur();
      clearTimers();
      detach();
      setItemPopoverOwnsTooltips(false);
    },
    machine, cache, requester,
    element: () => el,
  };
}

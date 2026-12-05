/**
 * Chat tabs - the right-click "Tab settings" popup (DreamWeave only, behind CHAT_TABS_ENABLED).
 *
 * A small dark-bronze DOM panel (the tab strip's palette) at the right-clicked tab: the tab's name, the 13 channel
 * checkboxes (each with a swatch in that channel's real chat colour), Reset, Pop out / Dock and Done. The popup
 * holds no state of its own: GameUI hands it a `ChatTabPopupHost` and every control reads and writes through it,
 * so the popup, the Options panel's Chat tab and the log routing all share ONE store (GameUI.setChatChannel).
 * Labels are drawn by the caller's bitmap-font renderer, like the strip's.
 */
import { ChatMessageType, chatColorFor } from '@ac/shared';
import { ZLayer, zLayer } from '../../../ui/ZIndexRegistry.js';
import { CHAT_TAB_NAME_MAX, type ChatTabId } from './model.js';

/** A popup row: display label, Options-key suffix (CHAT_FILTER_CHANNELS, plus 'Gameplay'), the text type its swatch takes the colour of. */
export interface ChatPopupChannel { label: string; suffix: string; swatchType: number }

/**
 * The 13 channels, in the approved mockup's order. Swatches are the retail default chat colours of one
 * representative text type per channel (ChatInterface::BuildChatColorLookupTable, shared/enums/ChatMessageType.ts):
 * the Turbine rooms share the 0x1b-0x1e blue-grey, Society's type is 0x20, Errors is the spew-box red (0x1a), and
 * Gameplay (a mix of Broadcast / System / Advancement / ...) shows the default Broadcast green.
 */
export const CHAT_POPUP_CHANNELS: readonly ChatPopupChannel[] = [
  { label: 'Area chat', suffix: 'AreaChat', swatchType: ChatMessageType.Speech },
  { label: 'Tells', suffix: 'Tells', swatchType: ChatMessageType.Tell },
  { label: 'Fellowship', suffix: 'Fellowship', swatchType: ChatMessageType.Fellowship },
  { label: 'Allegiance', suffix: 'Allegiance', swatchType: ChatMessageType.Allegiance },
  { label: 'General', suffix: 'General', swatchType: ChatMessageType.X1B },
  { label: 'Trade', suffix: 'Trade', swatchType: ChatMessageType.X1C },
  { label: 'LFG', suffix: 'LFG', swatchType: ChatMessageType.X1D },
  { label: 'Roleplay', suffix: 'Roleplay', swatchType: ChatMessageType.X1E },
  { label: 'Society', suffix: 'Society', swatchType: 0x20 },
  { label: 'Combat', suffix: 'Combat', swatchType: ChatMessageType.Combat },
  { label: 'Magic', suffix: 'Magic', swatchType: ChatMessageType.Magic },
  { label: 'Gameplay', suffix: 'Gameplay', swatchType: ChatMessageType.Broadcast },
  { label: 'Errors', suffix: 'Errors', swatchType: 0x1a },
];

export interface ChatTabPopupHost {
  doc: Document;
  /** Draws one label with the game's bitmap font (falls back to a span without the font). */
  renderLabel: (text: string, color: string) => HTMLElement;
  /** The tab's display name (custom or default). */
  tabName(id: ChatTabId): string;
  /** The tab's default name (what an empty field means). */
  defaultName(id: ChatTabId): string;
  /** Rename; empty = back to the default name. */
  rename(id: ChatTabId, raw: string): void;
  /** Effective state of one channel checkbox of the tab's window. */
  channelOn(id: ChatTabId, suffix: string): boolean;
  /** THE setter (GameUI.setChatChannel). */
  setChannel(id: ChatTabId, suffix: string, on: boolean): void;
  /** Name and channels back to the window's defaults. */
  reset(id: ChatTabId): void;
  isPoppedOut(id: ChatTabId): boolean;
  /** False when popping the tab out would leave no docked tab (docking is always possible). */
  canTogglePop(id: ChatTabId): boolean;
  /** Pop the tab out / dock it back; false when refused. */
  togglePop(id: ChatTabId): boolean;
}

export interface ChatTabPopup {
  /** Open (or move) the popup for a tab at a screen point; kept inside the window. */
  open(id: ChatTabId, clientX: number, clientY: number): void;
  /** Re-read everything from the host (a channel changed elsewhere); a no-op while closed. */
  refresh(): void;
  close(): void;
  isOpen(): boolean;
  /** The tab the popup is open for, or null. */
  openFor(): ChatTabId | null;
  readonly el: HTMLElement | null;
  dispose(): void;
}

const BG = '#1d160d';
const BORDER = '#a8843f';
const GOLD = '#ffe7a8';
const TEXT = '#e8d9b0';
const DIM = '#9a8a62';
const BTN_BG = 'linear-gradient(#4a3a22, #2b2112)';
const POPUP_WIDTH = 320;
const POPUP_HEIGHT_ESTIMATE = 330;
const EDGE = 8;

export function createChatTabPopup(host: ChatTabPopupHost): ChatTabPopup {
  const doc = host.doc;
  let root: HTMLElement | null = null;
  let tabId: ChatTabId | null = null;
  let nameInput: HTMLInputElement | null = null;
  /** The name the field was last in step with (open, Reset, an outside rename); the field is "edited" when it differs. */
  let openName = '';
  /** The element that had focus when the popup opened (the chat entry); focus returns to it on close. */
  let prevFocus: HTMLElement | null = null;
  let escapeKey: ((e: Event) => void) | null = null;
  let countEl: HTMLElement | null = null;
  let popBtn: HTMLElement | null = null;
  let popBtnText = '';
  let popBtnDisabled: boolean | null = null;
  const boxes = new Map<string, HTMLElement>();
  let outsideDown: ((e: Event) => void) | null = null;

  const mk = (tag: string, style: Partial<CSSStyleDeclaration>): HTMLElement => {
    const el = doc.createElement(tag);
    Object.assign(el.style, style);
    return el;
  };

  /** Rename only when the field differs from what it was in step with: closing an untouched popup writes nothing. */
  const commitName = (): void => {
    if (tabId === null || !nameInput) return;
    const typed = nameInput.value.trim() || host.defaultName(tabId);
    if (typed !== openName) host.rename(tabId, nameInput.value);
  };

  const close = (): void => {
    if (!root) return;
    commitName(); // an outside click, Enter or Done keeps what was typed
    if (escapeKey) {
      doc.removeEventListener('keydown', escapeKey, true);
      escapeKey = null;
    }
    const active = doc.activeElement;
    const focusLost = !active || active === doc.body || root.contains(active);
    const back = prevFocus;
    if (outsideDown) {
      doc.removeEventListener('mousedown', outsideDown, true);
      doc.removeEventListener('pointerdown', outsideDown, true);
      outsideDown = null;
    }
    root.remove();
    // Focus that would fall to the body goes back to the chat entry the player had.
    if (focusLost && back && back.isConnected) back.focus();
    prevFocus = null;
    root = null;
    tabId = null;
    nameInput = null;
    countEl = null;
    popBtn = null;
    popBtnText = '';
    popBtnDisabled = null;
    boxes.clear();
  };

  const paintPopButton = (id: ChatTabId): void => {
    if (!popBtn) return;
    const text = host.isPoppedOut(id) ? 'Dock' : 'Pop out';
    const disabled = !host.canTogglePop(id);
    if (text !== popBtnText) {
      popBtnText = text;
      popBtn.replaceChildren(host.renderLabel(text, TEXT));
      popBtn.dataset.chatPopupAction = 'pop';
      popBtn.dataset.chatPopupPop = text === 'Dock' ? 'dock' : 'pop-out';
    }
    if (disabled !== popBtnDisabled) {
      popBtnDisabled = disabled;
      popBtn.dataset.disabled = disabled ? '1' : '0';
      popBtn.style.opacity = disabled ? '0.4' : '1';
      popBtn.style.cursor = disabled ? 'not-allowed' : 'pointer';
      popBtn.title = disabled ? 'At least one tab must stay docked' : '';
    }
  };

  const refresh = (): void => {
    if (!root || tabId === null) return;
    // The name follows a rename made elsewhere (/title) unless the player is mid-edit.
    if (nameInput && nameInput.value === openName) {
      openName = host.tabName(tabId);
      nameInput.value = openName;
    }
    let on = 0;
    for (const ch of CHAT_POPUP_CHANNELS) {
      const checked = host.channelOn(tabId, ch.suffix);
      if (checked) on++;
      const box = boxes.get(ch.suffix);
      if (box) {
        box.dataset.checked = checked ? '1' : '0';
        box.style.background = checked ? GOLD : 'transparent';
        box.textContent = '';
      }
    }
    if (countEl) {
      const text = `${on} of ${CHAT_POPUP_CHANNELS.length} channels`;
      if (countEl.dataset.count !== text) {
        countEl.dataset.count = text;
        countEl.replaceChildren(host.renderLabel(text, DIM));
      }
    }
    paintPopButton(tabId);
  };

  const place = (clientX: number, clientY: number): void => {
    if (!root) return;
    const win = doc.defaultView;
    const vw = win?.innerWidth ?? 1024;
    const vh = win?.innerHeight ?? 768;
    const w = root.offsetWidth || POPUP_WIDTH;
    const h = root.offsetHeight || POPUP_HEIGHT_ESTIMATE;
    const left = Math.max(EDGE, Math.min(clientX, vw - w - EDGE));
    // Tabs sit at the bottom of the screen: below the pointer when it fits, else above it.
    const below = clientY + 4;
    const top = below + h + EDGE <= vh ? below : clientY - h - 4;
    root.style.left = `${Math.round(left)}px`;
    root.style.top = `${Math.round(Math.max(EDGE, Math.min(top, vh - h - EDGE)))}px`;
  };

  const button = (action: string, label: string, onClick: () => void): HTMLElement => {
    const b = mk('div', {
      padding: '3px 12px', border: `1px solid ${BORDER}`, borderRadius: '3px', background: BTN_BG,
      cursor: 'pointer', userSelect: 'none',
    });
    b.dataset.chatPopupAction = action;
    b.appendChild(host.renderLabel(label, TEXT));
    b.addEventListener('click', (e) => { e.stopPropagation(); onClick(); });
    return b;
  };

  const build = (id: ChatTabId): void => {
    const el = mk('div', {
      position: 'fixed', zIndex: zLayer(ZLayer.CONTEXT_MENU), width: `${POPUP_WIDTH}px`, boxSizing: 'border-box',
      padding: '10px 12px', background: BG, border: `1px solid ${BORDER}`, borderRadius: '4px',
      boxShadow: '0 4px 16px rgba(0,0,0,0.6)', color: TEXT, userSelect: 'none', fontFamily: 'sans-serif',
    });
    el.dataset.chatTabPopup = String(id);
    el.addEventListener('contextmenu', (e) => e.preventDefault());

    const head = mk('div', { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' });
    head.appendChild(host.renderLabel('Tab settings', GOLD));
    countEl = mk('span', {});
    countEl.dataset.chatPopupCount = '1';
    head.appendChild(countEl);
    el.appendChild(head);

    const nameRow = mk('div', { display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '8px' });
    nameRow.appendChild(host.renderLabel('Tab name', TEXT));
    const input = doc.createElement('input');
    input.type = 'text';
    input.maxLength = CHAT_TAB_NAME_MAX;
    openName = host.tabName(id);
    input.value = openName;
    input.dataset.chatPopupName = '1';
    Object.assign(input.style, {
      flex: '1', minWidth: '0', background: '#120d07', color: GOLD, border: `1px solid ${BORDER}`,
      borderRadius: '2px', padding: '2px 4px', font: '12px sans-serif', outline: 'none',
    } as Partial<CSSStyleDeclaration>);
    // The game's key handlers must not see typing in this field.
    for (const type of ['keydown', 'keyup', 'keypress']) input.addEventListener(type, (e) => e.stopPropagation());
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        close();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        input.value = openName; // Escape cancels the edit
        close();
      }
    });
    nameInput = input;
    nameRow.appendChild(input);
    el.appendChild(nameRow);

    const sub = mk('div', { marginBottom: '4px' });
    sub.appendChild(host.renderLabel('Show these channels', GOLD));
    el.appendChild(sub);

    const grid = mk('div', {
      display: 'grid', gridTemplateColumns: '1fr 1fr', gridTemplateRows: `repeat(${Math.ceil(CHAT_POPUP_CHANNELS.length / 2)}, auto)`,
      gridAutoFlow: 'column', columnGap: '10px', rowGap: '3px', marginBottom: '10px',
    });
    boxes.clear();
    for (const ch of CHAT_POPUP_CHANNELS) {
      const row = mk('div', { display: 'flex', alignItems: 'center', gap: '6px', cursor: 'pointer', height: '18px' });
      row.dataset.chatPopupChannel = ch.suffix;
      const box = mk('span', {
        width: '11px', height: '11px', border: `1px solid ${BORDER}`, borderRadius: '2px', flex: 'none', boxSizing: 'border-box',
      });
      box.dataset.chatPopupBox = ch.suffix;
      const swatch = mk('span', { width: '8px', height: '8px', borderRadius: '2px', flex: 'none', background: chatColorFor(ch.swatchType) });
      swatch.dataset.chatPopupSwatch = chatColorFor(ch.swatchType);
      row.appendChild(box);
      row.appendChild(swatch);
      row.appendChild(host.renderLabel(ch.label, TEXT));
      row.addEventListener('click', (e) => {
        e.stopPropagation();
        if (tabId === null) return;
        host.setChannel(tabId, ch.suffix, !host.channelOn(tabId, ch.suffix));
      });
      boxes.set(ch.suffix, box);
      grid.appendChild(row);
    }
    el.appendChild(grid);

    const buttons = mk('div', { display: 'flex', gap: '6px', justifyContent: 'flex-end' });
    buttons.appendChild(button('reset', 'Reset', () => {
      if (tabId === null) return;
      host.reset(tabId);
      if (nameInput) { openName = host.tabName(tabId); nameInput.value = openName; }
      refresh();
    }));
    popBtn = button('pop', '', () => {
      if (tabId === null || !host.canTogglePop(tabId)) return;
      host.togglePop(tabId);
      refresh();
    });
    popBtn.replaceChildren();
    buttons.appendChild(popBtn);
    buttons.appendChild(button('done', 'Done', close));
    el.appendChild(buttons);

    // Typing and clicking inside never reaches the game underneath.
    el.addEventListener('mousedown', (e) => e.stopPropagation());
    root = el;
    doc.body.appendChild(el);
  };

  return {
    open(id, clientX, clientY) {
      if (root && tabId !== id) close();
      if (!root) {
        tabId = id;
        const act = doc.activeElement as HTMLElement | null;
        prevFocus = act && act !== doc.body ? act : null;
        build(id);
        // Escape closes the popup wherever focus is (every control blurs after a click). The listener is on the capture
        // phase and consumes the key, so the game's document key router never also sees it (deselect, toggle Options,
        // "Action interrupted"); only Escape is taken, every other key goes on to the game as usual.
        escapeKey = (e: Event) => {
          const k = e as KeyboardEvent;
          // A modified Escape is not ours: Shift+Escape is End Character Session and must reach the game.
          if (k.key !== 'Escape' || !root || k.shiftKey || k.ctrlKey || k.altKey || k.metaKey) return;
          e.preventDefault();
          e.stopPropagation();
          if (nameInput) nameInput.value = openName;
          close();
        };
        doc.addEventListener('keydown', escapeKey, true);
        outsideDown = (e: Event) => {
          if (root && root.contains(e.target as Node | null)) return;
          close();
        };
        // Capture, so a click that other handlers stop (a tab, a window) still closes the popup.
        doc.addEventListener('mousedown', outsideDown, true);
        doc.addEventListener('pointerdown', outsideDown, true);
      }
      refresh();
      place(clientX, clientY);
    },
    refresh,
    close,
    isOpen: () => root !== null,
    openFor: () => tabId,
    get el() { return root; },
    dispose: close,
  };
}

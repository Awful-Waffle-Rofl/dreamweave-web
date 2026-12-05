/**
 * DreamWeave world pins: the add-pin popover. Five circles in a rounded bar, no header or footer text. One module-level
 * host (installPinPopover) serves every entry point (world map, augmentation rows, chat coordinates), which only call
 * openPinPopover(anchor, place). Labels reach the DOM through textContent only. The client never shows a result:
 * the server's chat line does that.
 */
import { ZLayer, zLayer } from '../../ui/ZIndexRegistry.js';
import type { PinStore } from './pinStore.js';
import type { PinFeed } from './pinFeed.js';
import { PinFlag, PinOp } from './pinWire.js';
import type { Vec3 } from './pinPlacement.js';
import {
  PIN_POPOVER_POINTER_PX, pinPopoverPlacement, pinPopoverSlots, type PinAnchorRect, type PinSlotView,
} from './pinPopoverModel.js';

export const PIN_POPOVER_ROOT_ID = 'dw-pin-popover';
const STYLE_ID = 'dw-pin-popover-style';
const CIRCLE_PX = 30;
const CIRCLE_GAP_PX = 6;
const BAR_PAD_PX = 8;
const BAR_BORDER_PX = 1;
const BAR_W = 5 * CIRCLE_PX + 4 * CIRCLE_GAP_PX + 2 * (BAR_PAD_PX + BAR_BORDER_PX);
const BAR_H = CIRCLE_PX + 2 * (BAR_PAD_PX + BAR_BORDER_PX);
/** Room a tip needs beyond the bar: its height plus the pointer's. */
const TIP_SPACE_PX = 24 + PIN_POPOVER_POINTER_PX;
const TIP_EDGE_PX = 4;
const MOVE_GLYPH = '↺';

export interface PinPlace {
  northSouth: number;
  eastWest: number;
  /** The pin's label: the NPC name, else the coordinate text. */
  label: string;
  /** The place name shown in tips, e.g. 'Fiun (approximate)'; the pin label stays `label`. */
  tipPlace?: string;
}

export interface PinPopoverDeps {
  store: PinStore;
  feed: PinFeed;
  viewer: () => { pos: Vec3; indoors: boolean };
  root: HTMLElement;
}

function css(): string {
  const r = `#${PIN_POPOVER_ROOT_ID}`;
  return `
${r}{position:fixed;width:${BAR_W}px;height:${BAR_H}px;box-sizing:border-box;padding:${BAR_PAD_PX}px;display:flex;gap:${CIRCLE_GAP_PX}px;
  background:#1b1712;border:${BAR_BORDER_PX}px solid #8a6c34;border-radius:22px;box-shadow:0 4px 16px rgba(0,0,0,.6);user-select:none}
${r} .dwpp-c{width:${CIRCLE_PX}px;height:${CIRCLE_PX}px;box-sizing:border-box;border-radius:50%;cursor:pointer;display:flex;align-items:center;
  justify-content:center;font:16px/1 sans-serif;color:#1b1712}
${r} .dwpp-c.dwpp-empty{background:transparent;border:2px dashed currentColor}
${r} .dwpp-c.dwpp-quest{opacity:.3;cursor:default}
${r} .dwpp-c.dwpp-armed{box-shadow:0 0 0 2px #1b1712,0 0 0 4px #f3d58e}
${r} .dwpp-tip{position:absolute;white-space:nowrap;padding:2px 8px;background:#1b1712;
  border:1px solid #8a6c34;border-radius:6px;color:#e9e1c8;font:12px/1.3 Inter,system-ui,sans-serif;pointer-events:none}
${r} .dwpp-ptr{position:absolute;width:0;height:0;border-left:${PIN_POPOVER_POINTER_PX}px solid transparent;border-right:${PIN_POPOVER_POINTER_PX}px solid transparent}
`;
}

let host: PinPopoverDeps | null = null;
let active: { close(): void } | null = null;

/** Sets the one host. Replacing it closes any open bar. */
export function installPinPopover(deps: PinPopoverDeps): void {
  closePinPopover();
  host = deps;
}

export function closePinPopover(): void {
  active?.close();
}

/** Opens the bar for `anchor` (viewport pixels). Does nothing without a host or while the server has pins off. */
export function openPinPopover(anchor: PinAnchorRect, place: PinPlace): void {
  closePinPopover();
  const h = host;
  if (!h || !h.store.enabled) return;
  const doc = h.root.ownerDocument;
  const win = doc.defaultView;
  if (!win) return;
  if (!doc.getElementById(STYLE_ID)) {
    const st = doc.createElement('style');
    st.id = STYLE_ID;
    st.textContent = css();
    doc.head.appendChild(st);
  }

  const placement = pinPopoverPlacement(anchor, { w: BAR_W, h: BAR_H }, { w: win.innerWidth, h: win.innerHeight });
  const el = doc.createElement('div');
  el.id = PIN_POPOVER_ROOT_ID;
  el.style.zIndex = zLayer(ZLayer.CONTEXT_MENU);
  el.style.left = `${placement.x}px`;
  el.style.top = `${placement.y}px`;
  const ptr = doc.createElement('div');
  ptr.className = 'dwpp-ptr';
  ptr.style.left = `${placement.pointerX - PIN_POPOVER_POINTER_PX}px`;
  if (placement.below) { ptr.style.top = `${-PIN_POPOVER_POINTER_PX - BAR_BORDER_PX}px`; ptr.style.borderBottom = `${PIN_POPOVER_POINTER_PX}px solid #8a6c34`; }
  else { ptr.style.bottom = `${-PIN_POPOVER_POINTER_PX - BAR_BORDER_PX}px`; ptr.style.borderTop = `${PIN_POPOVER_POINTER_PX}px solid #8a6c34`; }
  const tip = doc.createElement('div');
  tip.className = 'dwpp-tip';
  tip.style.display = 'none';
  // The tip sits on the side of the bar away from the anchor, so it never covers what is being pinned, unless that
  // side would leave the viewport: then it flips to the other side.
  let tipAbove = !placement.below;
  if (tipAbove && placement.y - TIP_SPACE_PX < 0) tipAbove = false;
  else if (!tipAbove && placement.y + BAR_H + TIP_SPACE_PX > win.innerHeight) tipAbove = true;
  if (tipAbove) tip.style.bottom = `${BAR_H + PIN_POPOVER_POINTER_PX}px`; else tip.style.top = `${BAR_H + PIN_POPOVER_POINTER_PX}px`;

  let armed: number | null = null;
  let hover: number | null = null;
  let closed = false;
  let slots: PinSlotView[] = [];

  const render = (): void => {
    if (closed) return;
    const entries = h.store.entries();
    // An armed slot that is no longer a player pin (a quest pin landed, or it was cleared) disarms.
    if (armed !== null) {
      const e = entries.find((x) => x.slot === armed);
      if (!e || (e.flags & PinFlag.Quest) !== 0) armed = null;
    }
    const v = h.viewer();
    slots = pinPopoverSlots(entries, armed, v.pos, v.indoors);
    el.textContent = '';
    for (const s of slots) {
      const c = doc.createElement('div');
      c.className = `dwpp-c dwpp-${s.state}`;
      c.dataset.slot = String(s.slot);
      c.dataset.state = s.state;
      c.style.color = s.color;
      if (s.state !== 'empty') c.style.background = s.color;
      if (s.state === 'armed') c.textContent = MOVE_GLYPH;
      c.addEventListener('mouseenter', () => { hover = s.slot; showTip(); });
      c.addEventListener('mouseleave', () => { if (hover === s.slot) hover = null; showTip(); });
      c.addEventListener('click', (ev) => { ev.stopPropagation(); onCircle(s.slot); });
      el.appendChild(c);
    }
    el.appendChild(ptr);
    el.appendChild(tip);
    showTip();
  };

  const showTip = (): void => {
    const shown = slots.find((s) => s.slot === hover) ?? slots.find((s) => s.state === 'armed');
    tip.textContent = shown ? shown.tip : '';
    tip.style.display = shown ? '' : 'none';
    if (!shown) return;
    // Centred on the bar, then clamped into the viewport (a layout-less DOM estimates the width from the text).
    const w = tip.offsetWidth || tip.textContent!.length * 7 + 18;
    const abs = Math.max(TIP_EDGE_PX, Math.min(placement.x + BAR_W / 2 - w / 2, win.innerWidth - w - TIP_EDGE_PX));
    tip.style.left = `${abs - placement.x - BAR_BORDER_PX}px`;
  };

  const send = (slot: number): void => {
    h.feed.request({ op: PinOp.SetMap, slot, northSouth: place.northSouth, eastWest: place.eastWest, label: place.label });
    close();
  };

  const onCircle = (slot: number): void => {
    if (closed) return; // a second click of a double-click lands on a bar that is already gone
    const s = slots.find((x) => x.slot === slot);
    if (!s) return;
    if (s.state === 'empty') { send(slot); return; }
    if (s.state === 'armed') { send(slot); return; }
    if (s.state === 'used') { armed = slot; render(); return; }
    armed = null; // quest: locked, no request; any other click disarms
    render();
  };

  const onOutside = (ev: Event): void => {
    if (ev.target instanceof win.Node && el.contains(ev.target)) return;
    close();
  };
  // Escape is consumed: it only closes the popover, never also the game's own Escape handling.
  const onKey = (ev: KeyboardEvent): void => {
    if (ev.key !== 'Escape') return;
    ev.preventDefault();
    ev.stopPropagation();
    close();
  };
  // A click on the bar's own padding disarms.
  el.addEventListener('click', () => { if (armed !== null) { armed = null; render(); } });
  const unsub = h.store.subscribe(() => { if (!h.store.enabled) close(); else render(); });

  function close(): void {
    if (closed) return;
    closed = true;
    unsub();
    doc.removeEventListener('pointerdown', onOutside, true);
    doc.removeEventListener('mousedown', onOutside, true);
    doc.removeEventListener('keydown', onKey, true);
    el.remove();
    if (active === self) active = null;
  }
  const self = { close };
  active = self;
  doc.addEventListener('pointerdown', onOutside, true);
  doc.addEventListener('mousedown', onOutside, true);
  doc.addEventListener('keydown', onKey, true);
  render();
  h.root.appendChild(el);
}

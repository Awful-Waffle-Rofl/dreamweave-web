/**
 * DreamWeave world pins: the chat entry point. A click on a coordinate link in chat opens the add-pin popover anchored to the
 * link's box; the link's hover cursor is the pin cursor. Both read `isPinnable` (DreamWeave and pins on) at the moment of the
 * click or mouse move, so turning pins off while the pointer rests on a link reverts the cursor on the next move and the click
 * does nothing.
 */
import { setChatCoordClickHandler, setChatCoordCursor, type ChatCoordClick } from '../ui/chatLinkClicks.js';
import { PIN_CURSOR } from './pinCursor.js';
import { closePinPopover, openPinPopover } from './PinPopover.js';

/** The popover for a clicked coordinate link: the label is the link's text. Nothing for an unparsed click or while pins are off. */
export function openChatCoordPopover(click: ChatCoordClick, isPinnable: () => boolean): void {
  if (!isPinnable() || !click.coords) return;
  const { left, top, width, height } = click.rect;
  openPinPopover({ left, top, width, height }, { northSouth: click.coords.ns, eastWest: click.coords.ew, label: click.value });
}

/** The coordinate link's hover cursor: the pin while `isPinnable`, else null (the link keeps its pointer). */
export function chatCoordPinCursor(isPinnable: () => boolean): () => string | null {
  return () => (isPinnable() ? PIN_CURSOR : null);
}

/**
 * Plugs the chat coordinate links in: a click opens the popover at the link and the hover cursor is the pin. Installed once per
 * page; `isPinnable` is read at each click and mouse move, so nothing here goes stale between sessions.
 */
export function installChatPinLinks(isPinnable: () => boolean): void {
  setChatCoordClickHandler((c) => openChatCoordPopover(c, isPinnable));
  setChatCoordCursor(chatCoordPinCursor(isPinnable));
}

/**
 * What a world teardown does to the pin entry points: it closes the popover and leaves the chat links plugged in. The install
 * is a one-shot at page load, so unplugging here would kill chat coordinate clicks for the rest of the tab.
 */
export function teardownPinEntryPoints(): void {
  closePinPopover();
}

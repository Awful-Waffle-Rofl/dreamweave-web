/**
 * DreamWeave: what the chat text layer's selection means to the rest of the client. Dependency-free on purpose:
 * the input layer (CameraController, BrowserDefaults, main.ts's key router) imports these to leave Ctrl+C and the
 * right-click menu alone while chat text is selected, and must not pull the font renderer in with them.
 */


/**
 * A selection end is in chat when it sits in a text layer, a run or a row; or on a chat LOG element itself, which is
 * where a browser puts the end of a triple-click, a drag past the last row, or a select-all inside the log.
 */
const inLayer = (n: Node | null): boolean => {
  const el = n && (n.nodeType === 1 ? (n as Element) : n.parentElement);
  if (!el) return false;
  if (el.closest?.('.dw-chat-tl, .dw-chat-run, [data-chat-text]')) return true;
  return !!el.closest?.('.layout-scroll-content') && !!el.querySelector?.('.dw-chat-run');
};

/** The document's selection when it is non-empty and lies wholly in chat text layers; else null. */
export function chatSelection(doc: Document): Selection | null {
  const sel = doc.getSelection?.();
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null;
  return inLayer(sel.anchorNode) && inLayer(sel.focusNode) ? sel : null;
}

/** Ctrl/Cmd+C while chat text is selected: the browser's own copy, so no game key may take it. */
export function chatCopyChordActive(e: { key?: string; code?: string; ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean }, doc: Document): boolean {
  if (!(e.ctrlKey || e.metaKey) || e.altKey) return false;
  const k = (e.key ?? '').toLowerCase();
  if (k !== 'c' && e.code !== 'KeyC') return false;
  return chatSelection(doc) !== null;
}

/** A right-click on selected chat text keeps the browser's menu (Copy). */
export function chatContextMenuAllowed(target: Element | null, doc: Document): boolean {
  return !!target?.closest?.('.dw-chat-tl') && chatSelection(doc) !== null;
}


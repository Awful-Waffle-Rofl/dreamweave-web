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
  // A keyboard field has its own copy: a chat selection left behind must not hijack it.
  if (keyboardFieldActive(doc)) return null;
  // A selection whose rows were trimmed away is stale: nothing visible is selected.
  if (!sel.getRangeAt(0).commonAncestorContainer?.isConnected) return null;
  return inLayer(sel.anchorNode) && inLayer(sel.focusNode) ? sel : null;
}

/** An input, textarea, select or contenteditable has the keyboard (BrowserDefaults.isKeyboardField, without the import). */
function keyboardFieldActive(doc: Document): boolean {
  const el = doc.activeElement as HTMLElement | null;
  if (!el) return false;
  const tag = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable === true;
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


/**
 * main.ts's key router asks this whether a text field (or the browser's own copy) has the keyboard:
 * the game's own text focus (`baseFocused`: the chat entry, a DAT edit field, any keyboard field), or, in the
 * DreamWeave edition, Ctrl/Cmd+C over selected chat text. main.ts calls this exact function.
 */
export function textFocusedFor(
  e: { key?: string; code?: string; ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean },
  doc: Document, baseFocused: boolean, isDw: boolean,
): boolean {
  return baseFocused || (isDw && chatCopyChordActive(e, doc));
}

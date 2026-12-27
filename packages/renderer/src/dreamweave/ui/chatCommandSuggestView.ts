/**
 * DreamWeave chat command suggestions: the DOM view and the wiring to the chat input (model: chatCommandSuggest.ts).
 *
 * The popup is a fixed-position list on the document body, drawn above the input and as wide as it. Its keys run from a
 * keydown listener that is added BEFORE GameUI's own chat keydown handler and stops the event when it consumes it, so
 * GameUI needs one guarded call to attach this and nothing in its key handler. The popup never takes focus: mouse
 * presses on a row are default-prevented so the input keeps the caret.
 */
import {
  CLOSED_STATE, MAX_VISIBLE_ROWS, applyKey, completeValue, mergeCandidates, rowLabel, stateForInput, typingContext,
  type SuggestCommand, type SuggestKey, type SuggestState,
} from './chatCommandSuggest.js';

export interface ChatSuggestDeps {
  /** The client's command rows (read when the popup opens). */
  clientCommands: () => readonly SuggestCommand[];
  /** The server's command rows (empty until it answers; read when the popup opens). */
  serverCommands: () => readonly SuggestCommand[];
  /** Runs after a completed command was put in the input (the browser fires no `input` event for that). */
  onCompleted?: () => void;
  /** CSS z-index for the popup. */
  zIndex: string;
}

export interface ChatSuggestHandle {
  /** Re-read the input's text and caret (after a programmatic change). */
  refresh(): void;
  readonly isOpen: boolean;
  destroy(): void;
}

const ROW_HEIGHT_PX = 18;
const NAV_KEYS = new Set(['ArrowLeft', 'ArrowRight', 'Home', 'End']);
const HANDLED_KEYS = new Set<string>(['ArrowUp', 'ArrowDown', 'Tab', 'Enter', 'Escape']);

/** Attach the popup to a chat input. Call only in the DreamWeave edition. */
export function attachChatCommandSuggest(input: HTMLInputElement, deps: ChatSuggestDeps): ChatSuggestHandle {
  const doc = input.ownerDocument;
  let state: SuggestState = CLOSED_STATE;
  let candidates: readonly SuggestCommand[] = [];
  /** The command word (prefix + text) the player dismissed with Escape: it stays closed until the word changes or the input is refocused. */
  let dismissed: string | null = null;

  const box = doc.createElement('div');
  box.dataset.chatCommandSuggest = '1';
  box.setAttribute('role', 'listbox');
  Object.assign(box.style, {
    position: 'fixed', display: 'none', boxSizing: 'border-box', overflowY: 'auto', overflowX: 'hidden',
    maxHeight: `${MAX_VISIBLE_ROWS * ROW_HEIGHT_PX + 2}px`, padding: '0',
    background: 'rgba(0, 0, 0, 0.6)', border: '1px solid rgba(160, 140, 90, 0.7)', borderRadius: '2px',
    color: '#e6e0cc', font: '12px Tahoma, Verdana, sans-serif', zIndex: deps.zIndex, pointerEvents: 'auto',
  });
  // A press on the list's scrollbar or padding must not move focus out of the input either.
  box.addEventListener('mousedown', (e) => e.preventDefault());
  doc.body.appendChild(box);

  const place = (): void => {
    const r = input.getBoundingClientRect();
    const viewH = doc.defaultView?.innerHeight ?? 0;
    box.style.left = `${Math.round(r.left)}px`;
    box.style.width = `${Math.max(280, Math.round(r.width))}px`;
    box.style.bottom = `${Math.max(0, Math.round(viewH - r.top + 2))}px`;
  };

  const render = (): void => {
    if (!state.open) { box.style.display = 'none'; box.replaceChildren(); return; }
    box.replaceChildren();
    state.rows.forEach((c, i) => {
      const row = doc.createElement('div');
      row.dataset.suggestRow = String(i);
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', i === state.highlight ? 'true' : 'false');
      Object.assign(row.style, {
        display: 'flex', alignItems: 'baseline', gap: '8px', height: `${ROW_HEIGHT_PX}px`, lineHeight: `${ROW_HEIGHT_PX}px`,
        padding: '0 6px', whiteSpace: 'nowrap', overflow: 'hidden', cursor: 'pointer',
        background: i === state.highlight ? 'rgba(160, 140, 90, 0.35)' : 'transparent',
      });
      const label = doc.createElement('span');
      label.textContent = rowLabel(state.prefix, c);
      label.style.flex = '0 0 auto';
      row.appendChild(label);
      if (c.usage) {
        const u = doc.createElement('span');
        u.textContent = c.usage;
        Object.assign(u.style, { flex: '0 0 auto', opacity: '0.6' });
        row.appendChild(u);
      }
      if (c.description) {
        const d = doc.createElement('span');
        d.textContent = c.description;
        Object.assign(d.style, { flex: '1 1 auto', minWidth: '0', overflow: 'hidden', textOverflow: 'ellipsis', opacity: '0.6' });
        row.appendChild(d);
      }
      // Keep the caret in the input: a press here must not move focus.
      row.addEventListener('mousedown', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (e.button !== 0) return; // only the primary button completes
        complete(c);
      });
      box.appendChild(row);
    });
    box.style.display = 'block';
    place();
    // Keep the highlight (or, with none, the best row at the bottom) in view.
    const target = state.highlight >= 0 ? state.highlight : state.rows.length - 1;
    const top = target * ROW_HEIGHT_PX;
    if (top < box.scrollTop) box.scrollTop = top;
    else if (top + ROW_HEIGHT_PX > box.scrollTop + box.clientHeight) box.scrollTop = top + ROW_HEIGHT_PX - box.clientHeight;
  };

  const set = (next: SuggestState): void => {
    if (next === state) return;
    state = next;
    render();
  };

  const wordKey = (): string | null => {
    const ctx = typingContext(input.value, input.selectionStart ?? input.value.length);
    return ctx ? ctx.prefix + ctx.query : null;
  };

  const refresh = (): void => {
    if (dismissed !== null) {
      if (wordKey() === dismissed) return; // still the dismissed word: stay closed
      dismissed = null;
    }
    if (!state.open) candidates = mergeCandidates(deps.clientCommands(), deps.serverCommands());
    set(stateForInput(candidates, input.value, input.selectionStart ?? input.value.length, state));
  };

  function fill(done: { value: string; caret: number }): void {
    input.value = done.value;
    input.setSelectionRange(done.caret, done.caret);
    deps.onCompleted?.();
  }

  function complete(c: SuggestCommand): void {
    const done = completeValue(input.value, state.prefix, c.name);
    set(CLOSED_STATE);
    fill(done);
  }

  const onKeyDown = (e: KeyboardEvent): void => {
    if (!state.open || e.isComposing) return; // an IME's Enter or arrows belong to the IME
    if (!HANDLED_KEYS.has(e.key)) return;
    if (e.ctrlKey || e.altKey || e.metaKey || (e.shiftKey && e.key !== 'Enter')) {
      // The input acts on this key (history recall, caret moves): the list's rows would go stale under it, so close it.
      dismissed = state.prefix + state.query;
      set(CLOSED_STATE);
      return;
    }
    const out = applyKey(state, e.key as SuggestKey);
    if (e.key === 'Escape') dismissed = state.prefix + state.query;
    const done = out.complete ? completeValue(input.value, state.prefix, out.complete.name) : null;
    set(out.state);
    if (done) {
      fill(done);
    }
    if (out.handled) {
      e.preventDefault();
      e.stopImmediatePropagation();
      e.stopPropagation();
    }
  };
  const onKeyUp = (e: KeyboardEvent): void => { if (NAV_KEYS.has(e.key)) refresh(); };
  const onBlur = (): void => set(CLOSED_STATE);
  const onFocus = (): void => { dismissed = null; refresh(); };

  input.addEventListener('keydown', onKeyDown);
  input.addEventListener('keyup', onKeyUp);
  input.addEventListener('input', refresh);
  input.addEventListener('focus', onFocus);
  input.addEventListener('blur', onBlur);
  // A mouse click can move the caret past the command word or back into it (caret KEYS are read on keyup).
  input.addEventListener('mouseup', refresh);

  return {
    refresh,
    get isOpen(): boolean { return state.open; },
    destroy(): void {
      input.removeEventListener('keydown', onKeyDown);
      input.removeEventListener('keyup', onKeyUp);
      input.removeEventListener('input', refresh);
      input.removeEventListener('focus', onFocus);
      input.removeEventListener('blur', onBlur);
      input.removeEventListener('mouseup', refresh);
      box.remove();
    },
  };
}

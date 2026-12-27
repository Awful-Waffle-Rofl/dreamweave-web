/**
 * Reply type-ahead (ChatInterface::HandleTextReplacements @ 004f50d0): while the player types, "/r ", "/rp " and
 * "/reply " become "/tell <last teller>, ", "/mr " the last @monarch speaker's and "/pr " the last @patron speaker's.
 * The entry then shows who gets the message, and a tell that arrives meanwhile cannot change it.
 *
 * Retail runs this when a space is typed. Here it runs on any edit once the caret is past the command word, so a
 * pasted line is covered too and a command word still being typed in front of other text is left alone.
 */
import { CHAT_COMMAND_PREFIX } from '../../input/ActionDispatch.js';
import type { ReplyKind } from '../chat/tellPartners.js';

/** The partner's name, '' = none (the text then stays as typed). */
export type ReplyNameOf = (kind: ReplyKind) => string;

const COMMAND = /^\s*[/@](reply|rp|r|mr|pr)(?=\s)/i;
const KIND: Record<string, ReplyKind> = { mr: 'monarch', pr: 'patron' };

/** The rewritten entry text and caret, or null when there is nothing to rewrite. */
export function replyRewrite(value: string, caret: number, nameOf: ReplyNameOf): { value: string; caret: number } | null {
  const m = COMMAND.exec(value);
  if (!m || caret <= m[0].length) return null;
  const name = nameOf(KIND[m[1].toLowerCase()] ?? 'reply');
  if (!name) return null;
  const text = `${CHAT_COMMAND_PREFIX}tell ${name},${value.slice(m[0].length)}`;
  return { value: text, caret: text.length - (value.length - caret) };
}

/** Rewrite `input` as the player edits it. Returns the same check for text set by code (a completed command). */
export function attachReplyTypeAhead(input: HTMLInputElement, nameOf: ReplyNameOf): () => void {
  const run = (): void => {
    const next = replyRewrite(input.value, input.selectionStart ?? input.value.length, nameOf);
    if (!next) return;
    input.value = next.value;
    input.setSelectionRange(next.caret, next.caret);
  };
  // Setting the text under an IME breaks its composition: wait for the end of it.
  input.addEventListener('input', (e) => { if (!(e as InputEvent).isComposing) run(); });
  input.addEventListener('compositionend', run);
  return run;
}

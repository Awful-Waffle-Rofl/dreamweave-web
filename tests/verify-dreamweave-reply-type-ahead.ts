/** The text rule of the reply type-ahead (dreamweave/ui/replyTypeAhead.ts); the entries that run it are in the chat UI tests. */
import { describe, expect, it } from 'vitest';
import { replyRewrite } from '../packages/renderer/src/dreamweave/ui/replyTypeAhead.js';

const NAMES: Record<string, string> = { reply: 'Asha', monarch: 'Borelean', patron: 'Celdon' };
/** Rewrite with the caret at `|`; the result marks its caret the same way. */
const rewrite = (marked: string, names = NAMES): string | null => {
  const caret = marked.indexOf('|');
  const out = replyRewrite(marked.replace('|', ''), caret, (kind) => names[kind] ?? '');
  return out && `${out.value.slice(0, out.caret)}|${out.value.slice(out.caret)}`;
};

describe('replyRewrite', () => {
  it('every reply spelling, either prefix, any case, becomes a tell to its partner', () => {
    for (const typed of ['/r |', '@r |', '/rp |', '/reply |', '/REPLY |', '  /r |']) expect(rewrite(typed), typed).toBe('/tell Asha, |');
    expect(rewrite('/mr |')).toBe('/tell Borelean, |');
    expect(rewrite('@pr |')).toBe('/tell Celdon, |');
  });
  it('keeps the message and the caret\'s place in it', () => {
    expect(rewrite('/r on my way|')).toBe('/tell Asha, on my way|');
    expect(rewrite('/r on |my way')).toBe('/tell Asha, on |my way');
  });
  it('leaves other text alone: the word unfinished, another command, plain talk, nobody to answer', () => {
    for (const typed of ['/r|', '/r| hello', '/retell |', '/rt hi|', '/rep |', '/tell Asha, |', 'r |', 'say /r |']) expect(rewrite(typed), typed).toBeNull();
    expect(rewrite('/r hi|', {})).toBeNull();
    expect(rewrite('/mr hi|', { reply: 'Asha' })).toBeNull();
  });
});

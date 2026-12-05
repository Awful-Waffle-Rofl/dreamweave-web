/**
 * DreamWeave chat tabs - fitChatTabLabels (chatTabs/strip.ts): five long names plus "(99+)" counts must fit the
 * chat window. Pure: the measure is 6 px per character.
 */
import { describe, it, expect } from 'vitest';
import { fitChatTabLabels, CHAT_TAB_LABEL_MAX_WIDTH } from '../packages/renderer/src/dreamweave/ui/chatTabs/strip.js';

const measure = (t: string): number => t.length * 6;
const long = (n: string, unseen: boolean) => ({ name: n, suffix: unseen ? ' (99+)' : '', hasUnseen: unseen });
const widthOf = (texts: string[], pad: number, items: Array<{ hasUnseen: boolean }>): number =>
  texts.reduce((t, x, i) => t + Math.max(22, measure(x) + 2 * pad + 2 + (items[i].hasUnseen ? 7 : 0)), texts.length - 1);

describe('fitChatTabLabels', () => {
  it('short names in a wide window are untouched, at the default padding', () => {
    const items = [long('Main', false), long('1', true), long('2', false)];
    const fit = fitChatTabLabels(items, measure, 478);
    expect(fit.texts).toEqual(['Main', '1 (99+)', '2']);
    expect(fit.cut).toEqual([false, false, false]);
    expect(fit.padding).toBe(8);
  });

  it('a name over the label cap is cut with "..." and keeps its count', () => {
    const fit = fitChatTabLabels([long('ABCDEFGHIJKLMNOP', true)], measure, 1000);
    expect(fit.cut).toEqual([true]);
    expect(fit.texts[0].endsWith('... (99+)')).toBe(true);
    expect(measure(fit.texts[0])).toBeLessThanOrEqual(CHAT_TAB_LABEL_MAX_WIDTH);
  });

  it('five 16-character names with (99+) counts fit 478 and 410 px, shrinking padding before cutting names', () => {
    const items = [long('MainMainMainMain1', false), ...['A', 'B', 'C', 'D'].map((c) => long(c.repeat(16), true))];
    for (const avail of [478, 410, 330]) {
      const fit = fitChatTabLabels(items, measure, avail);
      expect(widthOf(fit.texts, fit.padding, items)).toBeLessThanOrEqual(avail);
    }
    // Control: the unfitted strip is wider than the default window.
    const full = items.map((i) => i.name + i.suffix);
    expect(widthOf(full, 8, items)).toBeGreaterThan(478);
    // A window that only needs less padding is not cut: names stay at the cap width, padding is what gives.
    const roomy = fitChatTabLabels(items, measure, widthOf(items.map((i) => {
      const t = fitChatTabLabels([i], measure, 9999).texts[0];
      return t;
    }), 4, items));
    expect(roomy.padding).toBeLessThan(8);
  });

  it('below the floor (every label at its minimum cap) the fit gives its narrowest result; the strip clip does the rest', () => {
    const items = [long('MainMainMainMain1', false), ...['A', 'B', 'C', 'D'].map((c) => long(c.repeat(16), true))];
    const fit = fitChatTabLabels(items, measure, 100);
    expect(fit.padding).toBe(2);
    for (const t of fit.texts) expect(measure(t)).toBeLessThanOrEqual(60);
  });

  it('no measurable width (0 or negative) leaves the default fit', () => {
    const fit = fitChatTabLabels([long('Main', false)], measure, 0);
    expect(fit.padding).toBe(8);
    expect(fit.texts).toEqual(['Main']);
  });
});

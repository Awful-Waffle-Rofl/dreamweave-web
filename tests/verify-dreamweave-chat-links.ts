/**
 * chat-tabs T2 - link layout. Part 1 pins renderWrappedRunsToCanvas's output (canvas size + every drawn segment's
 * text / x / y / colour) to values captured from origin/main's implementation BEFORE layoutWrappedRuns existed, so
 * the extraction is proven no-behaviour-change against the old code, not against itself. Part 2 covers the span
 * detection (senderLinkSpan, coordLinks), the underlined run split, the per-run rects and linkAt.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { ACFontRenderer, type WrappedRun } from '../packages/renderer/src/ui/ACFontRenderer.js';
import type { ACFont, FontCharDesc } from '../packages/dat-parser/src/file-types/ACFont.js';
import { chatLinksFor, coordLinks, linkAt, linkHitRects, senderLinkSpan, splitRunsForLinks } from '../packages/renderer/src/dreamweave/ui/chatLinks.js';

/** Synthetic font: printable ASCII, glyph widths 5-7 px (by code point), 10 px rows. */
function font(): ACFont {
  const charDescs: FontCharDesc[] = [];
  for (let c = 32; c < 127; c++) charDescs.push({ unicode: c, offsetX: 0, offsetY: 0, width: 5 + (c % 3), height: 10, horizontalOffsetBefore: 0, horizontalOffsetAfter: 0, verticalOffsetBefore: 0 });
  return { charDescs, maxCharHeight: 10, foregroundSurfaceDataId: 0, backgroundSurfaceDataId: 0 } as unknown as ACFont;
}

interface Rec { op: string; args: unknown[] }
const savedDocument = (globalThis as { document?: unknown }).document;
let ctxOps: Rec[] = [];
beforeEach(() => {
  ctxOps = [];
  (globalThis as { document?: unknown }).document = {
    createElement: () => ({
      width: 0, height: 0,
      getContext: () => ({
        scale: (...args: unknown[]) => ctxOps.push({ op: 'scale', args }),
        fillRect: (...args: unknown[]) => ctxOps.push({ op: 'fillRect', args }),
        set fillStyle(v: string) { ctxOps.push({ op: 'fillStyle', args: [v] }); },
      }),
    }),
  };
});
afterEach(() => { (globalThis as { document?: unknown }).document = savedDocument; vi.restoreAllMocks(); });

function renderer(): ACFontRenderer {
  const r = new ACFontRenderer(font());
  (r as unknown as { spritesheetCanvas: unknown }).spritesheetCanvas = {};
  return r;
}
function draw(runs: WrappedRun[], maxWidth: number, scale: number, hJustify: number, outline?: string) {
  const r = renderer();
  const calls: Array<[string, number, number, string | undefined]> = [];
  vi.spyOn(r, 'renderToCanvas').mockImplementation((_c, t, x, y, col) => { calls.push([t, x, y, col]); return r.layoutText(t); });
  const c = r.renderWrappedRunsToCanvas(runs, maxWidth, scale, outline, hJustify);
  return { w: c.width, h: c.height, calls };
}

// GOLDEN: captured by running origin/main's renderWrappedRunsToCanvas (this file's font, spy on renderToCanvas)
// on these four inputs before ACFontRenderer.ts was edited.
const GOLDEN_RUNS: Array<{ name: string; runs: WrappedRun[]; maxWidth: number; scale: number; hJustify: number; outline?: string; expect: ReturnType<typeof draw> }> = [
  {
    name: 'wraps across three runs, left',
    runs: [{ text: 'Ossin says, "meet me at ', color: 'white' }, { text: '12.3N, 45.6E', color: 'gold' }, { text: ' near the bridge, please hurry"', color: 'white' }],
    maxWidth: 120, scale: 1, hJustify: 2,
    expect: { w: 120, h: 40, calls: [['Ossin says, "meet', 0, 0, 'white'], ['me at ', 0, 10, 'white'], ['12.3N, 45.6E', 40, 10, 'gold'], ['near the bridge,', 0, 20, 'white'], ['please hurry"', 0, 30, 'white']] },
  },
  {
    name: 'centred lines',
    runs: [{ text: 'ab cd', color: 'red' }, { text: ' ef gh ij\nkl', color: 'blue' }],
    maxWidth: 100, scale: 1, hJustify: 1,
    expect: { w: 100, h: 20, calls: [['ab cd', 6, 0, 'red'], [' ef gh ij', 37, 0, 'blue'], ['kl', 44, 10, 'blue']] },
  },
  {
    name: 'far-edge lines',
    runs: [{ text: 'ab cd', color: 'red' }, { text: ' ef gh ij\nkl', color: 'blue' }],
    maxWidth: 100, scale: 1, hJustify: 3,
    expect: { w: 100, h: 20, calls: [['ab cd', 12, 0, 'red'], [' ef gh ij', 43, 0, 'blue'], ['kl', 88, 10, 'blue']] },
  },
  {
    name: 'scale 2 with outline padding',
    runs: [{ text: 'x yy zzz', color: 'red' }, { text: ' wwww vvvvv', color: 'blue' }],
    maxWidth: 50, scale: 2, hJustify: 2, outline: '#000',
    expect: { w: 64, h: 84, calls: [['x yy', 1, 1, 'red'], ['zzz', 1, 11, 'red'], ['wwww', 1, 21, 'blue'], ['vvvvv', 1, 31, 'blue']] },
  },
  {
    name: 'overlong unsplittable word, centred (justify uses the widest line, not maxWidth)',
    runs: [{ text: 'ab ', color: 'red' }, { text: 'W'.repeat(36), color: 'blue' }, { text: ' cd', color: 'red' }],
    maxWidth: 40, scale: 1, hJustify: 1,
    expect: { w: 180, h: 30, calls: [['ab', 84, 0, 'red'], ['W'.repeat(36), 0, 10, 'blue'], ['cd', 85, 20, 'red']] },
  },
  {
    name: 'overlong unsplittable word, far edge',
    runs: [{ text: 'ab ', color: 'red' }, { text: 'W'.repeat(36), color: 'blue' }, { text: ' cd', color: 'red' }],
    maxWidth: 40, scale: 1, hJustify: 3,
    expect: { w: 180, h: 30, calls: [['ab', 167, 0, 'red'], ['W'.repeat(36), 0, 10, 'blue'], ['cd', 169, 20, 'red']] },
  },
];

describe('renderWrappedRunsToCanvas - no behaviour change (goldens from origin/main)', () => {
  for (const g of GOLDEN_RUNS) {
    it(g.name, () => {
      expect(draw(g.runs, g.maxWidth, g.scale, g.hJustify, g.outline)).toEqual(g.expect);
    });
  }

  it('draws no underline and no fillRect when no run asks for one', () => {
    draw(GOLDEN_RUNS[0].runs, 120, 1, 2);
    expect(ctxOps.filter(o => o.op === 'fillRect')).toEqual([]);
  });
});

describe('layoutWrappedRuns / underline', () => {
  it('a run that wraps reports one rect per line it touches, in canvas pixels', () => {
    const r = renderer();
    const l = r.layoutWrappedRuns(GOLDEN_RUNS[0].runs, 120, 2);
    expect(l.rects[0]).toHaveLength(2); // the leading white run: lines 0 and 1
    expect(l.rects[1]).toEqual([{ x: 40, y: 10, w: 72, h: 10 }]); // the coordinate run: line 1 only
    expect(l.rects[2]).toHaveLength(2); // the wrap-point space between runs 1 and 2 is consumed, so run 2 starts on line 2
    expect(l.lines).toEqual(['Ossin says, "meet', 'me at 12.3N, 45.6E', 'near the bridge,', 'please hurry"']);
  });

  it('a link that itself wraps gets two rects', () => {
    const r = renderer();
    const l = r.layoutWrappedRuns([{ text: 'go to ' }, { text: '12.3N, 45.6E', underline: true }, { text: ' now' }], 60, 2);
    expect(l.rects[1].length).toBe(2);
    expect(l.rects[1][1].y).toBeGreaterThan(l.rects[1][0].y);
  });

  it('renderWrappedRunsToCanvasWithLayout returns the layout it drew from: rects match layoutWrappedRuns at scale 2 with outline', () => {
    const runs: WrappedRun[] = [{ text: 'go to ', color: 'white' }, { text: '12.3N, 45.6E', color: 'gold', underline: true }, { text: ' now please', color: 'white' }];
    const r = renderer();
    vi.spyOn(r, 'renderToCanvas').mockImplementation((_c, t) => r.layoutText(t));
    const { canvas, layout } = r.renderWrappedRunsToCanvasWithLayout(runs, 90, 2, '#000', 2);
    const separate = renderer().layoutWrappedRuns(runs, 45, 2, { outline: true, scale: 2 });
    expect(layout.rects).toEqual(separate.rects);
    const unscaled = renderer().layoutWrappedRuns(runs, 45, 2, { outline: true });
    expect(layout.rects[1][0].x).toBe(unscaled.rects[1][0].x * 2); // scale applied
    expect(canvas.width).toBe(Math.ceil(layout.width * 2));
    expect(canvas.height).toBe(Math.ceil(layout.height * 2));
    // and renderWrappedRunsToCanvas is the same canvas size
    expect(r.renderWrappedRunsToCanvas(runs, 90, 2, '#000', 2).width).toBe(canvas.width);
  });

  it('scale multiplies the rects but not the layout width', () => {
    const r = renderer();
    const a = r.layoutWrappedRuns([{ text: 'ab cd' }], 100, 2);
    const b = r.layoutWrappedRuns([{ text: 'ab cd' }], 100, 2, { scale: 2 });
    expect(b.rects[0][0]).toEqual({ x: a.rects[0][0].x * 2, y: a.rects[0][0].y * 2, w: a.rects[0][0].w * 2, h: a.rects[0][0].h * 2 });
    expect(b.width).toBe(a.width);
  });

  it('an underlined run draws a 1px line in its colour on the last pixel row of the line', () => {
    draw([{ text: 'ab ', color: 'white' }, { text: 'cd', color: 'gold', underline: true }], 200, 1, 2);
    const ops = ctxOps.filter(o => o.op === 'fillStyle' || o.op === 'fillRect');
    expect(ops).toEqual([{ op: 'fillStyle', args: ['gold'] }, { op: 'fillRect', args: [20, 9, 11, 1] }]);
  });
});

describe('senderLinkSpan', () => {
  const sp = (over: Record<string, unknown> = {}) => ({ sender: 'Ossin', senderClass: 'player' as const, self: false, ...over });
  it('plain say and tell link the leading name', () => {
    expect(senderLinkSpan('Ossin says, "hi"', sp())).toEqual({ kind: 'name', start: 0, length: 5, value: 'Ossin' });
    expect(senderLinkSpan('Ossin tells you, "hi"', sp())).toEqual({ kind: 'name', start: 0, length: 5, value: 'Ossin' });
  });
  it('a [Room] prefix is skipped', () => {
    expect(senderLinkSpan('[Fellowship] Ossin says, "hi"', sp())).toEqual({ kind: 'name', start: 13, length: 5, value: 'Ossin' });
  });
  it('the allegiance prefixes (ChannelBroadcastLine forms) are skipped too', () => {
    for (const [prefix, text] of [
      ['Your follower ', 'Your follower Ossin says to you, "hi"'],
      ['Your vassal ', 'Your vassal Ossin says to you, "hi"'],
      ['Your patron ', 'Your patron Ossin says to you, "hi"'],
      ['[Co-Vassals] ', '[Co-Vassals] Ossin says, "hi"'],
      ['[Allegiance Broadcast] ', '[Allegiance Broadcast] Ossin says, "hi"'],
    ]) expect(senderLinkSpan(text, sp())).toEqual({ kind: 'name', start: prefix.length, length: 5, value: 'Ossin' });
  });
  it('a possessive emote links the name; a longer word still does not', () => {
    expect(senderLinkSpan("Ossin's lantern flickers.", sp())).toEqual({ kind: 'name', start: 0, length: 5, value: 'Ossin' });
    expect(senderLinkSpan("Ossinwen's lantern flickers.", sp())).toBeNull();
  });
  it('unknown class counts as a player', () => {
    expect(senderLinkSpan('Ossin says, "hi"', sp({ senderClass: null }))).not.toBeNull();
    expect(senderLinkSpan('Ossin says, "hi"', sp({ senderClass: undefined }))).not.toBeNull();
  });
  it('no link for your own line, or an npc / vendor / monster / other sender, or no speech', () => {
    expect(senderLinkSpan('You say, "hi"', sp({ self: true }))).toBeNull();
    for (const c of ['npc', 'vendor', 'monster', 'other']) expect(senderLinkSpan('Ossin says, "hi"', sp({ senderClass: c }))).toBeNull();
    expect(senderLinkSpan('Ossin says, "hi"', null)).toBeNull();
  });
  it('no link when the name is not where speech puts it, or only prefixes a longer word', () => {
    expect(senderLinkSpan('You hear Ossin say hi', sp())).toBeNull();
    expect(senderLinkSpan('Ossinwen says, "hi"', sp())).toBeNull();
  });
});

describe('coordLinks / chatLinksFor / splitRunsForLinks', () => {
  it('a coordinate-only line yields one coords link whose value is the matched text', () => {
    const text = 'Meet at 12.3N, 45.6E';
    const links = coordLinks(text);
    expect(links).toEqual([{ kind: 'coords', start: 8, length: 12, value: '12.3N, 45.6E' }]);
    expect(text.slice(links[0].start, links[0].start + links[0].length)).toBe(links[0].value);
  });
  it('normal coordinates link; non-coordinate chat and mid-number matches do not', () => {
    expect(coordLinks('at 10.7N, 52.3E').map(l => l.value)).toEqual(['10.7N, 52.3E']);
    expect(coordLinks('at 0.5S 33.1W').map(l => l.value)).toEqual(['0.5S 33.1W']);
    expect(coordLinks('Cooldown 15s 2e remaining')).toEqual([]);
    // Game coordinates carry a decimal point on BOTH numbers (owner decision, 2026-12-04).
    expect(coordLinks('Cooldown 1.5s 2e remaining')).toEqual([]);
    expect(coordLinks('at 12.3N, 45E')).toEqual([]);
    expect(coordLinks('at 12N, 45.6E')).toEqual([]);
    expect(coordLinks('at .5S 3.1W').map(l => l.value)).toEqual(['.5S 3.1W']);
    expect(coordLinks('1234.5N, 67.8E')).toEqual([]);
    expect(coordLinks('12.5.5N, 67.8E')).toEqual([]); // would start right after a '.'
  });
  it('a line with a name and coordinates yields both, in order', () => {
    const text = 'Ossin says, "come to 12.3N, 45.6E"';
    const links = chatLinksFor(text, { sender: 'Ossin', senderClass: 'player', self: false });
    expect(links.map(l => [l.kind, l.value])).toEqual([['name', 'Ossin'], ['coords', '12.3N, 45.6E']]);
  });
  it('no coordinates and no sender yields no links and one plain run', () => {
    expect(chatLinksFor('You evaded it.', null)).toEqual([]);
    expect(splitRunsForLinks('You evaded it.', 'white', [])).toEqual({ runs: [{ text: 'You evaded it.', color: 'white' }], runLinks: [null] });
  });
  it('splitRunsForLinks underlines exactly the link spans and keeps the text intact', () => {
    const text = 'Ossin says, "come to 12.3N, 45.6E"';
    const links = chatLinksFor(text, { sender: 'Ossin', senderClass: 'player', self: false });
    const { runs, runLinks } = splitRunsForLinks(text, 'white', links);
    expect(runs.map(r => r.text).join('')).toBe(text);
    expect(runs.filter(r => r.underline).map(r => r.text)).toEqual(['Ossin', '12.3N, 45.6E']);
    expect(runLinks.filter(Boolean)).toEqual(links);
  });
});

describe('linkAt over a real layout', () => {
  it('hits the link and misses plain text, padding and out-of-canvas points; a wrapped link is hit on both lines', () => {
    const text = 'Ossin says, go to 12.3N, 45.6E now';
    const links = chatLinksFor(text, { sender: 'Ossin', senderClass: 'player', self: false });
    const { runs, runLinks } = splitRunsForLinks(text, 'white', links);
    const r = renderer();
    const layout = r.layoutWrappedRuns(runs, 90, 2);
    const rects = linkHitRects(layout.rects, runLinks);
    const nameHits = rects.filter(x => x.link.kind === 'name');
    const coordHits = rects.filter(x => x.link.kind === 'coords');
    expect(nameHits).toHaveLength(1);
    expect(coordHits).toHaveLength(2); // wrapped across two lines
    expect(linkAt(rects, 2, 5)?.kind).toBe('name');
    for (const h of coordHits) expect(linkAt(rects, h.x + h.w / 2, h.y + h.h / 2)?.value).toBe('12.3N, 45.6E');
    expect(linkAt(rects, nameHits[0].x + nameHits[0].w + 1, 5)).toBeNull(); // plain text right of the name
    expect(linkAt(rects, -1, 5)).toBeNull();
    expect(linkAt(rects, 2, 9999)).toBeNull();
    expect(linkAt([], 0, 0)).toBeNull();
  });
});

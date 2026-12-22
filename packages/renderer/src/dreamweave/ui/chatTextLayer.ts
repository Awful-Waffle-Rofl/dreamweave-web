/**
 * DreamWeave: a selectable text layer over the chat log, and clickable player names.
 *
 * Chat rows are drawn with the AC bitmap font into `<canvas>` elements, so the browser has no text to select.
 * The fix is the PDF.js one: beside each canvas run put a layer of transparent, absolutely positioned spans
 * carrying the same text, one per visual line (and per name), each stretched with `scaleX` to the exact width the
 * canvas drew it at. The browser then selects, highlights and copies real text while the player sees the bitmap font.
 *
 * Shape of one run (`wrapChatRun`):
 *
 *   div.dw-chat-run            carries the run's data-ac-chat-* / data-ac-wrap-* keys (refont and rewrap find it)
 *     canvas                   the bitmap-font drawing, user-select: none
 *     div.dw-chat-tl           the text layer, same size as the canvas
 *       span.dw-tl-p [.dw-chat-name]   one per visual line piece, data-tl-l = visual line index
 *
 * Copy: absolutely positioned spans are block-level to a browser, so the default copy would put a newline between
 * every piece. `installChatCopyHandler` builds the clipboard text from the selected nodes instead
 * (`chatTextFromNodes`): wrapped lines of one run rejoin with a space, runs of one row with a newline (the
 * timestamp run joins its text with nothing), rows with a newline.
 *
 * Clickable names: a row built for a player's speech marks the first occurrence of the sender's name (outside
 * square brackets, on word boundaries); clicking it, with no text selected, runs `onName` (GameUI.startTell).
 *
 * Everything here is pure or takes the document as a parameter, so tests drive it in happy-dom.
 */
import { lineSourceSpans } from '../../ui/ACFontRenderer.js';
import { chatSelection } from './chatSelection.js';
import { textCanvasCssStyle } from './vectorText/canvasCss.js';

export { chatContextMenuAllowed, chatCopyChordActive, chatSelection } from './chatSelection.js';

/** The font metrics the layout reads (ACFontRenderer's public surface). */
export interface ChatMetrics {
  lineHeight: number;
  measureText(text: string): number;
  wrapLines(text: string, maxWidth: number): string[];
}

/** A [start, end) range inside one run's text. */
export interface NameRange { start: number; end: number }

export interface ChatPiece { text: string; name: boolean; left: number; width: number }
export interface ChatLine { index: number; top: number; pieces: ChatPiece[] }

const PLAYER_GUID_MIN = 0x50000000;
const PLAYER_GUID_MAX = 0x5fffffff;

/** A player's guid (ACE: 0x50000000-0x5FFFFFFF). NPCs, monsters and items live elsewhere. */
export function isPlayerGuid(guid: number): boolean {
  return guid >= PLAYER_GUID_MIN && guid <= PLAYER_GUID_MAX;
}

/** Who spoke, as a row remembers it. `guidUnknown` marks the one case where the guid really is not known: a channel broadcast carries only the name. */
export interface ChatSender { name: string; guid: number; self?: boolean; guidUnknown?: boolean }

/** A line that is text and nothing else: no name link and no coordinate link is made of it (RynthLink's PRINT, untrusted). */
export const PLAIN_SENDER: ChatSender = Object.freeze({ name: '', guid: 0 });

/**
 * Whether a row's sender name should become a /tell link: a non-empty name, not you, and either a player guid or
 * an explicitly unknown one (`guidUnknown`: channel lines, which only players send). An NPC's say or tell is not tellable.
 */
export function senderLinkName(sender: ChatSender | null | undefined, selfName?: string): string | null {
  if (!sender || sender.self) return null;
  const name = (sender.name ?? '').trim();
  if (!name) return null;
  if (selfName && name.toLowerCase() === selfName.trim().toLowerCase()) return null;
  // An unknown guid is a player only where the caller says so (a channel broadcast carries just a name);
  // guid 0 from say, tell or Turbine chat is not a player.
  if (sender.guid === 0 ? !sender.guidUnknown : !isPlayerGuid(sender.guid)) return null;
  return name;
}

const isWordChar = (c: string | undefined): boolean => c !== undefined && /[A-Za-z0-9_]/.test(c);

/**
 * The first occurrence of `name` in `text` that stands on its own: not inside a `[...]` label and not glued to
 * letters (so "Fellow" is not found inside "[Fellowship]" or "Fellowes"). Null when there is none.
 */
export function findNameRange(text: string, name: string): NameRange | null {
  if (!name) return null;
  let from = 0;
  for (;;) {
    const at = text.indexOf(name, from);
    if (at < 0) return null;
    const end = at + name.length;
    from = at + 1;
    const open = text.lastIndexOf('[', at);
    const close = text.lastIndexOf(']', at);
    if (open > close && text.indexOf(']', at) >= 0) continue; // inside a bracketed label
    const before = text[at - 1];
    const after = text[end];
    // A name that starts or ends with a non-word character (a leading '+') needs no boundary on that side.
    if (isWordChar(name[0]) && isWordChar(before)) continue;
    if (isWordChar(name[name.length - 1]) && isWordChar(after)) continue;
    return { start: at, end };
  }
}

/** The first line (and the range in it) holding the name, over a row's text lines. */
export function findNameInLines(lines: readonly string[], name: string): { line: number; range: NameRange } | null {
  for (let i = 0; i < lines.length; i++) {
    const range = findNameRange(lines[i], name);
    if (range) return { line: i, range };
  }
  return null;
}

/** `scaleX` that stretches a native-font span of `nativeWidth` to the `targetWidth` the canvas drew it at. */
export function spanScale(targetWidth: number, nativeWidth: number): number {
  return nativeWidth > 0 && targetWidth > 0 ? targetWidth / nativeWidth : 1;
}

/** `data-dw-chat-name` round trip, so a refont or rewrap redraws the run with its name link. */
export function formatNameRange(r: NameRange | null | undefined): string | undefined {
  return r ? `${r.start},${r.end}` : undefined;
}
export function parseNameRange(s: string | undefined): NameRange | null {
  if (!s) return null;
  const m = /^(\d+),(\d+)$/.exec(s);
  return m && Number(m[2]) > Number(m[1]) ? { start: Number(m[1]), end: Number(m[2]) } : null;
}

/**
 * Where each visual line of a run sits on its canvas, split into pieces at the name. `wrapWidth` is the run's
 * wrap width (undefined: one unwrapped line). Positions and widths are in canvas pixels (the font's own
 * advances times `scale`), which is what `renderWrappedTextToCanvas` drew.
 */
export function layoutChatRun(
  text: string, metrics: ChatMetrics, scale: number, wrapWidth: number | undefined, name: NameRange | null,
): ChatLine[] {
  const lines = wrapWidth !== undefined && wrapWidth > 0 ? metrics.wrapLines(text, wrapWidth / scale) : [text];
  const starts = wrapWidth !== undefined && wrapWidth > 0 ? lineSourceSpans(text, lines) : [0];
  const out: ChatLine[] = [];
  lines.forEach((line, i) => {
    const s = starts[i];
    const cuts: Array<{ from: number; to: number; name: boolean }> = [];
    const a = name ? Math.max(name.start, s) - s : 0;
    const b = name ? Math.min(name.end, s + line.length) - s : 0;
    if (name && b > a) {
      if (a > 0) cuts.push({ from: 0, to: a, name: false });
      cuts.push({ from: a, to: b, name: true });
      if (b < line.length) cuts.push({ from: b, to: line.length, name: false });
    } else if (line.length > 0) {
      cuts.push({ from: 0, to: line.length, name: false });
    }
    const pieces = cuts.map((c) => ({
      text: line.slice(c.from, c.to),
      name: c.name,
      left: metrics.measureText(line.slice(0, c.from)) * scale,
      width: metrics.measureText(line.slice(c.from, c.to)) * scale,
    }));
    out.push({ index: i, top: i * metrics.lineHeight * scale, pieces });
  });
  return out;
}

/* ------------------------------------------------------------------ copy text */

/** One text piece as the copy walker saw it. */
export interface CopyToken { kind: 'row' | 'run' | 'piece'; text?: string; line?: number; join?: boolean }

/**
 * The clipboard text for a sequence of copy tokens in document order: a row start after earlier text is a newline;
 * a run start inside a row is a newline unless the previous run was a timestamp (`join`); a piece on a different
 * visual line than the previous piece of the same run rejoins with a space (a wrapped line); pieces on the same
 * visual line (a name split out of its line) join with nothing.
 */
export function joinCopyTokens(tokens: readonly CopyToken[]): string {
  let out = '';
  let emitted = false;     // any text so far
  let rowHasRun = false;   // a run already started in the current row
  let prevRunJoin = false; // the previous run in this row joins to the next with no break
  let prevLine = -1;       // visual line of the previous piece in the current run
  let pendingBreak: string | null = null;
  for (const t of tokens) {
    if (t.kind === 'row') {
      if (emitted) pendingBreak = '\n';
      rowHasRun = false; prevRunJoin = false; prevLine = -1;
    } else if (t.kind === 'run') {
      if (rowHasRun && emitted && pendingBreak === null) pendingBreak = prevRunJoin ? '' : '\n';
      rowHasRun = true; prevRunJoin = !!t.join; prevLine = -1;
    } else if (t.text) {
      if (pendingBreak !== null) { out += pendingBreak; pendingBreak = null; }
      else if (prevLine >= 0 && (t.line ?? 0) !== prevLine) out += ' ';
      out += t.text;
      emitted = true;
      prevLine = t.line ?? 0;
    }
  }
  return out;
}

/** The copy text of a cloned selection (a DocumentFragment) or any DOM subtree holding chat rows, runs and pieces. */
export function chatTextFromNodes(root: Node): string {
  const tokens: CopyToken[] = [];
  const walk = (n: Node): void => {
    if (n.nodeType === 1) {
      const el = n as HTMLElement;
      const ds = el.dataset;
      if (el.classList?.contains('dw-tl-p')) {
        tokens.push({ kind: 'piece', text: el.textContent ?? '', line: Number(ds?.tlL ?? 0) });
        return;
      }
      if (ds && ds.chatText !== undefined) tokens.push({ kind: 'row' });
      else if (el.classList?.contains('dw-chat-run')) tokens.push({ kind: 'run', join: ds?.dwStamp === '1' });
    }
    for (const c of Array.from(n.childNodes)) walk(c);
  };
  walk(root);
  return joinCopyTokens(tokens);
}

/* ------------------------------------------------------------------ DOM */

const STYLE_ID = 'dw-chat-text-layer-style';
const FONT_FAMILY = 'Arial, Helvetica, sans-serif';
const CSS = `
.dw-chat-run{position:relative;display:block}
.dw-chat-run>canvas{-webkit-user-select:none;user-select:none}
.dw-chat-tl{position:absolute;left:0;top:0}
.dw-tl-p{position:absolute;pointer-events:auto;white-space:pre;transform-origin:0 0;color:transparent;-webkit-user-select:text;user-select:text;cursor:text;font-family:${FONT_FAMILY}}
.dw-tl-p::selection{background:rgba(90,140,220,.45);color:transparent}
.dw-chat-name,.dw-chat-link-hover .dw-tl-p{cursor:pointer}
.dw-chat-name:hover{background:rgba(255,255,255,.16);text-decoration:underline;text-decoration-color:rgba(255,255,255,.9)}
`;

const copyInstalled = new WeakSet<Document>();

/** Inject the layer's stylesheet and the copy handler into `doc`, once. */
export function ensureChatTextLayerSupport(doc: Document): void {
  if (copyInstalled.has(doc)) return;
  copyInstalled.add(doc);
  if (!doc.getElementById(STYLE_ID) && doc.head) {
    const style = doc.createElement('style');
    style.id = STYLE_ID;
    style.textContent = CSS;
    doc.head.appendChild(style);
  }
  installChatCopyHandler(doc);
}

/** Document-level `copy`: when the selection is in chat layers, put the row-aware text on the clipboard. */
export function installChatCopyHandler(doc: Document): void {
  doc.addEventListener('copy', (e: Event) => {
    const sel = chatSelection(doc);
    if (!sel) return;
    const text = chatTextFromNodes(sel.getRangeAt(0).cloneContents());
    const data = (e as ClipboardEvent).clipboardData;
    if (!text || !data) return;
    data.setData('text/plain', text);
    e.preventDefault();
  });
}

const nativeCtx = new WeakMap<Document, CanvasRenderingContext2D | null>();

/** Width of `text` in the layer's native font at `fontPx`; a per-char estimate when no 2D context exists. */
export function nativeWidth(doc: Document, text: string, fontPx: number, family: string = FONT_FAMILY): number {
  let ctx = nativeCtx.get(doc);
  if (ctx === undefined) {
    try { ctx = doc.createElement('canvas').getContext('2d'); } catch { ctx = null; }
    nativeCtx.set(doc, ctx ?? null);
  }
  if (ctx && typeof ctx.measureText === 'function') {
    ctx.font = `${fontPx}px ${family}`;
    const w = ctx.measureText(text).width;
    if (w > 0) return w;
  }
  return text.length * fontPx * 0.55;
}

export interface WrapChatRunOptions {
  /** The run's text and the options it was drawn with (scale, wrap width), as renderChatText got them. */
  text: string;
  scale: number;
  wrapWidth: number | undefined;
  metrics: ChatMetrics;
  name?: NameRange | null;
  /** A plain click on the name (no text selected); `from` is the clicked span, to find the log it sits in. */
  onName?: (name: string, from: HTMLElement) => void;
  /**
   * The CSS font-family stack of the face the run was drawn with (the vector renderer's; vectorText/makeFontRenderer.ts
   * `selectionFontFamily`), so each span is measured and laid out in that face and its `scaleX` stays near 1.
   * Absent for bitmap text: the stylesheet's default family.
   */
  fontFamily?: string;
  /** Test seam: native text width (default: a shared 2D context). */
  measureNative?: (text: string, fontPx: number) => number;
}

/** The dataset keys a run carries for refont and rewrap; they move from the canvas to the wrapper. */
const RUN_KEY = /^(acFont|acChat|acWrap)/;

/**
 * Wrap a drawn canvas run with its text layer. The returned wrapper replaces the canvas wherever the run goes;
 * it carries the run's re-draw keys, so `refontChatLog` and `rewrapACText` find and replace the wrapper whole.
 */
export function wrapChatRun(canvas: HTMLElement, o: WrapChatRunOptions): HTMLElement {
  const doc = canvas.ownerDocument;
  ensureChatTextLayerSupport(doc);
  const wrap = doc.createElement('div');
  wrap.className = 'dw-chat-run';
  for (const key of Object.keys(canvas.dataset)) {
    if (!RUN_KEY.test(key)) continue;
    wrap.dataset[key] = canvas.dataset[key];
    delete canvas.dataset[key];
  }
  const nameRange = o.name ?? null;
  const packed = formatNameRange(nameRange);
  if (packed) wrap.dataset.dwChatName = packed;
  canvas.style.userSelect = 'none';
  (canvas.style as unknown as Record<string, string>).webkitUserSelect = 'none';
  wrap.appendChild(canvas);

  const layer = doc.createElement('div');
  layer.className = 'dw-chat-tl';
  const layerCss = textCanvasCssStyle(canvas as HTMLCanvasElement);
  layer.style.width = layerCss.width;
  layer.style.height = layerCss.height;
  const lineH = o.metrics.lineHeight * o.scale;
  const fontPx = Math.max(6, Math.round(lineH * 0.8));
  const measure = o.measureNative ?? ((t: string, px: number) => nativeWidth(doc, t, px, o.fontFamily));
  for (const line of layoutChatRun(o.text, o.metrics, o.scale, o.wrapWidth, nameRange)) {
    for (const p of line.pieces) {
      const span = doc.createElement('span');
      span.className = p.name ? 'dw-tl-p dw-chat-name' : 'dw-tl-p';
      span.textContent = p.text;
      span.dataset.tlL = String(line.index);
      const k = spanScale(p.width, measure(p.text, fontPx));
      Object.assign(span.style, {
        left: `${p.left}px`,
        top: `${line.top}px`,
        height: `${lineH}px`,
        lineHeight: `${lineH}px`,
        fontSize: `${fontPx}px`,
        transform: `scaleX(${k})`,
      });
      if (o.fontFamily) span.style.fontFamily = o.fontFamily;
      if (p.name && o.onName) {
        const name = o.text.slice(nameRange!.start, nameRange!.end); // the whole name, even when it wrapped across lines
        span.addEventListener('click', (e: Event) => {
          if ((e as MouseEvent).button !== 0) return;
          const sel = doc.getSelection?.();
          if (sel && !sel.isCollapsed && sel.toString() !== '') return; // the click ended a drag: keep the selection
          o.onName?.(name, span);
        });
      }
      layer.appendChild(span);
    }
  }
  wrap.appendChild(layer);
  return wrap;
}

/** Mark a run as a timestamp: it joins to the text after it with no line break when copied. */
export function markChatStamp(run: HTMLElement): void {
  if (run.classList?.contains('dw-chat-run')) run.dataset.dwStamp = '1';
}

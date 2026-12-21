/**
 * A recording 2D context for tests of canvas text drawing (happy-dom has no real one).
 *
 * `installRecordingContexts()` makes every HTMLCanvasElement's getContext('2d') return one RecordingCtx per canvas,
 * which keeps a transform (setTransform / scale / save / restore) and logs every draw call with the state it was
 * made under (font, fillStyle, strokeStyle, lineWidth, shadow, transform). Call the returned function to undo it.
 */
export interface Matrix { a: number; b: number; c: number; d: number; e: number; f: number }

export interface DrawOp {
  op: 'fillText' | 'strokeText' | 'fillRect' | 'drawImage' | 'clearRect';
  args: unknown[];
  font: string;
  fillStyle: string;
  strokeStyle: string;
  lineWidth: number;
  shadowColor: string;
  shadowBlur: number;
  textBaseline: string;
  matrix: Matrix;
}

interface State {
  font: string; fillStyle: string; strokeStyle: string; lineWidth: number; lineJoin: string;
  shadowColor: string; shadowBlur: number; textBaseline: string; textAlign: string; matrix: Matrix;
}

const IDENTITY: Matrix = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };

export class RecordingCtx {
  ops: DrawOp[] = [];
  setTransformCalls: Matrix[] = [];
  font = '10px sans-serif';
  fillStyle = '#000000';
  strokeStyle = '#000000';
  lineWidth = 1;
  lineJoin = 'miter';
  shadowColor = 'rgba(0, 0, 0, 0)';
  shadowBlur = 0;
  textBaseline = 'alphabetic';
  textAlign = 'start';
  globalCompositeOperation = 'source-over';
  private matrix: Matrix = { ...IDENTITY };
  private stack: State[] = [];

  constructor(readonly canvas: HTMLCanvasElement) {}

  private state(): State {
    return {
      font: this.font, fillStyle: this.fillStyle, strokeStyle: this.strokeStyle, lineWidth: this.lineWidth,
      lineJoin: this.lineJoin, shadowColor: this.shadowColor, shadowBlur: this.shadowBlur,
      textBaseline: this.textBaseline, textAlign: this.textAlign, matrix: { ...this.matrix },
    };
  }

  private log(op: DrawOp['op'], args: unknown[]): void {
    this.ops.push({
      op, args, font: this.font, fillStyle: this.fillStyle, strokeStyle: this.strokeStyle, lineWidth: this.lineWidth,
      shadowColor: this.shadowColor, shadowBlur: this.shadowBlur, textBaseline: this.textBaseline, matrix: { ...this.matrix },
    });
  }

  save(): void { this.stack.push(this.state()); }
  restore(): void {
    const s = this.stack.pop();
    if (!s) return;
    Object.assign(this, s);
    this.matrix = { ...s.matrix };
  }
  setTransform(a: number, b: number, c: number, d: number, e: number, f: number): void {
    this.matrix = { a, b, c, d, e, f };
    this.setTransformCalls.push({ a, b, c, d, e, f });
  }
  scale(x: number, y: number): void { this.matrix = { ...this.matrix, a: this.matrix.a * x, d: this.matrix.d * y }; }
  getTransform(): Matrix { return { ...this.matrix }; }
  fillText(text: string, x: number, y: number): void { this.log('fillText', [text, x, y]); }
  strokeText(text: string, x: number, y: number): void { this.log('strokeText', [text, x, y]); }
  fillRect(x: number, y: number, w: number, h: number): void { this.log('fillRect', [x, y, w, h]); }
  clearRect(x: number, y: number, w: number, h: number): void { this.log('clearRect', [x, y, w, h]); }
  drawImage(...args: unknown[]): void { this.log('drawImage', args); }
  createImageData(w: number, h: number): { data: Uint8ClampedArray } { return { data: new Uint8ClampedArray(w * h * 4) }; }
  putImageData(): void { /* the bitmap sheet's pixels are not inspected */ }
  measureText(t: string): { width: number } { return { width: t.length * 6 }; }

  /** The ops of one kind, in draw order. */
  of(op: DrawOp['op']): DrawOp[] { return this.ops.filter((o) => o.op === op); }
  /** Forget what was drawn so far (the transform stays). */
  resetOps(): void { this.ops = []; }
}

/**
 * Patch HTMLCanvasElement.prototype.getContext on the current global: '2d' gives the canvas's RecordingCtx
 * (made on first ask). Returns the undo, `ctxOf` (a canvas's context) and `created` (every context made, in order).
 */
export function installRecordingContexts(): { ctxOf(canvas: HTMLCanvasElement): RecordingCtx; created: RecordingCtx[]; undo(): void } {
  const proto = (globalThis as unknown as { HTMLCanvasElement: { prototype: { getContext: unknown } } }).HTMLCanvasElement.prototype;
  const original = proto.getContext;
  const made = new WeakMap<HTMLCanvasElement, RecordingCtx>();
  const created: RecordingCtx[] = [];
  const ctxOf = (canvas: HTMLCanvasElement): RecordingCtx => {
    let c = made.get(canvas);
    if (!c) { c = new RecordingCtx(canvas); made.set(canvas, c); created.push(c); }
    return c;
  };
  proto.getContext = function getContext(this: HTMLCanvasElement, kind: string): unknown {
    return kind === '2d' ? ctxOf(this) : null;
  };
  return { ctxOf, created, undo: () => { proto.getContext = original; } };
}

/**
 * Rynth's own windows (RynthLink capability `ui`) over the game: Rynth runs ImGui and sends triangles, this draws them
 * with WebGL on a see-through canvas and sends the player's mouse and keys back. windows.ts decides when and for whom.
 *
 * Third-party: clients/web/rynth_panels.ts of https://github.com/tombohar/RynthLink at 5d9fc92, Copyright (c) 2026 Tom
 * Bohar, MIT License (NOTICE.md). Kept close to its source so a newer one can be taken over; our changes are marked
 * `DreamWeave:`.
 *
 * Input: it listens on `window` in the capture phase, before the game's handlers, and stops an event only while a Rynth
 * window wants it. A press and its release go to the same side. Modifier keys go to both. Text typed through an input
 * method editor (IME) or an on-screen keyboard is not taken.
 */

/** The frame types this file handles, SPEC.md. */
export const UiFrameType = { View: 0x08, Input: 0x09, Texture: 0xb0, Frame: 0xb1 } as const;

const VERTEX_BYTES = 20;
const COMMAND_BYTES = 36;
/** How long Rynth gets to hear of a click: a few of its frames (33 ms each) and the way here. */
const ANSWER_MS = 120;
/** What one Rynth may keep in textures here; more is refused, so a bad peer can't eat the page's memory. */
const MAX_TEXTURE_BYTES = 128 * 1024 * 1024;
/** DreamWeave: counts, far above what Rynth draws. Small empty parts would otherwise cost far more time than their bytes say. */
const MAX_TEXTURES = 1024;
const MAX_LISTS = 256;
const MAX_COMMANDS = 8192;
/** DreamWeave: far outside Rynth's area, where no window of its can be, and `lastPoint` while Rynth has the pointer there. */
const FAR = -10000;
const AWAY = `${FAR} ${FAR}`;

export interface UiCommand {
  clip: [number, number, number, number];
  texture: bigint;
  vertexOffset: number;
  indexOffset: number;
  count: number;
}
export interface UiList { vertices: Uint8Array; indices: Uint16Array; commands: UiCommand[] }
export interface UiPicture { seq: number; wantMouse: boolean; wantKeyboard: boolean; wantText: boolean; lists: UiList[] }

/** Reads a UI_FRAME body. Null when it is cut short or points outside its own data. */
export function parseUiFrame(body: Uint8Array): UiPicture | null {
  const v = new DataView(body.buffer, body.byteOffset, body.byteLength);
  if (body.length < 9) return null;
  const flags = body[4]!;
  const listCount = v.getUint32(5, true);
  if (listCount > MAX_LISTS) return null;
  const lists: UiList[] = [];
  let at = 9, commandsLeft = MAX_COMMANDS;
  for (let n = 0; n < listCount; n++) {
    if (body.length - at < 12) return null;
    const vertexCount = v.getUint32(at, true), indexCount = v.getUint32(at + 4, true), commandCount = v.getUint32(at + 8, true);
    at += 12;
    if ((commandsLeft -= commandCount) < 0) return null;
    if (body.length - at < vertexCount * VERTEX_BYTES + indexCount * 2 + commandCount * COMMAND_BYTES) return null;
    const vertices = body.slice(at, at + vertexCount * VERTEX_BYTES);
    at += vertices.length;
    const indices = new Uint16Array(indexCount);
    for (let i = 0; i < indexCount; i++) indices[i] = v.getUint16(at + i * 2, true);
    at += indexCount * 2;
    const commands: UiCommand[] = [];
    let used = 0;   // each index is drawn once at most, so checking a picture takes no longer than its size
    for (let c = 0; c < commandCount; c++, at += COMMAND_BYTES) {
      const command: UiCommand = {
        clip: [v.getFloat32(at, true), v.getFloat32(at + 4, true), v.getFloat32(at + 8, true), v.getFloat32(at + 12, true)],
        texture: v.getBigUint64(at + 16, true),
        vertexOffset: v.getUint32(at + 24, true), indexOffset: v.getUint32(at + 28, true), count: v.getUint32(at + 32, true),
      };
      used += command.count;
      if (used > indexCount || command.indexOffset + command.count > indexCount || command.vertexOffset > vertexCount) return null;
      for (let i = 0; i < command.count; i++) {
        if (command.vertexOffset + indices[command.indexOffset + i]! >= vertexCount) return null;
      }
      commands.push(command);
    }
    lists.push({ vertices, indices, commands });
  }
  return { seq: v.getUint32(0, true), wantMouse: (flags & 1) !== 0, wantKeyboard: (flags & 2) !== 0, wantText: (flags & 4) !== 0, lists };
}

/**
 * Whether anything Rynth drew covers this point (area pixels). DreamWeave: `has` tells whether a texture is here; what
 * draw() leaves out for want of one covers nothing.
 */
export function pictureCovers(picture: UiPicture, x: number, y: number, has: (texture: bigint) => boolean = () => true): boolean {
  for (const list of picture.lists) {
    const v = new DataView(list.vertices.buffer, list.vertices.byteOffset, list.vertices.byteLength);
    for (const c of list.commands) {
      if (!(x >= c.clip[0] && y >= c.clip[1] && x < c.clip[2] && y < c.clip[3]) || !has(c.texture)) continue;
      for (let i = c.indexOffset; i + 2 < c.indexOffset + c.count; i += 3) {
        const p = [0, 1, 2].map((k) => {
          const o = (c.vertexOffset + list.indices[i + k]!) * VERTEX_BYTES;
          return { x: v.getFloat32(o, true), y: v.getFloat32(o + 4, true) };
        }) as [Point, Point, Point];
        const a = side(p[0], p[1], x, y), b = side(p[1], p[2], x, y), d = side(p[2], p[0], x, y);
        if ((a >= 0 && b >= 0 && d >= 0) || (a <= 0 && b <= 0 && d <= 0)) {
          if (side(p[0], p[1], p[2].x, p[2].y) !== 0) return true;   // a triangle with no area covers nothing
        }
      }
    }
  }
  return false;
}
interface Point { x: number; y: number }
const side = (a: Point, b: Point, x: number, y: number): number => (b.x - a.x) * (y - a.y) - (b.y - a.y) * (x - a.x);

/** UI_VIEW's body. */
export function viewBody(width: number, height: number, scale: number, visible: boolean): Uint8Array {
  const b = new Uint8Array(13);
  const v = new DataView(b.buffer);
  v.setFloat32(0, width, true); v.setFloat32(4, height, true); v.setFloat32(8, scale, true);
  b[12] = visible ? 1 : 0;
  return b;
}

/** The events of UI_INPUT, each as its bytes; put several together to send them in one frame. */
export const uiEvent = {
  mouse: (x: number, y: number): number[] => [1, ...f32(x), ...f32(y)],
  button: (button: number, down: boolean): number[] => [2, button, down ? 1 : 0],
  wheel: (dx: number, dy: number): number[] => [3, ...f32(dx), ...f32(dy)],
  key: (vk: number, down: boolean): number[] => [4, vk & 0xff, (vk >> 8) & 0xff, down ? 1 : 0],
  char: (code: number): number[] => [5, code & 0xff, (code >> 8) & 0xff, (code >> 16) & 0xff, (code >>> 24) & 0xff],
  focusLost: (): number[] => [6],
};
function f32(n: number): number[] {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setFloat32(0, n, true);
  return [...b];
}

/** A key event's Windows virtual-key code, 0 when there is none. `keyCode` is that code, but for Firefox's punctuation. */
export function virtualKey(e: Pick<KeyboardEvent, 'code' | 'keyCode'>): number {
  switch (e.code) {
    case 'ShiftLeft': return 0xa0;
    case 'ShiftRight': return 0xa1;
    case 'ControlLeft': return 0xa2;
    case 'ControlRight': return 0xa3;
    case 'AltLeft': return 0xa4;
    case 'AltRight': return 0xa5;
    case 'MetaLeft': return 0x5b;
    case 'MetaRight': return 0x5c;
  }
  switch (e.keyCode) {
    case 59: return 0xba;    // ;
    case 61: return 0xbb;    // =
    case 173: return 0xbd;   // -
    case 229: return 0;      // an IME is composing
  }
  return e.keyCode;
}
const isModifier = (vk: number): boolean => (vk >= 0xa0 && vk <= 0xa5) || vk === 0x5b || vk === 0x5c;

/** The character a key press types, 0 for none. Ctrl alone is a shortcut; AltGr (Ctrl and Alt on Windows) types. */
export function typedCharacter(e: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'altKey' | 'metaKey' | 'getModifierState'>): number {
  if ([...e.key].length !== 1) return 0;
  if ((e.ctrlKey || e.altKey || e.metaKey) && !e.getModifierState('AltGraph')) return 0;
  return e.key.codePointAt(0)!;
}

export interface RynthPanelsOptions {
  /** The element the windows cover, normally the one around the game's canvas. It must be positioned (not `static`). */
  parent: HTMLElement;
  /** The canvas's z-index in the parent. Default 1000. */
  zIndex?: number;
  /** Interface scale on top of the display's own. Default 1. DreamWeave: or a function, read again at each resize. */
  scale?: number | (() => number);
  /**
   * DreamWeave: the element whose layout size is the covered area's size on the screen. Default `parent`; another one
   * where an ancestor of the parent is scaled by a CSS transform.
   */
  area?: HTMLElement;
  /**
   * The largest scale Rynth is asked for. Default 1.25; on a sharper display the picture is stretched, so text is
   * a little soft. Rynth bakes its font at this scale and sends it in one frame: today's rynth-host goes over the
   * 16 MiB frame limit somewhere above it, and then drops the link.
   */
  maxScale?: number;
  /** Return false to leave an event to the page, e.g. while one of the page's own dialogs is open over the game. */
  accepts?(event: Event): boolean;
  /**
   * DreamWeave: Rynth has taken a press, or its release. `drawn`: of the left button, on something Rynth has on the
   * screen. False when it only joins a drag.
   */
  onPress?(down: boolean, drawn: boolean): void;
}

interface Texture { width: number; height: number; pixels: Uint8Array; gl: WebGLTexture | null }
interface Gl {
  gl: WebGLRenderingContext;
  program: WebGLProgram;
  vertices: WebGLBuffer;
  indices: WebGLBuffer;
  size: WebGLUniformLocation | null;
  position: number;
  uv: number;
  color: number;
}

export class RynthPanels {
  readonly canvas: HTMLCanvasElement;
  /** Frames received since the page loaded, for a status line or a test. */
  frames = 0;
  /** Why nothing can be drawn (no WebGL, say); empty when all is well. */
  problem = '';
  /** DreamWeave: the area of the last UI_VIEW that showed the windows, for the camera Rynth places labels by; 0: hidden. */
  viewWidth = 0;
  viewHeight = 0;

  private readonly parent: HTMLElement;
  private readonly textures = new Map<bigint, Texture>();
  private textureBytes = 0;
  private g: Gl | null = null;
  private picture: UiPicture | null = null;
  private send: ((type: number, body: Uint8Array) => void) | null = null;
  private on = false;
  private viewSent = '';
  private drawDue = 0;
  /** DreamWeave: the browser took the WebGL context, so nothing is on the screen. */
  private lost = false;
  private lastPoint = '';
  private readonly takenButtons = new Set<number>();
  private readonly takenKeys = new Set<number>();
  /** DreamWeave: modifiers Rynth was told are down: it hears their release even if the page has the keys by then. */
  private readonly toldModifiers = new Set<number>();
  /** DreamWeave: the left button's press was on something drawn (`onPress`). */
  private pressDrawn = false;
  /** A press Rynth took is followed by the browser's own mouse and click events; those are swallowed too, per button. */
  private readonly swallowUntil = new Map<number, number>();
  /** After a press on the game, pictures Rynth drew before it heard of the press don't take the keyboard back. */
  private gameKeysUntil = 0;
  private readonly off: (() => void)[] = [];

  constructor(private readonly o: RynthPanelsOptions) {
    this.parent = o.parent;
    const canvas = this.canvas = document.createElement('canvas');
    // pointer-events none: the game keeps its cursor, hover and hit-testing. Input is taken on window instead.
    canvas.style.cssText = `position:absolute;left:0;top:0;width:100%;height:100%;pointer-events:none;display:none;z-index:${o.zIndex ?? 1000}`;
    this.parent.appendChild(canvas);
    canvas.addEventListener('webglcontextlost', (e) => { e.preventDefault(); this.g = null; this.lost = true; });
    canvas.addEventListener('webglcontextrestored', () => { this.lost = false; for (const t of this.textures.values()) t.gl = null; this.redraw(); });

    const resized = new ResizeObserver(() => this.updateView());
    resized.observe(this.parent);
    this.off.push(() => resized.disconnect());
    this.listen('resize', () => this.updateView());   // the display's scale can change without the element's size
    this.listen('pointermove', (e) => this.pointerMove(e as PointerEvent));
    this.listen('pointerdown', (e) => this.pointerDown(e as PointerEvent));
    this.listen('pointerup', (e) => this.pointerUp(e as PointerEvent));
    this.listen('pointercancel', () => this.focusLost());
    for (const kind of ['mousedown', 'mouseup', 'click', 'dblclick', 'auxclick', 'contextmenu']) this.listen(kind, (e) => this.mouseAfter(e as MouseEvent));
    this.listen('wheel', (e) => this.wheel(e as WheelEvent));
    this.listen('keydown', (e) => this.keyDown(e as KeyboardEvent));
    this.listen('keyup', (e) => this.keyUp(e as KeyboardEvent));
    this.listen('blur', (e) => { if (e.target === window) this.focusLost(); });
  }

  get shown(): boolean { return this.on; }
  /** DreamWeave: something of Rynth's is on the screen: windows that are on and can be drawn, and a picture that draws. */
  get drawing(): boolean {
    return this.on && !this.problem && !this.lost && !!this.picture?.lists.some((list) => list.commands.some((c) => c.count >= 3
      && c.clip[2] > Math.max(0, c.clip[0]) && c.clip[3] > Math.max(0, c.clip[1]) && this.textures.has(c.texture)));
  }
  /** DreamWeave: a button pressed on one of Rynth's windows is still down. */
  get holding(): boolean { return this.takenButtons.size > 0; }
  /** DreamWeave: the left button is still down from a press on something Rynth has drawn. */
  get holdingDrawn(): boolean { return this.takenButtons.has(0) && this.pressDrawn; }

  /** Turn the windows on or off. May be called before the link is up. While off, Rynth draws and sends nothing. */
  show(on: boolean): void {
    if (on === this.on) return;
    if (!on) { this.focusLost(); this.wipe(); }
    this.on = on;
    this.canvas.style.display = on ? 'block' : 'none';
    this.picture = null;   // Rynth sends a whole new one when the windows come back
    this.updateView();
    this.redraw();
  }

  // -- the link --

  /** Rynth has answered HELLO. `send` sends one RynthLink frame. */
  connected(send: (type: number, body: Uint8Array) => void): void {
    this.forget();
    this.send = send;
    this.updateView();
  }

  /** The link closed: nothing of Rynth's stays on the screen, and the game gets all input. */
  disconnected(): void {
    this.send = null;
    this.forget();
    this.redraw();
  }

  /** A UI_TEXTURE or UI_FRAME. Others are ignored. */
  receive(type: number, body: Uint8Array): void {
    if (type === UiFrameType.Texture) this.takeTexture(body);
    else if (type === UiFrameType.Frame) {
      const picture = this.on ? parseUiFrame(body) : null;
      if (!picture) return;
      this.frames++;
      this.picture = picture;   // only the newest is ever drawn
      this.redraw();
    }
  }

  /** Removes the canvas and every listener. */
  dispose(): void {
    this.show(false);
    this.disconnected();
    for (const f of this.off) f();
    this.off.length = 0;
    if (this.drawDue) cancelAnimationFrame(this.drawDue);
    this.g?.gl.getExtension('WEBGL_lose_context')?.loseContext();
    this.canvas.remove();
  }

  private forget(): void {
    for (const t of this.textures.values()) if (t.gl) this.g?.gl.deleteTexture(t.gl);
    this.textures.clear();
    this.textureBytes = 0;
    this.picture = null;
    this.viewSent = '';
    this.viewWidth = this.viewHeight = 0;
    this.lastPoint = '';
    this.takenButtons.clear();
    this.takenKeys.clear();
    this.toldModifiers.clear();
  }

  /** Tells Rynth the size of the area when it has changed, and fits the canvas to it. */
  private updateView(): void {
    const own = typeof this.o.scale === 'function' ? this.o.scale() : this.o.scale ?? 1;   // DreamWeave
    const area = this.o.area ?? this.parent;
    const uiScale = Math.min((window.devicePixelRatio || 1) * own, this.o.maxScale ?? 1.25);
    const width = Math.round(area.clientWidth * uiScale / own), height = Math.round(area.clientHeight * uiScale / own);
    const visible = this.on && width >= 64 && height >= 64;
    if (visible && (this.canvas.width !== width || this.canvas.height !== height)) {
      this.canvas.width = width;
      this.canvas.height = height;
      this.redraw();   // changing the size cleared it
    }
    if (!this.send || (!visible && !this.viewSent)) return;
    const view = `${width} ${height} ${uiScale} ${visible}`;
    if (view === this.viewSent) return;
    this.viewSent = view;
    this.viewWidth = visible ? width : 0;   // DreamWeave
    this.viewHeight = visible ? height : 0;
    this.send(UiFrameType.View, viewBody(width, height, uiScale, visible));
  }

  // -- drawing --

  private takeTexture(body: Uint8Array): void {
    if (body.length < 9) return;
    const v = new DataView(body.buffer, body.byteOffset, body.byteLength);
    const id = v.getBigUint64(0, true);
    const old = this.textures.get(id);
    if (body[8] === 1) {
      if (body.length < 13) return;
      const width = v.getUint16(9, true), height = v.getUint16(11, true), bytes = width * height * 4;
      if (bytes === 0 || body.length < 13 + bytes) return;
      if (this.textureBytes - (old?.pixels.length ?? 0) + bytes > MAX_TEXTURE_BYTES || (!old && this.textures.size >= MAX_TEXTURES)) return;
      this.drop(id, old);
      // The pixels are kept: a lost WebGL context has to be filled again, and Rynth sends each texture once.
      this.textures.set(id, { width, height, pixels: body.slice(13, 13 + bytes), gl: null });
      this.textureBytes += bytes;
    } else if (body[8] === 0) this.drop(id, old);
  }

  private drop(id: bigint, t: Texture | undefined): void {
    if (!t) return;
    if (t.gl) this.g?.gl.deleteTexture(t.gl);
    this.textureBytes -= t.pixels.length;
    this.textures.delete(id);
  }

  /** DreamWeave: an empty canvas, or the next show would begin with the picture this one ended with. */
  private wipe(): void {
    const gl = this.g?.gl;
    if (!gl || gl.isContextLost()) return;
    gl.disable(gl.SCISSOR_TEST);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
  }

  private redraw(): void {
    if (this.drawDue || !this.on) return;
    this.drawDue = requestAnimationFrame(() => { this.drawDue = 0; this.draw(); });
  }

  private draw(): void {
    if (!this.on) return;
    const g = this.g ??= this.start();
    if (!g || g.gl.isContextLost()) return;
    const { gl } = g;
    const width = this.canvas.width, height = this.canvas.height;
    gl.viewport(0, 0, width, height);
    gl.disable(gl.SCISSOR_TEST);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    if (!this.picture) return;

    gl.useProgram(g.program);
    gl.uniform2f(g.size, width, height);
    gl.enable(gl.BLEND);
    // Straight alpha in, premultiplied out: that is what the browser expects of a see-through canvas.
    gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.enable(gl.SCISSOR_TEST);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindBuffer(gl.ARRAY_BUFFER, g.vertices);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, g.indices);
    for (const a of [g.position, g.uv, g.color]) gl.enableVertexAttribArray(a);
    for (const list of this.picture.lists) {
      gl.bufferData(gl.ARRAY_BUFFER, list.vertices, gl.STREAM_DRAW);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, list.indices, gl.STREAM_DRAW);
      for (const c of list.commands) {
        const left = Math.max(0, Math.floor(c.clip[0])), top = Math.max(0, Math.floor(c.clip[1]));
        const right = Math.min(width, Math.ceil(c.clip[2])), bottom = Math.min(height, Math.ceil(c.clip[3]));
        const texture = this.textures.get(c.texture);
        if (!(right > left && bottom > top) || !texture) continue;
        gl.scissor(left, height - bottom, right - left, bottom - top);
        gl.bindTexture(gl.TEXTURE_2D, this.upload(gl, texture));
        // WebGL has no base vertex: the attributes start at the command's first vertex instead.
        const at = c.vertexOffset * VERTEX_BYTES;
        gl.vertexAttribPointer(g.position, 2, gl.FLOAT, false, VERTEX_BYTES, at);
        gl.vertexAttribPointer(g.uv, 2, gl.FLOAT, false, VERTEX_BYTES, at + 8);
        gl.vertexAttribPointer(g.color, 4, gl.UNSIGNED_BYTE, true, VERTEX_BYTES, at + 16);
        gl.drawElements(gl.TRIANGLES, c.count, gl.UNSIGNED_SHORT, c.indexOffset * 2);
      }
    }
  }

  private upload(gl: WebGLRenderingContext, t: Texture): WebGLTexture | null {
    if (t.gl) return t.gl;
    t.gl = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t.gl);
    for (const [k, value] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]] as const) {
      gl.texParameteri(gl.TEXTURE_2D, k, value);
    }
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, t.width, t.height, 0, gl.RGBA, gl.UNSIGNED_BYTE, t.pixels);
    return t.gl;
  }

  private start(): Gl | null {
    const gl = this.canvas.getContext('webgl', { alpha: true, premultipliedAlpha: true, antialias: false, depth: false, stencil: false });
    if (!gl) { this.problem = 'This browser gave no WebGL context for Rynth\'s windows.'; return null; }
    if (gl.isContextLost()) return null;   // drawn again when the browser gives it back
    const shader = (kind: number, source: string): WebGLShader => {
      const s = gl.createShader(kind)!;
      gl.shaderSource(s, source);
      gl.compileShader(s);
      return s;
    };
    const program = gl.createProgram()!;
    gl.attachShader(program, shader(gl.VERTEX_SHADER, `
      attribute vec2 position; attribute vec2 uv; attribute vec4 color;
      uniform vec2 size; varying vec2 vUv; varying vec4 vColor;
      void main() {
        vUv = uv; vColor = color;
        gl_Position = vec4(position.x / size.x * 2.0 - 1.0, 1.0 - position.y / size.y * 2.0, 0.0, 1.0);
      }`));
    gl.attachShader(program, shader(gl.FRAGMENT_SHADER, `
      precision mediump float;
      uniform sampler2D image; varying highp vec2 vUv; varying vec4 vColor;
      void main() { gl_FragColor = vColor * texture2D(image, vUv); }`));
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      if (!gl.isContextLost()) this.problem = `Rynth's windows can't be drawn: ${gl.getProgramInfoLog(program) ?? 'the shader did not link'}`;
      return null;
    }
    this.problem = '';
    return {
      gl, program, vertices: gl.createBuffer()!, indices: gl.createBuffer()!, size: gl.getUniformLocation(program, 'size'),
      position: gl.getAttribLocation(program, 'position'), uv: gl.getAttribLocation(program, 'uv'), color: gl.getAttribLocation(program, 'color'),
    };
  }

  // -- input --

  private listen(kind: string, handler: (e: Event) => void): void {
    const options = { capture: true, passive: false };
    window.addEventListener(kind, handler, options);
    this.off.push(() => window.removeEventListener(kind, handler, options));
  }

  private live(e: Event): boolean {
    return this.usable && (this.o.accepts?.(e) ?? true);
  }

  /** DreamWeave: windows that cannot be drawn take nothing. */
  private get usable(): boolean {
    return this.on && this.send !== null && this.picture !== null && !this.problem && !this.lost && !document.pointerLockElement;
  }

  /** DreamWeave: whether something of Rynth's that can take input is drawn at this place of the page. */
  drawnAt(at: { clientX: number; clientY: number }): boolean {
    return this.usable && this.covers(this.point(at));
  }

  private input(...events: number[][]): void {
    this.send?.(UiFrameType.Input, Uint8Array.from(events.flat()));
  }

  private point(e: { clientX: number; clientY: number }): Point {
    const r = this.canvas.getBoundingClientRect();
    return { x: (e.clientX - r.left) * this.canvas.width / (r.width || 1), y: (e.clientY - r.top) * this.canvas.height / (r.height || 1) };
  }

  /**
   * DreamWeave: whether a press here is Rynth's: where the player sees something of it, never by its wantMouse. A window
   * of Rynth's with no background and nothing in it yet claims its whole area, and the world there would seem dead.
   */
  private covers(p: Point): boolean {
    return !!this.picture && pictureCovers(this.picture, p.x, p.y, (id) => this.textures.has(id));
  }

  /** DreamWeave: a button that is not in `held` (the bits of `buttons`) is up, though the browser never told its release. */
  private releaseLost(held: number, e: PointerEvent): void {
    for (const button of [...this.takenButtons]) if ((held & (1 << button)) === 0) this.letGo(button, this.point(e), false);
  }

  /** `told`: by the browser, now. A release only noticed later is no act of the player's at this moment. */
  private letGo(button: number, p: Point, told: boolean): void {
    this.takenButtons.delete(button);
    this.input(uiEvent.mouse(p.x, p.y), uiEvent.button(button, false));
    this.o.onPress?.(false, told && button === 0 && this.pressDrawn);
  }

  private pointerMove(e: PointerEvent): void {
    if (e.button < 0) this.releaseLost(e.buttons, e);
    if (!this.live(e)) { this.pointerAway(); return; }
    const p = this.point(e), key = `${p.x} ${p.y}`;
    // Pressing a second button while one is held arrives as a pointermove with a button.
    if (e.button >= 0) { if ((e.buttons & BUTTON_BIT[e.button]!) !== 0) this.pointerDown(e); else this.pointerUp(e); return; }
    if (key !== this.lastPoint) {
      this.lastPoint = key;
      this.input(uiEvent.mouse(p.x, p.y));
    }
    if (this.takenButtons.size) stop(e);   // dragging a Rynth window doesn't turn the camera
  }

  private pointerDown(e: PointerEvent): void {
    const button = IMGUI_BUTTON[e.button];
    if (button === undefined) return;
    // A pointerdown is the first button of its pointer: one more while it is held comes as a pointermove.
    if (e.type === 'pointerdown' && e.isPrimary !== false) this.releaseLost(0, e);
    if (!this.live(e)) {
      // DreamWeave: a press on one of the page's own windows is one beside Rynth's too.
      if (this.picture && !document.pointerLockElement) this.clickAway();
      return;
    }
    const p = this.point(e);
    if (this.covers(p) || this.takenButtons.size) {
      this.takenButtons.add(button);
      this.gameKeysUntil = 0;
      this.input(uiEvent.mouse(p.x, p.y), uiEvent.button(button, true));
      stop(e);
      if (button === 0) this.pressDrawn = this.covers(p);
      this.o.onPress?.(true, button === 0 && this.pressDrawn);
    } else this.clickAway();
  }

  /**
   * A press that is not Rynth's while a Rynth text box has the keyboard. ImGui lets go of it only when it sees a
   * click on nothing, so it gets that click too; the game has the press and, from now on, the keys. DreamWeave: so does
   * an open menu close. Rynth hears the click outside its area: at its own place it could press a window of Rynth's
   * that lies under one of the page's.
   */
  private clickAway(): void {
    const { wantMouse, wantKeyboard, wantText } = this.picture!;
    if (!this.on || !this.send || !(wantMouse || wantKeyboard || wantText)) return;
    this.lastPoint = AWAY;
    this.input(uiEvent.mouse(FAR, FAR), uiEvent.button(0, true), uiEvent.button(0, false));
    this.picture!.wantMouse = this.picture!.wantKeyboard = this.picture!.wantText = false;
    this.gameKeysUntil = performance.now() + ANSWER_MS;
  }

  /** DreamWeave: the pointer is over the page's own windows: nothing of Rynth's stays lit under it. */
  private pointerAway(): void {
    if (!this.on || !this.send || this.takenButtons.size || !this.lastPoint || this.lastPoint === AWAY) return;
    this.lastPoint = AWAY;
    this.input(uiEvent.mouse(FAR, FAR));
  }

  private pointerUp(e: PointerEvent): void {
    const button = IMGUI_BUTTON[e.button];
    if (button === undefined || !this.takenButtons.has(button)) return;
    this.swallowUntil.set(e.button, performance.now() + 50);
    stop(e);
    this.letGo(button, this.point(e), true);
  }

  private mouseAfter(e: MouseEvent): void {
    // isTrusted: a click made by the page's own code is not the end of the player's press.
    if (!e.isTrusted) return;
    // By the event's own button: one the game holds must be released to the game. A menu releases nothing, and
    // doesn't open while Rynth has any button.
    const button = IMGUI_BUTTON[e.button];
    const taken = e.type === 'contextmenu' ? this.takenButtons.size > 0 : button !== undefined && this.takenButtons.has(button);
    if (taken || performance.now() < (this.swallowUntil.get(e.button) ?? 0)) stop(e);
  }

  private wheel(e: WheelEvent): void {
    if (!this.live(e) || !this.covers(this.point(e))) return;
    const unit = e.deltaMode === 1 ? 3 : e.deltaMode === 2 ? 1 : 100;   // lines, pages or pixels, to notches
    this.input(uiEvent.wheel(-e.deltaX / unit, -e.deltaY / unit));
    stop(e);
  }

  private keyDown(e: KeyboardEvent): void {
    const vk = virtualKey(e);
    const live = this.live(e);
    const wants = live && (this.picture!.wantKeyboard || this.picture!.wantText) && performance.now() >= this.gameKeysUntil;
    // DreamWeave: text an input method composes is not Rynth's, but typed at its text box it is not the game's either.
    if (!vk) { if (wants) stop(e); return; }
    if (isModifier(vk)) { if (live && !e.repeat) { this.toldModifiers.add(vk); this.input(uiEvent.key(vk, true)); } return; }
    // DreamWeave: a held key stays with the side that had its press, which must hear the release: a character would run on.
    if (e.repeat && !this.takenKeys.has(vk)) return;
    if (!wants) { if (e.repeat) stop(e); else this.takenKeys.delete(vk); return; }
    this.takenKeys.add(vk);
    const typed = this.picture!.wantText ? typedCharacter(e) : 0;
    this.input(uiEvent.key(vk, true), typed ? uiEvent.char(typed) : []);
    stop(e);
  }

  private keyUp(e: KeyboardEvent): void {
    const vk = virtualKey(e);
    if (!vk) return;
    if (isModifier(vk)) { if (this.toldModifiers.delete(vk)) this.input(uiEvent.key(vk, false)); return; }
    if (!this.takenKeys.delete(vk)) return;
    this.input(uiEvent.key(vk, false));
    stop(e);
  }

  private focusLost(): void {
    this.takenButtons.clear();
    this.takenKeys.clear();
    this.toldModifiers.clear();
    if (this.on && this.send && this.viewSent) this.input(uiEvent.focusLost());
  }
}

/** PointerEvent.button (left, middle, right) to ImGui's (left, right, middle), and to its bit in `buttons`. */
const IMGUI_BUTTON: Record<number, number | undefined> = { 0: 0, 1: 2, 2: 1 };
const BUTTON_BIT: Record<number, number> = { 0: 1, 1: 4, 2: 2, 3: 8, 4: 16 };

function stop(e: Event): void {
  e.preventDefault();
  e.stopImmediatePropagation();
}

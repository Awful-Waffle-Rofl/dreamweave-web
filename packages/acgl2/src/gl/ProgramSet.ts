/**
 * Compiles and links the program family once, at init.
 *
 * Every shader is compiled and every program linked BEFORE any status is queried, so a driver with KHR_parallel_shader_compile
 * works on all of them at once; `ready()` polls COMPLETION_STATUS_KHR (true at once when the extension is absent: the first
 * status query then blocks, which is the unavoidable synchronous path). Programs are never relinked: uniform locations and
 * block bindings are resolved once after the link succeeds (uniformBlockBinding is program state, not link state).
 *
 * With `links` (a context without the extension, gl/LinkQueue.ts) the set hands each link to the context's queue instead: the queue issues it when its turn comes and the
 * set reads the status, the log, the block indices and the locations right then, with nothing else in flight. Nothing the set does later asks GL about a link, `ready()`
 * is true once every link waited for has been read, and no call of the set ever blocks.
 */
import { markReady } from './ReadyMarks.js';
import type { Capabilities } from './Capabilities.js';
import { COMPLETION_STATUS_KHR } from './Capabilities.js';
import type { LinkJob, LinkQueue } from './LinkQueue.js';
import { readLocationsAhead, uniformOf } from './Locations.js';
import type { ProgramSource } from '../shaders/index.js';
import { gradeTwinFragment, gradeTwinVivid, hasGradeTwin } from '../shaders/gradeInline.js';
import { PARTICLE_HEAD_UNIT, PARTICLE_REC_UNIT, UBO_BINDING_FRAME, UBO_BINDING_LIGHTS, UBO_BINDING_WATER, UBO_BINDING_GRASS, UBO_BINDING_HIGHLIGHT, TEX_UNIT_WATER, WATER_SKY_CUBE_UNIT } from './Units.js';
import { TEX_UNIT_MARKER, TEX_UNIT_PART_UV, TEX_UNIT_SKY_VEIL, TEX_UNIT_SKY_NOISE, SOFT_DEPTH_UNIT, TEX_UNIT_HAZE, TEX_UNIT_SHADOW, TEX_UNIT_DETAIL_BUILDING, TEX_UNIT_DETAIL_ENV, TEX_UNIT_ALPHA, TEX_UNIT_ARRAY, TEX_UNIT_BLOCKS, TEX_UNIT_CELLS, TEX_UNIT_PARTS, TEX_UNIT_SURFACES, TEX_UNIT_TERRAIN } from './Units.js';

export interface LinkedProgram {
  name: string;
  handle: WebGLProgram;
  uDraw: WebGLUniformLocation | null;
  uMultiPart: WebGLUniformLocation | null;
  uPass: WebGLUniformLocation | null;
  /** `u_softMode` (soft glow edges, shaders/softDepth.ts): the per-pipeline fade mode of the mesh, cell and particle programs; null on a program without the fade. Optional so a hand-made program record needs none. */
  uSoft?: WebGLUniformLocation | null;
  /** `u_softP` (the frame's fade vector, draw/SoftDepth.ts armProgram), looked up once at link time so the per-frame arm never calls getUniformLocation; null on a program without the fade. */
  uSoftP?: WebGLUniformLocation | null;
  /** The SoftDepth state epoch this program was last armed in (written by SoftDepth.armProgram). */
  softEpoch?: number;
}

/**
 * The colour looks a scene program can be built for, ordered: a copy draws its own look and every lower one, chosen per frame by uniforms (Frame.detail.z below 1 skips the grade, gradeInline.ts;
 * Frame.gradeA.w at or below 0.5 picks the plain grade, gradeMath.ts `acGradeSelect`). PLAIN is the program as written, GRADE its grade twin, VIVID its vivid twin.
 */
export type Look = 0 | 1 | 2;
export const LOOK_PLAIN = 0, LOOK_GRADE = 1, LOOK_VIVID = 2;

export interface ProgramSetOptions {
  /** The look the graded programs are built for (default PLAIN). */
  look?: Look;
  /** The look every program of the owner's sets already holds (default: `look`); only `keepCopies` reads it. */
  floor?: Look;
  /** `?onecopy=0`: build every look up to the one asked, keep the lower copies through a raise and draw each look with its own copy. Off (default): ONE copy of each program. */
  keepCopies?: boolean;
  /**
   * A copy of look 1 or 2 failed to compile, wrap or link while the same program works at a lower look (so the look is at fault, not the program). The set is already on its way to the lower copies.
   */
  onLookFail?: (look: Look, why: string) => void;
  /** Link through the context's queue (`deferredLinks`); null or absent: link at once. */
  links?: LinkQueue | null;
  /** Queue mode: one link has been read (`why`: null when it linked). Called before the set acts on it. */
  onLinked?: (name: ProgramSource['name'], why: string | null, look: Look) => void;
}

interface Pending {
  src: ProgramSource;
  look: Look;
  vs: WebGLShader;
  fs: WebGLShader;
  program: WebGLProgram;
  /** Queue mode: the job, and once `read` the link's answer. */
  job?: LinkJob;
  read?: boolean;
  why?: string | null;
  record?: LinkedProgram;
}

interface LookFailure { look: Look; why: string }

/**
 * A set of programs, one bound copy per name (`programs`). A program with no grade twin (`hasGradeTwin` false) is compiled once and never touched again. A graded one is built for the set's look;
 * `raiseTo` builds higher copies BESIDE it (they replace nothing until `promote`), and a copy that fails to link is rebuilt one look lower. Only a failed PLAIN copy is a failure of the set.
 */
export class ProgramSet {
  /** What draws: one linked program per name. */
  readonly programs = new Map<string, LinkedProgram>();
  /** The linked copies of each graded program, indexed by look. */
  private readonly copies = new Map<string, Array<LinkedProgram | undefined>>();
  /** The plain source of each graded program. */
  private readonly graded = new Map<string, ProgramSource>();
  /** The copies the set's feature waits for. */
  private pending: Pending[] = [];
  /** Higher copies of programs that already have one linked or on the way: the grade waits for them, the feature does not. */
  private raising: Pending[] = [];
  private target: Look;
  private floor: Look;
  private bound: Look;
  private readonly keep: boolean;
  private readonly onLookFail: ((look: Look, why: string) => void) | null;
  /** Failures not yet blamed on their look: no lower copy of the program has linked, so it may be the program itself. */
  private suspects: LookFailure[] = [];
  private reports: LookFailure[] = [];
  private heldLook: Look = LOOK_VIVID;
  private vividStart = 0;
  /** Milliseconds from starting the vivid copies to their links resolving (0 until they have); the gallery tool reports it. */
  vividLinkMs = 0;
  private failureMessage: string | null = null;
  private readonly links: LinkQueue | null;
  private readonly onLinked: ProgramSetOptions['onLinked'];

  constructor(private readonly gl: WebGL2RenderingContext, private readonly caps: Capabilities, sources: ProgramSource[], options: ProgramSetOptions = {}) {
    this.target = options.look ?? LOOK_PLAIN;
    this.floor = options.floor ?? this.target;
    this.bound = this.floor;
    this.keep = options.keepCopies === true;
    this.onLookFail = options.onLookFail ?? null;
    this.links = options.links ?? null;
    this.onLinked = options.onLinked;
    this.compile(sources);
  }

  /** Compile and link more programs (all started before any status is read); resolve them with `finish()`. */
  compile(sources: ProgramSource[]): void {
    for (const src of sources) {
      if (!hasGradeTwin(src.name)) { this.start(src, LOOK_PLAIN, this.pending); continue; }
      this.graded.set(src.name, src);
      if (!this.keep) { this.startLook(src, this.target, this.pending); continue; }
      for (let l = 0; l <= this.target; l++) this.startLook(src, l as Look, l <= this.floor ? this.pending : this.raising);
    }
    this.changed();
  }

  /** Build the copies of `look` beside what the set holds (all started before any status is read). Nothing bound changes until `promote`. A look at or below the set's own builds nothing. */
  raiseTo(look: Look): void {
    if (look <= this.target) return;
    this.target = look;
    for (const [name, src] of this.graded) {
      const has = this.highest(name);
      if (has >= look) continue;
      if (!this.keep) { this.startLook(src, look, this.raising); continue; }
      for (let l = has + 1; l <= look; l++) this.startLook(src, l as Look, l <= this.floor ? this.pending : this.raising);
    }
    this.changed();
  }

  /** Every owner's set holds `look` now: draw it, and (unless `keepCopies`) free the copies below it. */
  promote(look: Look): void {
    this.floor = look;
    if (!this.keep) {
      for (const c of this.copies.values()) {
        if (!c.some((p, l) => p !== undefined && l >= look)) continue;
        for (let l = 0; l < look; l++) { const p = c[l]; if (p !== undefined) { this.drop(p.handle); c[l] = undefined; } }
      }
    }
    this.bound = look;
    this.rebind();
  }

  /** Draw `look` (the nearest copy at or above it, else the nearest below). Returns whether that changed what `programs.get` hands out. */
  show(look: Look): boolean {
    if (look === this.bound) return false;
    this.bound = look;
    return this.rebind();
  }

  /** The look every graded program of the set has linked (for one still on its first copy, the look that is on its way). A set with no graded program holds everything. */
  get holds(): Look { return this.heldLook; }

  /** Copies the feature waits for are still linking. */
  get compiling(): boolean { return this.pending.length > 0; }

  /** A plain copy failed to link (null otherwise). */
  get failure(): string | null { return this.failureMessage; }

  /** Free every copy and every link in flight at `look` and above (the grade, or the vivid grade, is off): `keepCopies` only, whose lower copies exist. */
  dropFrom(look: Look): void {
    this.cancel(this.pending, (p) => p.look >= look);
    this.cancel(this.raising, (p) => p.look >= look);
    for (const c of this.copies.values()) for (let l = look; l <= LOOK_VIVID; l++) { const p = c[l]; if (p !== undefined) { this.drop(p.handle); c[l] = undefined; } }
    const top = Math.max(LOOK_PLAIN, look - 1) as Look;
    this.target = Math.min(this.target, top) as Look;
    this.floor = Math.min(this.floor, top) as Look;
    this.bound = Math.min(this.bound, top) as Look;
    this.rebind();
    this.changed();
  }

  /** Build nothing above `top` from now on (a look failed somewhere). Copies linked or on the way stay. */
  limit(top: Look): void { this.target = Math.min(this.target, top) as Look; }

  /**
   * A look above `top` failed somewhere: give up the higher copies of every program that has a `top` copy linked or on the way, which draws all that is still asked. A program with no `top` copy
   * keeps its higher one (it draws `top` too), and a linked copy is freed only once the `top` copy has linked.
   */
  trim(top: Look): void {
    for (const name of this.graded.keys()) {
      if (!this.has(name, top)) continue;
      const above = (p: Pending): boolean => p.src.name === name && p.look > top;
      const waited = this.copies.get(name)?.[top] !== undefined || this.pending.some((p) => p.src.name === name && p.look === top);
      if (waited) this.cancel(this.pending, above); // else the feature would stop waiting for this program
      this.cancel(this.raising, above);
      const c = this.copies.get(name);
      if (c?.[top] === undefined) continue;
      for (let l = top + 1; l <= LOOK_VIVID; l++) { const p = c[l]; if (p !== undefined) { this.drop(p.handle); c[l] = undefined; } }
    }
    this.rebind();
    this.changed();
  }

  /** Free the raises in flight (nothing will wait for them: the inline grade is off). Linked copies stay: they draw every lower look. */
  dropRaises(): void {
    this.cancel(this.raising, () => true);
    this.floor = LOOK_PLAIN;
    this.changed();
  }

  /** True once every link the feature waits for has finished (always true without KHR_parallel_shader_compile). */
  ready(): boolean { return this.complete(this.pending); }

  /** Read the finished links the feature waits for (a failed look starts the next one down, so `compiling` may still be true after). */
  settle(): void {
    if (this.pending.length > 0 && this.complete(this.pending)) this.resolve(this.pending);
  }

  /** The grade's poll of a raise: read what has finished, never waiting on a driver that can report completion. */
  pollRaise(): void {
    if (this.raising.length === 0) return;
    this.settle();
    // The lowest look first, each as soon as its own links finish (`keepCopies` raises the grade and vivid copies together: the grade must not wait for the vivid ones).
    for (let l = LOOK_GRADE; l <= LOOK_VIVID && this.pending.length === 0 && this.raising.length > 0; l++) {
      const batch = this.raising.filter((p) => p.look === l);
      if (batch.length === 0) continue;
      if (!this.complete(batch)) return;
      this.resolve(this.raising, batch);
    }
  }

  /**
   * Query the link results the feature waits for (blocking if a link is still running), resolve locations, free the shader objects.
   * Returns null on success, else the first failed plain copy's log.
   */
  finish(): string | null {
    while (this.pending.length > 0 && (this.links === null || this.complete(this.pending))) this.resolve(this.pending); // queue mode never blocks: a link not read yet stays pending
    return this.failureMessage;
  }

  /** A program that has linked, drawn by name or not yet resolved: queue mode's way to draw with one program while the rest of the set is still linking. */
  peek(name: ProgramSource['name']): LinkedProgram | null {
    return this.programs.get(name) ?? this.pending.find((p) => p.src.name === name && p.record !== undefined)?.record ?? null;
  }

  /** One program's link answer ahead of `finish` (it waits for that program alone): null = the program links, else why not. A graded copy that fails is checked against the plain program. */
  linkFailure(name: ProgramSource['name']): string | null {
    const gl = this.gl, p = this.pending.find((q) => q.src.name === name);
    if (!p || gl.getProgramParameter(p.program, gl.LINK_STATUS)) return null;
    const why = `program ${name} failed to link: ${(gl.getShaderInfoLog(p.vs) ?? '').trim()} ${(gl.getProgramInfoLog(p.program) ?? '').trim()}`.trim();
    const plain = this.graded.get(name);
    if (p.look === LOOK_PLAIN || plain === undefined) return why;
    const probe: Pending[] = [];
    this.start(plain, LOOK_PLAIN, probe);
    const linked = !!gl.getProgramParameter(probe[0].program, gl.LINK_STATUS);
    this.cancel(probe, () => true);
    return linked ? null : why;
  }

  /** The highest look `name` has linked or on the way, -1 for none. */
  private highest(name: string): number {
    for (let l = LOOK_VIVID; l >= 0; l--) if (this.has(name, l as Look)) return l;
    return -1;
  }

  private has(name: string, look: Look): boolean {
    const is = (p: Pending): boolean => p.look === look && p.src.name === name;
    return this.copies.get(name)?.[look] !== undefined || this.pending.some(is) || this.raising.some(is);
  }

  /** Start the copy of `src` for `look`; a source that cannot be wrapped is a failure of that look, so the next one down is started instead (unless the set holds one). */
  private startLook(src: ProgramSource, look: Look, into: Pending[]): void {
    for (let l = look; ; l = (l - 1) as Look) {
      let copy: ProgramSource = src;
      try {
        if (l === LOOK_GRADE) copy = { ...src, fragment: gradeTwinFragment(src.fragment) };
        else if (l === LOOK_VIVID) copy = { ...src, ...gradeTwinVivid(src) };
      } catch (e) {
        const failed = { look: l, why: `program ${src.name}: ${e instanceof Error ? e.message : String(e)}` };
        const below = this.highest(src.name);
        (below >= 0 && below < l ? this.reports : this.suspects).push(failed);
        if (below >= l - 1) return;
        continue;
      }
      if (l === LOOK_VIVID && this.vividStart === 0) this.vividStart = typeof performance !== 'undefined' ? performance.now() : 0;
      this.start(copy, l, into);
      return;
    }
  }

  private start(src: ProgramSource, look: Look, into: Pending[]): void {
    const links = this.links;
    if (links !== null) {
      const p: Pending = { src, look, vs: null!, fs: null!, program: null! };
      p.job = links.submit({ name: src.name, issue: () => { this.issue(p); }, linked: () => { this.readLink(p); }, failed: (why) => { this.failLink(p, why); }, abandon: () => { this.abandon(p); } });
      into.push(p);
      return;
    }
    const p: Pending = { src, look, vs: null!, fs: null!, program: null! };
    this.issue(p);
    into.push(p);
  }

  private issue(p: Pending): void {
    const gl = this.gl, src = p.src;
    const vs = gl.createShader(gl.VERTEX_SHADER)!;
    gl.shaderSource(vs, src.vertex); gl.compileShader(vs);
    const fs = gl.createShader(gl.FRAGMENT_SHADER)!;
    gl.shaderSource(fs, src.fragment); gl.compileShader(fs);
    const program = gl.createProgram()!;
    gl.attachShader(program, vs); gl.attachShader(program, fs);
    gl.linkProgram(program);
    p.vs = vs; p.fs = fs; p.program = program;
  }

  /** Queue mode: the link has finished and nothing is in flight. Everything that asks GL about this program is asked here. */
  private readLink(p: Pending): void {
    const gl = this.gl;
    const ok = !!gl.getProgramParameter(p.program, gl.LINK_STATUS);
    if (ok) { p.record = this.register(p); p.why = null; } else p.why = this.failureOf(p);
    p.read = true;
    this.onLinked?.(p.src.name, p.why, p.look);
  }

  /** Queue mode: the job threw. A failed link with that reason (what it made is deleted when the set resolves it). */
  private failLink(p: Pending, why: string): void {
    p.why = `program ${p.src.name} failed to link: ${why}`;
    p.read = true;
    this.onLinked?.(p.src.name, p.why, p.look);
  }

  private abandon(p: Pending): void {
    this.gl.deleteShader(p.vs); this.gl.deleteShader(p.fs); this.gl.deleteProgram(p.program); // never current: nothing has been read from it
  }

  private complete(list: Pending[]): boolean {
    if (this.links !== null) { for (let i = 0; i < list.length; i++) if (list[i]!.read !== true) return false; return true; } // indexed: asked every frame
    if (list.length === 0 || !this.caps.parallelShaderCompile) return true;
    return list.every((p) => this.gl.getProgramParameter(p.program, COMPLETION_STATUS_KHR) === true);
  }

  private failureOf(p: Pending): string {
    const gl = this.gl;
    const vlog = gl.getShaderParameter(p.vs, gl.COMPILE_STATUS) ? '' : `vertex: ${(gl.getShaderInfoLog(p.vs) ?? '').trim()} `;
    const flog = gl.getShaderParameter(p.fs, gl.COMPILE_STATUS) ? '' : `fragment: ${(gl.getShaderInfoLog(p.fs) ?? '').trim()} `;
    return `program ${p.src.name} failed to link: ${vlog}${flog}${(gl.getProgramInfoLog(p.program) ?? '').trim()}`;
  }

  /** Read the links of `batch` (a part of `list`, all of them before any is registered) and take them off the list: a failed plain copy fails the set, a failed graded copy starts the look below. */
  private resolve(list: Pending[], batch: readonly Pending[] = list.slice()): void {
    const gl = this.gl;
    let lower: Pending | null = null;
    for (const p of batch) {
      if (p.job !== undefined ? p.why === null : gl.getProgramParameter(p.program, gl.LINK_STATUS)) continue;
      if (p.look !== LOOK_PLAIN) { lower ??= p; continue; }
      this.failureMessage ??= p.why ?? this.failureOf(p);
      this.cancel(list, (q) => batch.includes(q));
      this.suspects = []; // the program is broken whatever the look
      this.changed();
      return;
    }
    if (lower !== null) { this.stepDown(lower.look, lower.why ?? this.failureOf(lower)); return; }
    let vivid = false;
    for (const p of batch) {
      const rec = p.record ?? this.register(p);
      gl.deleteShader(p.vs); gl.deleteShader(p.fs);
      if (!this.graded.has(p.src.name)) { this.programs.set(p.src.name, rec); continue; }
      let c = this.copies.get(p.src.name);
      if (c === undefined) this.copies.set(p.src.name, c = [undefined, undefined, undefined]);
      c[p.look] = rec;
      if (p.look === LOOK_VIVID) vivid = true;
    }
    let n = 0;
    for (const p of list) if (!batch.includes(p)) list[n++] = p;
    list.length = n;
    if (vivid && this.vividStart > 0 && typeof performance !== 'undefined') this.vividLinkMs = performance.now() - this.vividStart;
    this.reports.push(...this.suspects); this.suspects = []; // a lower copy linked: those looks were at fault
    this.rebind();
    this.changed();
  }

  /** A copy of `look` failed: cancel every link of that look and start the look below for each program that has none there. */
  private stepDown(look: Look, why: string): void {
    const gone = [...this.pending, ...this.raising].filter((p) => p.look === look);
    this.cancel(this.pending, (p) => p.look === look);
    this.cancel(this.raising, (p) => p.look === look);
    const below = (look - 1) as Look;
    let proven = false;
    for (const g of gone) {
      const name = g.src.name, src = this.graded.get(name)!;
      const c = this.copies.get(name);
      if (c !== undefined && c.some((p, l) => p !== undefined && l < look)) proven = true;
      if (this.has(name, below)) continue;
      const drawsAlready = this.highest(name) >= 0;
      this.startLook(src, below, drawsAlready && below > this.floor ? this.raising : this.pending);
    }
    (proven ? this.reports : this.suspects).push({ look, why });
    this.changed();
  }

  /** Recount `holds`, then hand the owner the failures that are now blamed on a look (last: the owner may call back into this set). */
  private changed(): void {
    let held: number = LOOK_VIVID;
    for (const name of this.graded.keys()) {
      const c = this.copies.get(name);
      let look = c === undefined ? -1 : c[2] !== undefined ? 2 : c[1] !== undefined ? 1 : c[0] !== undefined ? 0 : -1;
      if (look < 0) for (const p of this.pending) if (p.src.name === name && (look < 0 || p.look < look)) look = p.look;
      if (look >= 0 && look < held) held = look;
    }
    this.heldLook = held as Look;
    while (this.reports.length > 0) { const f = this.reports.shift()!; this.onLookFail?.(f.look, f.why); }
  }

  private rebind(): boolean {
    let changed = false;
    for (const [name, c] of this.copies) {
      let pick: LinkedProgram | undefined;
      for (let l: number = this.bound; l <= LOOK_VIVID && pick === undefined; l++) pick = c[l];
      for (let l = this.bound - 1; l >= 0 && pick === undefined; l--) pick = c[l];
      if (this.programs.get(name) === pick) continue;
      if (pick === undefined) this.programs.delete(name); else this.programs.set(name, pick);
      changed = true;
    }
    return changed;
  }

  /** Delete a program; never one that is current. A deleted program that stays the context's CURRENT_PROGRAM makes WebGL refuse `useProgram` of it with INVALID_OPERATION at the next save/restore of the current program on this context (another Acgl2's self-check or `finish`, or a host's). */
  private drop(handle: WebGLProgram): void {
    if (this.gl.getParameter(this.gl.CURRENT_PROGRAM) === handle) this.gl.useProgram(null);
    this.gl.deleteProgram(handle);
  }

  private cancel(list: Pending[], which: (p: Pending) => boolean): void {
    let n = 0;
    for (const p of list) {
      if (!which(p)) { list[n++] = p; continue; }
      if (p.job !== undefined && p.read !== true) { this.links!.cancel(p.job); continue; } // waiting: nothing was made; in flight: `abandon` deletes it
      this.gl.deleteShader(p.vs); this.gl.deleteShader(p.fs); this.drop(p.program);
    }
    list.length = n;
  }

  private register(p: Pending): LinkedProgram {
    markReady(this.gl, p.src.name);
    const gl = this.gl;
    const h = p.program;
    if (this.links !== null) readLocationsAhead(gl, h, p.src.vertex, p.src.fragment); // no pass may ask for one later, when a link may be in flight
    const bind = (name: string, binding: number): void => {
      const i = gl.getUniformBlockIndex(h, name);
      if (i !== gl.INVALID_INDEX) gl.uniformBlockBinding(h, i, binding);
    };
    bind('Frame', UBO_BINDING_FRAME);
    bind('Lights', UBO_BINDING_LIGHTS);
    bind('Water', UBO_BINDING_WATER);
    bind('Highlight', UBO_BINDING_HIGHLIGHT); // only the mesh and cell families declare it (shaders/common.ts GLSL_HIGHLIGHT_BLOCK): the lookup skips every other program
    if (p.src.name.startsWith('grass')) bind('Grass', UBO_BINDING_GRASS); // only the grass programs (grass, grassBlade, grassCard, grassShell) have the block: no other program asks GL about it
    // Sampler uniforms are program state: set once now (the program must be current to set them).
    const prev = gl.getParameter(gl.CURRENT_PROGRAM) as WebGLProgram | null;
    gl.useProgram(h);
    const setI = (name: string, v: number): void => { const l = uniformOf(gl, h, name); if (l) gl.uniform1i(l, v); };
    setI('u_parts', TEX_UNIT_PARTS); setI('u_surfaces', TEX_UNIT_SURFACES); setI('u_tex', TEX_UNIT_ARRAY);
    setI('u_terr', TEX_UNIT_TERRAIN); setI('u_alpha', TEX_UNIT_ALPHA); setI('u_cells', TEX_UNIT_CELLS); setI('u_blocks', TEX_UNIT_BLOCKS);
    // The detail sampler: the cell programs read the ENVIRONMENT detail, the mesh programs the BUILDING detail (A4.6).
    setI('u_hazeCube', TEX_UNIT_HAZE); setI('u_shMap', TEX_UNIT_SHADOW);
    setI('u_skyNoise', TEX_UNIT_SKY_NOISE); setI('u_waField', TEX_UNIT_WATER); setI('u_waSkyCube', WATER_SKY_CUBE_UNIT);
    setI('u_veilCube', TEX_UNIT_SKY_VEIL);
    if (p.src.vertex.includes('u_particleRec')) { setI('u_particleRec', PARTICLE_REC_UNIT); setI('u_particleHead', PARTICLE_HEAD_UNIT); } // the particle program built with `particleGpu`; no lookup for any other
    setI('u_marker', TEX_UNIT_MARKER); setI('u_partUv', TEX_UNIT_PART_UV); setI('u_softDepth', SOFT_DEPTH_UNIT);
    setI('u_detail', p.src.name.startsWith('cell') ? TEX_UNIT_DETAIL_ENV : TEX_UNIT_DETAIL_BUILDING);
    gl.useProgram(prev);
    return {
      name: p.src.name, handle: h,
      uDraw: uniformOf(gl, h, 'u_draw'),
      uMultiPart: uniformOf(gl, h, 'u_multiPart'),
      uPass: uniformOf(gl, h, 'u_pass'),
      uSoft: uniformOf(gl, h, 'u_softMode'),
      uSoftP: uniformOf(gl, h, 'u_softP'),
      softEpoch: -1,
    };
  }

  get(name: string): LinkedProgram {
    const p = this.programs.get(name);
    if (!p) throw new Error(`ProgramSet: no program ${name}`);
    return p;
  }

  dispose(): void {
    this.cancel(this.pending, () => true); // links still in flight too (their shaders and programs)
    this.cancel(this.raising, () => true);
    for (const [name, p] of this.programs) if (!this.graded.has(name)) this.drop(p.handle);
    for (const c of this.copies.values()) for (const p of c) if (p !== undefined) this.drop(p.handle);
    this.programs.clear(); this.copies.clear(); this.graded.clear();
    this.suspects = []; this.reports = [];
  }
}

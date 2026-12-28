/**
 * Compiles and links the program family once, at init.
 *
 * Every shader is compiled and every program linked BEFORE any status is queried, so a driver with KHR_parallel_shader_compile
 * works on all of them at once; `ready()` polls COMPLETION_STATUS_KHR (true at once when the extension is absent: the first
 * status query then blocks, which is the unavoidable synchronous path). Programs are never relinked: uniform locations and
 * block bindings are resolved once after the link succeeds (uniformBlockBinding is program state, not link state).
 */
import type { Capabilities } from './Capabilities.js';
import { COMPLETION_STATUS_KHR } from './Capabilities.js';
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

/** The programs by name. While `useTwins` is on `get` hands out a program's grade twin when it has a linked one (the call sites are unchanged: they read `programs.get(name)`). */
export class ProgramMap extends Map<string, LinkedProgram> {
  readonly twins = new Map<string, LinkedProgram>();
  /** The VIVID twins (W1, vividGrade), linked beside the plain ones; handed out only while `useVivid` is on and the program has one, else its plain twin (never the ungraded program). */
  readonly vividTwins = new Map<string, LinkedProgram>();
  useTwins = false;
  useVivid = false;
  override get(name: string): LinkedProgram | undefined {
    if (this.useTwins) {
      if (this.useVivid) { const v = this.vividTwins.get(name); if (v !== undefined) return v; }
      const t = this.twins.get(name); if (t !== undefined) return t;
    }
    return super.get(name);
  }
}

interface Pending {
  twin?: boolean;
  src: ProgramSource;
  vs: WebGLShader;
  fs: WebGLShader;
  program: WebGLProgram;
}

export class ProgramSet {
  readonly programs = new ProgramMap();
  private pending: Pending[] = [];
  private twinPending: Pending[] = [];
  private vividPending: Pending[] = [];
  private readonly allSources: ProgramSource[] = [];
  private twinsOn = false;
  /** The vividGrade effect is on (W1): the vivid twins (`gradeTwinVivid`, the Frame block with two more vec4s) are compiled BESIDE the plain twins, whose text is what it was before the effect existed. */
  private vivid = false;
  private readonly vividState = { failure: null as string | null };
  private twinStart = 0;
  /** Milliseconds from starting the vivid twins to their links resolving (0 until they have); the gallery tool reports it. */
  vividLinkMs = 0;
  private readonly base = { failure: null as string | null };
  private readonly twin = { failure: null as string | null };

  constructor(private readonly gl: WebGL2RenderingContext, private readonly caps: Capabilities, sources: ProgramSource[]) {
    this.compile(sources);
  }

  /** Compile and link more programs (all started before any status is read); resolve them with `finish()`. */
  compile(sources: ProgramSource[]): void {
    this.allSources.push(...sources);
    this.start(sources, this.pending, false);
    if (this.twinsOn) { this.compileTwins(sources); if (this.vivid) this.compileVivid(sources); }
  }

  /** Start the grade twins of the programs that have one (inline colour grade; see shaders/gradeInline.ts). Idempotent; later `compile` calls add their twins too. */
  enableGradeTwins(): void {
    if (this.twinsOn) return;
    this.twinsOn = true;
    this.compileTwins(this.allSources);
    if (this.vivid) this.compileVivid(this.allSources);
  }

  private compileVivid(sources: ProgramSource[]): void {
    if (this.twinStart === 0) this.twinStart = typeof performance !== 'undefined' ? performance.now() : 0;
    const twins: ProgramSource[] = [];
    for (const src of sources) {
      if (!hasGradeTwin(src.name)) continue;
      try { twins.push({ ...src, ...gradeTwinVivid(src) }); } catch (e) {
        this.vividState.failure = this.vividState.failure ?? `program ${src.name}: ${e instanceof Error ? e.message : String(e)}`;
      }
    }
    this.start(twins, this.vividPending, true);
  }

  private compileTwins(sources: ProgramSource[]): void {
    const twins: ProgramSource[] = [];
    for (const src of sources) {
      if (!hasGradeTwin(src.name)) continue;
      try { twins.push({ ...src, fragment: gradeTwinFragment(src.fragment) }); } catch (e) {
        // A source that cannot be wrapped is a twin failure (the grade falls back to the chain's stage), never a throw out of the frame.
        this.twin.failure = this.twin.failure ?? `program ${src.name}: ${e instanceof Error ? e.message : String(e)}`;
      }
    }
    this.start(twins, this.twinPending, true);
  }

  private start(sources: ProgramSource[], into: Pending[], twin: boolean): void {
    const gl = this.gl;
    for (const src of sources) {
      const vs = gl.createShader(gl.VERTEX_SHADER)!;
      gl.shaderSource(vs, src.vertex); gl.compileShader(vs);
      const fs = gl.createShader(gl.FRAGMENT_SHADER)!;
      gl.shaderSource(fs, src.fragment); gl.compileShader(fs);
      const program = gl.createProgram()!;
      gl.attachShader(program, vs); gl.attachShader(program, fs);
      gl.linkProgram(program);
      into.push({ src, vs, fs, program, twin });
    }
  }

  /** True once every grade twin link has finished (always true without KHR_parallel_shader_compile; true with none pending). */
  twinsReady(): boolean {
    if (this.twinPending.length === 0) return true;
    if (!this.caps.parallelShaderCompile) return true;
    return this.twinPending.every((p) => this.gl.getProgramParameter(p.program, COMPLETION_STATUS_KHR) === true);
  }

  /** Twins are on and every one of them is linked (or the set has none to link). */
  twinsLinked(): boolean { return this.twinsOn && this.twinPending.length === 0 && this.twin.failure === null; }

  get twinFailure(): string | null { return this.twin.failure; }

  /** The vivid twins are wanted (the effect is on). */
  get vividMode(): boolean { return this.vivid; }

  /** Every vivid twin link has finished (always true without KHR_parallel_shader_compile; true with none pending). */
  vividReady(): boolean {
    if (this.vividPending.length === 0) return true;
    if (!this.caps.parallelShaderCompile) return true;
    return this.vividPending.every((p) => this.gl.getProgramParameter(p.program, COMPLETION_STATUS_KHR) === true);
  }

  /** The vivid twins are wanted, and all of them have linked. */
  vividLinked(): boolean { return this.vivid && this.twinsOn && this.vividPending.length === 0 && this.vividState.failure === null; }

  /** Query the vivid twins' link results (as `finish`); null on success. The plain twins keep drawing until `useVividTwins` binds these. */
  finishVivid(): string | null {
    const r = this.resolve('vivid');
    if (r === null && this.twinStart > 0 && typeof performance !== 'undefined') this.vividLinkMs = performance.now() - this.twinStart;
    return r;
  }

  /**
   * Turn the vivid twins on or off (W1): they are compiled only while the `vividGrade` effect is on, so with it off no vivid text exists in any program. Turning on starts their
   * compile beside the plain twins and changes nothing bound (the plain twins keep the grade until `useVividTwins`); turning off frees them and the plain twins are drawing already.
   * Returns whether the wanted state changed.
   */
  setVivid(on: boolean): boolean {
    if (on === this.vivid) return false;
    this.vivid = on;
    if (on) { this.vividState.failure = null; if (this.twinsOn) this.compileVivid(this.allSources); }
    else this.disposeVivid();
    return true;
  }

  /** Bind the vivid twins (true; only the linked ones are handed out) or the plain twins (false). Returns whether that changed what `programs.get` hands out. */
  useVividTwins(on: boolean): boolean {
    const changed = this.programs.useVivid !== on;
    this.programs.useVivid = on;
    return changed;
  }

  /** Bind the twins (true) or the plain programs (false) from now on. Returns whether that changed what `programs.get` hands out. */
  useGrade(on: boolean): boolean {
    const changed = this.programs.useTwins !== on;
    this.programs.useTwins = on;
    return changed;
  }

  /** Plain programs of this set are still linking (their resolver, not the grade, owns the twins that were started beside them). */
  get compiling(): boolean { return this.pending.length > 0; }

  /** The grade twins have been asked for (and not freed since). */
  get twinsAsked(): boolean { return this.twinsOn; }

  /** Free the twins (a failed link, or the grade turned off for good); the plain programs are untouched. */
  disposeTwins(): void {
    // A deleted program that is still current stays the context's CURRENT_PROGRAM and WebGL refuses `useProgram` of it (see `dispose`): leave no twin of ours current.
    const current = this.gl.getParameter(this.gl.CURRENT_PROGRAM) as WebGLProgram | null;
    if (current !== null) {
      let ours = false;
      for (const p of this.programs.twins.values()) if (p.handle === current) ours = true;
      for (const p of this.twinPending) if (p.program === current) ours = true;
      if (ours) this.gl.useProgram(null);
    }
    this.disposeVivid();
    this.programs.useTwins = false;
    for (const p of this.programs.twins.values()) this.gl.deleteProgram(p.handle);
    this.programs.twins.clear();
    for (const p of this.twinPending) { this.gl.deleteShader(p.vs); this.gl.deleteShader(p.fs); this.gl.deleteProgram(p.program); }
    this.twinPending = [];
    this.twinsOn = false; // a later `compile` (the multi-draw programs) must not start twins nobody will resolve
  }

  /** Free the vivid twins (the effect went off, or their link failed); the plain twins and programs are untouched, and the bound grade falls back to the plain twins at once. */
  private disposeVivid(): void {
    const current = this.gl.getParameter(this.gl.CURRENT_PROGRAM) as WebGLProgram | null;
    if (current !== null) {
      let ours = false;
      for (const p of this.programs.vividTwins.values()) if (p.handle === current) ours = true;
      for (const p of this.vividPending) if (p.program === current) ours = true;
      if (ours) this.gl.useProgram(null);
    }
    this.programs.useVivid = false;
    for (const p of this.programs.vividTwins.values()) this.gl.deleteProgram(p.handle);
    this.programs.vividTwins.clear();
    for (const p of this.vividPending) { this.gl.deleteShader(p.vs); this.gl.deleteShader(p.fs); this.gl.deleteProgram(p.program); }
    this.vividPending = [];
    this.vividState.failure = null; this.twinStart = 0;
  }

  /** True once every link has finished (always true without KHR_parallel_shader_compile). */
  ready(): boolean {
    if (this.pending.length === 0) return true;
    if (!this.caps.parallelShaderCompile) return true;
    return this.pending.every((p) => this.gl.getProgramParameter(p.program, COMPLETION_STATUS_KHR) === true);
  }

  /**
   * Query the link results (blocking if a link is still running), resolve locations, free the shader objects.
   * Returns null on success, else the first failure's log.
   */
  finish(): string | null { return this.resolve('base'); }

  /** One plain program's link answer ahead of `finish` (it waits for that program alone): null = linked, else why not. */
  linkFailure(name: ProgramSource['name']): string | null {
    const gl = this.gl, p = this.pending.find((q) => q.src.name === name);
    if (!p || gl.getProgramParameter(p.program, gl.LINK_STATUS)) return null;
    return `program ${name} failed to link: ${(gl.getShaderInfoLog(p.vs) ?? '').trim()} ${(gl.getProgramInfoLog(p.program) ?? '').trim()}`.trim();
  }

  /** Query the grade twins' link results (as `finish`); null on success. */
  finishTwins(): string | null { return this.resolve('twin'); }

  private resolve(kind: 'base' | 'twin' | 'vivid'): string | null {
    const gl = this.gl;
    const st = kind === 'vivid' ? this.vividState : kind === 'twin' ? this.twin : this.base;
    const list = kind === 'vivid' ? this.vividPending : kind === 'twin' ? this.twinPending : this.pending;
    for (const p of list) {
      if (st.failure) break;
      if (!gl.getProgramParameter(p.program, gl.LINK_STATUS)) {
        const vlog = gl.getShaderParameter(p.vs, gl.COMPILE_STATUS) ? '' : `vertex: ${(gl.getShaderInfoLog(p.vs) ?? '').trim()} `;
        const flog = gl.getShaderParameter(p.fs, gl.COMPILE_STATUS) ? '' : `fragment: ${(gl.getShaderInfoLog(p.fs) ?? '').trim()} `;
        st.failure = `program ${p.src.name} failed to link: ${vlog}${flog}${(gl.getProgramInfoLog(p.program) ?? '').trim()}`;
        break;
      }
      const h = p.program;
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
      const setI = (name: string, v: number): void => { const l = gl.getUniformLocation(h, name); if (l) gl.uniform1i(l, v); };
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
      (kind === 'vivid' ? this.programs.vividTwins : kind === 'twin' ? this.programs.twins : this.programs).set(p.src.name, {
        name: p.src.name, handle: h,
        uDraw: gl.getUniformLocation(h, 'u_draw'),
        uMultiPart: gl.getUniformLocation(h, 'u_multiPart'),
        uPass: gl.getUniformLocation(h, 'u_pass'),
        uSoft: gl.getUniformLocation(h, 'u_softMode'),
        uSoftP: gl.getUniformLocation(h, 'u_softP'),
        softEpoch: -1,
      });
    }
    for (const p of list) { gl.deleteShader(p.vs); gl.deleteShader(p.fs); if (st.failure) gl.deleteProgram(p.program); }
    if (kind === 'vivid') this.vividPending = []; else if (kind === 'twin') this.twinPending = []; else this.pending = [];
    return st.failure;
  }

  get(name: string): LinkedProgram {
    const p = this.programs.get(name);
    if (!p) throw new Error(`ProgramSet: no program ${name}`);
    return p;
  }

  dispose(): void {
    this.disposeTwins(); // the twins' in-flight links too (their shaders and programs), before the plain programs go
    for (const p of this.pending) { this.gl.deleteShader(p.vs); this.gl.deleteShader(p.fs); this.gl.deleteProgram(p.program); }
    this.pending = [];
    // A deleted program that is still current stays the context's CURRENT_PROGRAM, and WebGL refuses `useProgram` of it with INVALID_OPERATION: the
    // next save/restore of the current program on this context (another Acgl2's self-check or `finish`, or a host's) would raise a GL error. Leave
    // none of ours current.
    const current = this.gl.getParameter(this.gl.CURRENT_PROGRAM) as WebGLProgram | null;
    for (const p of this.programs.values()) {
      if (p.handle === current) this.gl.useProgram(null);
      this.gl.deleteProgram(p.handle);
    }
    this.programs.clear();
  }
}

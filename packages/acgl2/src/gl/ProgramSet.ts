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
import { UBO_BINDING_FRAME, UBO_BINDING_LIGHTS, UBO_BINDING_WATER, TEX_UNIT_WATER, WATER_SKY_CUBE_UNIT } from './Units.js';
import { TEX_UNIT_MARKER, TEX_UNIT_PART_UV, TEX_UNIT_SKY_VEIL, TEX_UNIT_SKY_NOISE, TEX_UNIT_HAZE, TEX_UNIT_SHADOW, TEX_UNIT_DETAIL_BUILDING, TEX_UNIT_DETAIL_ENV, TEX_UNIT_ALPHA, TEX_UNIT_ARRAY, TEX_UNIT_BLOCKS, TEX_UNIT_CELLS, TEX_UNIT_PARTS, TEX_UNIT_SURFACES, TEX_UNIT_TERRAIN } from './Units.js';

export interface LinkedProgram {
  name: string;
  handle: WebGLProgram;
  uDraw: WebGLUniformLocation | null;
  uMultiPart: WebGLUniformLocation | null;
  uPass: WebGLUniformLocation | null;
}

interface Pending {
  src: ProgramSource;
  vs: WebGLShader;
  fs: WebGLShader;
  program: WebGLProgram;
}

export class ProgramSet {
  readonly programs = new Map<string, LinkedProgram>();
  private pending: Pending[] = [];
  private failure: string | null = null;

  constructor(private readonly gl: WebGL2RenderingContext, private readonly caps: Capabilities, sources: ProgramSource[]) {
    this.compile(sources);
  }

  /** Compile and link more programs (all started before any status is read); resolve them with `finish()`. */
  compile(sources: ProgramSource[]): void {
    const gl = this.gl;
    for (const src of sources) {
      const vs = gl.createShader(gl.VERTEX_SHADER)!;
      gl.shaderSource(vs, src.vertex); gl.compileShader(vs);
      const fs = gl.createShader(gl.FRAGMENT_SHADER)!;
      gl.shaderSource(fs, src.fragment); gl.compileShader(fs);
      const program = gl.createProgram()!;
      gl.attachShader(program, vs); gl.attachShader(program, fs);
      gl.linkProgram(program);
      this.pending.push({ src, vs, fs, program });
    }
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
  finish(): string | null {
    const gl = this.gl;
    for (const p of this.pending) {
      if (this.failure) break;
      if (!gl.getProgramParameter(p.program, gl.LINK_STATUS)) {
        const vlog = gl.getShaderParameter(p.vs, gl.COMPILE_STATUS) ? '' : `vertex: ${(gl.getShaderInfoLog(p.vs) ?? '').trim()} `;
        const flog = gl.getShaderParameter(p.fs, gl.COMPILE_STATUS) ? '' : `fragment: ${(gl.getShaderInfoLog(p.fs) ?? '').trim()} `;
        this.failure = `program ${p.src.name} failed to link: ${vlog}${flog}${(gl.getProgramInfoLog(p.program) ?? '').trim()}`;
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
      setI('u_marker', TEX_UNIT_MARKER); setI('u_partUv', TEX_UNIT_PART_UV);
      setI('u_detail', p.src.name.startsWith('cell') ? TEX_UNIT_DETAIL_ENV : TEX_UNIT_DETAIL_BUILDING);
      gl.useProgram(prev);
      this.programs.set(p.src.name, {
        name: p.src.name, handle: h,
        uDraw: gl.getUniformLocation(h, 'u_draw'),
        uMultiPart: gl.getUniformLocation(h, 'u_multiPart'),
        uPass: gl.getUniformLocation(h, 'u_pass'),
      });
    }
    for (const p of this.pending) { gl.deleteShader(p.vs); gl.deleteShader(p.fs); if (this.failure) gl.deleteProgram(p.program); }
    this.pending = [];
    return this.failure;
  }

  get(name: string): LinkedProgram {
    const p = this.programs.get(name);
    if (!p) throw new Error(`ProgramSet: no program ${name}`);
    return p;
  }

  dispose(): void {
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

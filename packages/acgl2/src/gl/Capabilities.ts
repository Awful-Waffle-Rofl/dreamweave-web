/**
 * Device limits, optional extensions, and the startup self-check.
 *
 * Every size elsewhere in the package derives from `Limits`, never from a desktop value. `WEBGL2_MINIMUMS` is what the spec
 * guarantees; tests size everything against it. The self-check renders once to a 1x1 target to prove the driver can do the
 * three things the programs lean on (a uniform-block read, an RGBA32F `texelFetch`, an RGBA32UI `texelFetch`); a driver that
 * fails returns `{ ok: false, reason }` and the host falls back to three.js.
 */

export interface Limits {
  maxTextureSize: number;
  maxArrayTextureLayers: number;
  maxUniformBlockSize: number;
  maxUniformBufferBindings: number;
  maxVertexTextureImageUnits: number;
  maxTextureImageUnits: number;
  uniformBufferOffsetAlignment: number;
}

/** The WebGL2 (GLES 3.0) guaranteed minimums. UNIFORM_BUFFER_OFFSET_ALIGNMENT's guarantee is an upper bound of 256. */
export const WEBGL2_MINIMUMS: Readonly<Limits> = Object.freeze({
  maxTextureSize: 2048,
  maxArrayTextureLayers: 256,
  maxUniformBlockSize: 16384,
  maxUniformBufferBindings: 24,
  maxVertexTextureImageUnits: 16,
  maxTextureImageUnits: 16,
  uniformBufferOffsetAlignment: 256,
});

export interface Capabilities extends Limits {
  /** The WEBGL_multi_draw extension object, or null (Firefox). */
  multiDraw: import('./GlStateCache.js').MultiDrawExt | null;
  /** True when KHR_parallel_shader_compile is present (COMPLETION_STATUS_KHR may be polled). */
  parallelShaderCompile: boolean;
}

/** `COMPLETION_STATUS_KHR`. */
export const COMPLETION_STATUS_KHR = 0x91b1;

/** Reads every limit once. */
export function readLimits(gl: WebGL2RenderingContext): Limits {
  const n = (p: number): number => Number(gl.getParameter(p));
  return {
    maxTextureSize: n(gl.MAX_TEXTURE_SIZE),
    maxArrayTextureLayers: n(gl.MAX_ARRAY_TEXTURE_LAYERS),
    maxUniformBlockSize: n(gl.MAX_UNIFORM_BLOCK_SIZE),
    maxUniformBufferBindings: n(gl.MAX_UNIFORM_BUFFER_BINDINGS),
    maxVertexTextureImageUnits: n(gl.MAX_VERTEX_TEXTURE_IMAGE_UNITS),
    maxTextureImageUnits: n(gl.MAX_TEXTURE_IMAGE_UNITS),
    uniformBufferOffsetAlignment: n(gl.UNIFORM_BUFFER_OFFSET_ALIGNMENT),
  };
}

export function readCapabilities(gl: WebGL2RenderingContext): Capabilities {
  const multi = gl.getExtension('WEBGL_multi_draw') as import('./GlStateCache.js').MultiDrawExt | null;
  return {
    ...readLimits(gl),
    multiDraw: multi ?? null,
    parallelShaderCompile: gl.getExtension('KHR_parallel_shader_compile') != null,
  };
}

/** WEBGL_provoking_vertex, the part used here. */
interface ProvokingVertexExt { FIRST_VERTEX_CONVENTION_WEBGL: number; provokingVertexWEBGL(mode: number): void }

/**
 * Take a triangle's `flat` values from its FIRST corner (Direct3D's and Metal's own rule) instead of its last (GL's). Every program here has a `flat` varying, and to keep GL's rule on Direct3D the browser puts a geometry
 * shader behind each such draw. Which corner it is cannot be seen: a `flat` value here is the same at every corner of a triangle (it belongs to the draw, the part, the block, the instance or the quad;
 * tests/verify-acgl2-flat-corner.ts lists each one and why). Context state: ask again on a restored context. False where the browser has no such extension: nothing changes there.
 */
export function flatFromFirstCorner(gl: WebGL2RenderingContext): boolean {
  const ext = gl.getExtension('WEBGL_provoking_vertex') as ProvokingVertexExt | null;
  if (!ext) return false;
  ext.provokingVertexWEBGL(ext.FIRST_VERTEX_CONVENTION_WEBGL);
  return true;
}

// ---------------------------------------------------------------------------------------------------- derived sizes

/** Texels one part occupies in the part-matrix texture: 3 matrix rows + 1 meta texel. */
export const PART_TEXELS = 4;
/** Most texels wide the part and surface textures are made (keeps rows short for small dirty runs). */
const DATA_TEXTURE_MAX_WIDTH = 1024;

/** Parts per row of the part-matrix texture. A multiple of 1; width = this * PART_TEXELS <= min(maxTextureSize, 1024). */
export function partsPerRow(limits: Limits): number {
  return Math.floor(Math.min(limits.maxTextureSize, DATA_TEXTURE_MAX_WIDTH) / PART_TEXELS);
}

/** The most parts the part-matrix texture can ever hold on this device. */
export function maxParts(limits: Limits): number {
  return partsPerRow(limits) * limits.maxTextureSize;
}

/** Texels one surface record occupies. */
export const SURFACE_TEXELS = 2;

export function surfacesPerRow(limits: Limits): number {
  return Math.floor(Math.min(limits.maxTextureSize, DATA_TEXTURE_MAX_WIDTH) / SURFACE_TEXELS);
}

export function maxSurfaces(limits: Limits): number {
  return surfacesPerRow(limits) * limits.maxTextureSize;
}

/**
 * Landblock slots the world holds. Block origins and cells-per-side live in a data texture (BLOCK_TEX_WIDTH wide, MAX_BLOCKS /
 * BLOCK_TEX_WIDTH rows of RGBA32F; one vertex fetch per vertex), NOT a uniform block: a UBO is only guaranteed 16384 bytes, i.e. 1024 slots,
 * and the client's largest Landscape Draw Distance (the menu's "Extreme", 25 = a 51 x 51 grid) needs 2601. 2688 = 42 x 64 covers it with
 * 87 spare slots; it is also 336 rows of 8 blocks for the cell-layer texture (CELL_BLOCKS_PER_ROW), 1024 texels wide, under the WebGL2
 * minimum MAX_TEXTURE_SIZE of 2048. Landscape Draw Distance 15 ("High") is 961, 8 ("Medium") 289.
 */
export const MAX_BLOCKS = 2688;

/** The cell-layer texture packs this many blocks per row (128 texels each): 8 -> 1024 texels wide, MAX_BLOCKS / 8 = 336 rows. */
export const CELL_BLOCKS_PER_ROW = 8;
export const CELL_BLOCKS_PER_ROW_LOG2 = 3;
/** Texels one block's cell layers take in the cell-layer texture (64 cells x 2). */
export const CELL_TEXELS_PER_BLOCK = 128;

/** Width in texels (= blocks) of one row of the block-offset texture. */
export const BLOCK_TEX_WIDTH = 64;
/** Rows of the block-offset texture. */
export const BLOCK_TEX_ROWS = MAX_BLOCKS / BLOCK_TEX_WIDTH;

/** Throws when `limits` cannot host the package's fixed-size pieces (a device below the WebGL2 minimums). */
export function assertLimitsUsable(limits: Limits): void {
  if (limits.maxUniformBlockSize < 256) throw new Error(`acgl2: MAX_UNIFORM_BLOCK_SIZE ${limits.maxUniformBlockSize} < 256 (the Frame block)`);
  if (limits.maxUniformBufferBindings < 2) throw new Error('acgl2: needs 2 uniform buffer bindings');
  if (limits.maxTextureImageUnits < 6) throw new Error('acgl2: needs 6 texture units');
  if (limits.maxVertexTextureImageUnits < 3) throw new Error('acgl2: needs 3 vertex texture units');
  if (limits.maxTextureSize < Math.max(PART_TEXELS, 1024)) throw new Error('acgl2: MAX_TEXTURE_SIZE too small');
}

// ---------------------------------------------------------------------------------------------------- self-check

export interface SelfCheckResult {
  ok: boolean;
  reason?: string;
}

const SELF_CHECK_VS = `#version 300 es
void main() {
  gl_Position = vec4(0.0, 0.0, 0.0, 1.0);
  gl_PointSize = 1.0;
}
`;

/**
 * One fragment writes (ubo, f32 texel, u32 texel) as three channels; each is 1.0 only when its read returned the value
 * the check uploaded: UBO vec4 (0.25, ...), RGBA32F texel (0.5, ...), RGBA32UI texel (7, ...).
 */
const SELF_CHECK_FS = `#version 300 es
precision highp float;
precision highp int;
precision highp usampler2D;
uniform highp sampler2D u_f;
uniform highp usampler2D u_u;
layout(std140) uniform Check { vec4 u_c; };
out vec4 o;
void main() {
  float a = (u_c.x == 0.25 && u_c.w == 4.0) ? 1.0 : 0.0;
  vec4 f = texelFetch(u_f, ivec2(0, 0), 0);
  float b = (f.x == 0.5 && f.y == -2.0) ? 1.0 : 0.0;
  uvec4 u = texelFetch(u_u, ivec2(0, 0), 0);
  float c = (u.x == 7u && u.w == 4000000000u) ? 1.0 : 0.0;
  o = vec4(a, b, c, 1.0);
}
`;

function compile(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader | string {
  const s = gl.createShader(type);
  if (!s) return 'createShader failed';
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(s) ?? '';
    gl.deleteShader(s);
    return `shader compile failed: ${log.trim()}`;
  }
  return s;
}

/** The pixel-store parameters the check touches (it uploads FLOAT and RGBA32UI texels: they must be at their defaults to be valid). */
function unpackParams(gl: WebGL2RenderingContext): number[] {
  return [
    gl.UNPACK_FLIP_Y_WEBGL, gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.UNPACK_ALIGNMENT,
    gl.UNPACK_ROW_LENGTH, gl.UNPACK_IMAGE_HEIGHT, gl.UNPACK_SKIP_PIXELS, gl.UNPACK_SKIP_ROWS, gl.UNPACK_SKIP_IMAGES,
  ];
}

/**
 * Runs the one-time driver check. It restores every piece of context state it touches: draw / read framebuffer, viewport,
 * program, VAO, active unit, the 2D bindings of units 0..2, uniform-buffer binding point 0, the COPY_WRITE buffer binding, the
 * BLEND / DEPTH_TEST / SCISSOR_TEST / CULL_FACE enables, the colour mask and the UNPACK_* pixel-store values. It cannot restore
 * what it cannot read back; the host should still reset three.js's own state cache afterwards (it does not know we ran).
 */
export function runSelfCheck(gl: WebGL2RenderingContext): SelfCheckResult {
  const saved = {
    fb: gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null,
    rfb: gl.getParameter(gl.READ_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null,
    vp: gl.getParameter(gl.VIEWPORT) as Int32Array,
    prog: gl.getParameter(gl.CURRENT_PROGRAM) as WebGLProgram | null,
    vao: gl.getParameter(gl.VERTEX_ARRAY_BINDING) as WebGLVertexArrayObject | null,
    unit: gl.getParameter(gl.ACTIVE_TEXTURE) as number,
    tex: [null, null, null] as Array<WebGLTexture | null>,
    ubo: (gl.getIndexedParameter(gl.UNIFORM_BUFFER_BINDING, 0) ?? null) as WebGLBuffer | null,
    uboStart: Number(gl.getIndexedParameter(gl.UNIFORM_BUFFER_START, 0) ?? 0),
    uboSize: Number(gl.getIndexedParameter(gl.UNIFORM_BUFFER_SIZE, 0) ?? 0),
    copyWrite: gl.getParameter(gl.COPY_WRITE_BUFFER_BINDING) as WebGLBuffer | null,
    blend: gl.isEnabled(gl.BLEND), depth: gl.isEnabled(gl.DEPTH_TEST), scissor: gl.isEnabled(gl.SCISSOR_TEST), cull: gl.isEnabled(gl.CULL_FACE),
    colorMask: (gl.getParameter(gl.COLOR_WRITEMASK) ?? [true, true, true, true]) as boolean[],
    unpack: unpackParams(gl).map((p) => [p, gl.getParameter(p)] as [number, unknown]),
  };
  for (let u = 0; u < 3; u++) { gl.activeTexture(gl.TEXTURE0 + u); saved.tex[u] = gl.getParameter(gl.TEXTURE_BINDING_2D) as WebGLTexture | null; }
  const toDelete: Array<() => void> = [];
  try {
    // A default-flipY three texture leaves FLIP_Y true, which makes the uploads below invalid (INVALID_OPERATION on RGBA32UI).
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false); gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE); gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0); gl.pixelStorei(gl.UNPACK_IMAGE_HEIGHT, 0);
    gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 0); gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 0); gl.pixelStorei(gl.UNPACK_SKIP_IMAGES, 0);
    const vs = compile(gl, gl.VERTEX_SHADER, SELF_CHECK_VS);
    if (typeof vs === 'string') return { ok: false, reason: vs };
    toDelete.push(() => gl.deleteShader(vs));
    const fs = compile(gl, gl.FRAGMENT_SHADER, SELF_CHECK_FS);
    if (typeof fs === 'string') return { ok: false, reason: fs };
    toDelete.push(() => gl.deleteShader(fs));
    const prog = gl.createProgram();
    if (!prog) return { ok: false, reason: 'createProgram failed' };
    toDelete.push(() => gl.deleteProgram(prog));
    gl.attachShader(prog, vs); gl.attachShader(prog, fs); gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) return { ok: false, reason: `program link failed: ${(gl.getProgramInfoLog(prog) ?? '').trim()}` };

    const tf = gl.createTexture(); const tu = gl.createTexture(); const rt = gl.createTexture();
    const fb = gl.createFramebuffer(); const ub = gl.createBuffer(); const vao = gl.createVertexArray();
    toDelete.push(() => { gl.deleteTexture(tf); gl.deleteTexture(tu); gl.deleteTexture(rt); gl.deleteFramebuffer(fb); gl.deleteBuffer(ub); gl.deleteVertexArray(vao); });

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tf);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32F, 1, 1);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 1, 1, gl.RGBA, gl.FLOAT, new Float32Array([0.5, -2, 0, 1]));
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.activeTexture(gl.TEXTURE0 + 1);
    gl.bindTexture(gl.TEXTURE_2D, tu);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32UI, 1, 1);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 1, 1, gl.RGBA_INTEGER, gl.UNSIGNED_INT, new Uint32Array([7, 0, 0, 4000000000]));
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);

    gl.bindBuffer(gl.COPY_WRITE_BUFFER, ub);
    gl.bufferData(gl.COPY_WRITE_BUFFER, new Float32Array([0.25, 0, 0, 4]), gl.STATIC_DRAW);
    gl.bindBufferBase(gl.UNIFORM_BUFFER, 0, ub);
    gl.uniformBlockBinding(prog, gl.getUniformBlockIndex(prog, 'Check'), 0);

    gl.activeTexture(gl.TEXTURE0 + 2);
    gl.bindTexture(gl.TEXTURE_2D, rt);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, 1, 1);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, rt, 0);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) return { ok: false, reason: 'RGBA8 render target incomplete' };

    gl.useProgram(prog);
    gl.uniform1i(gl.getUniformLocation(prog, 'u_f'), 0);
    gl.uniform1i(gl.getUniformLocation(prog, 'u_u'), 1);
    gl.bindVertexArray(vao);
    gl.viewport(0, 0, 1, 1);
    gl.disable(gl.BLEND); gl.disable(gl.DEPTH_TEST); gl.disable(gl.SCISSOR_TEST); gl.disable(gl.CULL_FACE);
    gl.colorMask(true, true, true, true);
    gl.drawArrays(gl.POINTS, 0, 1);
    const px = new Uint8Array(4);
    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
    const bad: string[] = [];
    if (px[0] !== 255) bad.push('uniform block read');
    if (px[1] !== 255) bad.push('RGBA32F texelFetch');
    if (px[2] !== 255) bad.push('RGBA32UI texelFetch');
    if (bad.length > 0) return { ok: false, reason: `self-check failed: ${bad.join(', ')} (pixel ${Array.from(px).join(',')})` };
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: `self-check threw: ${e instanceof Error ? e.message : String(e)}` };
  } finally {
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, saved.fb);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, saved.rfb);
    gl.viewport(saved.vp[0], saved.vp[1], saved.vp[2], saved.vp[3]);
    gl.useProgram(saved.prog);
    gl.bindVertexArray(saved.vao);
    for (const d of toDelete.reverse()) d();
    for (let u = 0; u < 3; u++) { gl.activeTexture(gl.TEXTURE0 + u); gl.bindTexture(gl.TEXTURE_2D, saved.tex[u]); }
    gl.activeTexture(saved.unit);
    // A buffer bound with bindBufferBase reports start 0 / size 0 (the whole buffer): that is not a valid bindBufferRange size.
    if (saved.ubo && (saved.uboStart !== 0 || saved.uboSize !== 0)) gl.bindBufferRange(gl.UNIFORM_BUFFER, 0, saved.ubo, saved.uboStart, saved.uboSize);
    else gl.bindBufferBase(gl.UNIFORM_BUFFER, 0, saved.ubo);
    gl.bindBuffer(gl.COPY_WRITE_BUFFER, saved.copyWrite);
    const cap = (flag: number, on: boolean): void => { if (on) gl.enable(flag); else gl.disable(flag); };
    cap(gl.BLEND, saved.blend); cap(gl.DEPTH_TEST, saved.depth); cap(gl.SCISSOR_TEST, saved.scissor); cap(gl.CULL_FACE, saved.cull);
    gl.colorMask(saved.colorMask[0], saved.colorMask[1], saved.colorMask[2], saved.colorMask[3]);
    for (const [p, v] of saved.unpack) gl.pixelStorei(p, v as number);
  }
}

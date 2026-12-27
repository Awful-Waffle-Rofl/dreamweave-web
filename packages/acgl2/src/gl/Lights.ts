/**
 * The std140 `Lights` uniform block (binding UBO_BINDING_LIGHTS): the point lights and the light SETS an env-cell draw can reach.
 *
 * ---- Layout (byte offsets; every member is a vec4 / ivec4, so std140 adds no padding) --------------------------------------------
 *   0                    ivec4  u_lightCount        x = lights in use, y = sets in use, zw unused
 *   16                   Light  u_lights[MAX_LIGHTS]   two vec4 each, 32 bytes:
 *                          vec4 pos   xyz = light position MINUS the camera (f64 subtraction at pack time, like the block offsets), w = RANGE
 *                          vec4 col   rgb = colour * intensity (the D3D light's Diffuse), w = 1 for a STATIC light, 0 for a dynamic one
 *   16 + MAX_LIGHTS*32   ivec4  u_lightSets[MAX_LIGHT_SETS * 2]   a set is 8 light indices = two ivec4; an unused slot is -1
 *   GLOW_OFFSET          Light  u_glow[GLOW_MAX]       the GLOW lights (below), same record shape; pos.w = range, col.rgb already times the frame's gain, col.w unused
 * The head's z = glow lights in use (`u_lightCount.z`). Total LIGHTS_BYTES = 14608, under the 16384 bytes a uniform block is guaranteed (MAX_UNIFORM_BLOCK_SIZE minimum).
 *
 * ---- Glow lights (the DreamWeave outdoor lamp / torch light, NOT a retail light) -----------------------------------------------------
 *   Retail lights the landscape and every object outside an env cell with the sun alone (`useSunlightSet(1)`), so a torch on a post lights no ground. The pre-acgl2
 *   DreamWeave build added the nearest 8 lamps / torches as a per-pixel term on land and objects (`gfx/lights`, docs/acgl2-dropped-enhanced.md section 6). They live
 *   in their own 8-slot region, apart from the retail table: they never take a retail light slot, never join a light set, and only the `land` and `mesh` programs
 *   (per fragment, `glowLight` in shaders/common.ts) and the grass programs (the same term in the vertex stage, at the instance's root; the shell at its ground quads' corners, GLSL_GRASS_GLOW in shaders/grass.ts) read them. `LightTable.setGlow` writes one; `reset` forgets them all.
 *
 * ---- What the numbers mean --------------------------------------------------------------------------------------------------------
 *   range    = falloff * 1.5: `PrimD3DRender::config_hardware_light` @ 0059ad30 programs D3DLIGHT.Range = falloff * rangeAdjust (.data 0x820cc4
 *              = 1.5). The packer applies the 1.5, so a caller passes the DAT LightInfo falloff. A light contributes nothing at distance >= range
 *              (a hard cutoff, as D3D does) and, with attenuation (0, 1, 0), `col * max(0, N.L) / d` inside it.
 *   static   = a DAT static light (a cell stab's LightInfo, `state & 1`). Retail burns those into the env-cell vertex colours
 *              (`SetStaticLightingVertexColors` @ 0059cfe0), so the `cell` program SKIPS them (they arrive in the baked colour attribute); a program
 *              for the objects inside cells, which light through the hardware path, reads both kinds.
 *   set      = the lights one part may use (retail: `Render::minimize_object_lighting` picks up to 8 per part). The part-matrix texel 3 y channel
 *              holds the set index, -1 = none (sun only / no point lights).
 *
 * ---- Limits and what happens past them ------------------------------------------------------------------------------------------
 *   MAX_LIGHTS = 256, MAX_LIGHT_SETS = 192, LIGHT_SET_SIZE = 8. Sizing: retail caps one part at 8 lights, a dungeon view shows a few dozen
 *   torches at once, and a set is shared by every part of a cell, so 192 sets cover well over the cells a dungeon view reaches; the UBO
 *   limit (16384 bytes) is what stops this block from growing, not the plan.
 *   Past the limit NOTHING THROWS and nothing is reallocated: `addLight` returns -1 (the light is dropped, `droppedLights` counts it),
 *   `addSet` returns -1 (the caller writes -1 into the part's y channel: that part gets baked light and ambient only, `droppedSets` counts it),
 *   a set longer than 8 keeps its first 8 (`truncatedSets` counts it), and a set entry that is not a live light index is skipped. The table is
 *   first come, first served: a host that wants "nearest lights win" sorts before adding.
 *
 * ---- Light TYPES -------------------------------------------------------------------------------------------------------------------
 *   Retail's `config_hardware_light` @ 0059ad30 programs three kinds from a DAT LightInfo: type 0 point, type 1 directional, type 2 spot (cone angle).
 *   Only POINT lights are implemented. `addLight` takes the DAT type (default point): a directional or spot light is NOT added and is NOT treated as a
 *   point light; it returns -1 and is counted in `unsupportedLights`, so a content set that carries one shows up in `stats` instead of lighting wrongly.
 *   Directional and spot support is later work (it needs a direction and a cone in the block, which the 32-byte light record has no room for).
 *
 * Per frame: `Acgl2.beginLights()` (resets the table with the camera `beginFrame` was given), `addLight` / `addSet`, then `Acgl2.updateLights()`.
 * The low-level pair `LightTable.reset(camera)` + `LightUbo.update(table)` is what those wrap; if you call it yourself the camera MUST be the
 * `beginFrame` camera, or every light shifts by the difference. Nothing here allocates once built.
 */
import type { GlStateCache } from './GlStateCache.js';
import { UBO_BINDING_LIGHTS } from './Units.js';

export const MAX_LIGHTS = 256;
export const MAX_LIGHT_SETS = 192;
export const LIGHT_SET_SIZE = 8;
/**
 * A part in the `cell` program is either cell GEOMETRY (light set -1..MAX_LIGHT_SETS-1: baked colour + ambient + the set's DYNAMIC lights) or an OBJECT standing in a
 * cell (a stab: part y channel = LIGHT_SET_OBJECT_BASE + set, set -1..MAX_LIGHT_SETS-1, so 255..447): no baked colour, the ambient times the object scale, and the set's
 * lights static or not. `lightSetValue(set, true)` builds the channel value.
 */
export const LIGHT_SET_OBJECT_BASE = 256;
export function lightSetValue(set: number, object: boolean): number { return object ? LIGHT_SET_OBJECT_BASE + set : set; }
/** D3D range multiplier: `config_hardware_light` @ 0059ad30, .data 0x820cc4. */
export const HARDWARE_LIGHT_RANGE_ADJUST = 1.5;

export const LIGHTS_HEAD_BYTES = 16;
export const LIGHT_BYTES = 32;
export const LIGHTS_OFFSET = LIGHTS_HEAD_BYTES;
export const LIGHT_SETS_OFFSET = LIGHTS_OFFSET + MAX_LIGHTS * LIGHT_BYTES;
export const LIGHT_SET_BYTES = LIGHT_SET_SIZE * 4;
/** The glow lights' region: `GLOW_MAX` light records (32 bytes each) after the sets. */
export const GLOW_MAX = 8;
export const GLOW_OFFSET = LIGHT_SETS_OFFSET + MAX_LIGHT_SETS * LIGHT_SET_BYTES;
export const LIGHTS_BYTES = GLOW_OFFSET + GLOW_MAX * LIGHT_BYTES;

/** DAT LightInfo types (config_hardware_light @ 0059ad30). Only LIGHT_TYPE_POINT is implemented. */
export const LIGHT_TYPE_POINT = 0;
export const LIGHT_TYPE_DIRECTIONAL = 1;
export const LIGHT_TYPE_SPOT = 2;

export interface LightTableStats {
  lights: number;
  sets: number;
  /** Lights refused because the type is not point (directional / spot / unknown): not added, not approximated. */
  unsupportedLights: number;
  droppedLights: number;
  droppedSets: number;
  truncatedSets: number;
}

/** The CPU side of the Lights block: filled each frame, then handed to `LightUbo.update`. */
export class LightTable {
  readonly bytes = new Uint8Array(LIGHTS_BYTES);
  private readonly f32 = new Float32Array(this.bytes.buffer);
  private readonly i32 = new Int32Array(this.bytes.buffer);
  private count = 0;
  private setCount = 0;
  private glow = 0;
  /** The camera the positions are stored relative to (f64), as given to the last `reset`. */
  readonly camera = new Float64Array(3);
  private cx = 0;
  private cy = 0;
  private cz = 0;
  unsupportedLights = 0;
  droppedLights = 0;
  droppedSets = 0;
  truncatedSets = 0;

  get lightCount(): number { return this.count; }
  get setsInUse(): number { return this.setCount; }
  /** Glow lights written this frame (see the header). */
  get glowCount(): number { return this.glow; }

  /** Start a frame: forget every light and set; positions are stored relative to `camera` (world space, f64). */
  reset(camera: ArrayLike<number>): void {
    this.count = 0; this.setCount = 0; this.glow = 0;
    this.cx = camera[0]; this.cy = camera[1]; this.cz = camera[2];
    this.camera[0] = this.cx; this.camera[1] = this.cy; this.camera[2] = this.cz;
    this.unsupportedLights = 0; this.droppedLights = 0; this.droppedSets = 0; this.truncatedSets = 0;
  }

  /**
   * Add one light. `x, y, z` are the WORLD position (f64); `r, g, b` the colour (0..1, retail's raw gamma-space value), `intensity` the DAT
   * intensity, `falloff` the DAT falloff (range = falloff * 1.5), `type` the DAT LightInfo type (only point lights are implemented: any other
   * type returns -1 and is counted in `unsupportedLights`). Returns the light index, or -1 when the light was refused or the table is full (counted).
   */
  addLight(x: number, y: number, z: number, r: number, g: number, b: number, intensity: number, falloff: number, isStatic: boolean, type = LIGHT_TYPE_POINT): number {
    if (type !== LIGHT_TYPE_POINT) { this.unsupportedLights++; return -1; }
    if (this.count >= MAX_LIGHTS) { this.droppedLights++; return -1; }
    const i = this.count++;
    const o = (LIGHTS_OFFSET + i * LIGHT_BYTES) >> 2;
    const f = this.f32;
    f[o] = x - this.cx; f[o + 1] = y - this.cy; f[o + 2] = z - this.cz; f[o + 3] = falloff * HARDWARE_LIGHT_RANGE_ADJUST;
    f[o + 4] = r * intensity; f[o + 5] = g * intensity; f[o + 6] = b * intensity; f[o + 7] = isStatic ? 1 : 0;
    return i;
  }

  /** `addLight` for a point light read from `rec[o ..]` as [x y z r g b intensity falloff] (the pool's and the lists' record): no scalar arguments, so a frame boxes no double. */
  addLightFrom(rec: ArrayLike<number>, o: number, isStatic: boolean): number {
    if (this.count >= MAX_LIGHTS) { this.droppedLights++; return -1; }
    const i = this.count++;
    const p = (LIGHTS_OFFSET + i * LIGHT_BYTES) >> 2;
    const f = this.f32, intensity = rec[o + 6];
    f[p] = rec[o] - this.cx; f[p + 1] = rec[o + 1] - this.cy; f[p + 2] = rec[o + 2] - this.cz; f[p + 3] = rec[o + 7] * HARDWARE_LIGHT_RANGE_ADJUST;
    f[p + 4] = rec[o + 3] * intensity; f[p + 5] = rec[o + 4] * intensity; f[p + 6] = rec[o + 5] * intensity; f[p + 7] = isStatic ? 1 : 0;
    return i;
  }

  /**
   * Add a light set: the first `n` entries of `lightIndices` (at most LIGHT_SET_SIZE; an entry that is not the index of a live light is skipped).
   * Returns the set index, or -1 when the table is full (counted): write -1 into the part's y channel then.
   */
  addSet(lightIndices: ArrayLike<number>, n: number): number {
    if (this.setCount >= MAX_LIGHT_SETS) { this.droppedSets++; return -1; }
    const s = this.setCount++;
    const o = (LIGHT_SETS_OFFSET + s * LIGHT_SET_BYTES) >> 2;
    const w = this.i32;
    let k = 0;
    const take = n > LIGHT_SET_SIZE ? LIGHT_SET_SIZE : n;
    if (n > LIGHT_SET_SIZE) this.truncatedSets++;
    for (let i = 0; i < take; i++) {
      const li = lightIndices[i];
      if (li >= 0 && li < this.count) w[o + k++] = li;
    }
    while (k < LIGHT_SET_SIZE) w[o + k++] = -1;
    return s;
  }

  /**
   * Write the next glow light: `x, y, z` the WORLD position (f64), `r, g, b` the colour already times the frame's gain, `range` in metres (a hard cutoff).
   * Returns false when the region is full (GLOW_MAX).
   */
  addGlow(x: number, y: number, z: number, r: number, g: number, b: number, range: number): boolean {
    if (this.glow >= GLOW_MAX) return false;
    const o = (GLOW_OFFSET + this.glow++ * LIGHT_BYTES) >> 2;
    const f = this.f32;
    f[o] = x - this.cx; f[o + 1] = y - this.cy; f[o + 2] = z - this.cz; f[o + 3] = range;
    f[o + 4] = r; f[o + 5] = g; f[o + 6] = b; f[o + 7] = 0;
    return true;
  }

  /** The block's lights, set and glow counts, as the head ivec4 will carry them. Call once, before upload. */
  finish(): void {
    this.i32[0] = this.count; this.i32[1] = this.setCount; this.i32[2] = this.glow; this.i32[3] = 0;
  }

  get stats(): LightTableStats {
    return { lights: this.count, sets: this.setCount, unsupportedLights: this.unsupportedLights, droppedLights: this.droppedLights, droppedSets: this.droppedSets, truncatedSets: this.truncatedSets };
  }
}

/** The GL buffer behind the Lights block. */
export class LightUbo {
  readonly buffer: WebGLBuffer;
  /** bufferSubData calls issued so far (tests). */
  uploads = 0;

  constructor(private readonly gl: WebGL2RenderingContext, private readonly cache: GlStateCache) {
    this.buffer = gl.createBuffer()!;
    gl.bindBuffer(gl.COPY_WRITE_BUFFER, this.buffer);
    gl.bufferData(gl.COPY_WRITE_BUFFER, LIGHTS_BYTES, gl.DYNAMIC_DRAW); // zero-filled: counts 0, so a program reading it before the first update sees no lights
    cache.note(3);
  }

  /** Upload the live part of `table`: the head and the used lights (one call), then the used sets (a second). */
  update(table: LightTable): void {
    const gl = this.gl;
    table.finish();
    gl.bindBuffer(gl.COPY_WRITE_BUFFER, this.buffer);
    gl.bufferSubData(gl.COPY_WRITE_BUFFER, 0, table.bytes, 0, LIGHTS_OFFSET + table.lightCount * LIGHT_BYTES);
    this.uploads++;
    let calls = 2;
    if (table.setsInUse > 0) {
      gl.bufferSubData(gl.COPY_WRITE_BUFFER, LIGHT_SETS_OFFSET, table.bytes, LIGHT_SETS_OFFSET, table.setsInUse * LIGHT_SET_BYTES);
      this.uploads++; calls++;
    }
    if (table.glowCount > 0) {
      gl.bufferSubData(gl.COPY_WRITE_BUFFER, GLOW_OFFSET, table.bytes, GLOW_OFFSET, table.glowCount * LIGHT_BYTES);
      this.uploads++; calls++;
    }
    this.cache.note(calls);
    this.bind();
  }

  bind(): void { this.cache.bindBufferBase(UBO_BINDING_LIGHTS, this.buffer); }

  private empty: WebGLBuffer | null = null;
  /**
   * Bind a block that is all zeros (no lights, no sets, no glow): for a pass that draws with its OWN camera and lights (a second viewport, `world/Viewports.ts`). The main
   * frame's block holds positions relative to the main camera, so a viewport that read it would be lit by the world's lamps at the wrong place. The next `bind()` (the main
   * frame's draws bind it first) puts the real one back.
   */
  bindEmpty(): void {
    if (this.empty === null) {
      const gl = this.gl;
      this.empty = gl.createBuffer()!;
      gl.bindBuffer(gl.COPY_WRITE_BUFFER, this.empty);
      gl.bufferData(gl.COPY_WRITE_BUFFER, LIGHTS_BYTES, gl.STATIC_DRAW);
      this.cache.note(2);
    }
    this.cache.bindBufferBase(UBO_BINDING_LIGHTS, this.empty);
  }

  dispose(): void { this.gl.deleteBuffer(this.buffer); if (this.empty !== null) { this.gl.deleteBuffer(this.empty); this.empty = null; } }
}

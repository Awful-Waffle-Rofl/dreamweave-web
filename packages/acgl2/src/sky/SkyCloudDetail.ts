/**
 * The cloud detail of the sky (M6): DreamWeave's `clouds` effect (dreamweave/gfx/clouds) as acgl2 draws it, for the cloud layers of the sky objects (a scrolling object that is
 * not weather: three tags their pivots `skyCloud`). It is NOT retail. The gfx effect builds the state (the noise bytes, the sun term, the noise drift by the sky's own cloud clock) into the three-free
 * `skyClouds` record each frame; the host (dreamweave/acgl2/skyCloudAdopter.ts) hands it over every frame, and `active` says whether `SkyPass.draw` draws the layers with it. The
 * fragment stage is `shaders/sky.ts`: B-spline sampling, noise-eroded alpha, a forward scatter toward the sun.
 *
 * Every GL call happens inside `ready` (which the sky pass runs inside `drawSky`); `setNoise` and `setState` only touch CPU memory. A noise texture the host replaces (the
 * three.js effect disposes and rebuilds its own on a toggle) is uploaded again; a lost context re-uploads the CPU copy.
 * Allocation: a frame allocates nothing; `setNoise` copies the bytes (rare: once per noise object).
 */
import type { GlStateCache } from '../gl/GlStateCache.js';
import { TEX_UNIT_SKY_NOISE } from '../gl/Units.js';

export class SkyCloudDetail {
  /** The host's word for this frame: true = the cloud layers draw with the detail; false = plain retail sampling (or three.js draws the sky). */
  active = false;
  /** `u_skyCloud`: x = 1, y = the sun's strength, zw = the noise drift. */
  readonly state = new Float32Array([1, 0, 0, 0]);
  /** `u_skyCloudSun`: xyz = the sun's world direction. */
  readonly sun = new Float32Array(4);
  private bytes: Uint8Array | null = null;
  private size = 0;
  private tex: WebGLTexture | null = null;
  private dirty = false;
  /** Uploads of the noise texture, cumulative (debug). */
  uploads = 0;

  /** Whether a noise texture has been handed over (the detail cannot draw without one). */
  get hasNoise(): boolean { return this.bytes !== null; }

  /** The noise as RGBA8 bytes, row-major from y = 0, `size` x `size`, repeat-wrapped when sampled (the host's `buildCloudNoise`). Copied. */
  setNoise(size: number, rgba: ArrayLike<number>): boolean {
    if (!(size >= 1) || rgba.length !== size * size * 4) return false;
    this.bytes = Uint8Array.from(rgba as ArrayLike<number>);
    this.size = size;
    this.dirty = true;
    return true;
  }

  setState(strength: number, driftX: number, driftY: number, sunX: number, sunY: number, sunZ: number): void {
    const st = this.state;
    st[0] = 1; st[1] = strength; st[2] = driftX; st[3] = driftY;
    this.sun[0] = sunX; this.sun[1] = sunY; this.sun[2] = sunZ;
  }

  /** The sky pass, per draw: upload a new noise texture, bind it, and say whether the detail draws this frame. */
  ready(gl: WebGL2RenderingContext, cache: GlStateCache): boolean {
    if (!this.active || !this.bytes) return false;
    if (!this.tex || this.dirty) {
      if (!this.tex) this.tex = gl.createTexture();
      if (!this.tex) return false;
      cache.unpackDefaults(); // three leaves FLIP_Y / PREMULTIPLY set per texture on the shared context: the noise must not land flipped
      cache.bindTexture2D(TEX_UNIT_SKY_NOISE, this.tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, this.size, this.size, 0, gl.RGBA, gl.UNSIGNED_BYTE, this.bytes);
      gl.generateMipmap(gl.TEXTURE_2D);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      this.dirty = false;
      this.uploads++;
    } else {
      cache.bindTexture2D(TEX_UNIT_SKY_NOISE, this.tex);
    }
    return true;
  }

  contextLost(): void { this.tex = null; this.dirty = this.bytes !== null; }

  dispose(gl: WebGL2RenderingContext): void {
    if (this.tex) gl.deleteTexture(this.tex);
    this.tex = null; this.bytes = null; this.dirty = false; this.active = false;
  }
}

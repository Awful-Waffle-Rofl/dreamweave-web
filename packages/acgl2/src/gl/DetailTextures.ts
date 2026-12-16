/**
 * The detail textures of retail's "Environment Detail Textures" option (A4.6): a tiled image multiplied over building shells and env-cell
 * structure, never over landscape (the EoL client forces the landscape pass off, `Render::UpdateFromPreferences` @ 0054d850) or objects.
 *
 * Retail keeps one detail CSurface per kind: `LScape::SetDetailTexturing` @ 00506b40 builds the building surface (terrain_desc list index 1) and
 * the environment surface (index 2) from the region's `detail_tex_gid`, each with its own tiling (`detail_tex_tiling`, read through
 * `LandSurf::GetDetailTiling`; `Render::SetBuildingDetailTiling` / `SetEnvironmentDetailTiling`). `RenderDeviceD3D::DrawBuilding` @ 0059f2a0 and
 * `DrawEnvCell` @ 0059f170 make them the current detail surface; `ACRender::SetDetailSurfaceInternal` @ 006b6280 binds the image with WRAP / WRAP
 * addressing and LINEAR / LINEAR / LINEAR filtering. Here each kind has a slot; two slots naming the same image share one GL texture.
 *
 * The image is plain RGBA8 (no sRGB decode: the D3D pass ran in gamma space) with a full mip chain averaged in gamma space, like every
 * other acgl2 texture. The `mesh` program samples the building slot at TEX_UNIT_DETAIL_BUILDING, the `cell` program the environment slot at
 * TEX_UNIT_DETAIL_ENV. A kind with no image binds null and has tiling 0 (off): the shader never samples it.
 */
import type { GlStateCache } from './GlStateCache.js';
import { buildMipChain, mipLevelCount, mipSize } from './TextureArrays.js';
import { TEX_UNIT_DETAIL_BUILDING, TEX_UNIT_DETAIL_ENV } from './Units.js';

export type DetailKind = 'building' | 'environment';

export interface DetailImage {
  width: number;
  height: number;
  /** RGBA8 bytes, level 0, `width * height * 4`. */
  data: Uint8Array;
}

/** One slot: which image, how often it tiles per texture-coordinate unit. */
export interface DetailSlot {
  /** The SurfaceTexture id the region names (0x05......), for diagnostics and sharing. */
  gid: number;
  /** `detail_tex_tiling`: the detail UV is the surface UV times this. */
  tiling: number;
  /** 'hires': the image is the SurfaceTexture's highres level (Very High); it is kept beside the portal level's image of the same gid while Very High lasts, and freed when both kinds are set back to the portal level. */
  level?: 'hires';
}

interface GlImage {
  gid: number;
  levels: Uint8Array[];
  width: number;
  height: number;
  texture: WebGLTexture | null;
}

export class DetailTextures {
  private readonly images = new Map<number, GlImage>();
  private readonly slots: Record<DetailKind, { image: GlImage | null; tiling: number }> = {
    building: { image: null, tiling: 0 },
    environment: { image: null, tiling: 0 },
  };
  private readonly anisoParam: number;
  private readonly maxAnisotropy: number;
  private wantAniso = 1;
  /** GL textures created so far (tests: two slots naming one image must make one). */
  texturesCreated = 0;

  constructor(private readonly gl: WebGL2RenderingContext, private readonly cache: GlStateCache) {
    const ext = gl.getExtension('EXT_texture_filter_anisotropic') as { TEXTURE_MAX_ANISOTROPY_EXT: number; MAX_TEXTURE_MAX_ANISOTROPY_EXT: number } | null;
    this.anisoParam = ext ? ext.TEXTURE_MAX_ANISOTROPY_EXT : 0;
    this.maxAnisotropy = ext ? Math.max(1, Math.floor(Number(gl.getParameter(ext.MAX_TEXTURE_MAX_ANISOTROPY_EXT)) || 1)) : 1;
  }

  /**
   * Set a kind's detail surface. `image` null (the region names none, or it cannot be decoded) leaves the kind off. The mip chain is built
   * once per distinct `gid` and kept on the CPU so a context restore can upload it again.
   */
  set(kind: DetailKind, slot: DetailSlot | null, image: DetailImage | null): void {
    const s = this.slots[kind];
    if (!slot || !image || !(slot.tiling > 0) || image.data.length !== image.width * image.height * 4) { s.image = null; s.tiling = 0; return; }
    const key = slot.gid + (slot.level === 'hires' ? 0x100000000 : 0);
    let rec = this.images.get(key);
    if (!rec) {
      rec = { gid: slot.gid, levels: buildMipChain(image.data, image.width, image.height), width: image.width, height: image.height, texture: null };
      this.images.set(key, rec);
    }
    s.image = rec;
    s.tiling = slot.tiling;
    if (slot.level !== 'hires') this.dropUnusedHires();
  }

  /** A switch back to the portal level frees the highres images no kind samples any more (their GL textures and CPU mip chains): High holds no Very High memory. */
  private dropUnusedHires(): void {
    for (const [key, rec] of this.images) {
      if (key < 0x100000000 || this.slots.building.image === rec || this.slots.environment.image === rec) continue;
      if (rec.texture) this.gl.deleteTexture(rec.texture);
      this.appliedAniso.delete(rec);
      this.images.delete(key);
    }
  }

  /** Images held (tests: a switch back to the portal level leaves no highres image). */
  get imageCount(): number { return this.images.size; }

  /** The tiling a kind draws with (0 = no detail surface: the kind is off whatever the option says). */
  tiling(kind: DetailKind): number { return this.slots[kind].tiling; }

  /** The size of the image a kind samples (level 0), or null when the kind is off (tests, diagnostics). */
  size(kind: DetailKind): { width: number; height: number } | null { const i = this.slots[kind].image; return i ? { width: i.width, height: i.height } : null; }

  /** The image id a kind uses, or 0 (tests, diagnostics). */
  gid(kind: DetailKind): number { return this.slots[kind].image?.gid ?? 0; }

  /** The GL texture a kind samples (null before `flush` or when the kind is off). */
  texture(kind: DetailKind): WebGLTexture | null { return this.slots[kind].image?.texture ?? null; }

  /** Anisotropy for the detail images, the same level the other textures sample at (1 = isotropic). Applied by the next `flush`. */
  setAnisotropy(level: number): void {
    const n = Math.floor(Number.isFinite(level) ? level : 1);
    this.wantAniso = Math.min(this.maxAnisotropy, Math.max(1, n));
  }

  private appliedAniso = new Map<GlImage, number>();

  /** Create and upload what is missing, then bind each kind's texture to its unit through the cache. Called every frame; no GL when nothing changed. */
  flush(): void {
    const gl = this.gl;
    for (const kind of ['building', 'environment'] as const) {
      const img = this.slots[kind].image;
      if (!img) continue;
      const unit = kind === 'building' ? TEX_UNIT_DETAIL_BUILDING : TEX_UNIT_DETAIL_ENV;
      if (!img.texture) {
        const tex = gl.createTexture();
        this.cache.unpackDefaults();
        this.cache.bindTexture2D(unit, tex);
        gl.texStorage2D(gl.TEXTURE_2D, mipLevelCount(img.width, img.height), gl.RGBA8, img.width, img.height);
        for (let l = 0; l < img.levels.length; l++) {
          const [w, h] = mipSize(img.width, img.height, l);
          gl.texSubImage2D(gl.TEXTURE_2D, l, 0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, img.levels[l]);
        }
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
        this.cache.note(5 + img.levels.length);
        img.texture = tex;
        this.texturesCreated++;
        this.appliedAniso.set(img, 1);
      }
      this.cache.bindTexture2D(unit, img.texture);
      if (this.anisoParam !== 0 && this.appliedAniso.get(img) !== this.wantAniso) {
        this.cache.activeTexture(unit); // the bind above may have been skipped (already bound): texParameter acts on the ACTIVE unit's texture
        gl.texParameterf(gl.TEXTURE_2D, this.anisoParam, this.wantAniso);
        this.cache.note();
        this.appliedAniso.set(img, this.wantAniso);
      }
    }
    // A kind that is off leaves its unit pointing at nothing, so a stale image is never sampled.
    if (!this.slots.building.image) this.cache.bindTexture2D(TEX_UNIT_DETAIL_BUILDING, null);
    if (!this.slots.environment.image) this.cache.bindTexture2D(TEX_UNIT_DETAIL_ENV, null);
  }

  /** The GL context was lost: every texture is gone, the CPU mip chains are kept and the next `flush` uploads them again. */
  contextLost(): void {
    for (const img of this.images.values()) img.texture = null;
    this.appliedAniso.clear();
  }

  dispose(): void {
    for (const img of this.images.values()) if (img.texture) this.gl.deleteTexture(img.texture);
    this.images.clear();
    this.slots.building.image = null; this.slots.environment.image = null;
  }
}

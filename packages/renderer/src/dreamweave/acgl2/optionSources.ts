import type { MipFilter } from '@ac/acgl2';
import type { DatDatabase } from '@ac/dat-parser/DatDatabase.js';
import type { FarLodScheme } from '@ac/world-geom';
import type { DegradeLod } from '../../models/DegradeLod.js';
import type { TextureSamplerPrefs } from '../../models/TextureSamplerPrefs.js';
import type { FrameInputSources } from './frameInput.js';

/**
 * The retail graphics option rows that reach acgl2, as the per-frame answers `FrameInputBuilder` reads. Each is READ LIVE every frame (an option
 * change shows on the next frame, no reload) and allocates nothing. The inventory of every row, with its retail meaning and what acgl2 does with
 * it, is the table in packages/acgl2/README.md ("Graphics options").
 *
 *   Texture Filtering  -> mipFilter, mipBias (and `anisotropy` in frameInput's sources): the sampler state of every texture array.
 *   Environment Texture Detail -> environmentTextureShift: the model / surface arrays' base mip level.
 *   Distant Terrain Detail (DreamWeave tier row) -> farLodScheme: the landscape blocks' LOD bands.
 *   Distant Trees (DreamWeave tier row) -> farSceneryRow: whether trees are drawn past the object ring; the install joins it with the `farScenery` knob.
 *   The graphics preset -> rainDrops: falling rain drops with every preset but Classic (no row of its own); the install joins it with the `rain` knob.
 *   Environment Detail Textures -> detailTexturing: the building and env-cell detail pass (A4.6).
 *   Landscape Detail Textures (1999 only), Multiple Pass Alpha -> carried, not drawn (retail's landscape pass is off in the EoL client; M4).
 * Landscape Draw Distance, Degrade Distance, Adaptive Degrade (+ Bias), Landscape Texture Detail and Screen Brightness reach acgl2 elsewhere
 * (the block feed, `degradeDistance` / `degMul`, `landscapeTexScale`, the page's frame filter); the README table says how.
 */
export interface OptionSources {
  /** Render.TextureFiltering's mip filter (TextureSamplerPrefs.effectiveMipFilter). */
  mipFilter(): MipFilter;
  /** The texture LOD bias: Sharp's -1.4 (TextureSamplerPrefs.mipLodBias; 0 under a fixed era rule). */
  mipBias(): number;
  /** Render.EnvironmentTextureDetail as a power-of-two shift (TextureSamplerPrefs.shiftFor('environment')). */
  environmentTextureShift(): number;
  /** Very High's highres level: the mounted HiFi dat while `TextureSamplerPrefs.usesHighResLevel('environment')` holds, else null (Classic, every other level, or the dat not mounted yet). */
  environmentHighRes(): DatDatabase | null;
  /** The far-terrain LOD scheme in force (the Distant Terrain Detail row through the Classic rule: the landblock events record's `farLodScheme`, written by the far-terrain driver). */
  farLodScheme(): FarLodScheme;
  /** The Distant Trees row through the Classic rule (gfx/farTerrain.ts farSceneryRowOn). */
  farSceneryRow(): boolean;
  /** Whether the preset draws falling rain drops in place of the rain sheets (gfx/rain.ts rainDropsOn). */
  rainDrops(): boolean;
  /**
   * The "Environment Detail Textures" option (`DetailTexturing.isEnabled`: Render.BuildingDetailTextures, `SmartBox::SetDetailTexturing @ 00451df0`, default on in
   * the EoL client). acgl2 draws the region's building and env-cell detail texture with it (A4.6), the same switch that drives three's building / environment
   * detail variants. ONE flag for both kinds, as in retail.
   */
  detailTexturing(): boolean;
  /** The 1999 Landscape Detail Textures box (DetailTexturing.isLandscapeEnabled). Carried, not drawn. */
  landscapeDetailTextures(): boolean;
  /** Render.MultiPassAlpha. PENDING in acgl2. */
  multiPassAlpha(): boolean;
}

/** The live objects the option rows are read from (main.ts passes its own; tests pass the real classes). */
export interface OptionSourceDeps {
  textures: Pick<TextureSamplerPrefs, 'effectiveMipFilter' | 'mipLodBias' | 'shiftFor' | 'usesHighResLevel'>;
  /** The mounted client_highres.dat (null until it is mounted, or when the world's portal is not the shared one). */
  highResDb(): DatDatabase | null;
  detail: { readonly isEnabled: boolean; readonly isLandscapeEnabled: boolean };
  farLodScheme(): FarLodScheme;
  farSceneryRow(): boolean;
  rainDrops(): boolean;
  multiPassAlpha(): boolean;
}

export function acgl2OptionSources(d: OptionSourceDeps): OptionSources {
  return {
    mipFilter: () => d.textures.effectiveMipFilter(),
    mipBias: () => d.textures.mipLodBias,
    environmentTextureShift: () => d.textures.shiftFor('environment'),
    environmentHighRes: () => (d.textures.usesHighResLevel('environment') ? d.highResDb() : null),
    farLodScheme: () => d.farLodScheme(),
    farSceneryRow: () => d.farSceneryRow(),
    rainDrops: () => d.rainDrops(),
    detailTexturing: () => d.detail.isEnabled,
    landscapeDetailTextures: () => d.detail.isLandscapeEnabled,
    multiPassAlpha: () => d.multiPassAlpha(),
  };
}

/** Everything the frame sources read: the live world objects (main.ts passes its own; the tests pass real instances of the same classes). */
export interface Acgl2SourceDeps extends Omit<OptionSourceDeps, 'textures'> {
  /** `eraRules.world.lightPool === 'ac1999'`: the light caps then follow the 1999 rule (as three's `ac1999LightCaps`). */
  ac1999LightPool?: boolean;
  degrade: Pick<DegradeLod, 'bias' | 'effectiveDegradeDistance' | 'objectDistance2dSq' | 'controller'>;
  textures: OptionSourceDeps['textures'] & Pick<TextureSamplerPrefs, 'landscapeMergedSize' | 'effectiveAnisotropy'>;
}

/**
 * The host's complete `FrameInputSources` (minus the scene and camera `installAcgl2` adds): the four rows acgl2 read from the start (Adaptive Degrade, Degrade
 * Distance, Landscape Texture Detail, the anisotropy of Texture Filtering) and the option rows above, in ONE place so a row cannot be left out of main.ts
 * without a type error, and so a test can build the same sources from the real classes.
 */
export function acgl2FrameSources(d: Acgl2SourceDeps): Omit<FrameInputSources, 'camera'> {
  return {
    degMul: () => d.degrade.bias,
    // Retail's object / particle distance cut-offs come from the controller's deg_mul (SetDegradeLevelInternal @ 0054c3c0), never from the bias slider: same values three reads.
    objectDistance2dSq: () => d.degrade.objectDistance2dSq,
    particleDistance2dSq: () => d.degrade.controller.particleDistance2dSq,
    ac1999LightCaps: () => d.ac1999LightPool === true,
    controllerDegMul: () => d.degrade.controller.degMul, // the light caps (max_static_lights / max_dynamic_lights) come from deg_mul too
    degradeDistance: () => d.degrade.effectiveDegradeDistance,
    landscapeTexScale: () => d.textures.landscapeMergedSize() / 512,
    anisotropy: () => d.textures.effectiveAnisotropy(),
    ...acgl2OptionSources(d),
  };
}

/**
 * A character's build as the world reads it: the preview kit's look (`CharacterModelBuilder.buildCharacterLook`) and its Setup model. Until the three mesh builders retired
 * (C14z materials), this handed the look to `SetupModelRenderer.createSetupMeshWithOverrides` and returned the three group; acgl2 draws the look's data, so the harness
 * keeps only the DAT reads (the Setup load) and returns the look with its setup. A test that inspected the group's nodes was retired with the builder.
 */
import type { AppearanceInfo, Gender, Heritage } from '@ac/shared';
import type { CharacterModelBuilder } from '../../packages/renderer/src/models/CharacterModelBuilder.js';
import { PLACEMENT_RESTING } from '../../packages/renderer/src/models/SetupModelGroup.js';
import type { ModelRenderer } from '../../packages/renderer/src/models/ModelRenderer.js';
import type { MaterialFactory } from '../../packages/renderer/src/models/MaterialFactory.js';
import type { TextureManager } from '../../packages/renderer/src/models/TextureManager.js';
import type { SetupModelRenderer } from '../../packages/renderer/src/models/SetupModelRenderer.js';

type Look = NonNullable<ReturnType<CharacterModelBuilder['buildCharacterLook']>>;
export interface CharacterGroup {
  name: string;
  look: Look;
  setup: ReturnType<SetupModelRenderer['loadSetupModel']> | null;
  /** What the retired mesh builder was handed: [setup id, placement, part changes | undefined, texture overrides | undefined, palette colours | undefined]. */
  meshArgs: [number, number, Look['partChanges'] | undefined, Look['perPartTextureOverrides'] | undefined, number[] | undefined];
}

/** What the old three build read besides the Setup: each part's GfxObj, its Surfaces and their textures / palettes. Optional: a test that only needs the look passes none. */
export interface FigureReader { models: ModelRenderer; materials: MaterialFactory; textures: TextureManager }

export function buildCharacterModel(
  builder: CharacterModelBuilder,
  setups: SetupModelRenderer,
  heritage: Heritage,
  gender: Gender,
  appearance: AppearanceInfo,
  /** gmCG3DView::m_alternateSetupID / CharGenState::GetSetupID - a setup other than the sex's (0 = the sex's). */
  setupIdOverride = 0,
  reader?: FigureReader,
): CharacterGroup | null {
  const look = builder.buildCharacterLook(heritage, gender, appearance);
  if (!look) return null;
  const setupId = setupIdOverride || look.setupId;
  const setup = typeof setups.loadSetupModel === 'function' ? setups.loadSetupModel(setupId) : null;
  if (reader && setup) {
    // The DAT reads the retired mesh build made (so a streamed store that lacks one of them still misses here): the part's GfxObj geometry, each Surface, its texture
    // (swapped by the look's per-part texture overrides) and, with a palette, the palette's colours.
    setup.parts.forEach((gid, i) => {
      const gfxId = look.partChanges.get(i) ?? gid;
      reader.models.getGeometry(gfxId);
      for (const sid of reader.models.loadGfxObj(gfxId)?.surfaces ?? []) {
        const surface = reader.materials.getSurface(sid);
        if (!surface || !surface.origTextureId) continue;
        const tex = look.perPartTextureOverrides.get(i)?.get(surface.origTextureId) ?? surface.origTextureId;
        if (look.paletteColors) reader.textures.getRGBAWithPalette(tex, look.paletteColors);
        else reader.textures.getRGBA(tex, surface.origPaletteId || undefined);
      }
    });
  }
  return {
    name: 'player_character', look, setup,
    meshArgs: [setupId, PLACEMENT_RESTING, look.partChanges.size > 0 ? look.partChanges : undefined, look.perPartTextureOverrides.size > 0 ? look.perPartTextureOverrides : undefined, look.paletteColors ?? undefined],
  };
}

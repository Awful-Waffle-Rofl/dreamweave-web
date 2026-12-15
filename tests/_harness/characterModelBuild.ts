/**
 * A character's build as the world reads it: the preview kit's look (`CharacterModelBuilder.buildCharacterLook`) and its Setup model. Until the three mesh builders retired
 * (C14z materials), this handed the look to `SetupModelRenderer.createSetupMeshWithOverrides` and returned the three group; acgl2 draws the look's data, so the harness
 * keeps only the DAT reads (the Setup load) and returns the look with its setup. A test that inspected the group's nodes was retired with the builder.
 */
import type { AppearanceInfo, Gender, Heritage } from '@ac/shared';
import type { CharacterModelBuilder } from '../../packages/renderer/src/models/CharacterModelBuilder.js';
import { PLACEMENT_RESTING } from '../../packages/renderer/src/models/SetupModelGroup.js';
import type { SetupModelRenderer } from '../../packages/renderer/src/models/SetupModelRenderer.js';

type Look = NonNullable<ReturnType<CharacterModelBuilder['buildCharacterLook']>>;
export interface CharacterGroup {
  name: string;
  look: Look;
  setup: ReturnType<SetupModelRenderer['loadSetupModel']> | null;
  /** What the retired mesh builder was handed: [setup id, placement, part changes | undefined, texture overrides | undefined, palette colours | undefined]. */
  meshArgs: [number, number, Look['partChanges'] | undefined, Look['perPartTextureOverrides'] | undefined, number[] | undefined];
}

export function buildCharacterModel(
  builder: CharacterModelBuilder,
  setups: SetupModelRenderer,
  heritage: Heritage,
  gender: Gender,
  appearance: AppearanceInfo,
  /** gmCG3DView::m_alternateSetupID / CharGenState::GetSetupID - a setup other than the sex's (0 = the sex's). */
  setupIdOverride = 0,
): CharacterGroup | null {
  const look = builder.buildCharacterLook(heritage, gender, appearance);
  if (!look) return null;
  const setupId = setupIdOverride || look.setupId;
  const setup = typeof setups.loadSetupModel === 'function' ? setups.loadSetupModel(setupId) : null;
  return {
    name: 'player_character', look, setup,
    meshArgs: [setupId, PLACEMENT_RESTING, look.partChanges.size > 0 ? look.partChanges : undefined, look.perPartTextureOverrides.size > 0 ? look.perPartTextureOverrides : undefined, look.paletteColors ?? undefined],
  };
}

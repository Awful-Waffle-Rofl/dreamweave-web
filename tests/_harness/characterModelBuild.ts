/**
 * The three.js build of a character, as the preview kit's `buildCharacterModel` made it before the front door preview moved to acgl2 (C11b): the builder's look handed to
 * `SetupModelRenderer.createSetupMeshWithOverrides`. The front door no longer builds this (it draws the look's data through acgl2); tests of the world's three build path
 * of a character (the DAT-access probes, the model-build checks) keep exercising it through this helper. No three import here: the group type comes from the renderer.
 */
import type { AppearanceInfo, Gender, Heritage } from '@ac/shared';
import type { CharacterModelBuilder } from '../../packages/renderer/src/models/CharacterModelBuilder.js';
import type { SetupModelRenderer } from '../../packages/renderer/src/models/SetupModelRenderer.js';
import { PLACEMENT_RESTING } from '../../packages/renderer/src/models/SetupModelGroup.js';

export type CharacterGroup = ReturnType<SetupModelRenderer['createSetupMeshWithOverrides']>;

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
  const group = setups.createSetupMeshWithOverrides(
    setupIdOverride || look.setupId,
    PLACEMENT_RESTING,
    look.partChanges.size > 0 ? look.partChanges : undefined,
    look.perPartTextureOverrides.size > 0 ? look.perPartTextureOverrides : undefined,
    look.paletteColors ?? undefined,
  );
  if (group) group.name = 'player_character';
  return group;
}

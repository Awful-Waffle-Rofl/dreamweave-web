/**
 * A character look (`CharacterModelBuilder.buildCharacterLook`) as the figure an acgl2 creature view takes (A4.8c.5): the setup, the ObjDesc's part changes
 * (`create` takes them) and its texture and palette changes (`appearance.set`). Shared by the chargen views and the barber.
 */
import type { CharacterLook } from '../models/CharacterModelBuilder.js';
import type { CreatureFigure } from '../dreamweave/acgl2/creatureViews.js';

/** `setupIdOverride` is gmCG3DView::m_alternateSetupID (0 = the sex's own setup). */
export function lookToFigure(look: CharacterLook, setupIdOverride = 0): CreatureFigure {
  const animPartChanges: Array<{ partIndex: number; partId: number }> = [];
  look.partChanges.forEach((partId, partIndex) => { animPartChanges.push({ partIndex, partId }); });
  return {
    setupId: setupIdOverride || look.setupId,
    desc: { animPartChanges },
    appearance: { perPartTextureOverrides: look.perPartTextureOverrides, paletteColors: look.paletteColors ?? undefined },
  };
}

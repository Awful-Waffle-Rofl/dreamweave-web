/**
 * The install tests were written before the one renderer selector (dreamweave/acgl2/switch.ts `rendererChoice`): `?acgl2=1` switched acgl2 on to the HYBRID frame (three stays in
 * the frame beside it) and `?acgl2threeoff=1` made it the only drawer, while no parameter left it off. Their rigs keep those spellings by handing the install the choice they mean
 * and whether it starts on. Nothing here is how a page decides: the page asks `rendererChoice`, tested in verify-acgl2-renderer-selector.ts. The three-in-the-frame start exists only in these rigs (no page, no build and no URL can ask for it) and goes with the three code.
 */
import type { RendererChoice } from '../../packages/renderer/src/dreamweave/acgl2/switch.ts';

const TRUE_WORD = /^(1|true|on|yes)$/i;

/** The `choice` and `startEnabled` install deps for the pre-selector spelling `search`. */
export function legacyInstall(search: string): { choice: RendererChoice; startEnabled: boolean } {
  const q = new URLSearchParams(search);
  const off = TRUE_WORD.test(q.get('acgl2threeoff') ?? '');
  return {
    choice: { renderer: 'acgl2', threeOff: off },
    startEnabled: TRUE_WORD.test(q.get('acgl2') ?? ''),
  };
}

/**
 * gfx-ab rows for the bloom's reach (owner report 2026-12-02: the near ground shook while the player stood still on Medium and
 * High). The two widest blur levels spread every bright source across most of the frame, so a flickering flame or portal moved
 * the halo under the whole view by a fraction of an 8-bit step each frame, which the output's rounding turned into flips that
 * follow the ground texture (post/bloom.ts, BLOOM_LEVEL_WEIGHTS). The fix drops those two levels.
 *
 * Every row is report-only: they are the halo look review (each source with the short reach against the wide one,
 * `+bloomReach=0`, in the same page task, on Medium and High and with bloom alone), not a pass/fail gate. The scenes are
 * skybright's light sources (a bonfire at night, the Holtburg portal, the low sun) plus the owner's Holtburg view toward the
 * horizon.
 */
import type { SceneDef } from '../gfx-ab-lib.ts';
import { HOLTBURG_NOON_HORIZON, SOURCE_SKY_SCENES } from './skybright.ts';
import type { GfxExpectRow, GfxExpectTable } from './types.ts';

const SCENES: readonly SceneDef[] = [...SOURCE_SKY_SCENES, HOLTBURG_NOON_HORIZON];

export const BLOOMREACH_TABLE: GfxExpectTable = {
  id: 'bloomreach',
  scenes: SCENES,
  rows: SCENES.flatMap((sc): GfxExpectRow[] => [
    { scene: sc.name, a: 'high+bloomReach=0', b: 'high', expect: 'any', note: 'High: the wide reach against the short one' },
    { scene: sc.name, a: 'medium+bloomReach=0', b: 'medium', expect: 'any', note: 'Medium: the wide reach against the short one' },
    { scene: sc.name, a: 'fx:bloom+bloomReach=0', b: 'fx:bloom', expect: 'any', note: 'bloom alone: the wide reach against the short one' },
    { scene: sc.name, a: 'fx:none', b: 'fx:bloom', expect: 'any', note: 'the halo itself (bloom alone against no effect)' },
  ]),
};

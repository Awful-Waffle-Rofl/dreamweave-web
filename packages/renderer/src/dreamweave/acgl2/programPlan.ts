/**
 * Which feature programs the current graphics settings will draw with (`Acgl2.prepare`): read from the settings themselves, not from the per-frame records, because no
 * frame hook has run under the portal tunnel's cover. A field that guesses wrong costs time only: the frame that needs a program still compiles it.
 */
import type { ProgramPlan } from '@ac/acgl2';
import { GRASS_DEFAULTS, GRASS_DEFAULT_STYLE, grassInputForStyle, grassProgramMask, type GrassInput } from '@ac/acgl2/grass/contract.js';
import { waterLevelOf } from '@ac/world-geom/records/water.js';
import type { GfxEffects } from '../gfx/contract.js';
import { enhancedActive } from './detailFadeHost.js';
import { softGlowOn } from './softGlowHost.js';
import { farSceneryInput, rainInput, type Acgl2Handle } from './switch.js';

export function programPlan(effects: Readonly<Partial<GfxEffects>>, knobs: Pick<Acgl2Handle['knobs'], 'grass' | 'grassStyle' | 'grassShadow' | 'farScenery' | 'rain'>, farSceneryRow: boolean, rainDrops: boolean): ProgramPlan {
  const e = effects as Readonly<GfxEffects>;
  const grass = knobs.grass === null ? e.grass === true : knobs.grass !== false;
  let planned: ProgramPlan['grass'] = null;
  if (grass) {
    const input: GrassInput = { ...GRASS_DEFAULTS, timeSec: 0 };
    const style = knobs.grassStyle;
    grassInputForStyle(style === null || !Number.isInteger(style) ? GRASS_DEFAULT_STYLE : style, input);
    planned = { programs: grassProgramMask(input), receiver: knobs.grassShadow ?? e.shadows === true };
  }
  return { sway: e.foliage === true, detailFade: enhancedActive(e), softGlow: softGlowOn(e), water: waterLevelOf(e), grass: planned, godRays: e.godRays === true, ...(farSceneryInput(knobs.farScenery, farSceneryRow) !== null ? { farScenery: true } : {}), ...(rainInput(knobs.rain, rainDrops) !== null ? { rain: true } : {}) };
}

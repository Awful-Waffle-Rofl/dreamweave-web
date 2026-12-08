/**
 * DreamWeave perf (perf-lab lead 4, `?lodfast=`, default on in DreamWeave): DegradeLod.updateParts tests each object once
 * per frame and evaluates its parts only when one of them could change level (models/DegradeLod.ts, the grouped path).
 * A leaf module: the switch and its live override only.
 */
import { pagePerfSwitch } from './perfSwitch.js';

/** DreamWeave default. `?lodfast=0` turns it off on every build. */
export const LOD_FAST_DREAMWEAVE_DEFAULT = true;
const lodFastPage: () => boolean = pagePerfSwitch('lodfast', LOD_FAST_DREAMWEAVE_DEFAULT);
let override: boolean | null = null;

/** acDebug live toggle: true / false force the switch, null hands it back to the page switch. */
export function setLodFastOverride(on: boolean | null): void { override = on; }
export function lodFastOverride(): boolean | null { return override; }
export function lodFastOn(): boolean { return override ?? lodFastPage(); }

/** Counters since the last acDebug report: parts the grouped path left alone (their object could not change level) and parts evaluated. */
export const lodFastStats = { skipped: 0, evaluated: 0 };

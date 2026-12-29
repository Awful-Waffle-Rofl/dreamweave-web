/**
 * DreamWeave perf (real bounds for the landscape cells, `?cellbounds=0` off): acgl2's per-frame visibility pass tested every 24 m cell as a sphere padded by
 * 128 m, so nearly every cell passed and its parts were tested one by one. With this on it also tests a box around the parts actually filed in the cell
 * (packages/acgl2/src/world/CellBounds.ts) and skips the cell, or the whole block's cells, when the box is off screen. The draw lists do not change.
 */
import { pagePerfSwitch } from './perfSwitch.js';

export const CELL_BOUNDS_DREAMWEAVE_DEFAULT = true;
const page: () => boolean = pagePerfSwitch('cellbounds', CELL_BOUNDS_DREAMWEAVE_DEFAULT);
let override: boolean | null = null;

/** acDebug live toggle: true / false force the switch, null hands it back to the page switch. */
export function setCellBoundsOverride(on: boolean | null): void { override = on; }
export function cellBoundsOverride(): boolean | null { return override; }
export function cellBoundsOn(): boolean { return override ?? page(); }

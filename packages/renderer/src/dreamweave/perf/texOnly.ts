/**
 * DreamWeave perf (the three-texonly patch, tools/lib/three-texonly.ts): the page switch that turns the patched three's texture-only material rebind on.
 *
 * three r186 refreshes every uniform of a material whenever the material id changes between draws. The build patches three.module.js so that, behind
 * `renderer.textureOnlySwitch`, a switch that only changes textures uploads just the sampler uniforms (docs/perf-lab.md section 6). The patch is compiled
 * into every build and does nothing until a renderer's flag is set; this file sets it.
 *
 *   `?texonly=` is read once, like every perf switch (perfSwitch.ts):
 *     0 / false / off / no    off on every build
 *     1 / true / on / yes     on, only where URL overrides are honoured (a dev server or a VITE_ACJS_URL_OVERRIDES=1 build)
 *     verify                  on, plus the patch's verify mode: three's full path runs for every draw the patch would have skipped and the contract is
 *                             checked (renderer.textureOnlyStats.violations); only where URL overrides are honoured. It is a measurement mode, slower.
 *     otherwise               TEX_ONLY_DREAMWEAVE_DEFAULT, which stays false until the live A/B has passed.
 *   Only the DreamWeave edition ever turns it on. If the switch asks for it and the bundle's three is not patched, one console warning says so and nothing
 *   else happens (the renderer is plain three).
 *
 * The A/B tooling toggles it at run time through `acDebug.setTexOnly(mode)` and reads `acDebug.texOnly()`.
 */
import { isDreamWeave } from '../edition.js';
import { urlOverridesEnabled } from '../../config/urlOverrides.js';
import { perfSwitchOn, pagePerfSwitch } from './perfSwitch.js';

/** Off until the live A/B (perf-ablate three.texonly) has passed. */
export const TEX_ONLY_DREAMWEAVE_DEFAULT = false;

export type TexOnlyMode = 'off' | 'on' | 'verify';

export interface TexOnlyInputs { search: string; dreamWeave: boolean; urlOverrides: boolean; dreamWeaveDefault: boolean }

/** The mode these inputs ask for (pure: the tests call it). Upstream never turns the patch on. */
export function texOnlyMode(i: TexOnlyInputs): TexOnlyMode {
  if (!i.dreamWeave) return 'off';
  const raw = new URLSearchParams(i.search).get('texonly');
  if (raw !== null && raw.toLowerCase() === 'verify' && i.urlOverrides) return 'verify';
  return perfSwitchOn('texonly', i) ? 'on' : 'off';
}

/** The renderer's patch surface (tools/lib/three-texonly-runtime.js __toInit); absent on an unpatched three. */
export interface TexOnlyRenderer {
  textureOnlySwitch?: boolean;
  textureOnlyVerify?: boolean;
  textureOnlyStats?: { skipped: number; full: number; eligibleVerified: number; violations: number; reasons: Record<string, number>; log: unknown[] };
  resetTextureOnlyStats?: () => void;
}

/** Whether this renderer's three carries the patch. */
export function texOnlyPatched(r: TexOnlyRenderer): boolean {
  return typeof r.textureOnlySwitch === 'boolean' && typeof r.resetTextureOnlyStats === 'function';
}

let warned = false;
/** Tests: forget that the warning was given. */
export function resetTexOnlyWarning(): void { warned = false; }

/**
 * Put the renderer in `mode`. Answers whether the patch is there. An unpatched three with mode other than `off` warns once and is left alone; `off`
 * on an unpatched three does nothing and says nothing.
 */
export function setTexOnlyMode(r: TexOnlyRenderer, mode: TexOnlyMode, warn: (msg: string) => void = (m) => console.warn(m)): boolean {
  if (!texOnlyPatched(r)) {
    if (mode !== 'off' && !warned) { warned = true; warn('texonly: the three.js in this bundle is not patched (tools/lib/three-texonly.ts did not run); the switch does nothing'); }
    return false;
  }
  r.textureOnlySwitch = mode !== 'off';
  r.textureOnlyVerify = mode === 'verify';
  return true;
}

/** What the page's URL and edition ask for, read once. */
export const texOnlyOn: () => boolean = pagePerfSwitch('texonly', TEX_ONLY_DREAMWEAVE_DEFAULT);
let pageMode: TexOnlyMode | null = null;
export function pageTexOnlyMode(): TexOnlyMode {
  pageMode ??= texOnlyMode({
    search: typeof location !== 'undefined' ? location.search : '',
    dreamWeave: isDreamWeave(),
    urlOverrides: urlOverridesEnabled(),
    dreamWeaveDefault: TEX_ONLY_DREAMWEAVE_DEFAULT,
  });
  return pageMode;
}

/** Where the renderer is created: apply the page's mode. A page that asks for nothing (the default) touches nothing. */
export function applyPageTexOnly(r: TexOnlyRenderer): void {
  const mode = pageTexOnlyMode();
  if (mode !== 'off') setTexOnlyMode(r, mode);
}

export interface TexOnlyReport {
  patched: boolean;
  mode: TexOnlyMode;
  skipped: number; full: number; eligibleVerified: number; violations: number;
  reasons: Record<string, number>;
  log: unknown[];
}

/** `acDebug.texOnly()`: the mode in force and the patch's counters (zeros on an unpatched three). Pass `reset` to zero the counters after reading them. */
export function texOnlyReport(r: TexOnlyRenderer, reset = false): TexOnlyReport {
  if (!texOnlyPatched(r)) return { patched: false, mode: 'off', skipped: 0, full: 0, eligibleVerified: 0, violations: 0, reasons: {}, log: [] };
  const s = r.textureOnlyStats!;
  const out: TexOnlyReport = {
    patched: true, mode: r.textureOnlySwitch ? (r.textureOnlyVerify ? 'verify' : 'on') : 'off',
    skipped: s.skipped, full: s.full, eligibleVerified: s.eligibleVerified, violations: s.violations, reasons: { ...s.reasons }, log: s.log.slice(0, 20),
  };
  if (reset) r.resetTextureOnlyStats!();
  return out;
}

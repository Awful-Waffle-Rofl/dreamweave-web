/**
 * Enhanced Graphics: the settings store (Phase 0 track 2). Implements GfxController (contract.ts).
 *
 * - The player's choice (`chosen`) and per-effect overrides persist in localStorage under GFX_STORAGE_KEY.
 * - `active` is what renders now: `chosen`, or lower after the frame-time controller sheds. Never persisted.
 * - Effects in force = the active preset's defaults + the overrides, and all false while active is 'classic'.
 * - A software renderer (SwiftShader, llvmpipe, Basic Render Driver) pins everything to classic: the chosen
 *   preset reads 'classic', every setter and shed/restore does nothing, and nothing is written. The flag is
 *   the capability probe's `softwareGpu` (boot/Capability.ts), injected as `isSoftware` by the install code.
 * - Every storage access is wrapped; unreadable or invalid storage means classic with no overrides.
 */
import { GFX_PRESET_ORDER, NO_EFFECTS, type GfxController, type GfxEffects, type GfxPreset, type GfxState } from './contract.js';

export const GFX_STORAGE_KEY = 'dw.gfx.v1';

/** The reason the setting shows when it is pinned to Classic. */
export const GFX_SOFTWARE_REASON = 'Needs a graphics card';

const EFFECT_KEYS = Object.keys(NO_EFFECTS) as Array<keyof GfxEffects>;

const LOW: Array<keyof GfxEffects> = ['hemi', 'grade', 'aniso'];
const MEDIUM: Array<keyof GfxEffects> = [...LOW, 'ao', 'bloom', 'lights'];
const HIGH: Array<keyof GfxEffects> = [...MEDIUM, 'shadows', 'smoothing'];

/** The effects a preset turns on before any override. */
export function presetEffects(p: GfxPreset): Readonly<GfxEffects> {
  const on = p === 'low' ? LOW : p === 'medium' ? MEDIUM : p === 'high' ? HIGH : [];
  const e: GfxEffects = { ...NO_EFFECTS };
  for (const k of on) e[k] = true;
  return Object.freeze(e);
}

export interface GfxSettingsDeps {
  /** The store; null or absent means none (a blocked storage). Default: window.localStorage. */
  storage?: Storage | null;
  /** True when the browser renders in software. Read on every call. Default: never. */
  isSoftware?: () => boolean;
}

interface Stored { chosen: GfxPreset; overrides: Partial<GfxEffects> }

const CLASSIC_STORED = (): Stored => ({ chosen: 'classic', overrides: {} });

function defaultStorage(): Storage | null {
  try { return typeof localStorage === 'undefined' ? null : localStorage; } catch { return null; }
}

export function parseStored(raw: string | null | undefined): Stored {
  if (!raw) return CLASSIC_STORED();
  try {
    const o: unknown = JSON.parse(raw);
    if (typeof o !== 'object' || o === null || Array.isArray(o)) return CLASSIC_STORED();
    const r = o as { chosen?: unknown; overrides?: unknown };
    if (typeof r.chosen !== 'string' || !GFX_PRESET_ORDER.includes(r.chosen as GfxPreset)) return CLASSIC_STORED();
    const overrides: Partial<GfxEffects> = {};
    if (r.overrides !== undefined) {
      if (typeof r.overrides !== 'object' || r.overrides === null || Array.isArray(r.overrides)) return CLASSIC_STORED();
      for (const [k, v] of Object.entries(r.overrides as Record<string, unknown>)) {
        if (!EFFECT_KEYS.includes(k as keyof GfxEffects) || typeof v !== 'boolean') return CLASSIC_STORED();
        overrides[k as keyof GfxEffects] = v;
      }
    }
    return { chosen: r.chosen as GfxPreset, overrides };
  } catch {
    return CLASSIC_STORED();
  }
}

export function createGfxSettings(deps: GfxSettingsDeps = {}): GfxController {
  const storage = deps.storage === undefined ? defaultStorage() : deps.storage;
  const isSoftware = deps.isSoftware ?? (() => false);
  const pinned = (): boolean => { try { return isSoftware() === true; } catch { return false; } };

  let stored: Stored;
  try { stored = parseStored(storage?.getItem(GFX_STORAGE_KEY)); } catch { stored = CLASSIC_STORED(); }
  let chosen: GfxPreset = stored.chosen;
  let active: GfxPreset = chosen;
  let overrides: Partial<GfxEffects> = { ...stored.overrides };
  const listeners = new Set<(s: GfxState) => void>();

  const snapshot = (): GfxState => {
    if (pinned()) return { chosen: 'classic', active: 'classic', effects: NO_EFFECTS };
    const effects: GfxEffects = active === 'classic' ? { ...NO_EFFECTS } : { ...presetEffects(active), ...overrides };
    return { chosen, active, effects: Object.freeze(effects) };
  };
  const keyOf = (s: GfxState): string => `${s.chosen}|${s.active}|${EFFECT_KEYS.map((k) => (s.effects[k] ? 1 : 0)).join('')}`;

  const persist = (): void => {
    try { storage?.setItem(GFX_STORAGE_KEY, JSON.stringify({ chosen, overrides })); } catch { /* storage blocked: this page only */ }
  };
  /** Run a mutation; notify only if the visible state changed. */
  const change = (mutate: () => void): boolean => {
    const before = keyOf(snapshot());
    mutate();
    const after = snapshot();
    if (keyOf(after) === before) return false;
    for (const fn of [...listeners]) { try { fn(after); } catch { /* a bad listener must not break the others */ } }
    return true;
  };

  return {
    get: snapshot,
    subscribe(fn) {
      listeners.add(fn);
      return () => { listeners.delete(fn); };
    },
    setPreset(p, opts) {
      if (pinned() || !GFX_PRESET_ORDER.includes(p)) return;
      change(() => { chosen = p; active = p; });
      if (opts?.persist !== false) persist();
    },
    setEffects(patch, opts) {
      if (pinned()) return;
      change(() => {
        const next = { ...overrides };
        for (const k of EFFECT_KEYS) { const v = patch[k]; if (typeof v === 'boolean') next[k] = v; }
        overrides = next;
      });
      if (opts?.persist !== false) persist();
    },
    shed() {
      if (pinned()) return false;
      // Floor is 'low', never 'classic': Low costs next to nothing, and dropping to Classic would
      // re-key every retail material's program (a compile hitch) on a machine already struggling.
      const i = GFX_PRESET_ORDER.indexOf(active);
      if (i <= GFX_PRESET_ORDER.indexOf('low')) return false;
      return change(() => { active = GFX_PRESET_ORDER[i - 1]; });
    },
    restore() {
      if (pinned()) return false;
      if (GFX_PRESET_ORDER.indexOf(active) >= GFX_PRESET_ORDER.indexOf(chosen)) return false;
      return change(() => { active = GFX_PRESET_ORDER[GFX_PRESET_ORDER.indexOf(active) + 1]; });
    },
  };
}

/** Phase 0 gate: the options row shows only when the page URL carries a `gfx` query parameter. */
export function gfxUiEnabled(url: string | URL | null | undefined): boolean {
  if (!url) return false;
  try { return new URL(String(url), 'http://x.invalid/').searchParams.has('gfx'); } catch { return false; }
}

/**
 * Enhanced Graphics: supersampling (prototype, 2026-12-02). "Supersampling: Off / 1.5x / 2x", Enhanced presets only.
 *
 * Why: tree foliage edges are one-pixel stair steps from a hard alpha test of a detailed mask at about one texel per
 * pixel; texture resolution and mip choice were ruled out on the GPU, so more samples per pixel is the lever.
 *
 * How (GfxPipeline.ts, "Supersampling"): the pipeline draws the world into its scene target at `scale` x the drawing
 * buffer (MSAA as before), then one full-screen draw box-filters it down to a target at the drawing-buffer size, and
 * everything after that (AO, bloom, grade, the composite) runs at the normal size exactly as without supersampling.
 * The canvas, its CSS size, the renderer's pixel ratio and the DOM HUD do not change. Off (and Classic) never reach
 * any of this: the pipeline then draws exactly as before.
 *
 * Frame-time shed (scene/DynamicResolution.ts, install.ts): supersampling is the FIRST thing shed (2x -> 1.5x -> off),
 * before any preset step and before the pixel ratio goes below full, and it restores LAST (after every preset step).
 * While dynamic resolution holds the ratio below full, supersampling is off whatever the setting says.
 *
 * The setting persists in its own localStorage key, so the shared GfxController contract (contract.ts) and its stored
 * form are untouched; `supersampleFor(controller)` finds the one store that belongs to a controller.
 */
import { GFX_PRESET_ORDER, type GfxController, type GfxPreset } from './contract.js';

export type SupersampleSetting = 'off' | '1.5x' | '2x';

/** Lowest to highest. Index = level; a shed steps one level down. */
export const SUPERSAMPLE_SETTINGS: readonly SupersampleSetting[] = ['off', '1.5x', '2x'];

/** The scale of each level (index = level). */
export const SUPERSAMPLE_SCALES: readonly number[] = [1, 1.5, 2];

export const SUPERSAMPLE_LABELS: Readonly<Record<SupersampleSetting, string>> = { off: 'Off', '1.5x': '1.5x', '2x': '2x' };

export const SUPERSAMPLE_ROW_LABEL = 'Supersampling';

/** Why the row cannot be changed while the chosen preset is Classic. */
export const SUPERSAMPLE_CLASSIC_REASON = 'Enhanced presets only';

/** Appended to the row's current value when this screen draws less than the setting (SupersampleControl.capped). */
export const SUPERSAMPLE_CAPPED_SUFFIX = ' (capped)';

export const SUPERSAMPLE_STORAGE_KEY = 'dw.gfx.ss.v1';

/**
 * The most pixels a supersampled scene target may have: 3840 x 2160, which is exactly 2x at 1920 x 1080. A larger
 * buffer (a 1440p screen, or any dpr-2 screen) gets the largest scale that fits, and none when 1x already exceeds it.
 * At 4x MSAA a HalfFloat target of this size is about 470 MiB, so the cap is what keeps 2x from exhausting a GPU.
 */
export const SUPERSAMPLE_MAX_PIXELS = 3840 * 2160;

/** Scales are kept to this step after the pixel cap, so the target is never reallocated for an invisible change. */
export const SUPERSAMPLE_QUANTUM = 0.05;

/** A capped scale below this is not worth its cost: the pipeline draws at 1x. */
export const SUPERSAMPLE_MIN_USEFUL = 1.25;

export function supersampleLevel(s: SupersampleSetting): number {
  const i = SUPERSAMPLE_SETTINGS.indexOf(s);
  return i < 0 ? 0 : i;
}

export interface SupersampleInputs {
  /** The setting in force (the player's, or a tool's unpersisted one). */
  setting: SupersampleSetting;
  /** Levels the frame-time controller has shed (0 = none). */
  shedSteps: number;
  /** GfxState.active: Classic draws no pipeline at all. */
  activePreset: GfxPreset;
  /** Dynamic resolution is at full (or off). False while it holds the pixel ratio below the device ratio. */
  resolutionFull: boolean;
}

/** The scale asked for: 1 (off), 1.5 or 2, before the pipeline's own caps (pipelineSupersampleScale). */
export function supersampleScale(i: SupersampleInputs): number {
  if (i.activePreset === 'classic' || !i.resolutionFull) return 1;
  const level = Math.max(0, supersampleLevel(i.setting) - Math.max(0, Math.floor(i.shedSteps)));
  return SUPERSAMPLE_SCALES[level];
}

/**
 * The scale the pipeline draws at, for a drawing buffer of `width` x `height`: 1 when the context has no MSAA (a
 * software renderer, contextAntialias() false), else the asked scale capped so the target holds at most `maxPixels`
 * and neither side exceeds `maxDim`, quantized down to SUPERSAMPLE_QUANTUM, and 1 when that leaves less than
 * SUPERSAMPLE_MIN_USEFUL.
 */
export function pipelineSupersampleScale(
  requested: number, antialias: boolean, width: number, height: number,
  maxPixels: number = SUPERSAMPLE_MAX_PIXELS, maxDim: number = Infinity,
): number {
  if (!antialias || !(requested > 1)) return 1;
  const w = Math.max(1, width), h = Math.max(1, height);
  let s = Math.min(requested, Math.sqrt(maxPixels / (w * h)), maxDim / w, maxDim / h);
  if (s < requested) s = Math.floor(s / SUPERSAMPLE_QUANTUM + 1e-9) * SUPERSAMPLE_QUANTUM;
  return s >= SUPERSAMPLE_MIN_USEFUL ? s : 1;
}

/** The scene target's size at `scale` (never below the drawing buffer). */
export function supersampleTargetSize(width: number, height: number, scale: number): { width: number; height: number } {
  if (!(scale > 1)) return { width, height };
  return { width: Math.max(width, Math.floor(width * scale)), height: Math.max(height, Math.floor(height * scale)) };
}

/**
 * The downsample's weights along one axis (TS reference of the GLSL in downsampleFragment): output pixel `i` covers
 * source span [i * ratio, (i + 1) * ratio), and each source texel it touches weighs its overlap with that span (an
 * area-weighted box filter). At ratio 2 that is exactly texels 2i and 2i+1 at weight 1. Returns [texel, weight] pairs.
 */
export function downsampleWeights(i: number, ratio: number): Array<[number, number]> {
  const p0 = i * ratio, p1 = p0 + ratio;
  const out: Array<[number, number]> = [];
  const first = Math.floor(p0);
  for (let k = 0; k < DOWNSAMPLE_TAPS; k++) {
    const t = first + k;
    const w = Math.min(t + 1, p1) - Math.max(t, p0);
    if (w > 0) out.push([t, w]);
  }
  return out;
}

/** Taps per axis: a span of at most 3 texels touches at most 4 (supports ratios up to 3; the setting tops out at 2). */
export const DOWNSAMPLE_TAPS = 4;

/**
 * The downsample: an area-weighted box filter from the supersampled scene colour (`dwSsSrc`) to a target of
 * `dwSsDst` pixels. Values are copied as stored (display-encoded, like the MSAA resolve averages them); alpha is 1.
 */
export function downsampleFragment(): string {
  return `
precision highp float;
uniform sampler2D dwSsSrc;
uniform vec2 dwSsDst;
out highp vec4 pc_fragColor;
void main() {
	ivec2 srcSize = textureSize( dwSsSrc, 0 );
	vec2 ratio = vec2( srcSize ) / dwSsDst;
	vec2 p0 = floor( gl_FragCoord.xy ) * ratio;
	vec2 p1 = p0 + ratio;
	ivec2 first = ivec2( floor( p0 ) );
	vec3 acc = vec3( 0.0 );
	float wsum = 0.0;
	for ( int j = 0; j < ${DOWNSAMPLE_TAPS}; j++ ) {
		float y = float( first.y + j );
		float wy = min( y + 1.0, p1.y ) - max( y, p0.y );
		if ( wy <= 0.0 ) continue;
		for ( int i = 0; i < ${DOWNSAMPLE_TAPS}; i++ ) {
			float x = float( first.x + i );
			float wx = min( x + 1.0, p1.x ) - max( x, p0.x );
			if ( wx <= 0.0 ) continue;
			ivec2 t = clamp( ivec2( first.x + i, first.y + j ), ivec2( 0 ), srcSize - 1 );
			acc += texelFetch( dwSsSrc, t, 0 ).rgb * ( wx * wy );
			wsum += wx * wy;
		}
	}
	pc_fragColor = vec4( acc / max( wsum, 1e-6 ), 1.0 );
}`;
}

/** The setting store and its frame-time shed state. */
export interface SupersampleControl {
  /** The setting in force. */
  get(): SupersampleSetting;
  /** What storage holds (the player's choice). */
  saved(): SupersampleSetting;
  /** Change the setting; persists unless `persist: false` (tools). A change clears any shed. */
  set(s: SupersampleSetting, opts?: { persist?: boolean }): void;
  /** Levels shed now. */
  readonly shedSteps: number;
  /** The scale asked for (supersampleScale) with this store's state. */
  scale(resolutionFull: boolean): number;
  /**
   * Shed until the DRAWN scale (through the cap, setCap) goes down: levels the cap already clamps to the same drawn
   * scale are skipped. False when no level lowers it (off, fully shed, capped to 1, or Classic active), so the frame
   * shed goes on to a preset step instead of a step that changes nothing (which DynamicResolution would read as a
   * shed without gain and answer by locking every shed for NO_GAIN_MS).
   */
  shed(): boolean;
  /** Restore up to the first level whose drawn scale is higher. False when none is shed (or none would draw higher). */
  restore(): boolean;
  /** Shed every level (dynamic resolution is taking the ratio below full: supersampling then comes back last). */
  shedAll(): void;
  /** The pipeline's cap: the scale it would actually draw for an asked one (null: draws what is asked). */
  setCap(cap: ((asked: number) => number) | null): void;
  /** The setting's own scale is more than the pipeline would draw for it on this screen. */
  capped(): boolean;
  /** The controller's preset state (install.ts follow): a player pick clears the shed. */
  notePreset(chosen: GfxPreset, active: GfxPreset): void;
  /** True while the frame shed restores a PRESET step (composeFrameShed): that rise is not a player pick. */
  presetRestoring: boolean;
}

export interface SupersampleDeps {
  /** Default window.localStorage; null = none. */
  storage?: Storage | null;
  /** The active preset (default: classic, i.e. never in force). */
  activePreset?: () => GfxPreset;
}

export function parseSupersample(raw: string | null | undefined): SupersampleSetting {
  if (!raw) return 'off';
  try {
    const o: unknown = JSON.parse(raw);
    const s = typeof o === 'object' && o !== null ? (o as { setting?: unknown }).setting : undefined;
    return typeof s === 'string' && SUPERSAMPLE_SETTINGS.includes(s as SupersampleSetting) ? (s as SupersampleSetting) : 'off';
  } catch { return 'off'; }
}

function defaultStorage(): Storage | null {
  try { return typeof localStorage === 'undefined' ? null : localStorage; } catch { return null; }
}

export function createSupersampleControl(deps: SupersampleDeps = {}): SupersampleControl {
  const storage = deps.storage === undefined ? defaultStorage() : deps.storage;
  const active = deps.activePreset ?? ((): GfxPreset => 'classic');
  let savedSetting: SupersampleSetting;
  try { savedSetting = parseSupersample(storage?.getItem(SUPERSAMPLE_STORAGE_KEY)); } catch { savedSetting = 'off'; }
  let live = savedSetting;
  let shedSteps = 0;
  let cap: (asked: number) => number = (a) => a;
  let last: { chosen: GfxPreset; active: GfxPreset } | null = null;
  const level = (): number => supersampleLevel(live);
  /** The scale drawn with `steps` levels shed (Classic: 1). */
  const drawnAt = (steps: number): number => {
    if (active() === 'classic') return 1;
    const asked = SUPERSAMPLE_SCALES[Math.max(0, level() - steps)];
    try { return asked > 1 ? cap(asked) : 1; } catch { return asked; }
  };
  const store: SupersampleControl = {
    presetRestoring: false,
    get: () => live,
    saved: () => savedSetting,
    set(s, opts) {
      if (!SUPERSAMPLE_SETTINGS.includes(s)) return;
      live = s;
      shedSteps = 0;
      if (opts?.persist !== false) {
        savedSetting = s;
        try { storage?.setItem(SUPERSAMPLE_STORAGE_KEY, JSON.stringify({ setting: s })); } catch { /* storage blocked: this page only */ }
      }
    },
    get shedSteps() { return shedSteps; },
    scale: (resolutionFull) => supersampleScale({ setting: live, shedSteps, activePreset: active(), resolutionFull }),
    shed() {
      const now = drawnAt(shedSteps);
      for (let k = shedSteps + 1; k <= level(); k++) {
        if (drawnAt(k) < now) { shedSteps = k; return true; }
      }
      return false;
    },
    restore() {
      if (shedSteps <= 0) return false;
      const now = drawnAt(shedSteps);
      for (let k = shedSteps - 1; k >= 0; k--) {
        if (drawnAt(k) > now) { shedSteps = k; return true; }
      }
      shedSteps = 0; // nothing above draws higher on this screen: the shed state is moot
      return false;
    },
    shedAll() { shedSteps = level(); },
    setCap(c) { cap = c ?? ((a) => a); },
    capped() {
      const asked = SUPERSAMPLE_SCALES[level()];
      if (!(asked > 1)) return false;
      try { return cap(asked) < asked; } catch { return false; }
    },
    notePreset(chosen, act) {
      const prev = last;
      last = { chosen, active: act };
      if (!prev) return;
      const rose = GFX_PRESET_ORDER.indexOf(act) > GFX_PRESET_ORDER.indexOf(prev.active);
      if (chosen !== prev.chosen || (rose && !store.presetRestoring)) shedSteps = 0;
    },
  };
  return store;
}

const stores = new WeakMap<GfxController, SupersampleControl>();

/**
 * The supersampling store that belongs to `controller`, created on first use (its active preset is the controller's;
 * install.ts feeds it the controller's states through notePreset, inside its own subscription). install.ts and the Options row both reach
 * it this way, so main.ts and GameUI need no new wiring. `deps.storage` is read only on creation (tests).
 */
export function supersampleFor(controller: GfxController, deps: Pick<SupersampleDeps, 'storage'> = {}): SupersampleControl {
  let s = stores.get(controller);
  if (!s) {
    s = createSupersampleControl({ ...deps, activePreset: () => controller.get().active });
    stores.set(controller, s);
  }
  return s;
}

/**
 * The frame-time shed DynamicResolution asks (SceneManager.frameShed): supersampling first (only while resolution is
 * full, where it is in force), then the preset; restore in the opposite order, so supersampling comes back last.
 */
export function composeFrameShed(
  ss: Pick<SupersampleControl, 'shed' | 'restore' | 'presetRestoring'>, controller: Pick<GfxController, 'shed' | 'restore'>, resolutionFull: () => boolean,
): { shed(): boolean; restore(): boolean } {
  const restorePreset = (): boolean => {
    ss.presetRestoring = true;
    try { return controller.restore(); } finally { ss.presetRestoring = false; }
  };
  return {
    shed: () => (resolutionFull() && ss.shed()) || controller.shed(),
    restore: () => restorePreset() || ss.restore(),
  };
}

/**
 * The scale the pipeline asks the store for each frame. Below full resolution supersampling is not in force, and it
 * is marked fully shed, so it comes back only through the frame shed's restore, after every preset step (and the
 * ratio is back at full before any restore is asked at all).
 */
export function askSupersample(ss: Pick<SupersampleControl, 'scale' | 'shedAll'>, resolutionFull: boolean): number {
  if (!resolutionFull) ss.shedAll();
  return ss.scale(resolutionFull);
}

/** Dynamic resolution's state as install.ts reads it from SceneManager (null or absent: adaptation is off, i.e. full). */
export function resolutionIsFull(dr: { scale: number } | null | undefined): boolean {
  return !dr || !(dr.scale < 1 - 1e-9);
}

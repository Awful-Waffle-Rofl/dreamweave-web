/**
 * DreamWeave graphics tiers: the once-only slow prompt and the detection chat line.
 *
 * The driver turns the per-frame facts main.ts already has into SlowCheck samples (cumulative drawn-world time),
 * runs the prompt when the check fires (or on the first eligible frame of a `?gfxSlowPrompt=1` page), and posts the
 * one-time "tier was set for this computer" chat line on world entry. `runSlowPrompt` is the prompt itself: it opens
 * Options on the Config page, scrolls to the tier buttons, marks a tier under what is being drawn as recommended and shows the notice,
 * with a second paragraph on Windows with built-in graphics (`slowPromptHint`).
 * main.ts holds only thin calls into this file.
 */
import { GFX_PRESET_ORDER, type GfxPreset } from './contract.js';
import { SlowCheck, type SlowCheckSample } from './slowCheck.js';
import { loadTierMeta, saveTierMeta } from './tierMeta.js';
import { GFX_PRESET_LABELS } from './tierButtons.js';
import type { showTipsNotice } from '../tips/index.js';
import type { GpuClass, OsFamily } from '../../telemetry/WorldReporter.js';

/** Owner-approved player copy. */
export const SLOW_PROMPT_COPY = {
  title: 'Graphics',
  body: 'The game is running slowly on this computer. Choosing a lower setting here should make it smoother.',
} as const;

/** Owner-approved player copy: the second paragraph on a Windows computer drawing with its built-in graphics. */
export const SLOW_PROMPT_GPU_HINT =
  "The game is using this computer's built-in graphics. If you also have a separate graphics card, open Windows Settings, then System, Display, Graphics. Add your browser, choose High performance, and restart the browser.";

/** The hint to show under the prompt's body, or null. */
export function slowPromptHint(o: { gpuClass: GpuClass; os: OsFamily }): string | null {
  return o.gpuClass === 'integrated' && o.os === 'windows' ? SLOW_PROMPT_GPU_HINT : null;
}

/**
 * Whether the slow check starts armed. It is once-only (`shown`), off on Classic and on a software GPU, and off under the
 * `?tips=0` override (tips/urlOverride.ts): the prompt opens Options on the Config page and puts a card over the screen, which a
 * run that asked for no tips card must not get. `?gfxSlowPrompt=1` (the driver's `forced`) does not go through `armed`, so it
 * still shows the prompt under the override.
 */
export function slowPromptArmed(o: { shown: boolean; chosen: GfxPreset; softwareGpu: boolean; tipsOverride: boolean }): boolean {
  return !o.shown && o.chosen !== 'classic' && !o.softwareGpu && !o.tipsOverride;
}

export function tierChatLine(tier: GfxPreset): string {
  return `Graphics set to ${GFX_PRESET_LABELS[tier]} for this computer. You can change it in Options, under Graphics Options.`;
}

/** One tier below `current`; classic stays classic. */
export function recommendBelow(current: GfxPreset): GfxPreset {
  const i = GFX_PRESET_ORDER.indexOf(current);
  return GFX_PRESET_ORDER[Math.max(0, i - 1)] ?? 'classic';
}

/**
 * The tier to recommend: one below the lower of the chosen and the drawing preset. A temporary shed draws under the chosen
 * one, and recommending what is already drawn would change nothing.
 */
export function recommendFor(chosen: GfxPreset, active: GfxPreset): GfxPreset {
  return recommendBelow(GFX_PRESET_ORDER.indexOf(active) < GFX_PRESET_ORDER.indexOf(chosen) ? active : chosen);
}

export interface RunSlowPromptDeps {
  /** Show Options on the Config page (and only that: it must not toggle an already-open Config page shut). */
  openConfigPage(persistTab: boolean): void;
  scrollGraphicsIntoView(): void;
  setRecommend(tier: GfxPreset): void;
  showNotice: typeof showTipsNotice;
  /** The preset the player chose, and the one drawing when the prompt starts. */
  chosen: GfxPreset;
  active: GfxPreset;
  storage: () => Storage | null;
  /** `?gfxSlowPrompt=1`: show it, but remember nothing. */
  forced: boolean;
  /** `slowPromptHint`'s answer: a second paragraph under the body. */
  hint?: string | null;
}

/** The side effects that happen once per trigger: recommend, open the Config page, scroll to the tier buttons. */
export function prepareSlowPrompt(deps: RunSlowPromptDeps): void {
  // The recommendation first, so the page is painted with it however it gets opened.
  deps.setRecommend(recommendFor(deps.chosen, deps.active));
  deps.openConfigPage(!deps.forced); // a forced (test) prompt must not change the saved Options tab
  deps.scrollGraphicsIntoView();
}

/**
 * Hand the notice to the tips host. True when it was queued or shown; false when no host could be built (the caller
 * may retry). A notice queued while its anchor is missing waits until Config is next shown.
 */
export function handOverSlowPrompt(deps: RunSlowPromptDeps): boolean {
  return deps.showNotice({
    title: SLOW_PROMPT_COPY.title,
    body: SLOW_PROMPT_COPY.body,
    ...(deps.hint ? { more: deps.hint } : {}),
    anchor: 'gfxTiers',
    onShown: () => {
      if (deps.forced) return;
      saveTierMeta(deps.storage, { ...loadTierMeta(deps.storage), slowPromptShown: true });
    },
  });
}

export function runSlowPrompt(deps: RunSlowPromptDeps): boolean {
  prepareSlowPrompt(deps);
  return handOverSlowPrompt(deps);
}

/** The hand-over is retried at most once per this much drawn-world time, and at most HANDOVER_MAX_ATTEMPTS times. */
export const HANDOVER_RETRY_MS = 1000;
export const HANDOVER_MAX_ATTEMPTS = 5;

/** A frame longer than this (a hidden tab, a stall) counts as this much drawn-world time, not its full length. */
export const MAX_FRAME_MS = 1000;

export interface SlowPromptDriverDeps {
  /** Arm the check: not yet prompted, not already Classic, not a software GPU. */
  armed: boolean;
  /** `?gfxSlowPrompt=1`, read once at boot. */
  forced: boolean;
  /** The controller state SlowCheck samples besides world time. */
  sample(): Omit<SlowCheckSample, 'worldMs'>;
  /**
   * Start a prompt: do the once-only side effects now and return the hand-over, which the driver calls until it
   * returns true (bounded by HANDOVER_RETRY_MS and HANDOVER_MAX_ATTEMPTS, then given up for this page load).
   */
  start(forced: boolean): () => boolean;
  /**
   * Nothing is in the way: no combat, no armed target mode, no modal dialog. A fired trigger waits (latched) until
   * this is true, within the same session.
   */
  clear(): boolean;
  /** The tier the player has chosen right now (they can switch to Classic mid-session). */
  chosen(): GfxPreset;
  postChat(text: string): void;
  storage: () => Storage | null;
}

export interface SlowPromptDriver {
  /** Cumulative drawn-world time so far (ms). */
  readonly worldMs: number;
  /** One frame of `dtMs`; `eligible` is DynamicResolution's own "this frame drew the world" condition. */
  onFrame(dtMs: number, eligible: boolean): void;
  /** onFrame from a clock reading: the delta is the time since the previous call. */
  frameAt(nowMs: number, eligible: boolean): void;
  onWorldEntered(): void;
}

export function createSlowPromptDriver(deps: SlowPromptDriverDeps): SlowPromptDriver {
  const check = new SlowCheck(deps.armed);
  let worldMs = 0;
  let started = false;
  /** A fired (or forced) trigger waiting for a clear frame. */
  let pending: 'fire' | 'forced' | null = null;
  let active: { handOver: () => boolean; attempts: number; lastAt: number } | null = null;
  const begin = (forced: boolean): void => {
    started = true;
    active = { handOver: deps.start(forced), attempts: 0, lastAt: 0 };
  };
  let lastNow: number | null = null;
  const driver: SlowPromptDriver = {
    get worldMs() { return worldMs; },
    onFrame(dtMs, eligible) {
      if (!eligible) return;
      worldMs += Math.max(0, Math.min(dtMs, MAX_FRAME_MS));
      if (!started) {
        if (pending === null) {
          if (deps.forced) pending = 'forced';
          else if (check.sample({ worldMs, ...deps.sample() }) === 'fire') pending = 'fire';
        }
        // The trigger is only consumed by a prompt that opens: a Classic player (switched mid-session) or a busy
        // frame leaves it latched for a later frame.
        if (pending !== null && deps.clear() && (pending === 'forced' || deps.chosen() !== 'classic')) begin(pending === 'forced');
      }
      const a = active;
      if (!a) return;
      if (a.attempts >= HANDOVER_MAX_ATTEMPTS) { active = null; return; }
      if (a.attempts > 0 && worldMs - a.lastAt < HANDOVER_RETRY_MS) return;
      a.attempts++;
      a.lastAt = worldMs;
      if (a.handOver()) active = null;
    },
    frameAt(nowMs, eligible) {
      const dt = lastNow === null ? 0 : nowMs - lastNow;
      lastNow = nowMs;
      driver.onFrame(dt, eligible);
    },
    onWorldEntered() {
      const meta = loadTierMeta(deps.storage);
      if (!meta.pendingChatNotice) return;
      deps.postChat(tierChatLine(meta.pendingChatNotice));
      saveTierMeta(deps.storage, { ...meta, pendingChatNotice: null });
    },
  };
  return driver;
}

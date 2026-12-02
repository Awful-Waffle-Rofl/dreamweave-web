/**
 * DreamWeave graphics tiers: the once-only slow prompt and the detection chat line.
 *
 * The driver turns the per-frame facts main.ts already has into SlowCheck samples (cumulative drawn-world time),
 * runs the prompt when the check fires (or on the first eligible frame of a `?gfxSlowPrompt=1` page), and posts the
 * one-time "tier was set for this computer" chat line on world entry. `runSlowPrompt` is the prompt itself: it opens
 * Options on the Config page, scrolls to the tier buttons, marks one tier lower as recommended and shows the notice.
 * main.ts holds only thin calls into this file.
 */
import { GFX_PRESET_ORDER, type GfxPreset } from './contract.js';
import { SlowCheck, type SlowCheckSample } from './slowCheck.js';
import { loadTierMeta, saveTierMeta } from './tierMeta.js';
import { GFX_PRESET_LABELS } from './tierButtons.js';
import type { showTipsNotice } from '../tips/index.js';

/** Owner-approved player copy. */
export const SLOW_PROMPT_COPY = {
  title: 'Graphics',
  body: 'The game is running slowly on this computer. Choosing a lower setting here should make it smoother.',
} as const;

export function tierChatLine(tier: GfxPreset): string {
  return `Graphics set to ${GFX_PRESET_LABELS[tier]} for this computer. You can change it in Options, under Graphics Options.`;
}

/** One tier below `current`; classic stays classic. */
export function recommendBelow(current: GfxPreset): GfxPreset {
  const i = GFX_PRESET_ORDER.indexOf(current);
  return GFX_PRESET_ORDER[Math.max(0, i - 1)] ?? 'classic';
}

export interface RunSlowPromptDeps {
  /** Show Options on the Config page (and only that: it must not toggle an already-open Config page shut). */
  openConfigPage(): void;
  scrollGraphicsIntoView(): void;
  setRecommend(tier: GfxPreset): void;
  showNotice: typeof showTipsNotice;
  current: GfxPreset;
  storage: () => Storage | null;
  /** `?gfxSlowPrompt=1`: show it, but remember nothing. */
  forced: boolean;
}

/** True when the notice was handed to the tips host (queued or shown); false when no host could be built. */
export function runSlowPrompt(deps: RunSlowPromptDeps): boolean {
  // The recommendation first, so the page is painted with it however it gets opened.
  deps.setRecommend(recommendBelow(deps.current));
  deps.openConfigPage();
  deps.scrollGraphicsIntoView();
  return deps.showNotice({
    title: SLOW_PROMPT_COPY.title,
    body: SLOW_PROMPT_COPY.body,
    anchor: 'gfxTiers',
    onShown: () => {
      if (deps.forced) return;
      saveTierMeta(deps.storage, { ...loadTierMeta(deps.storage), slowPromptShown: true });
    },
  });
}

/** A frame longer than this (a hidden tab, a stall) counts as this much drawn-world time, not its full length. */
export const MAX_FRAME_MS = 1000;

export interface SlowPromptDriverDeps {
  /** Arm the check: not yet prompted, not already Classic, not a software GPU. */
  armed: boolean;
  /** `?gfxSlowPrompt=1`, read once at boot. */
  forced: boolean;
  /** The controller state SlowCheck samples besides world time. */
  sample(): Omit<SlowCheckSample, 'worldMs'>;
  /** Returns false when the prompt could not be handed over; the driver then tries again on the next eligible frame. */
  run(forced: boolean): boolean;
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
  let forcedPending = deps.forced;
  let firePending = false;
  let lastNow: number | null = null;
  const driver: SlowPromptDriver = {
    get worldMs() { return worldMs; },
    onFrame(dtMs, eligible) {
      if (!eligible) return;
      worldMs += Math.max(0, Math.min(dtMs, MAX_FRAME_MS));
      if (forcedPending) { if (deps.run(true)) forcedPending = false; return; }
      // The check fires once and is then done, so a fire whose hand-over failed is retried from here.
      if (check.sample({ worldMs, ...deps.sample() }) === 'fire') firePending = true;
      if (firePending && deps.run(false)) firePending = false;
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

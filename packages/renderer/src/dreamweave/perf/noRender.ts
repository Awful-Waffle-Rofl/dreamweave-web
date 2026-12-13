/**
 * DreamWeave agent test build: the no-draw mode (`?norender=1`, 2026-12-12).
 *
 * A headless playtest session in WSL draws on SwiftShader (CPU rasteriser) for a frame nobody looks at. One session in the world,
 * 60 s window after a 60 s settle, local server: 14.27 cores in all (GPU process 14.03) drawing, 0.97 (GPU 0.82) with norender
 * [obs measurement 2026-12-12: perf-lab/tmp/norender/res/base1 and res/nr1 (WSL home), sample-steady.json, `cpu_cores`].
 * With `norender=1` the page never starts its requestAnimationFrame draw loop. The game keeps simulating from the same
 * worker beat the hidden-tab case already uses (scene/BackgroundTicker.ts, frameStep(false) in main.ts): movement,
 * physics, the network, the agent API tick and the DOM UI all run; only the WebGL world draw and the overlays that only
 * paint the 3D view (nav lines, nametags, quest markers, combat numbers) stop.
 *
 * Honoured ONLY in the agent test build (DW_AGENT_BUILD, dreamweave/agentBuild.ts): a player bundle ignores the param, so a
 * link cannot freeze a player's picture. The gate's fact is a parameter of `noRenderRequested` so a test can exercise both
 * builds; `noRenderMode` is the one call main.ts makes and reads DW_AGENT_BUILD itself.
 *
 * A screenshot (the agent API's `screenshot`) still gets a real image: it queues a capture, and the next beat draws ONE
 * frame (skipWorldDraw below) and reads it back.
 */

import { DW_AGENT_BUILD } from '../agentBuild.js';

/** The query parameter: `?norender=1`. Only the value `1` (or `true`) does anything. */
export const NORENDER_PARAM = 'norender';

/** How long a screenshot waits for its one frame under norender: the first draw after a no-draw stretch compiles every program. */
export const NORENDER_CAPTURE_TIMEOUT_MS = 20_000;

/** Whether the page URL asks for the no-draw mode AND this build honours it (`agentBuild` = DW_AGENT_BUILD). */
export function noRenderRequested(urlSearch: string, agentBuild: boolean): boolean {
  if (!agentBuild) return false;
  const v = new URLSearchParams(urlSearch).get(NORENDER_PARAM);
  return v === '1' || v === 'true';
}

/**
 * main.ts's one call: the page URL's norender answer for THIS bundle (DW_AGENT_BUILD read here, so the build gate cannot be
 * mis-wired at the call site). A player bundle, and vitest, where the define is absent, answer false for any URL.
 */
export function noRenderMode(urlSearch: string): boolean {
  // `DW_AGENT_BUILD &&` as an inline constant: after the define Rollup folds it to false in a player bundle and drops the call, so
  // noRenderRequested and the param name leave the bundle (tools/check-built-assets.mjs checks the literal is gone).
  return DW_AGENT_BUILD && noRenderRequested(urlSearch, DW_AGENT_BUILD);
}

/**
 * frameStep's draw decision: skip the 3D world draw on a beat step (`draw` false) unless a screenshot waits for a frame,
 * and always while a portal-space tunnel covers the world. Moved here unchanged from main.ts so the norender screenshot
 * path is testable.
 */
export function skipWorldDraw(draw: boolean, capturePending: boolean, worldHiddenByPortalSpace: boolean): boolean {
  return (!draw && !capturePending) || worldHiddenByPortalSpace;
}

/** The wait `SceneManager.captureNextFrame` gets: its own default (undefined) normally, a long one under norender. */
export function captureTimeoutMs(noRender: boolean): number | undefined {
  return noRender ? NORENDER_CAPTURE_TIMEOUT_MS : undefined;
}

/** What startFrameLoop needs of the BackgroundTicker. */
export interface FrameLoopTicker {
  forceStepping(on: boolean): void;
  /** The beat's worker started (it does not where Worker is missing or refused). */
  readonly hasWorker: boolean;
}

/**
 * Start the page's frame loop. Normally `animate` (its own requestAnimationFrame loop, which draws). Under norender it is
 * never called, and the ticker steps on every beat instead, so the simulation runs with no draw loop at all. Without the
 * beat's worker nothing would ever step, so the page falls back to the ordinary draw loop and says so.
 */
export function startFrameLoop(opts: { noRender: boolean; ticker: FrameLoopTicker; animate: () => void; warn?: (msg: string) => void }): void {
  if (opts.noRender && opts.ticker.hasWorker) { opts.ticker.forceStepping(true); return; }
  if (opts.noRender) (opts.warn ?? ((m) => console.warn(m)))('[AC] norender: the frame ticker worker did not start; drawing as usual (a norender page would not tick at all)');
  opts.animate();
}

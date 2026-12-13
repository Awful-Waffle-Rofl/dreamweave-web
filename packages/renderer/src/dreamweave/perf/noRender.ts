/**
 * DreamWeave agent test build: the no-draw mode (`?norender=1`, 2026-12-12).
 *
 * A headless playtest session in WSL draws on SwiftShader (CPU rasteriser) at about 13 fps and costs about 15 cores in
 * the GPU process [obs measurement 2026-12-12, perf-lab/tmp/mem-probe-results/n1-sep-a.out], for a frame nobody looks at.
 * With `norender=1` the page never starts its requestAnimationFrame draw loop. The game keeps simulating from the same
 * worker beat the hidden-tab case already uses (scene/BackgroundTicker.ts, frameStep(false) in main.ts): movement,
 * physics, the network, the agent API tick and the DOM UI all run; only the WebGL world draw and the overlays that only
 * paint the 3D view (nav lines, nametags, quest markers, combat numbers) stop.
 *
 * Honoured ONLY in the agent test build (DW_AGENT_BUILD, dreamweave/agentBuild.ts): a player bundle ignores the param, so a
 * link cannot freeze a player's picture. This module imports nothing, so the gate's fact is a parameter and a test can
 * exercise both builds.
 *
 * A screenshot (the agent API's `screenshot`) still gets a real image: it queues a capture, and the next beat draws ONE
 * frame (skipWorldDraw below) and reads it back.
 */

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
}

/**
 * Start the page's frame loop. Normally `animate` (its own requestAnimationFrame loop, which draws). Under norender it is
 * never called, and the ticker steps on every beat instead, so the simulation runs with no draw loop at all.
 */
export function startFrameLoop(opts: { noRender: boolean; ticker: FrameLoopTicker; animate: () => void }): void {
  if (opts.noRender) opts.ticker.forceStepping(true);
  else opts.animate();
}

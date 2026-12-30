/**
 * Step M of tools/rynthlink-real.ts: Rynth's route drawn in the world, in a real browser with the real Rynth
 * (docs/superpowers/specs/2026-12-28-rynth-windows.md, "The route"). What Rynth sent comes from the frames on the wire,
 * and what the page made of it from the agent test build's reader (rynthlink/runtime.ts).
 */
import type { Page } from 'playwright';
import { ev, rynthIcon, sleep, until } from './rynthlink-page.ts';
import { round, verdictOf, type StepResult } from './rynthlink-live-lib.ts';

export const ROUTE_FRAMES = { camera: 0x0d, draw3d: 0xc0 } as const;

/** One frame of the route as the tool's ear keeps it. `zero`: a CAMERA with an all-zero matrix. */
export interface RouteEar { fromPage: boolean; type: number; zero: boolean }

/** Whether a CAMERA body carries an all-zero matrix, with which Rynth places nothing. */
export function zeroCamera(body: Uint8Array): boolean {
  return body.length >= 68 && body.subarray(4, 68).every((b) => b === 0);
}

/** A frame for the ear; null for any other type. */
export function routeEar(fromPage: boolean, type: number, body: Uint8Array): RouteEar | null {
  if (type !== ROUTE_FRAMES.camera && type !== ROUTE_FRAMES.draw3d) return null;
  return { fromPage, type, zero: type === ROUTE_FRAMES.camera && zeroCamera(body) };
}

export function routeCounts(heard: readonly RouteEar[]): { draw3d: number; camera: number; zeroCamera: number } {
  const count = (test: (f: RouteEar) => boolean): number => heard.filter(test).length;
  return {
    draw3d: count((f) => !f.fromPage && f.type === ROUTE_FRAMES.draw3d),
    camera: count((f) => f.fromPage && f.type === ROUTE_FRAMES.camera && !f.zero),
    zeroCamera: count((f) => f.fromPage && f.type === ROUTE_FRAMES.camera && f.zero),
  };
}

/** The page's reader (rynthRoute.ts stats). */
export interface PageRoute { groups: number; vertices: number; builds: number; lastBuildMs: number; shown: boolean }

export interface RouteSeen {
  draw3d: number;
  drawn: PageRoute | null;
  /** Rebuilds and DRAW3Ds heard while the character stood, and while it ran. */
  standing: { rebuilds: number; frames: number };
  running: { rebuilds: number; frames: number; movedM: number };
  hidden: { shown: boolean };
  shownAgain: { shown: boolean };
  atSelect: { reached: boolean; groups: number };
  nextLogin: { shown: boolean; vertices: number };
  camera: { sent: number; zero: number };
  pageErrors: number;
}

/** Less than this and the run has not shown that movement alone rebuilds nothing. */
export const MIN_RUN_M = 3;

export function routeDrawnVerdict(s: RouteSeen): StepResult['verdict'] {
  return verdictOf(s.draw3d > 0 && !!s.drawn && s.drawn.shown && s.drawn.vertices > 0
    && s.standing.rebuilds === 0
    // Rynth's bytes change as the character moves: with none heard, nothing was put to the test.
    && s.running.rebuilds === 0 && s.running.frames > 0 && s.running.movedM >= MIN_RUN_M
    && !s.hidden.shown && s.shownAgain.shown
    && s.atSelect.reached && s.atSelect.groups === 0 && s.nextLogin.shown && s.nextLogin.vertices > 0
    // The icon hides the windows once: Rynth is then to be told a camera that places nothing.
    && s.camera.sent > 0 && s.camera.zero > 0 && s.pageErrors === 0);
}

export interface RouteRig {
  heard: readonly RouteEar[];
  pageErrors(): number;
  /** Out to character select, `atSelect` there, and into the world again. */
  relog(atSelect: () => Promise<void>): Promise<void>;
  screenshot(name: string): Promise<void>;
  log(line: string): void;
}

const NONE: PageRoute = { groups: 0, vertices: 0, builds: 0, lastBuildMs: 0, shown: false };
const pageRoute = (page: Page): Promise<PageRoute | null> => ev(page, 'window.__acRynth?.route?.() ?? null');
const place = (page: Page): Promise<{ x: number; y: number }> => ev(page, '(() => { const f = window.__ac.movementSync?.lastSentFrame; return { x: f?.x ?? 0, y: f?.y ?? 0 }; })()');

/** The route must be loaded in RynthAi when this starts, with the character near it. */
export async function lookAtRoute(page: Page, rig: RouteRig): Promise<RouteSeen> {
  const errorsFrom = rig.pageErrors();
  const now = async (): Promise<PageRoute> => (await pageRoute(page)) ?? NONE;
  const drawnNow = async (): Promise<boolean> => { const r = await now(); return r.shown && r.vertices > 0; };
  const came = await until(page, drawnNow, 20_000);
  if (!came) throw new Error(`Rynth's route was not drawn: ${JSON.stringify({ page: await pageRoute(page), ...routeCounts(rig.heard) })}`);
  await sleep(page, 3000);
  const drawn = await pageRoute(page);
  await rig.screenshot('route-1.png');
  rig.log(`Rynth's route: ${JSON.stringify(drawn)}`);

  const watch = async (act: () => Promise<void>): Promise<{ rebuilds: number; frames: number }> => {
    const from = rig.heard.length, builds = (await now()).builds;
    await act();
    return { rebuilds: (await now()).builds - builds, frames: routeCounts(rig.heard.slice(from)).draw3d };
  };
  const standing = await watch(() => sleep(page, 5000));
  const start = await place(page);
  const run = await watch(async () => {
    await page.keyboard.down('w');
    await sleep(page, 2000);
    await page.keyboard.up('w');
    await sleep(page, 1500);
  });
  const end = await place(page);
  const running = { ...run, movedM: round(Math.hypot(end.x - start.x, end.y - start.y), 1) };

  const icon = rynthIcon(page);
  await icon.click();
  await sleep(page, 1500);
  const hidden = { shown: (await now()).shown };
  await rig.screenshot('route-2-hidden.png');
  await icon.click();
  await until(page, drawnNow, 5000);
  const shownAgain = { shown: (await now()).shown };

  let atSelect: RouteSeen['atSelect'] = { reached: false, groups: -1 };
  await rig.relog(async () => {
    const reached = await until(page, () => ev<boolean>(page, "window.__ac.gameUI.uiManager.currentScreen === 'character-select'"), 30_000);
    atSelect = { reached, groups: (await now()).groups };
  });
  await until(page, drawnNow, 20_000);
  const after = await now();

  const counts = routeCounts(rig.heard);
  return {
    draw3d: counts.draw3d, drawn, standing, running, hidden, shownAgain, atSelect,
    nextLogin: { shown: after.shown, vertices: after.vertices },
    camera: { sent: counts.camera, zero: counts.zeroCamera },
    pageErrors: rig.pageErrors() - errorsFrom,
  };
}

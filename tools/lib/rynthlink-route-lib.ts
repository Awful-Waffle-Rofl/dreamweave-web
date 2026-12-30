/**
 * Step M of tools/rynthlink-real.ts: Rynth's route drawn in the world, in a real browser with the real Rynth
 * (docs/superpowers/specs/2026-12-28-rynth-windows.md, "The route"). What Rynth sent comes from the frames on the wire,
 * and what the page made of it from the agent test build's reader (rynthlink/runtime.ts).
 */
import type { Page } from 'playwright';
import { ev, rynthIcon, sleep, until } from './rynthlink-page.ts';
import { round, verdictOf, type StepResult } from './rynthlink-live-lib.ts';

export const ROUTE_FRAMES = { camera: 0x0d, draw3d: 0xc0 } as const;

/** One frame of the route as the tool's ear keeps it. `zero`: a CAMERA with an all-zero matrix. `body`: a DRAW3D's. */
export interface RouteEar { fromPage: boolean; type: number; zero: boolean; body?: Uint8Array }

/** Whether a CAMERA body carries an all-zero matrix, with which Rynth places nothing. */
export function zeroCamera(body: Uint8Array): boolean {
  return body.length >= 68 && body.subarray(4, 68).every((b) => b === 0);
}

/** A frame for the ear; null for any other type. */
export function routeEar(fromPage: boolean, type: number, body: Uint8Array): RouteEar | null {
  if (type !== ROUTE_FRAMES.camera && type !== ROUTE_FRAMES.draw3d) return null;
  return { fromPage, type, zero: type === ROUTE_FRAMES.camera && zeroCamera(body), ...(type === ROUTE_FRAMES.draw3d ? { body: body.slice() } : {}) };
}

/** Numbers after the colour, by kind: a line, a ring, a triangle (SPEC.md, DRAW3D). */
const NUMBERS = [0, 7, 6, 9] as const;

/** The shapes of a DRAW3D body: the kind, the colour, the numbers. */
export function shapesOf(body: Uint8Array): Array<{ kind: number; argb: number; n: number[] }> {
  const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
  const out: Array<{ kind: number; argb: number; n: number[] }> = [];
  for (let at = 8; at < body.length;) {
    const kind = body[at];
    const count = NUMBERS[kind];
    if (!count || at + 5 + 4 * count > body.length) break;
    out.push({ kind, argb: view.getUint32(at + 1, true), n: Array.from({ length: count }, (_, i) => view.getFloat32(at + 5 + 4 * i, true)) });
    at += 5 + 4 * count;
  }
  return out;
}

/**
 * What differs between a set and the next one, for a run in which the page built again: how many shapes moved by more
 * than a centimetre, which (kind and place in the set), by how much, and what the first of them was and became.
 */
export function routeChanges(bodies: readonly Uint8Array[]): Array<Record<string, unknown>> {
  return bodies.slice(1).map((body, i) => {
    const [a, b] = [shapesOf(bodies[i]), shapesOf(body)];
    const block = (x: Uint8Array): string => new DataView(x.buffer, x.byteOffset, x.byteLength).getUint32(0, true).toString(16);
    const moved = b.flatMap((s, k): Array<{ k: number; kind: number; by: number | null }> => {
      const was = a[k];
      if (!was || was.kind !== s.kind || was.argb !== s.argb) return [{ k, kind: s.kind, by: null }];
      const by = Math.max(...s.n.map((x, m) => Math.abs(x - was.n[m])));
      return by > 0.01 ? [{ k, kind: s.kind, by: round(by, 3) }] : [];
    });
    const first = moved[0]?.k;
    return {
      shapes: [a.length, b.length], landblocks: [block(bodies[i]), block(body)], moved: moved.length, which: moved.slice(0, 6),
      ...(first === undefined ? {} : { was: a[first]?.n.map((x) => round(x, 3)), is: b[first].n.map((x) => round(x, 3)) }),
    };
  });
}

/** Whether a change of routeChanges is one the page has to build for. */
export const setMoved = (c: Record<string, unknown>): boolean => {
  const [shapes, landblocks] = [c.shapes as number[], c.landblocks as string[]];
  return c.moved !== 0 || shapes[0] !== shapes[1] || landblocks[0] !== landblocks[1];
};

export function routeCounts(heard: readonly RouteEar[]): { draw3d: number; camera: number; zeroCamera: number } {
  const count = (test: (f: RouteEar) => boolean): number => heard.filter(test).length;
  return {
    draw3d: count((f) => !f.fromPage && f.type === ROUTE_FRAMES.draw3d),
    camera: count((f) => f.fromPage && f.type === ROUTE_FRAMES.camera && !f.zero),
    zeroCamera: count((f) => f.fromPage && f.type === ROUTE_FRAMES.camera && f.zero),
  };
}

/** The page's reader (rynthRoute.ts stats). */
export interface PageRoute { groups: number; vertices: number; builds: number; lastBuildMs: number; rebuilt: number; shown: boolean }

export interface RouteSeen {
  draw3d: number;
  drawn: PageRoute | null;
  /** Rebuilds and DRAW3Ds heard while the character stood, and while it ran. */
  standing: { rebuilds: number; frames: number };
  /** `movedSets`: DRAW3Ds of the run that differ from the one before. `vertices`, `rebuilt`: the page's, after the run. */
  running: { rebuilds: number; frames: number; movedM: number; movedSets: number; vertices: number; rebuilt: number; changes?: Array<Record<string, unknown>> };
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
    // Rynth's bytes change as the character moves: with none heard, nothing was put to the test. Its guide line moves with
    // the character, so a run rebuilds: no more often than the sets differ, and then only the end of the set.
    // With RynthAi's guide line off nothing moves, so nothing may be built; else only the end that moved.
    && (s.running.movedSets === 0 ? s.running.rebuilds === 0
      : s.running.rebuilds > 0 && s.running.rebuilds <= s.running.movedSets && s.running.rebuilt * 4 <= s.running.vertices)
    && s.running.frames > 0 && s.running.movedM >= MIN_RUN_M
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

const NONE: PageRoute = { groups: 0, vertices: 0, builds: 0, lastBuildMs: 0, rebuilt: 0, shown: false };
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
  const ranFrom = rig.heard.length;
  const run = await watch(async () => {
    await page.keyboard.down('w');
    await sleep(page, 2000);
    await page.keyboard.up('w');
    await sleep(page, 1500);
  });
  const end = await place(page);
  const ran = await now();
  // The last set before the run is the one the first of the run is held against.
  const bodies = (frames: readonly RouteEar[]): Uint8Array[] => frames.flatMap((f) => (f.body ? [f.body] : []));
  const moved = routeChanges([...bodies(rig.heard.slice(0, ranFrom)).slice(-1), ...bodies(rig.heard.slice(ranFrom))]).filter(setMoved);
  const running = {
    ...run, movedM: round(Math.hypot(end.x - start.x, end.y - start.y), 1), movedSets: moved.length,
    vertices: ran.vertices, rebuilt: ran.rebuilt, ...(moved.length ? { changes: moved.slice(0, 4) } : {}),
  };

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

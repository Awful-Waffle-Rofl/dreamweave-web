/**
 * Occlusion spike: the Node census world (tools/lib/draw-census/world.ts, frame.ts) at a perf-lab scenario's pose.
 *
 * The census's own runRow (tools/draw-census.ts) assembles one world per row for the park spot (0xA9B4, rig camera). This builds the same
 * world at a SCENARIO's spot instead: the scenario's teleport gives the player's landblock-local position, its heading the camera yaw
 * (yawForCompass), its cameraDistance is the retail default boom (2.87 m = DEFAULT_VIEWER_DISTANCE, so the shipped RetailCameraRig at its
 * default offset reproduces it), its pins give the sky phase and day group, its tier rows the degrade and draw distance.
 * The server objects are the committed a9b4 fixture (the town census recording): it holds the doors and NPCs near Holtburg.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import * as THREE from 'three';
import { createVirtualClock, tierConfigRows } from '../draw-census-lib.js';
import { loadScenario, parseTeleport, scenarioTierRows, yawForCompass, type PerfScenario } from '../perf-scenario.js';
import type { CensusWorld } from '../draw-census/world.js';

const numOrUndef = (v: unknown): number | undefined => (typeof v === 'number' ? v : v === undefined ? undefined : Number(v));

export const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const DEG_MUL = 1;
const FRAME_MS = 1000 / 60;
const SETTLE_FRAMES = 60;

export interface ScenarioSpot {
  scenario: PerfScenario;
  blockX: number;
  blockY: number;
  /** Player world position: x east, z = AC north (three world z). */
  x: number;
  z: number;
  yaw: number;
}

/** The spot a scenario's teleport names: landblock-local (x, y) of cell 0xLLLLCCCC -> world x = bx*192 + x, z = by*192 + y. */
export function scenarioSpot(name: string): ScenarioSpot {
  const scenario = loadScenario(name);
  const t = parseTeleport(scenario.teleport);
  const blockX = (t.cell >>> 24) & 0xff, blockY = (t.cell >>> 16) & 0xff;
  return { scenario, blockX, blockY, x: blockX * 192 + t.x, z: blockY * 192 + t.y, yaw: yawForCompass(scenario.heading) };
}

export interface ScenarioWorld {
  world: CensusWorld;
  spot: ScenarioSpot;
  feetY: number;
  /** One frame: frameStep + SceneManager.render + afterDraw (the census's own `step`). */
  step(): void;
  /** Everything the world holds that must be released. */
  dispose(): void;
  objectCount: number;
  /** The replayed server-object fixture (CreateObject records). */
  fixtureObjects: ReadonlyArray<Record<string, unknown>>;
  gaps: string[];
}

interface ObjectsFixture { objects: Array<Record<string, unknown>> }

export async function buildScenarioWorld(name: string, opts: { objectBatch?: boolean } = {}): Promise<ScenarioWorld> {
  const spot = scenarioSpot(name);
  const { TIER_ROWS } = await import('../../../packages/renderer/src/dreamweave/gfx/qualityTiers.js');
  void TIER_ROWS;
  const { assembleCensusWorld, openCensusDats, installCensusGfx } = await import('../draw-census/world.js');
  const { afterDraw, frameStep, placeCamera, streamSettled, terrainHeightAt } = await import('../draw-census/frame.js');
  if (!existsSync(join(REPO, 'dat', 'client_portal.dat'))) throw new Error(`no dat/client_portal.dat in ${REPO}: symlink dat to a client dat folder`);
  const rows = scenarioTierRows(spot.scenario) as Record<string, unknown>;
  const config = tierConfigRows(rows);
  const ldd = rows.landscapeDrawDistance as number;
  const clock = createVirtualClock();
  clock.install();
  try {
    const dats = openCensusDats();
    const world = assembleCensusWorld(dats, {
      blockX: spot.blockX, blockY: spot.blockY, ldd, degMul: DEG_MUL, timeOfDay: numOrUndef(spot.scenario.pins.timeOfDay), dayGroup: numOrUndef(spot.scenario.pins.dayGroup),
      degrade: { degradeDistance: Number(config.degradeDistance), adaptiveDegradeBias: config.adaptiveDegradeBias, adaptiveDegrade: config.adaptiveDegrade },
      buildingDetailTextures: config.buildingDetailTextures,
    });
    streamSettled(world, spot.x, spot.z, 0);
    const feetY = terrainHeightAt(world, spot.x, spot.z);
    const objPath = join(REPO, 'tests', 'fixtures', 'draw-census', 'a9b4-objects.json.gz');
    const fixture = JSON.parse(gunzipSync(readFileSync(objPath)).toString('utf8')) as ObjectsFixture;
    const { ServerObjectManager } = await import('../../../packages/renderer/src/world/ServerObjectManager.js');
    const { setElidePartsOverride } = await import('../../../packages/renderer/src/dreamweave/perf/perfSwitch.js');
    setElidePartsOverride(true);
    const som = new ServerObjectManager(world.setupModelRenderer, world.appearanceManager, world.sceneManager.scene);
    som.setPortalDb(world.dats.portalDb);
    for (const o of fixture.objects) som.createObject(o as never);
    const gfx = installCensusGfx(world, spot.scenario.preset as never, () => som);
    if (opts.objectBatch !== false) {
      const { installObjectBatch } = await import('../../../packages/renderer/src/dreamweave/perf/objectBatch/index.js');
      installObjectBatch(world.sceneManager, () => som.getAllObjects().values());
    }
    const st = { playerX: spot.x, playerZ: spot.z, feetY, surfaceCellId: 0, objects: som };
    gfx.set('waterFieldSync', true);
    placeCamera(world, { kind: 'rig', x: spot.x, z: spot.z, yaw: spot.yaw }, feetY);
    const step = (): void => { clock.advance(FRAME_MS); frameStep(world, st, FRAME_MS / 1000); world.sceneManager.render(); afterDraw(world); };
    for (let i = 0; i < SETTLE_FRAMES; i++) step();
    return {
      world, spot, feetY, step, objectCount: fixture.objects.length, fixtureObjects: fixture.objects, gaps: [],
      dispose: () => { gfx.installation.uninstall(); clock.uninstall(); },
    };
  } catch (e) { clock.uninstall(); throw e; }
}

export function cameraOf(w: ScenarioWorld): THREE.PerspectiveCamera { return w.world.sceneManager.camera as THREE.PerspectiveCamera; }

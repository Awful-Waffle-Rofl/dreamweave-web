/**
 * Scenario set for the OutdoorMovement golden pin (tests/verify-outdoor-movement-golden.ts). `runOutdoorMovementScenarios`
 * drives stepPlayerMovement through the real outdoor collision world (DungeonCollision + TerrainCollision + WaterMap) and
 * records every collider probe (x, y, z, dx, dz) next to each step result, so a change to what the collider RECEIVES shows up
 * as well as a change to what the step returns. No three import.
 */
import { DungeonCollision } from '../../packages/renderer/src/world/DungeonCollision.js';
import { TerrainCollision } from '../../packages/shared/src/physics/TerrainCollision.js';
import { WaterMap } from '../../packages/shared/src/physics/WaterMap.js';
import type { MovementServices, MovementStepResult, MovementStepState } from '../../packages/renderer/src/player/OutdoorMovement.js';

type Step = (state: MovementStepState, dx: number, dz: number, dt: number, services: MovementServices) => MovementStepResult;

const BX = 10, BY = 10;
const X0 = BX * 192, Z0 = BY * 192;
const CLIFF_EDGE_X = X0 + 3 * 24;

function terrain(heights: (col: number) => number): TerrainCollision {
  const t = new TerrainCollision();
  t.setLandblock(BX, BY, { heights: Array.from({ length: 81 }, (_, i) => heights(Math.floor(i / 9))), blockX: BX, blockY: BY });
  t.setLandblock(BX + 1, BY, { heights: new Array(81).fill(10), blockX: BX + 1, blockY: BY });
  return t;
}
const flat = () => terrain(() => 10);
const cliff = () => terrain((col) => (col <= 3 ? 100 : 100 - (col - 3) * 30));
/** A gentle walkable ramp: 4 m rise per 24 m column. */
const ramp = () => terrain((col) => 10 + col * 4);

function water(): WaterMap {
  const w = new WaterMap();
  const corners: number[] = [];
  for (let col = 0; col < 8; col++) for (let row = 0; row < 8; row++) { const t = col >= 4 ? 0x14 : 0x00; corners.push(t, t, t, t); }
  w.setLandblock(BX, BY, corners);
  w.setLandblock(BX + 1, BY, new Array(256).fill(0x14));
  return w;
}

/** The real collision world, logging every probe it is handed. */
class Probing extends DungeonCollision {
  readonly log: number[][] = [];
  override getAdjustedMovement(pos: { x: number; y: number; z: number }, deltaX: number, deltaZ: number): [number, number] {
    this.log.push([pos.x, pos.y, pos.z, deltaX, deltaZ]);
    return super.getAdjustedMovement(pos as never, deltaX, deltaZ);
  }
}

function post(x: number, z: number, r: number): Probing {
  const c = new Probing();
  c.addCylinderObstacle('golden:post', x, z, r);
  return c;
}

function services(outdoor: Probing, t: TerrainCollision, over: Partial<MovementServices> = {}): MovementServices {
  return {
    dungeonCollision: null, outdoorCollision: outdoor, terrain: t, water: water(), creatureObstacles: null,
    defaultPlayerRadius: DungeonCollision.PLAYER_RADIUS, edgeSlide: true, stepDownHeight: 1.5, ...over,
  };
}

function st(over: Partial<MovementStepState> = {}): MovementStepState {
  return { x: X0 + 40, z: Z0 + 40, floorY: 10, inDungeon: false, airborne: false, jumpVelocityX: 0, jumpVelocityZ: 0, ...over };
}

export interface GoldenRow { name: string; steps: { x: number; z: number; revertCamera: boolean }[]; probes: number[][] }

export function runOutdoorMovementScenarios(step: Step): GoldenRow[] {
  const rows: GoldenRow[] = [];
  const run = (name: string, outdoor: Probing, sv: MovementServices, s0: MovementStepState, moves: [number, number, number][], follow = true): void => {
    let s = s0;
    const steps: GoldenRow['steps'] = [];
    for (const [dx, dz, dt] of moves) {
      const r = step(s, dx, dz, dt, sv);
      steps.push({ x: r.x, z: r.z, revertCamera: r.revertCamera });
      if (follow) s = { ...s, x: r.x, z: r.z };
    }
    rows.push({ name, steps, probes: outdoor.log.slice() });
  };
  const mk = (t: TerrainCollision, over: Partial<MovementServices> = {}, c: Probing = new Probing()): [Probing, MovementServices] => [c, services(c, t, over)];

  { const [c, sv] = mk(flat()); run('flat run and zero-length moves', c, sv, st(), [[0.5, -0.25, 0.05], [0, 0, 0.05], [0, 0, 0], [-0.5, 0.25, 0.05]]); }
  { const [c, sv] = mk(flat(), {}, post(X0 + 41, Z0 + 40, 0.4)); run('walk into a post then slide past', c, sv, st(), [[0.4, 0, 0.05], [0.4, 0, 0.05], [0.4, 0.3, 0.05], [0.3, 0.3, 0.05]]); }
  { const [c, sv] = mk(cliff()); run('straight into the unwalkable face', c, sv, st({ x: CLIFF_EDGE_X - 1, floorY: 100, z: Z0 + 40 }), Array.from({ length: 8 }, () => [0.3, 0, 0.05] as [number, number, number])); }
  { const [c, sv] = mk(cliff()); run('diagonal into the face (edge slide)', c, sv, st({ x: CLIFF_EDGE_X - 0.1, floorY: 100 }), Array.from({ length: 6 }, () => [0.2, 0.3, 0.05] as [number, number, number])); }
  { const [c, sv] = mk(cliff()); run('standing on the face, stale floorY', c, sv, st({ x: CLIFF_EDGE_X + 6, floorY: 80 }), [[0.3, 0, 0.05], [0.8, 0, 0.2]]); }
  { const [c, sv] = mk(cliff(), { edgeSlide: false }); run('no EdgeSlide state walks down the face', c, sv, st({ x: CLIFF_EDGE_X - 0.1, floorY: 100 }), [[0.3, 0, 0.05], [0.3, 0, 0.05]]); }
  { const [c, sv] = mk(cliff(), { stepDownHeight: 0.1 }); run('drop beyond step-down height is refused', c, sv, st({ x: CLIFF_EDGE_X - 0.05, floorY: 100 }), [[0.3, 0.3, 0.05]]); }
  { const [c, sv] = mk(cliff(), { groundAt: (x, _z, fromY) => (x > CLIFF_EDGE_X ? fromY : null) }); run('a bridge over the face is the contact', c, sv, st({ x: CLIFF_EDGE_X - 0.1, floorY: 100 }), [[0.3, 0, 0.05]]); }
  { const [c, sv] = mk(ramp()); run('walkable ramp up and back', c, sv, st({ x: X0 + 20, floorY: 14 }), [[0.4, 0, 0.05], [0.4, 0.2, 0.05], [-0.4, -0.2, 0.05]]); }
  { const [c, sv] = mk(flat()); run('lake edge is waded, sea block edge stops', c, sv, st({ x: X0 + 192 - 0.3 }), [[0.2, 0, 0.05], [0.2, 0, 0.05], [0.2, 0, 0.05]]); }
  { const [c, sv] = mk(flat()); run('far move is split into transition steps', c, sv, st(), [[9, 9, 0.1]]); }
  { const [c, sv] = mk(flat(), {}, post(X0 + 45, Z0 + 40, 0.5)); run('airborne jump momentum into a post', c, sv, st({ airborne: true, jumpVelocityX: 8, jumpVelocityZ: 1, floorY: 14 }), [[0, 0, 0.1], [0, 0, 0.1], [0, 0, 0.1]]); }
  { const [c, sv] = mk(cliff()); run('steep slide contact', c, sv, st({ x: CLIFF_EDGE_X + 6, floorY: 80, slideVelocity: { x: 2, y: -3, z: 0.5 } }), [[0, 0, 0.05], [0, 0, 0.05]]); }
  {
    const d = post(X0 + 42, Z0 + 40, 0.5);
    const c = new Probing();
    const sv = services(c, flat(), { dungeonCollision: d });
    run('dungeon wall slide', d, sv, st({ inDungeon: true }), [[0.5, 0, 0.05], [0.5, 0.2, 0.05], [0.4, 0.4, 0.05]]);
  }
  return rows;
}

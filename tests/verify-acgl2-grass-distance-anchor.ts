/**
 * Distance rule P9: the passive grass is decided from the CHARACTER, not the camera ("decide on far-distance rendering based on character location and not camera location").
 *
 * The trigger: the chase camera sits on a boom up to 10 m behind the character, so turning in place MOVES the camera, and the grass lattice, its draw radius, its density thinning, its edge fade and its
 * terrain window were all keyed to the camera. The grass now takes the frame's `anchorChar` (what the host's FrameInputBuilder writes from the distance anchor): the lattice centre is the character, the
 * window centre cell follows the character's cell with one 24 m cell of hysteresis, and only the blades' positions are made camera-relative (`u_g` anchorX / anchorZ = character minus camera).
 *
 * What the GL receives is what is pinned here (the shader's pixels are the GL smoke's: tools/lib/acgl2-smoke-page.ts "grass distance"): every test stages and draws the real GrassPass over the real GrassField on the
 * fake GL and reads the uniforms back, then replays the shader's placement step in doubles (`grassPlacement`) to decide which lattice points a frame draws.
 *
 *   1. a yaw sweep, camera on a 2.9 m and a 10 m boom, character fixed: the window, the lattice and the set of drawn world points are identical at every yaw, and the fade centre (camera + anchor uniform)
 *      IS the character; with no anchor the same sweep changes them (positive control);
 *   2. a walk: the window stays put while the character jitters across a cell line within the band, and moves exactly one cell later than the camera rule does, in both directions, with the draw radius always
 *      covered by the window (nothing disappears early);
 *   3. no anchor (Map View, before login), an anchor that cannot be this frame's character, the camera standing on the character: the grass is exactly what it was.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  GRASS_DEFAULTS, GRASS_MAX_RADIUS_M, grassInputForStyle, GRASS_WIN_BACK, GRASS_WIN_CELLS, GRASS_WIN_HYST_CELLS, type GrassInput,
} from '../packages/acgl2/src/grass/contract.js';
import { GrassField } from '../packages/acgl2/src/grass/GrassField.js';
import { GrassPass } from '../packages/acgl2/src/grass/GrassPass.js';
import { ANCHOR_MISMATCH_MAX_M, ANCHOR_REL_MAX_M } from '../packages/acgl2/src/anchorRel.js';
import { GRASS_U, grassPlacement } from '../packages/acgl2/src/shaders/grass.js';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';
import { FakeSrc } from './_harness/grassFixtures.ts';
import { boomPitchWalk, boomYawSweep, oldHardSwitchRel, originPoint, proportionalClampRel, spread, worstJump, type V3 } from './_harness/boomPitchWalk.ts';

const CELL = 24;
const SRC = new FakeSrc();
const PROG = { name: 'grass', handle: {} as WebGLProgram, uDraw: null, uMultiPart: null, uPass: null };
/** A sparse lattice (2 m spacing, 50 m radius: 51 points a side) keeps the sweeps cheap; the defaults' radius. */
const LOOK: GrassInput = { ...GRASS_DEFAULTS, density: 0.25, timeSec: 0 };

/** A real pass over a real field on the fake GL, with only the executor and cache the draw needs stubbed. */
function rigPass() {
  const fake = createFakeGl();
  const field = new GrassField();
  const executor = { applyPipeline() { fake.gl.useProgram(PROG.handle); } } as never;
  const cache = { bindVertexArray() {}, bindBufferBase() {}, note() {}, drawArraysInstanced() {} } as never;
  const p = new GrassPass({ gl: fake.gl, cache, executor, field, program: () => PROG, bindFrame() {} });
  return { fake, field, p };
}
type Rig = ReturnType<typeof rigPass>;

/** One staged layer's lattice uniforms (`u_gI`, `u_g`). */
interface LayerU { ints: number[]; u: number[] }
/** The first layer's uniforms (`ints`, `u`), every further layer's (`more`: the hybrid style's second lattice), and the window. */
interface Staged { ints: number[]; u: number[]; more: LayerU[]; originVx: number; originVz: number; rebuilds: number }
/** Stage and draw one frame; `anchor` undefined = the frame carries no anchorChar. Returns the uniforms the draw handed the GL. */
function frameOf(rig: Rig, cam: readonly number[], anchor: readonly number[] | undefined, look: GrassInput = LOOK): Staged {
  const from = rig.fake.log.length;
  rig.p.stage(look, Float64Array.from(cam), SRC, anchor === undefined ? undefined : Float64Array.from(anchor));
  rig.p.draw();
  const calls = rig.fake.since(from);
  // A styled layer writes its window / style uniforms first and its lattice (`u_gI`, `u_g`) second; the unstyled `grass` layer writes only the lattice.
  const layers = rig.p.stats.draws, stride = look.style !== undefined && look.style !== 0 ? 2 : 1;
  const all = (n: string): number[][] => calls.filter((c) => c.name === n).map((c) => Array.from(c.args[1] as ArrayLike<number>));
  const iv = all('uniform4iv'), fv = all('uniform4fv');
  expect(iv.length, 'one lattice upload per drawn layer').toBe(layers * stride);
  const at = (k: number): LayerU => ({ ints: iv[k * stride + stride - 1]!, u: fv[k * stride + stride - 1]! });
  const first = at(0);
  return { ints: first.ints, u: first.u, more: Array.from({ length: layers - 1 }, (_, k) => at(k + 1)), originVx: rig.field.originVx, originVz: rig.field.originVz, rebuilds: rig.field.rebuilds };
}

/** The camera `boom` metres behind the character at heading `yawDeg`, 1.5 m up (the horizontal offset is what turning in place changes). */
const camBehind = (char: readonly number[], yawDeg: number, boom: number): number[] => {
  const y = (yawDeg * Math.PI) / 180;
  return [char[0] - Math.sin(y) * boom, char[1] + 1.5, char[2] - Math.cos(y) * boom];
};

/**
 * The lattice points the frame draws, replayed from its uniforms the way the shader places them: a point is drawn when it is inside the radius of the lattice CENTRE and inside the window. Returns a
 * signature of the WORLD tiles drawn (tile index + offset, so it does not depend on which tile the lattice is centred on) and the greatest distance of a drawn point from `from` (world x, z).
 */
function drawnPoints(s: Staged, cam: readonly number[], from: readonly [number, number]): { sig: string; maxDist: number; n: number } {
  const [tx, tz, side, half] = s.ints;
  const sp = s.u[GRASS_U.spacing], radius = s.u[GRASS_U.radius];
  const winX = s.u[GRASS_U.winX], winZ = s.u[GRASS_U.winZ];
  const ax = s.u[GRASS_U.anchorX], az = s.u[GRASS_U.anchorZ];
  const out: [number, number] = [0, 0];
  const keys: string[] = [];
  let maxDist = 0;
  for (let j = -half; j <= half; j++) {
    for (let i = -half; i <= half; i++) {
      grassPlacement(s.ints, s.u, i, j, out);
      if (Math.hypot(out[0], out[1]) >= radius) continue;
      const wlx = out[0] - winX, wlz = out[1] - winZ; // the window test, centre-relative like the shader's
      if (wlx < 0 || wlz < 0 || wlx >= CELL * GRASS_WIN_CELLS || wlz >= CELL * GRASS_WIN_CELLS) continue;
      keys.push(`${tx + i},${tz + j}`);
      // the point in world metres: the camera, plus the centre's offset from it, plus the centre-relative position
      const wx = cam[0] + ax + out[0], wz = cam[2] + az + out[1];
      maxDist = Math.max(maxDist, Math.hypot(wx - from[0], wz - from[1]));
    }
  }
  expect(side).toBe(2 * half + 1);
  keys.sort();
  return { sig: keys.join(';'), maxDist, n: keys.length };
}

// The character stands 2 m past a cell line on both axes: a boom of 2.9 m or 10 m puts the camera on either side of it as the yaw turns.
const CHAR = [42 * CELL + 2, 3, 84 * CELL + 2] as const;
const BOOMS = [2.9, 10] as const;
/** The styled programs: thin blades (grassBlade), procedural cards (grassCard), shell fuzz (grassShell) and a hybrid with a second layer. */
const STYLES = [1, 5, 6, 7] as const;
const yaws = (): number[] => Array.from({ length: 72 }, (_, k) => k * 5);

describe('a yaw sweep at a fixed character position (the camera swings on its boom)', () => {
  for (const boom of BOOMS) {
    it(`boom ${boom} m, anchored: the window, the lattice and the set of drawn world points never change, and the fade centre is the character`, () => {
      const rig = rigPass();
      let ref: Staged | null = null, refSig = '';
      let max = 0;
      for (const yaw of yaws()) {
        const cam = camBehind(CHAR, yaw, boom);
        const s = frameOf(rig, cam, CHAR);
        const dp = drawnPoints(s, cam, [CHAR[0], CHAR[2]]);
        // the fade / radius centre: camera + the anchor uniform is the character, whatever the camera did
        expect(cam[0] + s.u[GRASS_U.anchorX], `yaw ${yaw} x`).toBeCloseTo(CHAR[0], 4);
        expect(cam[2] + s.u[GRASS_U.anchorZ], `yaw ${yaw} z`).toBeCloseTo(CHAR[2], 4);
        if (ref === null) { ref = s; refSig = dp.sig; expect(dp.n, 'the sweep has blades to compare').toBeGreaterThan(1000); continue; }
        expect(s.originVx, `yaw ${yaw}`).toBe(ref.originVx);
        expect(s.originVz, `yaw ${yaw}`).toBe(ref.originVz);
        // the lattice: tile, fraction, spacing, radius and the window offset are the CENTRE's, so they are bit-identical (only the camera height and the anchor offset are the camera's)
        expect(s.ints, `yaw ${yaw}`).toEqual(ref.ints);
        for (const k of [GRASS_U.fracX, GRASS_U.fracZ, GRASS_U.spacing, GRASS_U.radius, GRASS_U.winX, GRASS_U.winZ]) expect(s.u[k], `yaw ${yaw} slot ${k}`).toBe(ref.u[k]);
        expect(dp.sig, `yaw ${yaw}: the same world points are drawn`).toBe(refSig);
        max = Math.max(max, dp.maxDist);
      }
      expect(max, 'every drawn point is inside the radius of the CHARACTER').toBeLessThan(LOOK.radiusM);
      expect(rig.field.rebuilds, 'one window pack for the whole sweep').toBe(1);
    });

    it(`boom ${boom} m, NO anchor (positive control): the same sweep moves the window and changes the drawn set, so the test above can fail`, () => {
      const rig = rigPass();
      const sigs = new Set<string>(), origins = new Set<string>();
      for (const yaw of yaws()) {
        const cam = camBehind(CHAR, yaw, boom);
        const s = frameOf(rig, cam, undefined);
        sigs.add(drawnPoints(s, cam, [cam[0], cam[2]]).sig);
        origins.add(`${s.originVx},${s.originVz}`);
      }
      expect(sigs.size, "the drawn set follows the swinging camera").toBeGreaterThan(10);
      expect(origins.size, 'the window follows the camera across the cell line').toBeGreaterThan(1);
      expect(rig.field.rebuilds).toBeGreaterThan(1);
    });
  }

  it('the radius is the character\'s: with the camera 10 m away a blade just inside the radius of the character is drawn and one just outside it is not, at every yaw', () => {
    const rig = rigPass();
    for (const yaw of yaws()) {
      const cam = camBehind(CHAR, yaw, 10);
      const s = frameOf(rig, cam, CHAR);
      const dp = drawnPoints(s, cam, [CHAR[0], CHAR[2]]);
      // the nearest undrawn lattice point inside the window is at least `radius` from the character: nothing between the camera's circle and the character's is drawn by mistake
      const sp = s.u[GRASS_U.spacing], radius = s.u[GRASS_U.radius];
      expect(dp.maxDist).toBeLessThan(radius);
      expect(dp.maxDist, `yaw ${yaw}: the disc is full out to the radius (within a lattice step)`).toBeGreaterThan(radius - 2 * sp);
    }
  });
});

/** The slots of a layer that decide WHERE its lattice is centred and how far it reaches: tile, fractions, spacing, radius and the window offset. */
const CENTRE_SLOTS = [GRASS_U.fracX, GRASS_U.fracZ, GRASS_U.spacing, GRASS_U.radius, GRASS_U.winX, GRASS_U.winZ] as const;

// The styled programs build their lattice in their own staging path (GrassPass.stageStyled): the unstyled sweeps above never reach it, so a styled lattice centred on the camera would pass them.
describe('the styled grass lattices (thin blades, procedural cards, shell fuzz, the hybrid and its second layer) are centred on the character too', () => {
  for (const style of STYLES) {
    const look = (): GrassInput => grassInputForStyle(style, { ...GRASS_DEFAULTS, timeSec: 0 });
    for (const boom of BOOMS) {
      it(`style ${style}, boom ${boom} m, anchored: every layer's tile, fractions, spacing, radius and window offset are the character's at every yaw`, () => {
        const rig = rigPass();
        let ref: Staged | null = null;
        for (const yaw of yaws()) {
          const cam = camBehind(CHAR, yaw, boom);
          const s = frameOf(rig, cam, CHAR, look());
          const layers = [{ ints: s.ints, u: s.u }, ...s.more];
          expect(layers.length, `style ${style} layers`).toBe(style === 7 ? 2 : 1);
          for (const [k, l] of layers.entries()) {
            expect(cam[0] + l.u[GRASS_U.anchorX], `yaw ${yaw} layer ${k} x`).toBeCloseTo(CHAR[0], 4);
            expect(cam[2] + l.u[GRASS_U.anchorZ], `yaw ${yaw} layer ${k} z`).toBeCloseTo(CHAR[2], 4);
          }
          if (ref === null) { ref = s; continue; }
          const refLayers = [{ ints: ref.ints, u: ref.u }, ...ref.more];
          expect(s.originVx, `yaw ${yaw}`).toBe(ref.originVx);
          expect(s.originVz, `yaw ${yaw}`).toBe(ref.originVz);
          for (const [k, l] of layers.entries()) {
            expect(l.ints, `yaw ${yaw} layer ${k}`).toEqual(refLayers[k]!.ints);
            for (const slot of CENTRE_SLOTS) expect(l.u[slot], `yaw ${yaw} layer ${k} slot ${slot}`).toBe(refLayers[k]!.u[slot]);
          }
        }
        expect(rig.field.rebuilds, 'one window pack for the whole sweep').toBe(1);
      });

      it(`style ${style}, boom ${boom} m, NO anchor (positive control): the same sweep moves every layer's lattice with the camera, so the test above can fail`, () => {
        const rig = rigPass();
        const tiles = new Set<string>(), fracs = new Set<string>();
        let layerCount = 0;
        for (const yaw of yaws()) {
          const cam = camBehind(CHAR, yaw, boom);
          const s = frameOf(rig, cam, undefined, look());
          layerCount = 1 + s.more.length;
          for (const l of [{ ints: s.ints, u: s.u }, ...s.more]) {
            tiles.add(`${l.ints[0]},${l.ints[1]}`); fracs.add(`${l.u[GRASS_U.fracX]},${l.u[GRASS_U.fracZ]}`);
            expect(l.u[GRASS_U.anchorX]).toBe(0); expect(l.u[GRASS_U.anchorZ]).toBe(0);
          }
        }
        expect(layerCount).toBe(style === 7 ? 2 : 1);
        expect(fracs.size, 'the lattice fraction follows the swinging camera').toBeGreaterThan(10 * layerCount);
        expect(tiles.size, 'and so does the tile').toBeGreaterThan(layerCount);
      });
    }
  }
});

describe('the window follows the character with one cell of hysteresis', () => {
  const Z = 84 * CELL + 5;
  /** The window must reach the whole draw radius around the character on both axes, at every step. */
  const covers = (field: GrassField, x: number, z: number, r: number): boolean =>
    field.originVx * CELL <= x - r && (field.originVx + GRASS_WIN_CELLS) * CELL >= x + r && field.originVz * CELL <= z - r && (field.originVz + GRASS_WIN_CELLS) * CELL >= z + r;

  it('constants: a window of 9 cells centred on the centre cell (4 back), a hysteresis of one cell, and a 3 cell standing span that the window covers out to the largest radius', () => {
    expect(GRASS_WIN_HYST_CELLS).toBe(1);
    expect(GRASS_WIN_CELLS).toBe(2 * GRASS_WIN_BACK + 1);
    expect((2 * GRASS_WIN_HYST_CELLS + 1) * CELL + 2 * GRASS_MAX_RADIUS_M).toBeLessThanOrEqual(GRASS_WIN_CELLS * CELL);
  });

  it('walking east then back west: the window covers the radius at every step, moves exactly when the character is 2 cells from the centre cell (one cell later than the camera rule), and not on a turn-around', () => {
    const rig = rigPass();
    const R = GRASS_MAX_RADIUS_M;
    let x = 40 * CELL + 3, moves = 0, prevOrigin = Number.NaN;
    const cellAtMove: number[] = [], centreAtMove: number[] = [];
    const walk = (dx: number, steps: number): void => {
      for (let k = 0; k < steps; k++) {
        x += dx;
        const cam = [x - 8, 5, Z - 4]; // the camera trails on a boom: it is never the character's cell
        const s = frameOf(rig, cam, [x, 3, Z]);
        expect(covers(rig.field, x, Z, R), `x ${x}: window [${s.originVx}, +${GRASS_WIN_CELLS}) cells covers the radius`).toBe(true);
        if (s.originVx !== prevOrigin) {
          if (!Number.isNaN(prevOrigin)) { moves++; cellAtMove.push(Math.floor(x / CELL)); centreAtMove.push(prevOrigin + GRASS_WIN_BACK); }
          prevOrigin = s.originVx;
        }
      }
    };
    walk(0.25, 4 * 24 * 12); // 288 m east
    const eastMoves = moves;
    // each move happens at the first step the character's cell is 2 away from the OLD centre cell, and re-centres on the character's cell
    for (let k = 0; k < cellAtMove.length; k++) expect(cellAtMove[k] - centreAtMove[k], `move ${k}`).toBe(GRASS_WIN_HYST_CELLS + 1);
    // the camera rule moved on every cell line: 12 cells east; the band moves every 2 cells: about half as often
    expect(eastMoves).toBeGreaterThanOrEqual(5); expect(eastMoves).toBeLessThanOrEqual(7);
    // turn around right after a move: stepping back 6 m (inside the band) does not move it
    const before = rig.field.rebuilds;
    walk(-0.25, 24);
    expect(rig.field.rebuilds, 'a short step back moves nothing').toBe(before);
    walk(-0.25, 4 * 24 * 12 - 24); // and all the way back west
    expect(moves, 'the way back moves it too').toBeGreaterThan(eastMoves);
    for (let k = eastMoves; k < cellAtMove.length; k++) expect(centreAtMove[k] - cellAtMove[k], `move back ${k}`).toBe(GRASS_WIN_HYST_CELLS + 1);
  });

  it('jitter across a cell line within the band: 0 re-packs; with no anchor (the camera rule) the same jitter re-packs on every crossing', () => {
    const line = 42 * CELL;
    const run = (anchored: boolean): number => {
      const rig = rigPass();
      frameOf(rig, [line - 6, 5, Z], anchored ? [line - 6, 3, Z] : undefined);
      const base = rig.field.rebuilds;
      for (let k = 0; k < 200; k++) {
        const x = line + (k % 2 === 0 ? 6 : -6) + (k % 7) * 0.1;
        frameOf(rig, [x, 5, Z], anchored ? [x, 3, Z] : undefined);
      }
      return rig.field.rebuilds - base;
    };
    expect(run(true)).toBe(0);
    expect(run(false), 'positive control: the camera rule re-packs at every crossing').toBeGreaterThan(150);
  });

  it('the character crossing a cell line moves nothing at the line; the window moves only a full cell later, never earlier than the camera rule', () => {
    const rig = rigPass();
    const centre = 42; // the window centres on cell 42 once the character stands in it
    frameOf(rig, [centre * CELL + 10, 5, Z], [centre * CELL + 10, 3, Z]);
    expect(rig.field.originVx).toBe(centre - GRASS_WIN_BACK);
    for (const [x, want] of [[(centre + 1) * CELL + 0.1, centre], [(centre + 2) * CELL - 0.1, centre], [(centre + 2) * CELL, centre + 2]] as const) {
      frameOf(rig, [x - 8, 5, Z], [x, 3, Z]);
      expect(rig.field.originVx + GRASS_WIN_BACK, `x ${x}`).toBe(want);
    }
  });
});

describe('no anchor, or an anchor that cannot be the character: the grass is what it was', () => {
  const CAM = [101.7, 12, 233.4];
  it('no anchor (Map View, before login): the centre is the camera, the anchor uniform is 0, the window follows the camera cell with no band', () => {
    const rig = rigPass();
    const s = frameOf(rig, CAM, undefined);
    expect(s.u[GRASS_U.anchorX]).toBe(0); expect(s.u[GRASS_U.anchorZ]).toBe(0);
    const sp = s.u[GRASS_U.spacing];
    expect((s.ints[0] + s.u[GRASS_U.fracX]) * sp).toBeCloseTo(CAM[0], 4);
    expect((s.ints[1] + s.u[GRASS_U.fracZ]) * sp).toBeCloseTo(CAM[2], 4);
    expect(s.u[GRASS_U.winX]).toBeCloseTo(rig.field.originVx * CELL - CAM[0], 4);
    expect(s.originVx).toBe(Math.floor(CAM[0] / CELL) - GRASS_WIN_BACK);
    // one cell line crossed: the window follows at once
    const s2 = frameOf(rig, [CAM[0] + 24, CAM[1], CAM[2]], undefined);
    expect(s2.originVx).toBe(s.originVx + 1);
  });

  it('GOLDEN: with no anchor the lattice and the drawn world tiles are exactly what origin/acgl2 (80828c98f, before this PR) staged, for two cameras, the default look and style 5', () => {
    // Taken by running origin/acgl2 80828c98f's own GrassPass, GrassField and shader placement over this file's rig (a probe test in a checkout of that commit), so "unchanged" is a fact about the old code and
    // not a comparison of the new code with itself. The signature is the sha256 of the sorted world-tile list `drawnPoints` builds. Only the window offset differs, by exactly the one cell the window grew
    // (4 cells back instead of 3, GRASS_WIN_BACK): the old probe read winX -95 / winZ -91 and -89.25 / -72.5.
    const camA = [42 * CELL + 2 - 3, 4.5, 84 * CELL + 2 - 7], camB = [-13 * CELL + 17.25, 9, 5 * CELL + 0.5];
    const sha = (sig: string): string => createHash('sha256').update(sig).digest('hex');
    const GOLD = {
      A: { sig: 'f1bed0e94bb7e2025fcb5ff65475540fb873b8e85f47f782fc2f720b1ce02e53', n: 1965, ints: [503, 1005, 51, 25], fracX: 0.5, fracZ: 0.5, winX: -95 - CELL, winZ: -91 - CELL,
        s5: { ints: [1056, 2109, 69, 34], fracX: 0.15051010251045227, fracZ: 0.15459367632865906, spacing: 0.9534626007080078, radius: 32 } },
      B: { sig: 'fc5625f995468eae4790f56993f681f5cc60cba4487369416ea6baa5cb57c5da', n: 1962, ints: [-148, 60, 51, 25], fracX: 0.625, fracZ: 0.25, winX: -89.25 - CELL, winZ: -72.5 - CELL,
        s5: { ints: [-310, 126, 69, 34], fracX: 0.8635920286178589, fracZ: 0.38146620988845825, spacing: 0.9534626007080078, radius: 32 } },
    } as const;
    for (const [name, cam] of [['A', camA], ['B', camB]] as const) {
      const g = GOLD[name];
      const s = frameOf(rigPass(), cam, undefined);
      const dp = drawnPoints(s, cam, [cam[0], cam[2]]);
      expect(dp.n, `${name} count`).toBe(g.n);
      expect(sha(dp.sig), `${name} drawn world tiles`).toBe(g.sig);
      expect(s.ints, `${name} ints`).toEqual(g.ints);
      expect(s.u[GRASS_U.fracX], `${name} fracX`).toBe(g.fracX);
      expect(s.u[GRASS_U.fracZ], `${name} fracZ`).toBe(g.fracZ);
      expect(s.u[GRASS_U.spacing]).toBe(2); expect(s.u[GRASS_U.radius]).toBe(50);
      expect(s.u[GRASS_U.winX], `${name} winX`).toBe(g.winX); expect(s.u[GRASS_U.winZ], `${name} winZ`).toBe(g.winZ);
      const c = frameOf(rigPass(), cam, undefined, grassInputForStyle(5, { ...GRASS_DEFAULTS, timeSec: 0 }));
      expect(c.ints, `${name} style 5 ints`).toEqual(g.s5.ints);
      expect(c.u[GRASS_U.fracX], `${name} style 5 fracX`).toBe(g.s5.fracX);
      expect(c.u[GRASS_U.fracZ], `${name} style 5 fracZ`).toBe(g.s5.fracZ);
      expect(c.u[GRASS_U.spacing], `${name} style 5 spacing`).toBe(g.s5.spacing);
      expect(c.u[GRASS_U.radius], `${name} style 5 radius`).toBe(g.s5.radius);
    }
  });
  it('the camera standing on the character (first person, boom 0): the anchored frame carries exactly the uniforms and the window of the unanchored one', () => {
    for (const cam of [[101.7, 12, 233.4], [-40.2, 5, -300.9], [48000.123, 40, 47000.456]]) {
      const a = frameOf(rigPass(), cam, undefined);
      const b = frameOf(rigPass(), cam, [cam[0], cam[1], cam[2]]);
      expect(b.ints).toEqual(a.ints);
      expect(b.u).toEqual(a.u);
      expect([b.originVx, b.originVz]).toEqual([a.originVx, a.originVz]);
    }
  });

  it('an anchor farther from the camera than ANCHOR_MISMATCH_MAX_M (a dungeon frame feeds the anchor in another frame) is ignored: camera centre, zero offset; between ANCHOR_REL_MAX_M and that it is placed ANCHOR_REL_MAX_M out toward the character', () => {
    const rig = rigPass();
    const far = [CAM[0] + ANCHOR_MISMATCH_MAX_M + 1, CAM[1], CAM[2]];
    const a = frameOf(rig, CAM, far), b = frameOf(rigPass(), CAM, undefined);
    expect(a.u).toEqual(b.u); expect(a.ints).toEqual(b.ints);
    const near = frameOf(rigPass(), CAM, [CAM[0] + ANCHOR_REL_MAX_M - 1, CAM[1], CAM[2]]);
    expect(near.u[GRASS_U.anchorX], 'just inside the bound the anchor counts').toBeCloseTo(ANCHOR_REL_MAX_M - 1, 4);
    const out = frameOf(rigPass(), CAM, [CAM[0] + ANCHOR_REL_MAX_M + 30, CAM[1], CAM[2]]);
    expect(out.u[GRASS_U.anchorX], 'past it, clamped to ANCHOR_REL_MAX_M along the line to the character').toBeCloseTo(ANCHOR_REL_MAX_M, 4);
    const nan = frameOf(rigPass(), CAM, [NaN, 0, 0]);
    expect(nan.u).toEqual(b.u);
  });

  it('in the clamp band (full zoom, pitched 83 degrees: a 82 m boom) turning moves nothing: the lattice centre is the character\'s x and z at all 72 yaws; the proportional clamp swung it', () => {
    const cams = boomYawSweep(CHAR, { pitchDeg: 83 });
    expect(cams.length).toBe(72);
    const rig = rigPass();
    const centres: V3[] = [], swung: V3[] = [];
    for (const cam of cams) {
      expect(Math.hypot(CHAR[0] - cam[0], CHAR[1] - cam[1], CHAR[2] - cam[2]), 'the boom is in the band').toBeGreaterThan(ANCHOR_REL_MAX_M + 10);
      const s = frameOf(rig, cam, CHAR);
      centres.push(originPoint(cam, [s.u[GRASS_U.anchorX], 0, s.u[GRASS_U.anchorZ]]));
      const p = proportionalClampRel(CHAR, cam);
      swung.push(originPoint(cam, [p[0], 0, p[2]]));
    }
    for (const c of centres) { expect(c[0], 'the character\'s x').toBeCloseTo(CHAR[0], 3); expect(c[2], 'the character\'s z').toBeCloseTo(CHAR[2], 3); }
    expect(spread(centres, [0, 2]), 'identical at every yaw').toBeLessThan(1e-3);
    expect(spread(swung, [0, 2]), 'positive control: the proportional clamp moved the centre metres with the yaw').toBeGreaterThan(1);
  });

  it('the full-zoom boom pitched down through 75..88 degrees (64 m at about 81 degrees, about 100 m at the end): the lattice centre never jumps and stays within 64 m of the camera; the old hard switch moved it ten metres in one step', () => {
    const { cams, offsets } = boomPitchWalk(CHAR);
    expect(Math.min(...offsets)).toBeLessThan(ANCHOR_REL_MAX_M - 10);
    expect(Math.max(...offsets)).toBeGreaterThan(95);
    const rig = rigPass();
    const centres: V3[] = [], oldCentres: V3[] = [];
    for (const cam of cams) {
      const s = frameOf(rig, cam, CHAR);
      const rel: V3 = [s.u[GRASS_U.anchorX], 0, s.u[GRASS_U.anchorZ]];
      expect(Math.hypot(rel[0], rel[2]), 'the offset is never past 64 m').toBeLessThanOrEqual(ANCHOR_REL_MAX_M + 1e-3);
      centres.push(originPoint(cam, rel));
      const old = oldHardSwitchRel(CHAR, cam);
      oldCentres.push(originPoint(cam, [old[0], 0, old[2]]));
    }
    expect(worstJump(cams, centres, [0, 2]), 'the lattice centre moves no more than the camera\'s own step explains').toBeLessThan(0.05);
    expect(worstJump(cams, oldCentres, [0, 2]), 'positive control: the old hard switch').toBeGreaterThan(5);
  });

  it('the anchor leaving (Map View on) and coming back: the lattice is the camera\'s then the character\'s again, never a mix; the window, snapped to the camera\'s cell meanwhile, stays (it is within the band of the character)', () => {
    const rig = rigPass();
    const char = [42 * CELL + 2, 3, 84 * CELL + 2];
    const cam = camBehind(char, 90, 10);
    const on1 = frameOf(rig, cam, char);
    const off = frameOf(rig, cam, undefined);
    expect(off.u[GRASS_U.anchorX]).toBe(0);
    expect((off.ints[0] + off.u[GRASS_U.fracX]) * off.u[GRASS_U.spacing]).toBeCloseTo(cam[0], 4);
    expect(off.originVx).toBe(Math.floor(cam[0] / CELL) - GRASS_WIN_BACK); // no anchor: the camera's cell, no band
    const on2 = frameOf(rig, cam, char);
    expect(on2.ints).toEqual(on1.ints);
    for (const k of [GRASS_U.fracX, GRASS_U.fracZ, GRASS_U.spacing, GRASS_U.radius, GRASS_U.anchorX, GRASS_U.anchorZ]) expect(on2.u[k], `slot ${k}`).toBe(on1.u[k]);
    expect((on2.ints[0] + on2.u[GRASS_U.fracX]) * on2.u[GRASS_U.spacing]).toBeCloseTo(char[0], 4);
    expect(on2.originVx, 'the window stays where the unanchored frame put it: the character is one cell from its centre').toBe(off.originVx);
    expect(Math.abs(on2.originVx + GRASS_WIN_BACK - Math.floor(char[0] / CELL))).toBeLessThanOrEqual(GRASS_WIN_HYST_CELLS);
    expect(on2.u[GRASS_U.winX], 'and its offset is measured from the CHARACTER').toBeCloseTo(on2.originVx * CELL - char[0], 3);
  });
});

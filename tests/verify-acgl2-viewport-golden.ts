/**
 * The portal tunnel's camera and animation clock on acgl2's second viewport against the CURRENT three.js tunnel (`PortalSpaceRenderer`).
 *
 * Two layers, both pinned:
 *   - LIVE: for a grid of (game field of view, fade view-distance ratio, roll) the three side is built the way `PortalSpaceRenderer` builds and renders its
 *     camera (`buildCreatureModeCamera` at the retail position with the smartbox vertical FOV, then each render's `fovForViewDistanceRatio`,
 *     `nearForRetailVdst`, `updateProjectionMatrix`, the base quaternion and `rotateZ(roll)`); the acgl2 side is a `Viewport` configured like `PortalTunnel`
 *     and rendered once. The view and projection matrices must be EQUAL (bit for bit, as the frozen table is to both); FOV and near to 9 / 12 digits.
 *   - FROZEN: five of those cases and eight clock readings were printed from the three.js implementation BEFORE the acgl2 code was written
 *     (the GOLDEN table below is that output verbatim), so a later change to the three path cannot move both sides together unseen.
 * The animation clock: `portalAnimFrame(seconds, 120)` against `PortalAnimClock.frame` driven by a pinned clock.
 */
import { describe, expect, it } from 'vitest';
import {
  CREATURE_MODE_AMBIENT, PORTAL_CAMERA_POSITION, PORTAL_FAR, PORTAL_LIGHT_DIRECTION, PORTAL_LIGHT_INTENSITY, PortalTunnel, ViewportSet, portalAnimFrame, type ViewportLens,
} from '../packages/acgl2/src/index.js';
import { buildCreatureModeCamera, CREATURE_MODE_NEAR } from '../packages/renderer/src/ui/CreatureViewCamera.js';
import { PORTAL_CAMERA_POSITION as THREE_CAMERA, PortalAnimClock, portalSpaceVerticalFovDeg } from '../packages/renderer/src/effects/PortalSpaceRenderer.js';
import { fovForViewDistanceRatio, nearForRetailVdst } from '../packages/renderer/src/effects/PortalSpaceModel.js';
import { viewportRig } from './_harness/acgl2ViewportRig.ts';
import { GOLDEN_CAMERA, GOLDEN_FRAMES } from './_harness/acgl2ViewportGolden.ts';

const W = 1280, H = 720;
const TARGET = { framebuffer: null, width: W, height: H };

/** The three.js tunnel camera for one render, as PortalSpaceRenderer builds and renders it. */
function threeCamera(gameFov: number | undefined, ratio: number | null, roll: number) {
  const fov = portalSpaceVerticalFovDeg(gameFov, W / H);
  const camera = buildCreatureModeCamera([...THREE_CAMERA], W, H, fov, 1000);
  const baseQuat = camera.quaternion.clone();
  camera.fov = ratio === null ? fov : fovForViewDistanceRatio(fov, ratio);
  camera.near = nearForRetailVdst(camera.fov, CREATURE_MODE_NEAR);
  camera.updateProjectionMatrix();
  camera.quaternion.copy(baseQuat);
  camera.rotateZ((roll * Math.PI) / 180);
  camera.updateMatrixWorld(true);
  return { fov: camera.fov, near: camera.near, view: Array.from(camera.matrixWorldInverse.elements), proj: Array.from(camera.projectionMatrix.elements) };
}

/** The acgl2 side: a viewport configured as `PortalTunnel` configures it, rendered once; its Frame inputs. */
function acgl2Camera(gameFov: number | undefined, ratio: number | null, roll: number) {
  const v = viewportRig();
  const vp = v.make({ rect: { x: 0, y: 0, width: W, height: H }, cullNone: true, far: PORTAL_FAR, clearColor: [0, 0, 0, 1] });
  vp.setCamera(PORTAL_CAMERA_POSITION, roll);
  vp.setLight(PORTAL_LIGHT_DIRECTION, PORTAL_LIGHT_INTENSITY);
  const lens: ViewportLens = { kind: 'smartbox', gameFovDeg: gameFov, viewDistanceRatio: ratio };
  vp.setLens(lens);
  vp.render(TARGET);
  const f = vp.lastFrame;
  return { fov: f.fovDeg, near: f.near, view: Array.from(f.view), proj: Array.from(f.proj) };
}

const maxDiff = (a: ArrayLike<number>, b: ArrayLike<number>): number => { let m = 0; for (let i = 0; i < 16; i++) m = Math.max(m, Math.abs(a[i] - b[i])); return m; };

describe('the tunnel camera: acgl2 viewport vs the three.js tunnel', () => {
  it('the retail position, light and far plane are the three path\'s', () => {
    expect(Array.from(PORTAL_CAMERA_POSITION)).toEqual(Array.from(THREE_CAMERA));
    expect(PORTAL_LIGHT_INTENSITY).toBe(2.0);
    expect(Array.from(PORTAL_LIGHT_DIRECTION)).toEqual([0.3, -1.9, 0.65]);
  });

  const GAME_FOVS: Array<number | undefined> = [undefined, 110, 60];
  const RATIOS: Array<number | null> = [null, 1, 2.5, 120, 1000];
  const ROLLS = [0, 33.5, 180, 301];
  for (const gf of GAME_FOVS) {
    for (const ratio of RATIOS) {
      it(`game FOV ${gf ?? 'default'}, view-distance ratio ${ratio}: view and projection match for every roll`, () => {
        for (const roll of ROLLS) {
          const t = threeCamera(gf, ratio, roll);
          const a = acgl2Camera(gf, ratio, roll);
          expect(a.fov, `fov roll ${roll}`).toBeCloseTo(t.fov, 9);
          expect(a.near, `near roll ${roll}`).toBeCloseTo(t.near, 12);
          expect(maxDiff(a.view, t.view), `view roll ${roll}`).toBe(0);
          expect(maxDiff(a.proj, t.proj), `proj roll ${roll}`).toBe(0);
        }
      });
    }
  }

  it('FROZEN: five cases printed from the three.js tunnel before acgl2 existed', () => {
    for (const g of GOLDEN_CAMERA) {
      const a = acgl2Camera(g.gameFov, g.ratio, g.roll);
      expect(a.fov, g.key).toBeCloseTo(g.fov, 9);
      expect(a.near, g.key).toBeCloseTo(g.near, 12);
      expect(maxDiff(a.view, g.view), `${g.key} view`).toBe(0);
      expect(maxDiff(a.proj, g.proj), `${g.key} proj`).toBe(0);
      // and the three side still prints them (a moved three path fails here, not silently on both sides)
      const t = threeCamera(g.gameFov, g.ratio, g.roll);
      expect(maxDiff(t.view, g.view), `${g.key} three view`).toBe(0);
      expect(maxDiff(t.proj, g.proj), `${g.key} three proj`).toBe(0);
    }
  });
});

describe('the tunnel animation clock: acgl2 vs PortalAnimClock', () => {
  const TIMES = [0, 0.0249, 0.025, 1, 2.999, 3.0, 3.025, 61.3];
  it('the frame at fixed times equals the three clock\'s (looped, 40 fps, 120 frames)', () => {
    const clk = new PortalAnimClock({ partFrames: Array.from({ length: 120 }, () => ({ hooks: [] })) });
    let now = 0;
    clk.clock = () => now;
    clk.start(0);
    for (const t of TIMES) {
      now = t * 1000;
      expect(portalAnimFrame(t, 120), `t=${t}`).toBe(clk.frame);
    }
  });

  it('FROZEN: the readings printed from the three clock', () => {
    for (const t of TIMES) expect(portalAnimFrame(t, 120), `t=${t}`).toBe(GOLDEN_FRAMES[String(t)]);
    // before the start the clock reads frame 0, an empty animation reads 0
    expect(portalAnimFrame(-5, 120)).toBe(0);
    expect(portalAnimFrame(10, 0)).toBe(0);
  });
});

describe('PortalTunnel configures its viewport as gmSmartBoxUI::PostInit does', () => {
  it('dispose (no dats) is terminal and frees the viewport through its owner: set empty, buffer and block texture deleted; render, build and start refuse', () => {
    const v = viewportRig();
    const set = new ViewportSet(() => v.host);
    const vp = set.create({ rect: { x: 0, y: 0, width: W, height: H } });
    const tunnel = new PortalTunnel(vp, { getFileData: () => null }, () => set.destroy(vp));
    tunnel.render(TARGET, { nowMs: 0, rollDeg: 0, viewDistanceRatio: null, gameFovDeg: 90 }); // the viewport's FrameUbos exists
    const buf = v.r.fake.deleted('buffer').length, tex = v.r.fake.deleted('texture').length;
    expect(set.count).toBe(1);
    tunnel.dispose();
    expect(set.count).toBe(0);
    expect(v.r.fake.deleted('buffer').length - buf).toBe(1);
    expect(v.r.fake.deleted('texture').length - tex).toBe(1);
    expect(() => tunnel.render(TARGET, { nowMs: 0, rollDeg: 0, viewDistanceRatio: null, gameFovDeg: 90 })).toThrow(/portal tunnel disposed/);
    expect(tunnel.build()).toBe(false);
    expect(tunnel.objectHandle).toBe(-1); // build made no object in the destroyed viewport's band
    tunnel.start(1000);
    expect(tunnel.running).toBe(false);
  });

  it('camera, light, ambient, far plane, black clear, unculled; a render with no dat yet still clears and takes the roll and the lens', () => {
    const v = viewportRig();
    const vp = v.make({ rect: { x: 0, y: 0, width: W, height: H } });
    const tunnel = new PortalTunnel(vp, { getFileData: () => null });
    expect(tunnel.dids).toEqual({ setup: 0x02000306, animation: 0x030005ac }); // no mapper readable: the shipped values
    expect(tunnel.ready).toBe(false);
    expect(Array.from(vp.cameraPos)).toEqual([0.24, -2.7, 0.88]);
    expect(Array.from(vp.lightDirection)).toEqual([0.3, -1.9, 0.65]);
    expect(vp.lightIntensity).toBe(2.0);
    expect(vp.lightOn).toBe(true);
    expect(vp.ambient).toBe(CREATURE_MODE_AMBIENT);
    expect(vp.far).toBe(1000);
    expect(vp.cullNone).toBe(true);
    expect(vp.clearColor).toEqual([0, 0, 0, 1]);
    const from = v.r.fake.log.length;
    tunnel.render(TARGET, { nowMs: 5000, rollDeg: 120, viewDistanceRatio: 4, gameFovDeg: 100 });
    expect(vp.rollDeg).toBe(120);
    expect(vp.lastFrame.fovDeg).toBeCloseTo(fovForViewDistanceRatio(portalSpaceVerticalFovDeg(100, W / H), 4), 9);
    expect(v.r.fake.since(from).filter((c) => c.name === 'clear')).toHaveLength(1);
    expect(tunnel.running).toBe(false);
    tunnel.start(5000);
    expect(tunnel.running).toBe(true);
    tunnel.stop();
    expect(tunnel.running).toBe(false);
  });
});

/**
 * The portal tunnel's camera and animation clock on acgl2's second viewport.
 *
 *   - FROZEN: five (game field of view, fade view-distance ratio, roll) cases and eight clock readings were printed from the three.js tunnel BEFORE the acgl2
 *     code was written (the GOLDEN table in tests/_harness/acgl2ViewportGolden.ts is that output verbatim). The three.js tunnel is deleted (C9), so these
 *     tables are now the only reference: the acgl2 viewport's view and projection must equal them bit for bit, FOV and near to 9 / 12 digits.
 *   - The animation clock: `portalAnimFrame(seconds, 120)` against `PortalAnimClock.frame` (effects/PortalSpaceClock.ts, the host's sound-hook clock) driven by a pinned clock.
 */
import { describe, expect, it } from 'vitest';
import {
  CREATURE_MODE_AMBIENT, PORTAL_CAMERA_POSITION, PORTAL_FAR, PORTAL_LIGHT_DIRECTION, PORTAL_LIGHT_INTENSITY, PortalTunnel, ViewportSet, portalAnimFrame, type ViewportLens,
} from '../packages/acgl2/src/index.js';
import { PortalAnimClock, portalSpaceVerticalFovDeg } from '../packages/renderer/src/effects/PortalSpaceClock.js';
import { fovForViewDistanceRatio } from '../packages/renderer/src/effects/PortalSpaceModel.js';
import { viewportRig } from './_harness/acgl2ViewportRig.ts';
import { GOLDEN_CAMERA, GOLDEN_FRAMES } from './_harness/acgl2ViewportGolden.ts';

const W = 1280, H = 720;
const TARGET = { framebuffer: null, width: W, height: H };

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

describe('the tunnel camera on the acgl2 viewport', () => {
  it('the retail position, light and far plane (gmSmartBoxUI::PostInit)', () => {
    expect(Array.from(PORTAL_CAMERA_POSITION)).toEqual([0.24, -2.7, 0.88]);
    expect(PORTAL_LIGHT_INTENSITY).toBe(2.0);
    expect(Array.from(PORTAL_LIGHT_DIRECTION)).toEqual([0.3, -1.9, 0.65]);
  });

  it('FROZEN: five cases printed from the three.js tunnel before acgl2 existed', () => {
    for (const g of GOLDEN_CAMERA) {
      const a = acgl2Camera(g.gameFov, g.ratio, g.roll);
      expect(a.fov, g.key).toBeCloseTo(g.fov, 9);
      expect(a.near, g.key).toBeCloseTo(g.near, 12);
      expect(maxDiff(a.view, g.view), `${g.key} view`).toBe(0);
      expect(maxDiff(a.proj, g.proj), `${g.key} proj`).toBe(0);
    }
  });
});

describe('the tunnel animation clock: acgl2 vs the host\'s PortalAnimClock', () => {
  const TIMES = [0, 0.0249, 0.025, 1, 2.999, 3.0, 3.025, 61.3];
  it('the frame at fixed times equals the host clock\'s (looped, 40 fps, 120 frames)', () => {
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

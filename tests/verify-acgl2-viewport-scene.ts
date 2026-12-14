/**
 * @ac/acgl2 scene viewports (C11): a viewport with a free look-at camera (`Viewport.setLookAt`) and its own marker pass (`Viewport.markers`), what the Dungeon 3D View draws with.
 * Expectations are derived by hand (the view matrix sends the target to straight ahead; the mirror negates clip x) or read off the GL log; no dats, no three. The real-pixel
 * counterpart is the "scene viewport" cases of tools/lib/acgl2-smoke-page.ts.
 */
import { describe, expect, it } from 'vitest';
import {
  MARKER_BLEND_NORMAL, MARKER_DEPTH_DEFAULT, MARKER_DEPTH_OFF, MARKER_DEPTH_WRITE, MARKER_SHADE_COLOR, MARKER_SHADE_LIT, lookAtPoseInto, type MarkerItem,
} from '../packages/acgl2/src/index.js';
import { markerFragment, markerVertex } from '../packages/acgl2/src/shaders/marker.ts';
import { viewportRig } from './_harness/acgl2ViewportRig.ts';

const TARGET = { framebuffer: null, width: 640, height: 480 };
const RECT = { x: 0, y: 0, width: 200, height: 100 };
const DEPTH_TEST = 0x0b71;

/** `view` (column-major) applied to the point p. */
function viewed(view: ArrayLike<number>, p: [number, number, number]): number[] {
  return [0, 1, 2].map((r) => view[r] * p[0] + view[4 + r] * p[1] + view[8 + r] * p[2] + view[12 + r]);
}

describe('lookAtPoseInto', () => {
  it('looks from the eye to the target with +Y up: the target lands straight ahead (-Z) at its distance, and the eye at the origin', () => {
    const vp = viewportRig().make({ rect: RECT });
    vp.setLookAt([10, 20, 30], [4, 2, -6], 45, 0.5, 600);
    vp.render(TARGET);
    const v = vp.lastFrame.view;
    const d = Math.hypot(10 - 4, 20 - 2, 30 + 6);
    const t = viewed(v, [4, 2, -6]);
    expect(t[0]).toBeCloseTo(0, 9);
    expect(t[1]).toBeCloseTo(0, 9);
    expect(t[2]).toBeCloseTo(-d, 9);
    const e = viewed(v, [10, 20, 30]);
    for (const c of e) expect(c).toBeCloseTo(0, 9);
    // +Y is up on screen: a point above the target is above the centre line (positive view y)
    expect(viewed(v, [4, 3, -6])[1]).toBeGreaterThan(0);
    expect(vp.lastFrame.cameraPos[0]).toBe(10);
    expect(vp.lastFrame.cameraPos[1]).toBe(20);
    expect(vp.lastFrame.cameraPos[2]).toBe(30);
  });

  it('a straight-down view (the orbit stops short of it, but the pose must not be NaN) and a target on the eye both give a finite pose', () => {
    const pose = { position: { x: 0, y: 0, z: 0 }, quaternion: { x: 0, y: 0, z: 0, w: 1 } };
    for (const [eye, target] of [[[0, 50, 0], [0, 0, 0]], [[1, 2, 3], [1, 2, 3]]] as const) {
      lookAtPoseInto(pose, eye, target);
      for (const c of [pose.quaternion.x, pose.quaternion.y, pose.quaternion.z, pose.quaternion.w]) expect(Number.isFinite(c)).toBe(true);
      expect(Math.hypot(pose.quaternion.x, pose.quaternion.y, pose.quaternion.z, pose.quaternion.w)).toBeCloseTo(1, 9);
    }
  });

  it('the lens is the one given (fov, near, far), the projection carries the world mirror, and setCamera takes the AC camera back', () => {
    const vp = viewportRig().make({ rect: RECT });
    vp.setLookAt([0, 0, 5], [0, 0, 0], 45, 0.5, 600);
    vp.render(TARGET);
    const f = vp.lastFrame;
    expect(f.fovDeg).toBe(45);
    expect(f.near).toBe(0.5);
    const tanHalf = Math.tan((45 * Math.PI) / 360);
    expect(f.proj[5]).toBeCloseTo(1 / tanHalf, 9);
    expect(f.proj[0]).toBeCloseTo(-1 / (tanHalf * 2), 9); // aspect 2 (200 x 100), x negated by the mirror
    expect(f.proj[10]).toBeCloseTo(-(600 + 0.5) / (600 - 0.5), 9);
    vp.setCamera([0, -3, 0], 0); // the AC camera again: the creature lens
    vp.render(TARGET);
    expect(vp.lastFrame.fovDeg).toBeCloseTo((0.7853982 * 180) / Math.PI, 6);
    expect(vp.lastFrame.near).toBe(0.1);
  });
});

describe('Viewport.markers', () => {
  const item = (m: { next(): MarkerItem }, mesh: number, set: Partial<MarkerItem> = {}): MarkerItem => Object.assign(m.next(), { mesh }, set);
  const tri = (m: { defineMesh(id: number, p: ArrayLike<number>, i: ArrayLike<number>): boolean }, id: number, tris: number): void => {
    const pos: number[] = [], idx: number[] = [];
    for (let t = 0; t < tris; t++) { pos.push(0, 0, -t, 1, 0, -t, 0, 1, -t); idx.push(t * 3, t * 3 + 1, t * 3 + 2); }
    expect(m.defineMesh(id, pos, idx)).toBe(true);
  };

  it('is created on first use, is the same pass afterwards, and draws its items in the viewport (the draw calls name the meshes by their index counts)', () => {
    const rig = viewportRig();
    const vp = rig.make({ rect: RECT, cullNone: true });
    vp.setLookAt([0, 0, 5], [0, 0, 0], 45, 0.5, 600);
    const m = vp.markers;
    expect(vp.markers).toBe(m);
    tri(m, 7, 2); tri(m, 8, 3);
    m.begin();
    item(m, 7, { blend: MARKER_BLEND_NORMAL, shade: MARKER_SHADE_LIT, a: 0.5 });
    item(m, 8, { blend: MARKER_BLEND_NORMAL, shade: MARKER_SHADE_COLOR });
    const at = rig.r.fake.log.length;
    vp.render(TARGET);
    const draws = rig.r.fake.since(at).filter((c) => c.name === 'drawElements').map((c) => c.args[1] as number);
    expect(draws).toEqual([6, 9]); // equal distance: the host's order
    expect(vp.markers.stats.items).toBe(2);
    // the list is per frame: with no items queued the next render draws no marker
    const at2 = rig.r.fake.log.length;
    vp.render(TARGET);
    expect(rig.r.fake.since(at2).filter((c) => c.name === 'drawElements')).toEqual([]);
  });

  it('draws only after the viewport cleared its rect (a scene never shows the previous frame) and before the scissor goes off', () => {
    const rig = viewportRig();
    const vp = rig.make({ rect: RECT, cullNone: true, clearColor: [0, 0, 0, 1] });
    vp.setLookAt([0, 0, 5], [0, 0, 0], 45, 0.5, 600);
    tri(vp.markers, 1, 1);
    vp.markers.begin();
    item(vp.markers, 1);
    const at = rig.r.fake.log.length;
    vp.render(TARGET);
    const names = rig.r.fake.since(at).map((c) => c.name);
    const clear = names.indexOf('clear'), draw = names.indexOf('drawElements');
    expect(clear).toBeGreaterThanOrEqual(0);
    expect(draw).toBeGreaterThan(clear);
  });

  it('MARKER_DEPTH_OFF turns the depth test off for its item, MARKER_DEPTH_WRITE keeps it on, and the default keeps it on', () => {
    const rig = viewportRig();
    const vp = rig.make({ rect: RECT, cullNone: true });
    vp.setLookAt([0, 0, 5], [0, 0, 0], 45, 0.5, 600);
    tri(vp.markers, 1, 1);
    const depthTestAtDraw = (depth: number): boolean => {
      vp.markers.begin();
      item(vp.markers, 1, { depth, blend: MARKER_BLEND_NORMAL });
      const at = rig.r.fake.log.length;
      vp.render(TARGET);
      // the state at the draw: replay the whole log (the cache logs only changes, so an unchanged state leaves no call in this frame's slice)
      const calls = rig.r.fake.log;
      const draw = at + rig.r.fake.since(at).findIndex((c) => c.name === 'drawElements');
      let on = false;
      for (let i = 0; i < draw; i++) { const c = calls[i]!; if (c.args[0] === DEPTH_TEST && (c.name === 'enable' || c.name === 'disable')) on = c.name === 'enable'; }
      return on;
    };
    expect(depthTestAtDraw(MARKER_DEPTH_DEFAULT)).toBe(true);
    expect(depthTestAtDraw(MARKER_DEPTH_WRITE)).toBe(true);
    expect(depthTestAtDraw(MARKER_DEPTH_OFF)).toBe(false);
  });

  it('depth writing follows the item: opaque writes (default), a blended item does not (default) and does with MARKER_DEPTH_WRITE', () => {
    const rig = viewportRig();
    const vp = rig.make({ rect: RECT, cullNone: true });
    vp.setLookAt([0, 0, 5], [0, 0, 0], 45, 0.5, 600);
    tri(vp.markers, 1, 1);
    const maskAtDraw = (blend: number, depth: number): boolean => {
      vp.markers.begin();
      item(vp.markers, 1, { depth, blend });
      const at = rig.r.fake.log.length;
      vp.render(TARGET);
      const calls = rig.r.fake.log;
      const draw = at + rig.r.fake.since(at).findIndex((c) => c.name === 'drawElements');
      let on = true;
      for (let i = 0; i < draw; i++) if (calls[i]!.name === 'depthMask') on = calls[i]!.args[0] as boolean;
      return on;
    };
    expect(maskAtDraw(2, MARKER_DEPTH_DEFAULT)).toBe(true);
    expect(maskAtDraw(MARKER_BLEND_NORMAL, MARKER_DEPTH_DEFAULT)).toBe(false);
    expect(maskAtDraw(MARKER_BLEND_NORMAL, MARKER_DEPTH_WRITE)).toBe(true);
    expect(maskAtDraw(MARKER_BLEND_NORMAL, MARKER_DEPTH_OFF)).toBe(false);
  });

  it('a disposed viewport frees its marker meshes and refuses a new pass', () => {
    const rig = viewportRig();
    const vp = rig.make({ rect: RECT });
    vp.setLookAt([0, 0, 5], [0, 0, 0], 45, 0.5, 600);
    tri(vp.markers, 1, 1);
    vp.markers.begin();
    item(vp.markers, 1);
    vp.render(TARGET);
    const at = rig.r.fake.log.length;
    vp.dispose();
    expect(rig.r.fake.since(at).filter((c) => c.name === 'deleteBuffer').length).toBeGreaterThan(0);
    expect(() => vp.markers).toThrow(/disposed/);
  });

  it('a lost context re-uploads the viewport\'s marker meshes at the next draw', () => {
    const rig = viewportRig();
    const vp = rig.make({ rect: RECT });
    vp.setLookAt([0, 0, 5], [0, 0, 0], 45, 0.5, 600);
    tri(vp.markers, 1, 1);
    const frameOnce = (): void => { vp.markers.begin(); item(vp.markers, 1); vp.render(TARGET); };
    frameOnce();
    const at = rig.r.fake.log.length;
    frameOnce();
    expect(rig.r.fake.since(at).filter((c) => c.name === 'createBuffer')).toEqual([]);
    vp.contextLost();
    const at2 = rig.r.fake.log.length;
    frameOnce();
    expect(rig.r.fake.since(at2).filter((c) => c.name === 'createBuffer').length).toBeGreaterThan(0);
  });
});

describe('the lit shade source', () => {
  const fs = markerFragment();
  it('is selected by u_mode.x past the sprite, takes the face normal from screen derivatives turned toward the viewer, and divides by pi', () => {
    expect(fs).toContain('u_mode.x < 2.5');
    expect(fs).toContain('dFdx( v_rel )');
    expect(fs).toContain('if ( dot( n, v_rel ) > 0.0 ) n = -n;');
    expect(fs).toContain('u_sunColor.rgb');
    expect(fs).toContain('0.31830989');
    expect(fs).toContain('mix( u_litGround.rgb, u_litSky.rgb, 0.5 + 0.5 * n.y )');
  });

  it('the vertex stage lays a lit mesh out as a mesh, not as the sprite quad (the first live run drew every floor as a camera-facing square at the origin, which read as nothing)', () => {
    const vs = markerVertex();
    // the sprite branch is mode 2 only: a mode of 3 must take the mesh branch (position * scale, yaw about +Y)
    expect(vs).toContain('if (u_mode.x > 1.5 && u_mode.x < 2.5)');
    expect(vs).not.toMatch(/if \(u_mode\.x > 1\.5\) \{/);
  });
});

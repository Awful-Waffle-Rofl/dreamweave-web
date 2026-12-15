/**
 * camera-state: the ONE page-side reader of the world camera for tools that must run against BOTH a three.js build (the pinned fdf0e334 reference: `sm.camera` is a THREE.PerspectiveCamera)
 * and an acgl2 build (C14z and later: no three camera; `sm.cameraRecord` is the camera and `sm.publishCameraPose` moves it).
 *
 * Splice `CAMERA_STATE_JS` into a page task. It declares `camState` with
 *
 *   camState.kind(sm)        'record' (the camera record), 'three' (a three camera) or 'none'. The record wins when both exist.
 *   camState.id(sm)          the camera object itself (record or three camera), null when 'none': compare it with the one taken before to learn that the build swapped its camera.
 *   camState.read(sm)        a snapshot { kind, pos, quat, scale, view, projection, world } of plain arrays (copies): pos [x y z], quat [x y z w], scale [x y z] (null for a record, which has none),
 *                            view = world-to-camera 4x4, world = camera-to-world 4x4, projection 4x4, all column-major. Null when 'none'.
 *   camState.apply(sm, snap) put a snapshot back: `publishCameraPose` on a record build, position / quaternion / scale and a matrix refresh on a three camera.
 *
 * A tool that only needs the pose to hold still (the frozen perf and pixel tasks) reads once and applies on every later draw; a tool that projects a point reads `view` and `projection`.
 * Nothing here imports three: the three shape is read through its own methods (toArray, fromArray, updateMatrixWorld), so a unit test drives it with plain stand-ins.
 */
export const CAMERA_STATE_JS = `const camState = (() => {
  const rec = (sm) => { const r = sm && sm.cameraRecord; return r && r.pos && r.quat ? r : null; };
  const thr = (sm) => { const c = sm && sm.camera; return c && c.position && c.quaternion ? c : null; };
  const kind = (sm) => (rec(sm) ? 'record' : thr(sm) ? 'three' : 'none');
  const id = (sm) => rec(sm) || thr(sm) || null;
  const read = (sm) => {
    const r = rec(sm);
    if (r) return { kind: 'record', pos: Array.from(r.pos), quat: Array.from(r.quat), scale: null, view: Array.from(r.view), projection: Array.from(r.projection), world: Array.from(r.world) };
    const c = thr(sm);
    if (!c) return null;
    c.updateMatrixWorld();
    return { kind: 'three', pos: c.position.toArray(), quat: c.quaternion.toArray(), scale: c.scale.toArray(), view: Array.from(c.matrixWorldInverse.elements), projection: Array.from(c.projectionMatrix.elements), world: Array.from(c.matrixWorld.elements) };
  };
  const apply = (sm, s) => {
    if (!s) return;
    if (s.kind === 'record') { sm.publishCameraPose(s.pos[0], s.pos[1], s.pos[2], { x: s.quat[0], y: s.quat[1], z: s.quat[2], w: s.quat[3] }); return; }
    const c = thr(sm);
    if (!c) return;
    c.position.fromArray(s.pos); c.quaternion.fromArray(s.quat); c.scale.fromArray(s.scale); c.updateMatrixWorld(true);
  };
  return { kind, id, read, apply };
})();`;

/** The snapshot shape `camState.read` returns (for tests and for a tool that carries one across page evaluations). */
export interface CameraSnapshot {
  kind: 'record' | 'three';
  pos: number[];
  quat: number[];
  scale: number[] | null;
  view: number[];
  projection: number[];
  world: number[];
}

/**
 * The doorway-cull pixel A/B's control (tools/probe-doorway-cull-ab.ts CONTROL=nulls): a page task that, with the cull
 * OFF on both sides, gives B one extra draw per wall the cull would hide now. Each is a copy of that wall (its
 * geometry, its world matrix, render order and frustum flag, a clone of each material; an InstancedMesh keeps its
 * count and instance matrices) that writes nothing:
 * colorWrite, depthWrite and stencilWrite false (so no stencil test either). The draw list changes by the same draws
 * and programs as the cull's, and no pixel can: a diff it produces is the GPU or driver, not the cull.
 *
 * The task rebuilds the copies (removing the last set), installs `window.__abSet(b)` (b shows them; the cull stays
 * off) and returns how many it made.
 *
 * `flood` (AB=flood CONTROL=nulls): the copies are only of what the doorway FLOOD hides on top of the union cull: the
 * hidden set with the flood off is taken first (the cull applies at once through the setter, with no render between), then
 * the set with it on, and the copies are the difference. The flood goes back to following the page afterwards.
 */
export function buildNullDrawsTask(culledKey: string, flood = false): string {
  return `(() => {
  const sm = window.__ac.sceneManager, KEY = ${JSON.stringify(culledKey)}, FLOOD = ${flood};
  for (const o of window.__nullDraws ?? []) o.removeFromParent();
  window.acDebug.setDoorwayRectCull(true);
  const hiddenNow = (into) => { sm.scene.traverse((o) => { if (o.isMesh && o.userData && o.userData[KEY] !== undefined && !o.visible) into.push(o); }); return into; };
  let walls;
  if (FLOOD) {
    window.acDebug.setDoorwayFlood(false);
    const before = new Set(hiddenNow([]));
    window.acDebug.setDoorwayFlood(true);
    walls = hiddenNow([]).filter((o) => !before.has(o));
  } else walls = hiddenNow([]);
  const nulls = walls.map((w) => {
    const mats = (Array.isArray(w.material) ? w.material : [w.material]).map((m) => {
      const c = m.clone(); c.colorWrite = false; c.depthWrite = false; c.stencilWrite = false; return c;
    });
    const n = w.isInstancedMesh ? new w.constructor(w.geometry, Array.isArray(w.material) ? mats : mats[0], w.count)
      : new w.constructor(w.geometry, Array.isArray(w.material) ? mats : mats[0]);
    if (w.isInstancedMesh) { n.instanceMatrix.copy(w.instanceMatrix); n.count = w.count; if (w.boundingSphere) n.boundingSphere = w.boundingSphere.clone(); }
    n.name = 'nullDraw:' + (w.parent ? w.parent.name : '') + '/' + w.id;
    n.matrixAutoUpdate = false; n.matrix.copy(w.matrixWorld); n.matrixWorld.copy(w.matrixWorld);
    n.renderOrder = w.renderOrder; n.frustumCulled = w.frustumCulled; n.castShadow = false; n.receiveShadow = w.receiveShadow;
    n.visible = false; n.userData.nullDraw = true;
    sm.scene.add(n);
    return n;
  });
  window.acDebug.setDoorwayRectCull(false);
  if (FLOOD) window.acDebug.setDoorwayFlood(false);
  window.__nullDraws = nulls;
  window.__abSet = (b) => { window.acDebug.setDoorwayRectCull(false); for (const n of nulls) n.visible = !!b; };
  return nulls.length;
})()`;
}

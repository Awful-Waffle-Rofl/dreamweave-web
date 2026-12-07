import { holdOcclusionOffScript } from './doorway-cull-ab-scripts.ts';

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
  // The flood and both occlusion rules are on by default: the rules are held off, and so is the flood unless it is the thing under test (below), so the copies are exactly what the union cull
  // (or, with flood, the flood alone) hides.
  ${holdOcclusionOffScript(!flood)}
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

/**
 * The MATCHED control for AB=flood (tools/probe-doorway-cull-ab.ts CONTROL=inplace). The union cull stays ON and the flood OFF on both sides, so A is
 * the flood run's A exactly. B draws the same list, in the same order, with the same programs, except that every mesh the flood would hide
 * (effectively visible with the flood off, hidden with it on; walls, furniture and object parts alike) is drawn as a zero-pixel draw IN PLACE:
 * colorWrite, depthWrite and stencilWrite are switched off for that one draw from the mesh's own onBeforeRender and restored from its onAfterRender, so
 * the sort keys (render order, material id, depth, object id) and the draw count are unchanged and nothing is added to the scene. The flood run's B
 * differs from it only in that those draws are absent. A diff here is the GPU or driver answering the same draw list; a flood diff inside this
 * control's range is therefore not evidence about the flood.
 *
 * Installs `window.__abSet(b)` and `window.__inplaceUndo()`; returns how many meshes are nulled.
 */
export function buildInPlaceNullsTask(): string {
  return `(() => {
  const sm = window.__ac.sceneManager;
  window.__inplaceUndo?.();
  const meshes = []; sm.scene.traverse((o) => { if (o.isMesh) meshes.push(o); });
  const eff = (o) => { for (let n = o; n; n = n.parent) if (!n.visible) return false; return true; };
  window.acDebug.setDoorwayRectCull(true);
  ${holdOcclusionOffScript(false)}   // both occlusion rules are on by default and rule 1 rides the flood: hold them off, so the nulled set is the flood alone
  window.acDebug.setDoorwayFlood(false);
  const before = new Set(meshes.filter(eff));
  window.acDebug.setDoorwayFlood(true);
  const hidden = [...before].filter((m) => !eff(m));
  window.acDebug.setDoorwayFlood(false);
  window.__nullInPlace = false;
  const undo = [];
  for (const m of hidden) {
    const ob = m.onBeforeRender, oa = m.onAfterRender;
    const mats = [...new Set((Array.isArray(m.material) ? m.material : [m.material]).filter(Boolean))];
    let saved = null;
    m.onBeforeRender = function (...a) {
      if (window.__nullInPlace) { saved = mats.map((x) => [x.colorWrite, x.depthWrite, x.stencilWrite]); for (const x of mats) { x.colorWrite = false; x.depthWrite = false; x.stencilWrite = false; } }
      return ob.apply(this, a);
    };
    m.onAfterRender = function (...a) {
      const r = oa.apply(this, a);
      if (saved) { mats.forEach((x, i) => { x.colorWrite = saved[i][0]; x.depthWrite = saved[i][1]; x.stencilWrite = saved[i][2]; }); saved = null; }
      return r;
    };
    undo.push(() => { m.onBeforeRender = ob; m.onAfterRender = oa; });
  }
  window.__inplaceUndo = () => { for (const u of undo) u(); undo.length = 0; window.__nullInPlace = false; window.__inplaceUndo = undefined; };
  // Re-apply the cull (flood off) before every render, as the flood arm's switch does: a direct sceneManager.render() restores what the cull hid, so without it both sides draw the uncut list.
  window.__abSet = (b) => { window.__nullInPlace = !!b; window.acDebug.setDoorwayFlood(false); };
  return hidden.length;
})()`;
}

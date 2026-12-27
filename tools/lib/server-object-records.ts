/**
 * Page-source helpers for the perf-lab and probe tools that measure SERVER OBJECTS. Since C1b-3f-5 a server object has no three.js node: it is its ObjectRecord
 * (`obj.record`; `record.geometry === true` when it has parts) and acgl2 files and draws it only while `record.drawn` is true, from the object feed that runs inside
 * the world draw (`__ac.acgl2.objectFeed()`; `feed.drewRecord(rec)` is "the feed filed and posed this record, or held it unposed as off camera, in the last frame it ran"). So:
 *   - the draw gate a tool closes to hide objects is `record.drawn` (what `ServerObjectManager.applyVisibility` writes every frame), not a node's `visible`;
 *   - "drawn by acgl2" is the feed's own stamp (`drewRecord`), not a count of three draws under a root;
 *   - an object's place is `record.pos` (Float64Array x, y, z, the Y-up render frame a three root used) and its size `record.objScale`; its parts are `partLive` / `partHidden`.
 *
 * `SERVER_OBJECT_RECORDS_JS` is a page-source prelude (no backtick inside) that defines, for a page task that includes it:
 *   `recOf(o)`            the object's record when it has parts, else null (a partless server object is not drawn and not measured);
 *   `recId(o)`            the id a restore check names the object by (`rec:<guid hex>`; the scene fingerprint carries `drawn` under the same key);
 *   `remoteObjects(som)`  the objects with parts, the local player excluded (what the three-era OBJECT_ROOTS_JS answered);
 *   `objectFeed()`        the acgl2 object feed, THROWING when the page has none (a page without acgl2 draws no server object, so there is nothing to measure);
 *   `remoteDrawn(som)`    how many remote objects with parts the feed filed and posed (or held as off camera) in its last frame.
 */
export const SERVER_OBJECT_RECORDS_JS = `const recOf = (o) => { if (!o || !o.record) return null; const g = o.record.geometry; if (typeof g !== 'boolean') throw new Error('server object ' + ((o.guid >>> 0).toString(16)) + ' has a record whose geometry is not a boolean: the ObjectRecord shape changed, so a read of the objects would be empty and every tool would pass vacuously'); return g === true ? o.record : null; };
  const recId = (o) => 'rec:' + (o.guid >>> 0).toString(16);
  const remoteObjects = (som) => { const out = []; if (!som || typeof som.getAllObjects !== 'function') return out; const me = som.localPlayerGuid; for (const o of som.getAllObjects().values()) if (o && o.guid !== me && recOf(o)) out.push(o); return out; };
  const objectFeed = () => { const h = window.__ac && window.__ac.acgl2; const f = h && typeof h.objectFeed === 'function' ? h.objectFeed() : null; if (!f || typeof f.drewRecord !== 'function') throw new Error('__ac.acgl2.objectFeed() is missing: this page has no acgl2 object feed, so no server object is drawn and there is nothing to measure'); return f; };
  const remoteDrawn = (som) => { const f = objectFeed(); let n = 0; for (const o of remoteObjects(som)) if (f.drewRecord(o.record)) n++; return n; };`;

/**
 * Page-source prelude (it needs SERVER_OBJECT_RECORDS_JS first) for the tools that count what acgl2 draws an object WITH, the acgl2 meaning of "meshes and materials per object":
 *   `acgl2Inst()`           the built Acgl2 instance (`__ac.acgl2.debugInstance()`), THROWING without its model library or dynamic band (a page that draws no server object);
 *   `modelOf(inst, feed, o)` what acgl2 holds for the object in its dynamic band: `parts` (its Setup record's parts: the "meshes"), `slots` (the distinct surface slots those parts bind after
 *                           the object's own surface remap, which an ObjDesc recolour or texture change makes: the "materials") and `remapped`; null when acgl2 holds no object for the guid.
 * It reads library and band books (`lib.chainSlots` and the band's read-only `world.dyn.debugModel(handle)`), never writes one.
 */
export const ACGL2_OBJECT_MODEL_JS = `const acgl2Inst = () => { const h = window.__ac && window.__ac.acgl2; const i = h && typeof h.debugInstance === 'function' ? h.debugInstance() : null; if (!i || !i.lib || !i.world || !i.world.dyn) throw new Error('__ac.acgl2.debugInstance() has no model library or dynamic band: this page draws no server object through acgl2'); return i; };
  const modelOf = (inst, feed, o) => {
    const h = feed.handleOf(o.guid); if (typeof h !== 'number' || h < 0) return null;
    const dm = inst.world.dyn.debugModel(h); if (!dm) return null; const rm = dm.remap;
    const slots = new Set();
    dm.parts.forEach((p, k) => { for (const s of inst.lib.chainSlots(p.chain)) { let t = s; if (rm) for (let j = 0; j < rm.from.length; j++) if (rm.from[j] === s && (rm.part[j] < 0 || rm.part[j] === k)) { t = rm.toSlot[j]; if (rm.part[j] >= 0) break; } slots.add(t); } });
    return { parts: dm.parts.length, slots: [...slots], remapped: !!rm };
  };`;

/** The object-model census page expression: one row per drawn remote object ({name, meshes = parts, materials = distinct surface slots, inFrustum}); run by tools/probe-object-model.ts. */
export const MATERIAL_CENSUS_JS = `
(() => {
  ${SERVER_OBJECT_RECORDS_JS}
  ${ACGL2_OBJECT_MODEL_JS}
  const sm = window.__ac.sceneManager; const camRec = sm.cameraRecord; const som = window.__ac.serverObjectManager;
  if (!camRec || !camRec.viewProj) throw new Error('sceneManager.cameraRecord.viewProj is missing: the world camera is the camera record, not a three camera');
  const rows = [];
  const e = camRec.viewProj;
  const planes = [[e[3]+e[0],e[7]+e[4],e[11]+e[8],e[15]+e[12]],[e[3]-e[0],e[7]-e[4],e[11]-e[8],e[15]-e[12]],[e[3]+e[1],e[7]+e[5],e[11]+e[9],e[15]+e[13]],[e[3]-e[1],e[7]-e[5],e[11]-e[9],e[15]-e[13]],[e[3]+e[2],e[7]+e[6],e[11]+e[10],e[15]+e[14]],[e[3]-e[2],e[7]-e[6],e[11]-e[10],e[15]-e[14]]];
  const inFrustum = (b) => { if (!b) return false; for (const p of planes) { if (p[0]*b.cx + p[1]*b.cy + p[2]*b.cz + p[3] < -b.r * Math.hypot(p[0],p[1],p[2])) return false; } return true; };
  const inst = acgl2Inst(); const feed = objectFeed();
  for (const o of remoteObjects(som)) {
    const rc = o.record; if (!rc.drawn) continue;
    // An object acgl2 holds no model for (not created yet, or declined by the feed) is a row with 0 parts: summarize() counts it in objects and not in objectsWithMeshes.
    const m = modelOf(inst, feed, o);
    rows.push({ name: String(o.name || ''), meshes: m ? m.parts : 0, materials: m ? m.slots.length : 0, inFrustum: inFrustum({ cx: rc.pos[0], cy: rc.pos[1] + 0.9, cz: rc.pos[2], r: 2 }) });
  }
  return rows;
})()`;

/**
 * The heading (rotation about Y, radians, full range -pi..pi) of a Y-up render-frame quaternion [x, y, z, w], as a page expression (a function). An asin of one matrix term folds every heading
 * past 90 degrees (120 reads as 60, 180 as 0), which hid exactly the turns probe-decomp-movement looks for.
 */
export const YAW_OF_QUAT_JS = '((q) => Math.atan2(2 * (q[3] * q[1] + q[0] * q[2]), 1 - 2 * (q[1] * q[1] + q[2] * q[2])))';

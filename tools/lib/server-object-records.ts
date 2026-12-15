/**
 * Page-source helpers for the perf-lab and probe tools that measure SERVER OBJECTS. Since C1b-3f-5 a server object has no three.js node: it is its ObjectRecord
 * (`obj.record`; `record.geometry === true` when it has parts) and acgl2 files and draws it only while `record.drawn` is true, from the object feed that runs inside
 * the world draw (`__ac.acgl2.objectFeed()`; `feed.drewRecord(rec)` is "the feed filed and posed this record in the last frame it ran"). So:
 *   - the draw gate a tool closes to hide objects is `record.drawn` (what `ServerObjectManager.applyVisibility` writes every frame), not a node's `visible`;
 *   - "drawn by acgl2" is the feed's own stamp (`drewRecord`), not a count of three draws under a root;
 *   - an object's place is `record.pos` (Float64Array x, y, z, the Y-up render frame a three root used) and its size `record.objScale`; its parts are `partLive` / `partHidden`.
 *
 * `SERVER_OBJECT_RECORDS_JS` is a page-source prelude (no backtick inside) that defines, for a page task that includes it:
 *   `recOf(o)`            the object's record when it has parts, else null (a partless server object is not drawn and not measured);
 *   `recId(o)`            the id a restore check names the object by (`rec:<guid hex>`; the scene fingerprint carries `drawn` under the same key);
 *   `remoteObjects(som)`  the objects with parts, the local player excluded (what the three-era OBJECT_ROOTS_JS answered);
 *   `objectFeed()`        the acgl2 object feed, THROWING when the page has none (a page without acgl2 draws no server object, so there is nothing to measure);
 *   `remoteDrawn(som)`    how many remote objects with parts the feed filed and posed in its last frame.
 */
export const SERVER_OBJECT_RECORDS_JS = `const recOf = (o) => (o && o.record && o.record.geometry === true ? o.record : null);
  const recId = (o) => 'rec:' + (o.guid >>> 0).toString(16);
  const remoteObjects = (som) => { const out = []; if (!som || typeof som.getAllObjects !== 'function') return out; const me = som.localPlayerGuid; for (const o of som.getAllObjects().values()) if (o && o.guid !== me && recOf(o)) out.push(o); return out; };
  const objectFeed = () => { const h = window.__ac && window.__ac.acgl2; const f = h && typeof h.objectFeed === 'function' ? h.objectFeed() : null; if (!f || typeof f.drewRecord !== 'function') throw new Error('__ac.acgl2.objectFeed() is missing: this page has no acgl2 object feed, so no server object is drawn and there is nothing to measure'); return f; };
  const remoteDrawn = (som) => { const f = objectFeed(); let n = 0; for (const o of remoteObjects(som)) if (f.drewRecord(o.record)) n++; return n; };`;

/**
 * Page-source prelude (it needs SERVER_OBJECT_RECORDS_JS first) for the tools that count what acgl2 draws an object WITH, the acgl2 meaning of "meshes and materials per object":
 *   `acgl2Inst()`           the built Acgl2 instance (`__ac.acgl2.debugInstance()`), THROWING without its model library or dynamic band (a page that draws no server object);
 *   `modelOf(inst, feed, o)` what acgl2 holds for the object in its dynamic band: `parts` (its Setup record's parts: the "meshes"), `slots` (the distinct surface slots those parts bind after
 *                           the object's own surface remap, which an ObjDesc recolour or texture change makes: the "materials") and `remapped`; null when acgl2 holds no object for the guid.
 * It reads library and band books (`lib.chainSlots`, `world.dyn.recOf(handle)` and the band's `objRemap` at `slotOfHandle(handle)`: a TypeScript-private field read at run time, no accessor added to the package), never writes one.
 */
export const ACGL2_OBJECT_MODEL_JS = `const acgl2Inst = () => { const h = window.__ac && window.__ac.acgl2; const i = h && typeof h.debugInstance === 'function' ? h.debugInstance() : null; if (!i || !i.lib || !i.world || !i.world.dyn) throw new Error('__ac.acgl2.debugInstance() has no model library or dynamic band: this page draws no server object through acgl2'); return i; };
  const modelOf = (inst, feed, o) => {
    const h = feed.handleOf(o.guid); if (typeof h !== 'number' || h < 0) return null;
    const dyn = inst.world.dyn; const x = dyn.slotOfHandle(h); if (x < 0) return null; const rec = dyn.recOf(h); if (!rec) return null; const rm = dyn.objRemap[x];
    const slots = new Set();
    rec.parts.forEach((p, k) => { for (const s of inst.lib.chainSlots(p.chain)) { let t = s; if (rm) for (let j = 0; j < rm.from.length; j++) if (rm.from[j] === s && (rm.part[j] < 0 || rm.part[j] === k)) { t = rm.toSlot[j]; if (rm.part[j] >= 0) break; } slots.add(t); } });
    return { parts: rec.parts.length, slots: [...slots], remapped: !!rm };
  };`;

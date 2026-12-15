/**
 * probe-object-materials - why server objects of one kind draw distinct materials
 * (PERF, 2026-11-16, docs/perf-pass-2026-11-15.md). Groups the drawn server objects
 * by name and, per group, counts the distinct surface slots / images their parts bind in acgl2, and how each object's slots differ
 * from the group's first object's (surface id, image, clamp).
 * C1b-3f-5: a server object is its record and acgl2 draws it, so there is no three material or program to compare. The acgl2 books answer the same question
 * (tools/lib/server-object-records.ts ACGL2_OBJECT_MODEL_JS): an object's parts bind surface slots, and an ObjDesc recolour or texture change gives it a remap onto other slots.
 * Usage (env): AC_URL; TELE (default: the Holtburg academy hall); NAME=regex (default: all).
 *   npx tsx tools/probe-object-materials.ts
 */
import { ACGL2_OBJECT_MODEL_JS, SERVER_OBJECT_RECORDS_JS } from './lib/server-object-records.ts';
import { adminCommand, enterWorld } from './lib/game-session.ts';

const TELE = process.env.TELE ?? '@teleloc 0x8602023A [60 -20 0.005] 1 0 0 0';
const { browser, page } = await enterWorld({ gpu: true, timeoutMs: 420000 });
if (TELE) await adminCommand(page, TELE);
await page.waitForTimeout(Number(process.env.SETTLE_MS ?? 30000));
const r = await page.evaluate(`(() => {
  ${SERVER_OBJECT_RECORDS_JS}
  ${ACGL2_OBJECT_MODEL_JS}
  const re = new RegExp(${JSON.stringify(process.env.NAME ?? '.')});
  const som = window.__ac.serverObjectManager; const inst = acgl2Inst(); const feed = objectFeed();
  const groups = new Map(); let drawn = 0, modelled = 0;
  for (const o of remoteObjects(som)) {
    const name = String(o.name || ''); if (!o.record.drawn || !re.test(name)) continue;
    drawn++;
    const m = modelOf(inst, feed, o); if (!m) continue;
    modelled++;
    let g = groups.get(name); if (!g) { g = []; groups.set(name, g); } g.push(m);
  }
  const slotInfo = (s) => { const q = inst.lib.slotSurface(s); return q ? { surfaceId: q.surfaceId, imageId: q.imageId, clamp: q.clamp } : null; };
  const out = [];
  for (const [name, objs] of groups) {
    if (objs.length < 2) continue;
    const slots = new Set(), images = new Set(); const why = {};
    const first = objs[0];
    for (const m of objs) {
      for (const s of m.slots) { slots.add(s); const q = slotInfo(s); if (q) images.add(q.imageId); }
      if (m === first) continue;
      why['remapped:' + m.remapped] = (why['remapped:' + m.remapped] || 0) + 1;
      // slots are a set per object (no part order): compare the sets the way the three version compared a part's material to the first object's.
      const only = m.slots.filter((s) => first.slots.indexOf(s) < 0);
      for (const s of only) {
        const a = slotInfo(s); const b = first.slots.map(slotInfo).filter(Boolean);
        why['slotNotOnFirst'] = (why['slotNotOnFirst'] || 0) + 1;
        if (a && !b.some((x) => x.surfaceId === a.surfaceId)) why['surfaceId'] = (why['surfaceId'] || 0) + 1;
        if (a && !b.some((x) => x.imageId === a.imageId)) why['imageId'] = (why['imageId'] || 0) + 1;
        if (a && !b.some((x) => x.clamp === a.clamp)) why['clamp'] = (why['clamp'] || 0) + 1;
      }
      why['sameSlots:' + (only.length === 0 && m.slots.length === first.slots.length)] = (why['sameSlots:' + (only.length === 0 && m.slots.length === first.slots.length)] || 0) + 1;
    }
    out.push({ name, objects: objs.length, partsEach: objs.map((m) => m.parts), materials: slots.size, maps: images.size, why });
  }
  return { drawn, modelled, skipped: drawn - modelled, groups: out.sort((a, b) => b.materials - a.materials).slice(0, 12) };
})()`) as { drawn: number; modelled: number; skipped: number; groups: unknown[] };
console.log(JSON.stringify(r, null, 1));
await browser.close();
// A read that modelled nothing is not a clean result: say so and fail (a renamed field or a feed that holds no model would otherwise print an empty list and exit 0).
if (r.drawn === 0 || r.modelled === 0) { console.error(`probe-object-materials: ${r.drawn} drawn remote objects matched, ${r.modelled} had a model in acgl2 (${r.skipped} skipped): nothing was measured`); process.exit(4); }

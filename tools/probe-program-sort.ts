/**
 * Perf-lab candidate 4 probe (`?progsort=`, dreamweave/perf/programSort.ts): what sorting the opaque list by shader program changes at the town view,
 * with the real shipped builders and a real THREE.WebGLRenderer on the recording stub context (the draw census's world, tools/lib/draw-census/).
 * No browser and no GPU. Pattern: tools/probe-one-program.ts (branch perf/object-one-program).
 *
 *   npx tsx tools/probe-program-sort.ts [--spot 0xA9B3] [--tod 0.9533] [--json]
 *
 * One world, one process: the arms are the same frame drawn with three's default sort and with the program sort (`renderer.setOpaqueSort(null)` vs
 * the comparator installProgramSort installs), so both see the same scene and the same compiled programs. Reported:
 *   1. real draws: main-pass draws, opaque draws, program changes in the whole pass, in the opaque draws, distinct programs among them (the floor), and
 *      material changes;
 *   2. the opaque list's own order, captured at the Array.prototype.sort call three makes on it (the pre-sort traversal order, the real items), sorted
 *      three ways: the default, the shipped comparator, and an UNCONSTRAINED variant (program of the item's own material, no per-object key) as an upper
 *      bound on what the per-object restriction costs. The shipped comparator's offline order must equal the real frame's draw order (checked);
 *   3. the safety audit of the reorder, from the two real draw sequences: every pair of opaque draws whose relative order differs, classified. Pairs of
 *      one object, of different groupOrder / renderOrder, or involving a non-plain material must be 0 (the exit code is 1 otherwise); the rest are
 *      "free swaps" of two different objects in the shared band, counted by the kind of the two roots, and how many of those two objects' world boxes overlap
 *      (an UPPER bound on pairs that could tie in depth: a pool's box covers every instance);
 *   4. the comparator's own cost: 300 sorts of the captured list (shuffle-free: the real traversal order), default vs shipped, node wall time.
 * Exit 0 when the audit holds, 1 when it does not. It measures; it never gates the gain.
 */
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DATS = process.env.ACJS_DAT_DIR ?? join(process.env.HOME ?? '', 'ace-dats');

function arg(name: string): string | null {
  const i = process.argv.indexOf(name);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : null;
}

/** three's painterSortStable (WebGLRenderLists.js, r186), verbatim in logic: the default the comparator is measured against. */
function painter(a: any, b: any): number {
  if (a.groupOrder !== b.groupOrder) return a.groupOrder - b.groupOrder;
  if (a.renderOrder !== b.renderOrder) return a.renderOrder - b.renderOrder;
  if (a.material.id !== b.material.id) return a.material.id - b.material.id;
  if (a.materialVariant !== b.materialVariant) return a.materialVariant - b.materialVariant;
  if (a.z !== b.z) return a.z - b.z;
  return a.id - b.id;
}

interface Draw { objId: number; matId: number; prog: number; ro: number; go: number; plain: boolean; kind: string; obj: any }

async function main(): Promise<number> {
  const spot = Number(arg('--spot') ?? '0xA9B3');
  const blockX = (spot >> 8) & 0xff, blockY = spot & 0xff;
  const tod = Number(arg('--tod') ?? '0.9533');
  (globalThis as { location?: unknown }).location = { search: '' };
  const { setEdition } = await import('../packages/renderer/src/dreamweave/edition.js');
  setEdition({ edition: 'dreamweave', features: { automation: false } });
  const lib = await import('./lib/draw-census-lib.js');
  const { TIER_ROWS } = await import('../packages/renderer/src/dreamweave/gfx/qualityTiers.js');
  const { assembleCensusWorld, openCensusDats, installCensusGfx } = await import('./lib/draw-census/world.js');
  const { afterDraw, frameStep, placeCamera, streamSettled, terrainHeightAt } = await import('./lib/draw-census/frame.js');
  const { ServerObjectManager } = await import('../packages/renderer/src/world/ServerObjectManager.js');
  const { createProgramSort, plainOpaque, installProgramSort, PROGRAM_SORT_MARK } = await import('../packages/renderer/src/dreamweave/perf/programSort.js');
  const { readFileSync } = await import('node:fs');
  const { gunzipSync } = await import('node:zlib');
  const preset = 'high' as const;
  const cfg = lib.tierConfigRows(TIER_ROWS[preset]);
  const clock = lib.createVirtualClock(); clock.install();
  const quiet = console.log; console.log = () => {};
  try {
    const dats = openCensusDats(DATS);
    const x = blockX * 192 + 34.67, z = blockY * 192 + 169.39;
    const world = assembleCensusWorld(dats, { blockX, blockY, ldd: TIER_ROWS[preset].landscapeDrawDistance as number, degMul: 1, timeOfDay: tod, dayGroup: 15,
      degrade: { degradeDistance: cfg.degradeDistance, adaptiveDegradeBias: cfg.adaptiveDegradeBias, adaptiveDegrade: cfg.adaptiveDegrade }, buildingDetailTextures: cfg.buildingDetailTextures });
    streamSettled(world, x, z, 0);
    const feetY = terrainHeightAt(world, x, z);
    const fx = JSON.parse(gunzipSync(readFileSync(join(REPO, 'tests/fixtures/draw-census/a9b4-objects.json.gz'))).toString('utf8')) as { objects: unknown[] };
    const som = new ServerObjectManager(world.setupModelRenderer, world.appearanceManager, world.sceneManager.scene);
    som.setPortalDb(world.dats.portalDb);
    for (const o of fx.objects) som.createObject(o as never);
    const gfx = installCensusGfx(world, preset, () => som);
    gfx.set('waterFieldSync', true);
    const st = { playerX: x, playerZ: z, feetY, surfaceCellId: 0, objects: som };
    const r: any = world.renderer;
    const scene = world.sceneManager.scene;
    // The shipped wiring, through the shipped function (the switch's DreamWeave default is on): the comparator the game would install.
    if (!installProgramSort(world.renderer)) throw new Error('installProgramSort did not install (the switch should default on in the DreamWeave edition)');
    const cmp = (r as any)[PROGRAM_SORT_MARK] as (a: any, b: any) => number;
    const step = (): void => { clock.advance(1000 / 60); frameStep(world, st as never, 1 / 60); world.sceneManager.render(); afterDraw(world); };
    placeCamera(world, { kind: 'rig', x, z, yaw: lib.headingYaw(8, 12) }, feetY);
    for (let i = 0; i < 60; i++) step();

    const kindOf = (o: any): string => { let n = o; while (n && n.parent && n.parent !== scene) n = n.parent; const nm: string = (n?.name ?? '') || n?.type || '?'; return nm.replace(/_[0-9a-f]{6,}.*$/i, '').replace(/[0-9a-f]{8,}/gi, '#').slice(0, 24) || n?.type || '?'; };
    const progOf = (m: any): number => r.properties.get(m)?.currentProgram?.id ?? -1;
    const materialsOf = (o: any, m: any): any[] => (Array.isArray(o.material) ? o.material : [o.material ?? m]);
    const objPlain = (o: any, m: any): boolean => materialsOf(o, m).every((q) => q && plainOpaque(q));

    /** One main-scene frame under the sort currently installed: the draw sequence (opaque flagged), and, once, the pre-sort opaque list. */
    function frame(captureList: boolean): { seq: Draw[]; pre: any[] | null } {
      let inScene = 0; const oR = r.render, oB = r.renderBufferDirect;
      const seq: Draw[] = []; let pre: any[] | null = null;
      const oSort = Array.prototype.sort;
      if (captureList) {
        // eslint-disable-next-line no-extend-native
        Array.prototype.sort = function (this: any[], c?: any) {
          if (inScene === 1 && pre === null && this.length > 50 && this[0] && typeof this[0].groupOrder === 'number' && typeof this[0].materialVariant === 'number' && c && c.length === 2) pre = this.map((it) => ({ ...it }));
          return oSort.call(this, c);
        } as never;
      }
      r.render = function (s: any, c: any) { const top = s === scene; if (top) inScene++; try { return oR.call(this, s, c); } finally { if (top) inScene--; } };
      r.renderBufferDirect = function (cam: any, sc: any, geo: any, mat: any, obj: any, grp: any) {
        const ret = oB.call(this, cam, sc, geo, mat, obj, grp);
        if (inScene === 1) {
          let go = 0; for (let n = obj.parent; n; n = n.parent) if (n.isGroup) { go = n.renderOrder; break; }
          seq.push({ objId: obj.id, matId: mat.id, prog: progOf(mat), ro: obj.renderOrder, go, plain: !mat.transparent && objPlain(obj, mat), kind: kindOf(obj), obj, ...(mat.transparent ? { transparent: true } : {}) } as Draw);
        }
        return ret;
      };
      try { step(); } finally { r.render = oR; r.renderBufferDirect = oB; if (captureList) Array.prototype.sort = oSort; }
      return { seq, pre };
    }
    const nTrans = (s: Draw[]): number => s.filter((d: any) => d.transparent).length;

    // Real frames: default sort, then the program sort, then default again (a bracket: the scene must not have moved between them).
    r.setOpaqueSort(null); frame(false); // settle programs under the default sort
    r.setOpaqueSort(cmp as never);
    for (let i = 0; i < 3; i++) frame(false); // keys exist now
    r.setOpaqueSort(null);
    const offA = frame(true);
    r.setOpaqueSort(cmp as never);
    const on = frame(true);
    r.setOpaqueSort(null);
    const offB = frame(false);
    const off = offA;

    const opaque = (s: Draw[]): Draw[] => s.filter((d: any) => !d.transparent);
    const changes = (s: Draw[]): number => { let n = 0, p = -2; for (const d of s) { if (d.prog !== p) n++; p = d.prog; } return n; };
    const matChanges = (s: Draw[]): number => { let n = 0, p = -2; for (const d of s) { if (d.matId !== p) n++; p = d.matId; } return n; };
    const distinct = (s: Draw[]): number => new Set(s.map((d) => d.prog)).size;
    const report = (label: string, f: { seq: Draw[] }): void => {
      const o = opaque(f.seq);
      console.error(`${label.padEnd(22)} draws ${String(f.seq.length).padStart(5)}  opaque ${String(o.length).padStart(5)}  progChanges whole ${String(changes(f.seq)).padStart(4)}  opaque ${String(changes(o)).padStart(4)}  distinct progs (opaque) ${distinct(o)}  materialChanges opaque ${matChanges(o)}`);
    };
    console.error(`spot 0x${spot.toString(16)} time of day ${tod}, preset ${preset}`);
    report('default sort (A)', offA); report('program sort', on); report('default sort (B)', offB);
    const sameScene = offA.seq.length === offB.seq.length && changes(offA.seq) === changes(offB.seq);
    console.error(`bracket: default A and B frames have the same draw count and program changes: ${sameScene}`);

    // Offline sorts of the real pre-sort list.
    const pre = off.pre ?? on.pre;
    if (!pre) throw new Error('the opaque list was not captured');
    const progSeq = (items: any[], f: (it: any) => number): number => { let n = 0, p = -2; for (const it of items) { const k = f(it); if (k !== p) n++; p = k; } return n; };
    const prog = (it: any): number => progOf(it.material);
    const sortedDefault = pre.map((i) => ({ ...i })).sort(painter);
    const sortedShipped = pre.map((i) => ({ ...i })).sort(cmp);
    // Unconstrained variant: program of the item's OWN material, band 0 and plain items only.
    const unc = (a: any, b: any): number => {
      if (a.groupOrder !== b.groupOrder) return a.groupOrder - b.groupOrder;
      if (a.renderOrder !== b.renderOrder) return a.renderOrder - b.renderOrder;
      if (a.groupOrder === 0 && a.renderOrder === 0) { const pa = progOf(a.material), pb = progOf(b.material); if (pa !== pb) return pa - pb; }
      return painter(a, b);
    };
    const sortedUnc = pre.map((i) => ({ ...i })).sort(unc);
    // Root-level variant: every item under one top-level scene child keeps its default relative order (the key is the program of the lowest-id material
    // anywhere under the root); measured only, to size what keeping a whole Setup / cell group in built order would cost.
    const rootKeys = new Map<any, number>();
    const rootOfObj = (o: any): any => { let n = o; while (n.parent && n.parent !== scene) n = n.parent; return n; };
    const rootKey = (o: any): number => {
      const rt = rootOfObj(o); let k = rootKeys.get(rt);
      if (k === undefined) { let best: any = null; rt.traverse((c: any) => { for (const m of materialsOf(c, c.material)) if (m && (best === null || m.id < best.id)) best = m; }); k = best ? progOf(best) : -1; rootKeys.set(rt, k); }
      return k;
    };
    const rootCmp = (a: any, b: any): number => {
      if (a.groupOrder !== b.groupOrder) return a.groupOrder - b.groupOrder;
      if (a.renderOrder !== b.renderOrder) return a.renderOrder - b.renderOrder;
      if (a.groupOrder === 0 && a.renderOrder === 0) { const pa = rootKey(a.object), pb = rootKey(b.object); if (pa !== pb) return pa - pb; }
      return painter(a, b);
    };
    // Free-set matrix (review round 1): which roots may be regrouped, with ONE key per family (a Group parent's mesh children, or the pool meshes of one
    // GfxObj level, which share a name): the program of the family's lowest-id material. Pinned items sort last in default order, so this is a LOWER bound on
    // what any pinned-in-place scheme could keep.
    const rootName = (o: any): string => (rootOfObj(o).name ?? '') as string;
    const famOf = (o: any): any => (o.parent && o.parent.isGroup ? o.parent : rootName(o));
    const famMat = new Map<any, any>();
    for (const it of pre) { const f = famOf(it.object); const ms = f && f.isGroup ? (() => { const out: any[] = []; f.children.forEach((c: any) => { if (c.isMesh) out.push(...materialsOf(c, c.material)); }); return out; })() : materialsOf(it.object, it.material); for (const m of ms) { const c = famMat.get(f); if (m && (!c || m.id < c.id)) famMat.set(f, m); } }
    const famMats = new Map<any, any[]>();
    for (const it of pre) { const f = famOf(it.object); const l = famMats.get(f) ?? []; const ms = f && f.isGroup ? (() => { const out: any[] = []; f.children.forEach((c: any) => { if (c.isMesh) out.push(...materialsOf(c, c.material)); }); return out; })() : materialsOf(it.object, it.material); for (const m of ms) if (m && !l.includes(m)) l.push(m); famMats.set(f, l); }
    /** Prefix-max key: the highest program among the family's materials with id <= this item's: non-decreasing along the family's default order, so order inside a family is kept by construction. */
    const prefixKey = (it: any): number => { let k = -1; for (const m of famMats.get(famOf(it.object)) ?? []) if (m.id <= it.material.id) k = Math.max(k, progOf(m)); return Math.max(k, progOf(it.material)); };
    const matrix = (label: string, prefixes: string[], mode: 'min' | 'prefix' = 'min'): any[] => {
      const free = (o: any): boolean => prefixes.some((p) => rootName(o).startsWith(p));
      const keyF = (it: any): number => (mode === 'min' ? progOf(famMat.get(famOf(it.object))) : prefixKey(it));
      const cm = (a: any, b: any): number => {
        if (a.groupOrder !== b.groupOrder) return a.groupOrder - b.groupOrder;
        if (a.renderOrder !== b.renderOrder) return a.renderOrder - b.renderOrder;
        if (a.groupOrder === 0 && a.renderOrder === 0) {
          const ka = free(a.object) && objPlain(a.object, a.material) ? keyF(a) : Number.MAX_SAFE_INTEGER;
          const kb = free(b.object) && objPlain(b.object, b.material) ? keyF(b) : Number.MAX_SAFE_INTEGER;
          if (ka !== kb) return ka < kb ? -1 : 1;
        }
        return painter(a, b);
      };
      const out = pre.map((i) => ({ ...i })).sort(cm);
      console.error(`  free ${(label + (mode === 'prefix' ? ' [prefix-max key]' : '')).padEnd(52)} items ${String(pre.filter((i: any) => free(i.object)).length).padStart(5)}  offline program changes ${progSeq(out, prog)} (default ${progSeq(sortedDefault, prog)})`);
      return out;
    };
    console.error('free-set matrix (family key, pinned last):');
    const ruled = matrix('sceneryinst+staticinst (the ruling)', ['sceneryinst_', 'staticinst_']);
    matrix('+ bldginst', ['sceneryinst_', 'staticinst_', 'bldginst_']);
    matrix('+ envcell', ['sceneryinst_', 'staticinst_', 'envcell']);
    matrix('+ server (server_, player_)', ['sceneryinst_', 'staticinst_', 'server_', 'player_']);
    matrix('server only', ['server_', 'player_']);
    matrix('everything', ['']);
    matrix('sceneryinst+staticinst (the ruling)', ['sceneryinst_', 'staticinst_'], 'prefix');
    matrix('+ bldginst', ['sceneryinst_', 'staticinst_', 'bldginst_'], 'prefix');
    matrix('everything', [''], 'prefix');
    {
      // The ruled set's reordered pairs: how many, and how many of those two roots' world boxes overlap (an upper bound on depth ties), by kind pair.
      const idOf = (it: any): string => `${it.id}:${it.material.id}:${it.group ? it.group.start : '-'}`;
      const posD = new Map<string, number>(), posR = new Map<string, number>();
      sortedDefault.forEach((it: any, i: number) => posD.set(idOf(it), i)); ruled.forEach((it: any, i: number) => posR.set(idOf(it), i));
      const byId = new Map<string, any>(); for (const it of pre) byId.set(idOf(it), it);
      const ks = [...posD.keys()]; let pairsMoved = 0, overlap = 0; const kinds = new Map<string, number>();
      const bx = new Map<any, THREE.Box3>(); const boxOfRoot = (o: any): THREE.Box3 => { const r0 = rootOfObj(o); let b = bx.get(r0); if (!b) { b = new THREE.Box3().setFromObject(r0); bx.set(r0, b); } return b; };
      for (let i = 0; i < ks.length; i++) for (let j = i + 1; j < ks.length; j++) {
        if ((posD.get(ks[i])! < posD.get(ks[j])!) === (posR.get(ks[i])! < posR.get(ks[j])!)) continue;
        pairsMoved++; const a = byId.get(ks[i]), b = byId.get(ks[j]);
        if (rootOfObj(a.object) === rootOfObj(b.object)) continue;
        if (boxOfRoot(a.object).intersectsBox(boxOfRoot(b.object))) { overlap++; const k = [kindOf(a.object), kindOf(b.object)].sort().join(' x '); kinds.set(k, (kinds.get(k) ?? 0) + 1); }
      }
      console.error(`ruled set: reordered pairs ${pairsMoved}, of two different roots with overlapping world boxes ${overlap}: ${[...kinds.entries()].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join('; ') || 'none'}`);
    }
    // Bound for ANY reorder (comparator or not) that keeps every family in its default relative order: greedy chain merge of the band-0 items,
    // staying on the current program while any family's next item has it (families as chains, default order inside each).
    {
      const band0 = sortedDefault.filter((i: any) => i.groupOrder === 0 && i.renderOrder === 0);
      const chains = new Map<any, any[]>(); for (const it of band0) { const f = famOf(it.object); const c = chains.get(f) ?? []; c.push(it); chains.set(f, c); }
      const heads = [...chains.values()].map((c) => ({ c, i: 0 }));
      const out: any[] = []; let cur = -2;
      for (let left = band0.length; left > 0; left--) {
        const live = heads.filter((h) => h.i < h.c.length);
        let pick = live.find((h) => progOf(h.c[h.i].material) === cur);
        if (!pick) { const count = new Map<number, number>(); for (const h of live) { const k = progOf(h.c[h.i].material); count.set(k, (count.get(k) ?? 0) + 1); } const best = [...count.entries()].sort((a, b) => b[1] - a[1])[0][0]; pick = live.find((h) => progOf(h.c[h.i].material) === best)!; }
        const it = pick.c[pick.i++]; out.push(it); cur = progOf(it.material);
      }
      console.error(`chain-merge (any order that keeps each family's default order, band 0 only, ${chains.size} families): program changes ${progSeq(out, prog)} vs default band 0 ${progSeq(band0, prog)}; distinct programs ${new Set(band0.map(prog)).size}`);
    }
    const sortedRoot = pre.map((i) => ({ ...i })).sort(rootCmp);
    console.error(`offline program changes with a ROOT-level key (a whole top-level subtree keeps default order): ${progSeq(sortedRoot, prog)}`);
    console.error(`captured opaque list: ${pre.length} items; offline program changes: default ${progSeq(sortedDefault, prog)}, shipped ${progSeq(sortedShipped, prog)}, unconstrained (own-material key) ${progSeq(sortedUnc, prog)}; distinct programs ${new Set(pre.map(prog)).size}`);
    const key = (it: any): string => `${it.id}:${it.material.id}:${it.group ? it.group.start : '-'}`;
    const realOn = opaque(on.seq).map((d) => `${d.objId}:${d.matId}`);
    const offlineOn = sortedShipped.map((i: any) => `${i.id}:${i.material.id}`);
    const realOff = opaque(off.seq).map((d) => `${d.objId}:${d.matId}`);
    const offlineOff = sortedDefault.map((i: any) => `${i.id}:${i.material.id}`);
    const eq = (a: string[], b: string[]): boolean => a.length === b.length && a.every((v, i) => v === b[i]);
    console.error(`offline shipped order == the real frame's draw order: ${eq(realOn, offlineOn)}; offline default == real default: ${eq(realOff, offlineOff)}`);
    void key;

    // Safety audit from the two real sequences.
    const idx = (s: Draw[]): Map<string, number> => { const m = new Map<string, number>(); s.forEach((d, i) => { const k = `${d.objId}:${d.matId}:${i}`; void k; }); return m; };
    void idx;
    // Identify a draw by (object, material, occurrence index among that pair) so repeated pairs match across the two sequences.
    const ident = (s: Draw[]): Map<string, number> => { const seen = new Map<string, number>(); const out = new Map<string, number>(); s.forEach((d, i) => { const base = `${d.objId}:${d.matId}`; const n = (seen.get(base) ?? 0); seen.set(base, n + 1); out.set(`${base}#${n}`, i); }); return out; };
    const A = opaque(off.seq), B = opaque(on.seq);
    const posA = ident(A), posB = ident(B);
    const draws = new Map<string, Draw>(); { const seen = new Map<string, number>(); for (const d of A) { const base = `${d.objId}:${d.matId}`; const n = seen.get(base) ?? 0; seen.set(base, n + 1); draws.set(`${base}#${n}`, d); } }
    const keys = [...posA.keys()].filter((k) => posB.has(k));
    const missing = posA.size - keys.length + (posB.size - keys.length);
    const violations = { sameObject: 0, band: 0, notPlain: 0 }; let sameParent = 0;
    const swaps = new Map<string, number>(); const overlapKinds = new Map<string, number>(); let free = 0, overlapping = 0;
    const box = new Map<number, THREE.Box3>();
    const boxOf = (d: Draw): THREE.Box3 => { let b = box.get(d.objId); if (!b) { b = new THREE.Box3().setFromObject(d.obj); box.set(d.objId, b); } return b; };
    for (let i = 0; i < keys.length; i++) {
      const ki = keys[i]; const di = draws.get(ki)!;
      for (let j = i + 1; j < keys.length; j++) {
        const kj = keys[j];
        if ((posA.get(ki)! < posA.get(kj)!) === (posB.get(ki)! < posB.get(kj)!)) continue;
        const dj = draws.get(kj)!;
        if (di.objId !== dj.objId && di.obj.parent && di.obj.parent === dj.obj.parent && di.obj.parent.isGroup) sameParent++;
        if (di.objId === dj.objId) violations.sameObject++;
        else if (di.ro !== dj.ro || di.go !== dj.go) violations.band++;
        else if (!di.plain || !dj.plain) violations.notPlain++;
        else {
          free++;
          const k = [di.kind, dj.kind].sort().join(' x '); swaps.set(k, (swaps.get(k) ?? 0) + 1);
          if (boxOf(di).intersectsBox(boxOf(dj))) { overlapping++; overlapKinds.set(k, (overlapKinds.get(k) ?? 0) + 1); }
        }
      }
    }
    const pairs = keys.length * (keys.length - 1) / 2;
    console.error(`audit: ${keys.length} opaque draws matched across the two frames (${missing} unmatched), ${pairs} pairs; reordered pairs: same object ${violations.sameObject}, different band ${violations.band}, non-plain ${violations.notPlain} (all three must be 0); reordered pairs of two sibling Meshes under ONE Group parent (one part: the review's bug) ${sameParent}; free swaps of two objects in the shared band ${free}, of which the two objects' world boxes overlap ${overlapping}`);
    const top = [...swaps.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8);
    for (const [k, n] of top) console.error(`  swaps ${String(n).padStart(7)}  ${k}`);
    for (const [k, n] of [...overlapKinds.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8)) console.error(`  overlapping ${String(n).padStart(6)}  ${k}`);
    const band0NotPlain = A.filter((d) => d.go === 0 && d.ro === 0 && !d.plain).length;
    console.error(`band 0 (shared) opaque draws that are NOT plain: ${band0NotPlain} (must be 0); envcell draws in the opaque list: ${A.filter((d) => d.kind.startsWith('envcell')).length}`);
    const bands = new Map<string, number>(); for (const d of A) { const k = `go ${d.go} ro ${d.ro} ${d.plain ? 'plain' : 'NOT plain'}`; bands.set(k, (bands.get(k) ?? 0) + 1); }
    console.error(`opaque draws by band: ${[...bands.entries()].map(([k, n]) => `${k}: ${n}`).join('; ')}`);
    void nTrans;

    // Comparator cost.
    const timeSort = (f: (a: any, b: any) => number, n: number): number => {
      const t0 = process.hrtime.bigint();
      for (let i = 0; i < n; i++) { r.info.render.frame++; const a = pre.map((it) => it); a.sort(f); }
      return Number(process.hrtime.bigint() - t0) / 1e6 / n;
    };
    for (const f of [painter, cmp]) timeSort(f, 30); // warm
    const dMs: number[] = [], cMs: number[] = [];
    for (let k = 0; k < 5; k++) { dMs.push(timeSort(painter, 300)); cMs.push(timeSort(cmp, 300)); }
    const med = (v: number[]): number => [...v].sort((a, b) => a - b)[Math.floor(v.length / 2)];
    console.error(`sort cost per frame over ${pre.length} items (node, median of 5 x 300): default ${med(dMs).toFixed(3)} ms, shipped ${med(cMs).toFixed(3)} ms, extra ${(med(cMs) - med(dMs)).toFixed(3)} ms`);

    const result = { spot, tod, items: pre.length, offChanges: changes(opaque(off.seq)), onChanges: changes(opaque(on.seq)), offWhole: changes(off.seq), onWhole: changes(on.seq), violations, free, overlapping, defaultMs: med(dMs), shippedMs: med(cMs) };
    gfx.installation.uninstall(); clock.uninstall();
    console.log = quiet;
    console.log(`PROGSORT ${JSON.stringify(result)}`);
    return violations.sameObject + violations.band + violations.notPlain + missing + band0NotPlain === 0 ? 0 : 1;
  } finally { console.log = quiet; }
}

main().then((c) => process.exit(c), (e) => { console.error(e); process.exit(2); });

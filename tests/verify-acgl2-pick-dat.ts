/**
 * acgl2 picking (M5, A5.3b) against RETAIL's selection rules on RECORDED CreateObjects and the real dats.
 *
 * The objects are the 65 CreateObjects of `tests/fixtures/ac-session-001.bin` (a real ACE session at Holtburg), built by the real `ServerObjectManager` on the draw census world's
 * real `SetupModelRenderer` and `AppearanceManager`, and fed to a real `Acgl2` through the host's real `Acgl2ObjectFeed` (recoloured ones dressed by the appearance layer). A frame
 * is drawn per object from 8 m south of it (every part at level 0) and again from 60 m (degraded levels), and a grid of rays through and around the object is cast.
 *
 * The oracle is an independent port of retail's selection test (`Render::GfxObjUnderSelectionRay @ 0054c740`, `CPolygon::polygon_hits_ray @ 005395e0`,
 * `Plane::compute_time_of_intersection @ 00538320`, `CPolygon::point_in_polygon @ 00538d90`, `CPolygon::make_plane @ 005383d0`) run over the PARSED polygons of each
 * row's drawn level GfxObj, in list order: inside a part the first polygon hit answers, a SidesType 1 or 2 polygon is hit from either side, across parts the nearest
 * wins. For every ray acgl2's answer equals it (same object, distance within 1e-5 m), or the ray passes within 0.1 mm of a polygon edge (acgl2 tests the fan
 * triangles, retail the polygon) and widening or narrowing the polygons by that much gives acgl2's answer; such edge rays are counted and must stay under 1%.
 *
 * three.js is going away (owner ruling 2026-12-13), so it is no longer the oracle. Its answer is still compared and counted: where acgl2 and three differ,
 * three's own rules (nearest triangle, a SidesType 2 polygon front-only) run over the same dat polygons must reproduce three's answer, so every difference
 * is one of the two retail rules, on purpose (README "Picking"). Near: three's pick over what three DRAWS (hidden DegradeLod base meshes off the ray's
 * layer); on the rays where acgl2 and three agree, the END-TO-END find the host runs (`acgl2FindUnderRay`) equals three's `pickAtScreenPos`. Far: three's
 * build of each drawn row's level GfxObj, posed at the row's matrix.
 * Non-vacuous: rays hit objects, acgl2 answers a large share of them, degraded parts answer from 60 m, and the end-to-end check runs on most rays.
 * Skips without the dats.
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { ClientConnection, decodeCaptureFrames, type ConnectionEvent, type CreateObjectData } from '@ac/network';
import { Acgl2, RECOMMENDED_DYNAMIC_PARTS } from '../packages/acgl2/src/index.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { RegionDesc } from '../packages/dat-parser/src/file-types/RegionDesc.js';
import { ServerObjectManager } from '../packages/renderer/src/world/ServerObjectManager.js';
import { Acgl2ObjectFeed } from '../packages/renderer/src/dreamweave/acgl2/objectFeed.js';
import { acgl2FindUnderRay } from '../packages/renderer/src/dreamweave/acgl2/pick.js';
import type { GfxObj } from '../packages/dat-parser/src/file-types/GfxObj.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';
import { frame as camera } from './_harness/acgl2WorldRig.ts';

const HAS_DATS = existsSync(DAT_PATHS.portal) && existsSync(DAT_PATHS.cell);
vi.setConfig({ testTimeout: 600_000, hookTimeout: 600_000 });
(globalThis as { WebSocket?: unknown }).WebSocket ??= class { static readonly OPEN = 1; };

function recordedCreateObjects(): CreateObjectData[] {
  const frames = decodeCaptureFrames(new Uint8Array(readFileSync(resolve(__dirname, 'fixtures', 'ac-session-001.bin'))));
  const events: ConnectionEvent[] = [];
  const conn = new ClientConnection('ws://replay-not-connected');
  (conn as unknown as { lastAccount: string }).lastAccount = 'replay';
  (conn as unknown as { lastPassword: string }).lastPassword = 'replay'; // placeholder, not a credential. privacy-scan: allow lastPassword=replay
  conn.on((e) => events.push(e));
  (conn as unknown as { ws: unknown }).ws = { readyState: 1, send: () => {}, close: () => {} };
  for (const f of frames) { try { (conn as unknown as { handlePacket(p: Uint8Array): void }).handlePacket(f); } catch { /* the replay test's finding, not this one's */ } }
  try { (conn as unknown as { disconnect(): void }).disconnect(); } catch { /* ignore */ }
  return events.filter((e) => e.type === 'objectCreate').map((e) => (e as unknown as { data: CreateObjectData }).data);
}

const KNOBS = { off: false, skipPlayer: false, skipCreature: false, skipItem: false, skipHeld: false, skipSelf: false, recolour: true };
const TARGET = { framebuffer: null, width: 640, height: 480 };
const EPS = 1e-6;

describe.skipIf(!HAS_DATS)('acgl2 pick vs three.js raycast on recorded CreateObjects (real dats)', () => {
  let a: Acgl2;
  let som: ServerObjectManager;
  let feed: Acgl2ObjectFeed;
  let objects: Array<{ guid: number; x: number; y: number; z: number }> = [];
  let modelRenderer: { createMesh(gfxObjId: number): THREE.Group | null };

  beforeAll(async () => {
    const { assembleCensusWorld } = await import('../tools/lib/draw-census/world.js');
    const portalDb = openDat(DAT_PATHS.portal);
    const cellDb = openDat(DAT_PATHS.cell);
    const region = new RegionDesc(new DatReader(portalDb.getFileData(0x13000000)!));
    const world = assembleCensusWorld({ portalDb, cellDb, regionDesc: region }, {
      blockX: 0xa9, blockY: 0xb4, ldd: 3, degMul: 0, timeOfDay: 0.5, dayGroup: 0,
      degrade: { degradeDistance: 50, adaptiveDegrade: true, adaptiveDegradeBias: 0 },
      buildingDetailTextures: false,
    });
    const fake = createFakeGl();
    a = new Acgl2({ gl: fake.gl, dynamicParts: RECOMMENDED_DYNAMIC_PARTS });
    expect(a.finishPrograms()).toBeNull();
    a.attachDats({ cell: cellDb, portal: portalDb as never, region });
    modelRenderer = world.modelRenderer as unknown as typeof modelRenderer;
    som = new ServerObjectManager(world.setupModelRenderer, world.appearanceManager, world.sceneManager.scene);
    som.setPortalDb(portalDb);
    const blocks = new Set<number>();
    for (const d of recordedCreateObjects()) {
      const o = som.createObject(d);
      if (o?.position) blocks.add((o.position.landblock & 0xffff0000) >>> 0);
      // No cell renderer is loaded here, so every object is filed outdoors (the frame loop's updateInteriorVisibility, which writes the live cell, never runs): the record starts at the wire's cell.
      if (o?.record) o.record.cellId = 0;
    }
    for (const b of blocks) a.world!.addBlock(b);
    // Pose three's part nodes from the animation player's own frames, as `ServerObjectManager.update` does every frame (the nodes are at the rest placement until it runs, and the
    // feed hands acgl2 the player's frames): both sides then stand in one pose. The node keeps its Setup scale; only position and rotation come from the frame.
    for (const o of som.getAllObjects().values()) {
      const frames = o.mesh ? som.partFramesOf(o.guid) : null;
      if (!o.mesh || !frames) continue;
      for (const n of o.mesh.children) {
        if (!n.name.startsWith('part_')) continue;
        const f = frames[Number(n.name.slice(5))];
        if (!f) continue;
        n.position.set(f.origin.x, f.origin.z, f.origin.y);
        n.quaternion.set(-f.orientation.x, -f.orientation.z, -f.orientation.y, f.orientation.w);
      }
    }
    world.sceneManager.scene.updateMatrixWorld(true);
    feed = new Acgl2ObjectFeed({
      objects: () => som.getAllObjects(),
      frames: (guid) => som.partFramesOf(guid),
      appearanceOf: (obj) => som.appearanceOf(obj),
    });
    feed.attach(a.serverObjects as never, a.appearance as never);
    const wp = new THREE.Vector3();
    objects = [...som.getAllObjects().values()].filter((o) => o.mesh && o.mesh.visible && !o.wielderId).map((o) => { o.mesh!.getWorldPosition(wp); return { guid: o.guid, x: wp.x, y: wp.y, z: wp.z }; });
  });

  // ---- The retail oracle: an independent port of retail's selection test over each drawn row's PARSED GfxObj polygons (AC Z-up, list order). ----
  // Render::GfxObjUnderSelectionRay @ 0054c740 walks the drawn GfxObj's polygons in list order and stops at the first CPolygon::polygon_hits_ray @ 005395e0
  // hit; polygon_hits_ray rejects a back face (ray dir . N > 0) only when sides_type is 0, then Plane::compute_time_of_intersection @ 00538320 needs
  // |dir . N| >= 0.0002 and t >= 0, then CPolygon::point_in_polygon @ 00538d90 needs (p - prev) . (N x edge) >= 0 on every edge. The plane is
  // CPolygon::make_plane @ 005383d0's: the fan's summed cross products, normalised, d = -(mean of N . v). Across parts the strictly nearer hit wins.
  // It shares nothing with acgl2's pick but the drawn rows (handle, level, world matrix) and the dat: no world-geom triangles, no pickGeom arithmetic.
  interface RetailPoly { side: number; nx: number; ny: number; nz: number; d: number; v: number[]; dev: number; len: number }
  interface Row { h: number; part: number; level: number; polys: RetailPoly[]; inv: ArrayLike<number>; scaleNorm: number }
  interface Rules { firstInList: boolean; st2BothSides: boolean; grazing: boolean; tol: number }
  const RETAIL: Rules = { firstInList: true, st2BothSides: true, grazing: true, tol: 0 };
  /** three's rules (nearest triangle, a SidesType 2 polygon front-only, a ray in the polygon's plane still hits), for classifying where acgl2 differs from three on purpose. */
  const THREE_LIKE: Rules = { firstInList: false, st2BothSides: false, grazing: false, tol: 0 };
  const polyCache = new Map<number, RetailPoly[]>();
  const retailPolys = (gfxId: number): RetailPoly[] => {
    const have = polyCache.get(gfxId);
    if (have) return have;
    const gfx = (a.world!.store as unknown as { gfxObj(id: number): GfxObj | null }).gfxObj(gfxId);
    const out: RetailPoly[] = [];
    const map = gfx?.vertexArray?.vertices;
    for (const p of map ? gfx!.polygons : []) {
      const v: number[] = [];
      for (const k of p.vertexIndices) { const vx = map!.get(k & 0xffff); if (vx) v.push(vx.origin.x, vx.origin.y, vx.origin.z); }
      const n = v.length / 3;
      if (n < 3) continue;
      let nx = 0, ny = 0, nz = 0;
      for (let i = 1; i + 1 < n; i++) {
        const e1x = v[i * 3] - v[0], e1y = v[i * 3 + 1] - v[1], e1z = v[i * 3 + 2] - v[2];
        const e2x = v[i * 3 + 3] - v[0], e2y = v[i * 3 + 4] - v[1], e2z = v[i * 3 + 5] - v[2];
        nx += e1y * e2z - e1z * e2y; ny += e1z * e2x - e1x * e2z; nz += e1x * e2y - e1y * e2x;
      }
      const len = Math.hypot(nx, ny, nz);
      if (!(len > 0)) continue;
      nx /= len; ny /= len; nz /= len;
      let dd = 0;
      for (let i = 0; i < n; i++) dd += nx * v[i * 3] + ny * v[i * 3 + 1] + nz * v[i * 3 + 2];
      let dev = 0;
      for (let i = 0; i < n; i++) dev = Math.max(dev, Math.abs(nx * v[i * 3] + ny * v[i * 3 + 1] + nz * v[i * 3 + 2] - dd / n));
      out.push({ side: p.sidesType, nx, ny, nz, d: -dd / n, v, dev, len });
    }
    polyCache.set(gfxId, out);
    return out;
  };
  /** Every row the last frame drew: its handle, level, the level GfxObj's polygons, and the inverse of its world matrix. */
  const drawnRows = (): Row[] => {
    const w = a.world!, dyn = w.dyn!;
    const store = w.store as unknown as { meshes: Array<{ gfxId: number }> };
    const rows = { first: 0, count: 0 };
    const m16 = new Float64Array(16);
    const out: Row[] = [];
    for (let x = 0; x < dyn.slotTop; x++) {
      const h = dyn.slotHandle(x);
      if (h < 0 || !dyn.rowsOf(h, rows)) continue;
      for (let k = 0; k < rows.count; k++) {
        const row = rows.first + k, level = dyn.drawnLevelAt(row);
        if (level < 0) continue;
        const mi = w.store.chains[w.chainOf[row]].levelMesh[level];
        if (mi < 0 || !dyn.rowWorldInto(row, m16)) continue;
        // sqrt(sx^2 + sy^2 + sz^2) of the part's scale: retail's local ray direction is 1 / this long (GfxObjUnderSelectionRay @ 0054c740).
        let ss = 0;
        for (const c of [0, 1, 2, 4, 5, 6, 8, 9, 10]) ss += m16[c] * m16[c];
        const rec = a.serverObjects!.recOf(h);
        out.push({ h, part: rec ? rec.parts[k].index : -1, level, polys: retailPolys(store.meshes[mi].gfxId), inv: new THREE.Matrix4().fromArray(m16 as unknown as number[]).invert().toArray(), scaleNorm: Math.sqrt(ss) });
      }
    }
    return out;
  };
  let partSlack = 0;
  /** The part's answer under `rules`: the world distance of its first (or nearest) polygon hit, Infinity for none. */
  const partT = (r: Row, o: THREE.Vector3, d: THREE.Vector3, rules: Rules): number => {
    const e = r.inv;
    // World ray -> the row's local frame (three's Y-up) -> AC's Z-up (y and z swapped back). The direction is not renormalised, so t stays the world distance.
    const qx = e[0] * o.x + e[4] * o.y + e[8] * o.z + e[12], qy = e[1] * o.x + e[5] * o.y + e[9] * o.z + e[13], qz = e[2] * o.x + e[6] * o.y + e[10] * o.z + e[14];
    const rx = e[0] * d.x + e[4] * d.y + e[8] * d.z, ry = e[1] * d.x + e[5] * d.y + e[9] * d.z, rz = e[2] * d.x + e[6] * d.y + e[10] * d.z;
    const ox = qx, oy = qz, oz = qy, dx = rx, dy = rz, dz = ry;
    // Retail's direction: the rotated world direction times 1 / sqrt(sx^2 + sy^2 + sz^2), for the grazing cut only (t stays the world distance).
    const retailLen = 1 / (Math.hypot(dx, dy, dz) * r.scaleNorm);
    let best = Infinity;
    for (const p of r.polys) {
      const dn = dx * p.nx + dy * p.ny + dz * p.nz;
      const both = p.side === 1 || (p.side === 2 && rules.st2BothSides);
      if (!both && dn > 0) continue;
      if (rules.grazing ? Math.abs(dn * retailLen) < 0.0002 : dn === 0) continue;
      const t = -(ox * p.nx + oy * p.ny + oz * p.nz + p.d) / dn;
      if (t < 0) continue;
      const px = ox + t * dx, py = oy + t * dy, pz = oz + t * dz;
      const n = p.v.length / 3;
      let inside = true;
      for (let i = 0, j = n - 1; i < n && inside; j = i++) {
        const ex = p.v[i * 3] - p.v[j * 3], ey = p.v[i * 3 + 1] - p.v[j * 3 + 1], ez = p.v[i * 3 + 2] - p.v[j * 3 + 2];
        const s = (px - p.v[j * 3]) * (ez * p.ny - ey * p.nz) + (py - p.v[j * 3 + 1]) * (ex * p.nz - ez * p.nx) + (pz - p.v[j * 3 + 2]) * (ey * p.nx - ex * p.ny);
        // tol > 0 widens every polygon by that many metres, tol < 0 narrows it (the edge-ray classification below).
        if (s < -rules.tol * Math.hypot(ex, ey, ez)) inside = false;
      }
      if (!inside) continue;
      // How far the polygon's fan triangles can lie from its plane along this ray (a non-planar polygon: acgl2 tests the triangles, retail the plane).
      if (rules.firstInList) { partSlack = p.dev / Math.abs(dn); return t; }
      if (t < best) { best = t; partSlack = p.dev / Math.abs(dn); }
    }
    return best;
  };
  /** Diagnostic for a ray acgl2 answers on object `h` where the oracle does not: every polygon of `h` whose fan triangles the ray crosses, and why the oracle passes it. */
  const whyMiss = (rows: Row[], o: THREE.Vector3, d: THREE.Vector3, h: number, label: string): void => {
    const lines: string[] = [`[a53b] WHY ${label} handle ${h}`];
    for (const r of rows) {
      if (r.h !== h) continue;
      const e = r.inv;
      const qx = e[0] * o.x + e[4] * o.y + e[8] * o.z + e[12], qy = e[1] * o.x + e[5] * o.y + e[9] * o.z + e[13], qz = e[2] * o.x + e[6] * o.y + e[10] * o.z + e[14];
      const rx = e[0] * d.x + e[4] * d.y + e[8] * d.z, ry = e[1] * d.x + e[5] * d.y + e[9] * d.z, rz = e[2] * d.x + e[6] * d.y + e[10] * d.z;
      const O = [qx, qz, qy], D = [rx, rz, ry];
      r.polys.forEach((p, pi) => {
        const n = p.v.length / 3;
        for (let i = 1; i + 1 < n; i++) {
          const A = [p.v[0], p.v[1], p.v[2]], B = [p.v[i * 3], p.v[i * 3 + 1], p.v[i * 3 + 2]], C = [p.v[i * 3 + 3], p.v[i * 3 + 4], p.v[i * 3 + 5]];
          const e1 = [B[0] - A[0], B[1] - A[1], B[2] - A[2]], e2 = [C[0] - A[0], C[1] - A[1], C[2] - A[2]];
          const pv = [D[1] * e2[2] - D[2] * e2[1], D[2] * e2[0] - D[0] * e2[2], D[0] * e2[1] - D[1] * e2[0]];
          const det = e1[0] * pv[0] + e1[1] * pv[1] + e1[2] * pv[2];
          if (Math.abs(det) < 1e-12) continue;
          const tv = [O[0] - A[0], O[1] - A[1], O[2] - A[2]];
          const u = (tv[0] * pv[0] + tv[1] * pv[1] + tv[2] * pv[2]) / det;
          const qv = [tv[1] * e1[2] - tv[2] * e1[1], tv[2] * e1[0] - tv[0] * e1[2], tv[0] * e1[1] - tv[1] * e1[0]];
          const w = (D[0] * qv[0] + D[1] * qv[1] + D[2] * qv[2]) / det;
          if (u < 0 || w < 0 || u + w > 1) continue;
          const t = (e2[0] * qv[0] + e2[1] * qv[1] + e2[2] * qv[2]) / det;
          if (t < 0) continue;
          const dn = D[0] * p.nx + D[1] * p.ny + D[2] * p.nz;
          const tp = -(O[0] * p.nx + O[1] * p.ny + O[2] * p.nz + p.d) / dn;
          const edges: string[] = [];
          for (let k = 0, j = n - 1; k < n; j = k++) {
            const ex = p.v[k * 3] - p.v[j * 3], ey = p.v[k * 3 + 1] - p.v[j * 3 + 1], ez = p.v[k * 3 + 2] - p.v[j * 3 + 2];
            const px = O[0] + tp * D[0], py = O[1] + tp * D[1], pz = O[2] + tp * D[2];
            const sv = (px - p.v[j * 3]) * (ez * p.ny - ey * p.nz) + (py - p.v[j * 3 + 1]) * (ex * p.nz - ez * p.nx) + (pz - p.v[j * 3 + 2]) * (ey * p.nx - ex * p.ny);
            edges.push((sv / (Math.hypot(ex, ey, ez) || 1)).toExponential(2));
          }
          lines.push(`  poly ${pi} n=${n} sides=${p.side} level=${r.level} fanTri=${i} tFan=${t.toFixed(6)} tPlane=${tp.toFixed(6)} dn=${dn.toExponential(3)} dev=${p.dev.toExponential(2)} len=${p.len.toExponential(2)} edgeDist=[${edges.join(',')}] verts=${JSON.stringify(p.v.map((x) => +x.toFixed(4)))}`);
        }
      });
    }
    console.log(lines.slice(0, 12).join('\n')); // eslint-disable-line no-console
  };
  let whyCount = 0;
  const oracle = (rows: Row[], o: THREE.Vector3, d: THREE.Vector3, rules: Rules): { h: number; part: number; t: number; level: number; slack: number } => {
    let t = Infinity, h = -1, part = -1, level = -1, slack = 0;
    for (const r of rows) { const pt = partT(r, o, d, rules); if (pt < t) { t = pt; h = r.h; part = r.part; level = r.level; slack = partSlack; } }
    return { h, part, t, level, slack };
  };
  const EPS_R = 1e-5;
  /** The largest gap a non-planar polygon may explain (the data's largest is 1.6 mm; its slack 2.3 mm). */
  const MAX_NONPLANAR = 0.005;
  const same = (g1: number, d1: number, g2: number, d2: number): boolean => g1 === g2 && (g1 === 0 || Math.abs(d1 - d2) <= EPS_R);
  const fmt = (g: number, d: number): string => (g ? `${g.toString(16)}@${d.toFixed(6)}` : 'none');
  /** Edge rays: acgl2 tests world-geom's fan TRIANGLES, retail the polygon, so a ray within EDGE m of a polygon edge may legitimately go either way. */
  const EDGE = 1e-4;
  const tally = () => ({ rays: 0, answers: 0, agree: 0, nonPlanar: 0, edge: 0, firstInListRays: 0, st2BackRays: 0, grazingRays: 0, threeAgree: 0, threeOnPurpose: 0, threeEdge: 0 });
  type Tally = ReturnType<typeof tally>;
  /**
   * One ray: acgl2's own answer against the retail oracle (must agree, or be an edge ray), and against three's answer `three` (guid, distance): where they
   * differ, three's rules run over the same polygons must reproduce three, so the difference is one of the two retail rules, on purpose.
   */
  const judge = (n: Tally, diffs: string[], threeDiffs: string[], rows: Row[], o: THREE.Vector3, d: THREE.Vector3, mine: { guid: number; distance: number } | null, minePart: number, three: { guid: number; distance: number }, label: string): ReturnType<typeof oracle> => {
    const g = (h: number): number => (h >= 0 ? feed.handleToGuid(h) : 0);
    const r = oracle(rows, o, d, RETAIL);
    const mg = mine?.guid ?? 0, md = mine?.distance ?? 0;
    n.rays++;
    if (mine) n.answers++;
    // The same object AND the same Setup part, at the same distance (or within the winning polygon's non-planarity, capped).
    if (same(mg, md, g(r.h), r.t) && (mine === null || minePart === r.part)) n.agree++;
    else if (mine && mg === g(r.h) && minePart === r.part && r.slack > 0 && Math.abs(md - r.t) <= Math.min(r.slack, MAX_NONPLANAR) + EPS_R) n.nonPlanar++;
    else {
      const wide = oracle(rows, o, d, { ...RETAIL, tol: EDGE }), narrow = oracle(rows, o, d, { ...RETAIL, tol: -EDGE });
      if (same(mg, md, g(wide.h), wide.t) || same(mg, md, g(narrow.h), narrow.t)) n.edge++;
      else {
        diffs.push(`${label}: acgl2 ${fmt(mg, md)} part ${minePart} vs retail ${fmt(g(r.h), r.t)} part ${r.part}`);
        if (mine && (mg !== g(r.h)) && whyCount < 6) { whyCount++; whyMiss(rows, o, d, feed.handleOf(mg), label); }
      }
    }
    const nearest = oracle(rows, o, d, { ...RETAIL, firstInList: false }), st2Front = oracle(rows, o, d, { ...RETAIL, st2BothSides: false });
    if (!same(g(nearest.h), nearest.t, g(r.h), r.t)) n.firstInListRays++;
    if (!same(g(st2Front.h), st2Front.t, g(r.h), r.t)) n.st2BackRays++;
    const graze = oracle(rows, o, d, { ...RETAIL, grazing: false });
    if (!same(g(graze.h), graze.t, g(r.h), r.t)) n.grazingRays++;
    if (same(mg, md, three.guid, three.distance)) n.threeAgree++;
    else {
      const tl = oracle(rows, o, d, THREE_LIKE);
      if (same(three.guid, three.distance, g(tl.h), tl.t)) n.threeOnPurpose++;
      else {
        const wide = oracle(rows, o, d, { ...THREE_LIKE, tol: EDGE }), narrow = oracle(rows, o, d, { ...THREE_LIKE, tol: -EDGE });
        if (same(three.guid, three.distance, g(wide.h), wide.t) || same(three.guid, three.distance, g(narrow.h), narrow.t)) n.threeEdge++;
        else {
          threeDiffs.push(`${label}: three ${fmt(three.guid, three.distance)} vs three's rules over the dat ${fmt(g(tl.h), tl.t)} (acgl2 ${fmt(mg, md)})`);
          if (three.guid && whyCount < 8) { whyCount++; whyMiss(rows, o, d, feed.handleOf(three.guid), label + ' (three)'); }
        }
      }
    }
    return r;
  };
  const report = (tag: string, n: Tally, diffs: string[], threeDiffs: string[]): void => {
    console.log(`[a53b] ${tag}: ${JSON.stringify(n)}, differences ${diffs.length}, unexplained three differences ${threeDiffs.length}`); // eslint-disable-line no-console
    for (const x of diffs.slice(0, 25)) console.log(`[a53b] ${tag} diff ${x}`); // eslint-disable-line no-console
    for (const x of threeDiffs.slice(0, 25)) console.log(`[a53b] ${tag} three ${x}`); // eslint-disable-line no-console
  };

  it('every ray of a grid through and around each recorded object: acgl2 equals the RETAIL selection test over the dat polygons, and the end-to-end find equals three\'s wherever acgl2 and three agree', () => {
    expect(objects.length).toBeGreaterThanOrEqual(50);
    const n = tally();
    let threeHits = 0, drawnFrames = 0, endToEnd = 0;
    const diffs: string[] = [], threeDiffs: string[] = [];
    const rc = new THREE.Raycaster();
    const dir = new THREE.Vector3();
    let frameNo = 0;
    // three's Raycaster never reads `visible`: it tests every mesh under a root whose layers match. Under an object's part node DegradeLod keeps the part's
    // BASE GfxObj meshes hidden beside the `lod_<n>` holder it draws (DegradeLod.attachPart), so three's raycast also hits geometry it does not draw. The three
    // comparison uses three's own pick with every node that has a hidden ancestor-or-self taken off the ray's layer (what three DRAWS).
    const hidden: Array<{ node: THREE.Object3D; mask: number }> = [];
    for (const ob of som.getAllObjects().values()) {
      ob.mesh?.traverse((nd) => {
        let hid = false;
        for (let q: THREE.Object3D | null = nd; q !== null && !hid; q = q === ob.mesh ? null : q.parent) if (!q.visible) hid = true;
        if (hid && nd !== ob.mesh) hidden.push({ node: nd, mask: nd.layers.mask });
      });
    }
    const drawnOnlyRays = (on: boolean): void => { for (const h of hidden) h.node.layers.mask = on ? 0 : h.mask; };
    for (const o of objects) {
      const cam: [number, number, number] = [o.x, o.y + 1.2, o.z - 8];
      feed.update(++frameNo, KNOBS);
      a.beginFrame(camera(cam));
      a.drawOpaque(TARGET); a.drawAlpha(TARGET);
      if (feed.counts.drawn > 0) drawnFrames++;
      const rows = drawnRows();
      const origin = new THREE.Vector3(cam[0], cam[1], cam[2]);
      for (let ix = -3; ix <= 3; ix++) for (let iy = 0; iy < 4; iy++) {
        dir.set(o.x + ix * 0.4 - cam[0], o.y + 0.2 + iy * 0.5 - cam[1], o.z - cam[2]).normalize();
        rc.set(origin, dir);
        drawnOnlyRays(true);
        let ref: ReturnType<ServerObjectManager['pickAtScreenPos']>, merged: ReturnType<typeof acgl2FindUnderRay>, drawnOnly: ReturnType<ServerObjectManager['pickNearest']>;
        try {
          ref = som.pickAtScreenPos(rc);
          merged = acgl2FindUnderRay(feed, som as never, rc);
          drawnOnly = som.pickNearest(rc, (guid) => !feed.isDrawn(guid));
        } finally { drawnOnlyRays(false); }
        if (ref) threeHits++;
        const ownRay = { origin: { x: cam[0], y: cam[1], z: cam[2] }, direction: { x: dir.x, y: dir.y, z: dir.z }, near: 0, far: Infinity };
        const mine = feed.pick(ownRay);
        const minePart = a.serverObjects!.pick(ownRay)?.part ?? -1;
        const label = `${o.guid.toString(16)} ray (${ix},${iy})`;
        const before = n.threeAgree;
        judge(n, diffs, threeDiffs, rows, origin, dir, mine, minePart, { guid: drawnOnly?.obj.guid ?? 0, distance: drawnOnly?.distance ?? 0 }, label);
        // The END-TO-END find the host runs equals three's find, on the rays where acgl2 and three still agree.
        if (n.threeAgree > before) {
          endToEnd++;
          if ((ref?.obj.guid ?? 0) !== (merged?.obj.guid ?? 0) || Math.abs((ref?.distance ?? 0) - (merged?.distance ?? 0)) > 1e-6) {
            diffs.push(`${label}: three find ${ref ? fmt(ref.obj.guid, ref.distance) : 'none'} vs merged ${merged ? fmt(merged.obj.guid, merged.distance) : 'none'}`);
          }
        }
      }
    }
    report('near', n, diffs, threeDiffs);
    expect(diffs).toEqual([]);
    expect(threeDiffs).toEqual([]);
    expect(n.rays).toBeGreaterThan(1000);
    expect(threeHits).toBeGreaterThan(200);
    expect(n.answers).toBeGreaterThan(200);
    expect(n.edge).toBeLessThan(n.rays / 100);
    expect(n.nonPlanar).toBeLessThan(n.rays / 50);
    // The retail rules matter on this data (18 first-in-list and 3 grazing rays when written). No recorded ray meets a SidesType 2 polygon from behind
    // (st2BackRays 0), so that rule rests on verify-acgl2-pick.ts's synthetic test.
    expect(n.firstInListRays).toBeGreaterThan(0);
    expect(n.grazingRays).toBeGreaterThan(0);
    expect(endToEnd).toBeGreaterThan(n.rays / 2);
    expect(drawnFrames).toBeGreaterThan(objects.length / 2);
    expect(hidden.length).toBeGreaterThan(0);
  });

  it('from 60 m, where parts draw at degraded levels: acgl2 equals the RETAIL selection test over each drawn row\'s level GfxObj, and three\'s build of that level wherever the two still agree', () => {
    // The three comparison: three's ModelRenderer builds the level's GfxObj with its own materials (FrontSide / DoubleSide per SidesType), posed at the row's
    // matrix, and three's Raycaster tests it.
    const w = a.world!, dyn = w.dyn!;
    const store = w.store as unknown as { meshes: Array<{ gfxId: number }> };
    const cache = new Map<number, THREE.Group | null>();
    const m16 = new Float64Array(16);
    const rc = new THREE.Raycaster();
    const dir = new THREE.Vector3();
    const rowsOut = { first: 0, count: 0 };
    const n = tally();
    let degradedRows = 0, degradedHits = 0, frameNo = 100_000;
    const diffs: string[] = [], threeDiffs: string[] = [];
    for (const o of objects) {
      const cam: [number, number, number] = [o.x, o.y + 1.2, o.z - 60];
      feed.update(++frameNo, KNOBS);
      a.beginFrame(camera(cam));
      a.drawOpaque(TARGET); a.drawAlpha(TARGET);
      const rows = drawnRows();
      const drawn: Array<{ h: number; group: THREE.Group }> = [];
      for (let x = 0; x < dyn.slotTop; x++) {
        const h = dyn.slotHandle(x);
        if (h < 0 || !dyn.rowsOf(h, rowsOut)) continue;
        for (let k = 0; k < rowsOut.count; k++) {
          const row = rowsOut.first + k, level = dyn.drawnLevelAt(row);
          if (level < 0) continue;
          const mi = w.store.chains[w.chainOf[row]].levelMesh[level];
          if (mi < 0 || !dyn.rowWorldInto(row, m16)) continue;
          const gfx = store.meshes[mi].gfxId;
          if (!cache.has(gfx)) cache.set(gfx, modelRenderer.createMesh(gfx));
          const proto = cache.get(gfx);
          if (!proto) continue;
          const group = proto.clone(false);
          for (const c of proto.children) { const m = (c as THREE.Mesh).clone(false); m.matrixAutoUpdate = false; m.matrixWorld.fromArray(m16 as unknown as number[]); group.add(m); }
          drawn.push({ h, group });
          if (level > 0) degradedRows++;
        }
      }
      const origin = new THREE.Vector3(cam[0], cam[1], cam[2]);
      for (let ix = -3; ix <= 3; ix++) for (let iy = 0; iy < 4; iy++) {
        dir.set(o.x + ix * 0.4 - cam[0], o.y + 0.2 + iy * 0.5 - cam[1], o.z - cam[2]).normalize();
        rc.set(origin, dir);
        let best = Infinity, bestH = -1;
        for (const d of drawn) {
          for (const c of d.group.children) {
            const hit = rc.intersectObject(c, false)[0];
            if (hit && hit.distance < best) { best = hit.distance; bestH = d.h; }
          }
        }
        const ownRay = { origin: { x: cam[0], y: cam[1], z: cam[2] }, direction: { x: dir.x, y: dir.y, z: dir.z }, near: 0, far: Infinity };
        const mine = feed.pick(ownRay);
        const minePart = a.serverObjects!.pick(ownRay)?.part ?? -1;
        const r = judge(n, diffs, threeDiffs, rows, origin, dir, mine, minePart, { guid: bestH >= 0 ? feed.handleToGuid(bestH) : 0, distance: best }, `${o.guid.toString(16)} ray (${ix},${iy})`);
        if (r.h >= 0 && r.level > 0) degradedHits++;
      }
    }
    report('far', n, diffs, threeDiffs);
    console.log(`[a53b] far: degraded rows drawn ${degradedRows}, rays whose retail answer is a degraded part ${degradedHits}`); // eslint-disable-line no-console
    expect(diffs).toEqual([]);
    expect(threeDiffs).toEqual([]);
    expect(n.answers).toBeGreaterThan(100);
    expect(n.edge).toBeLessThan(n.rays / 100);
    expect(n.nonPlanar).toBeLessThan(n.rays / 50);
    expect(n.firstInListRays).toBeGreaterThan(0);
    expect(n.grazingRays).toBeGreaterThan(0);
    expect(degradedRows).toBeGreaterThan(0);
    expect(degradedHits).toBeGreaterThan(20);
  });
});

/**
 * find-furniture-clip-poses - outdoor poses where the DreamWeave furniture clip should CHANGE PIXELS, for the live
 * positive control (tools/probe-furniture-clip-shots.ts MODE=control). Runs in the draw census's Node world
 * (tools/lib/draw-census/world.ts, the shipped builders over the real DATs), at Holtburg (0xA9B4), Classic.
 *
 * Per pose (a grid of outdoor player positions x headings) it casts one ray per sample of the census viewport and
 * takes the first mesh hit, skipping clipped cell walls (they draw only inside the punch, so they cover nothing
 * outside it, clip on or off). A sample counts when that first hit is furniture the clip holds to the punch
 * (furnitureClipped) and the sample is outside every visible punch triangle: with the clip off that pixel shows the
 * furniture, with it on it shows what is behind. The count is an estimate (a ray grid, mesh geometry only: no
 * alpha test, no shader displacement), so the poses are CANDIDATES to run live, ranked by it. A second count takes
 * the samples whose first hits are only alpha-tested or blended surfaces (a window texture, which a ray test sees
 * as solid) with clipped furniture behind them: the pixel changes only where that surface lets it through.
 *
 * Output: the top poses as `@teleloc` lines plus the YAW (degrees, acDebug.setPlayerYaw sense) and the estimate.
 * Usage: NODE_OPTIONS=--max-old-space-size=6144 npx tsx tools/find-furniture-clip-poses.ts [--step=24] [--headings=12] [--top=8]
 *   [--gridw=96 --gridh=48] (ray samples) [--at=<lx>,<ly>] (one spot, per-heading breakdown of what the rays hit)
 *   [--hide-shells] (as the probe's MODE=control HIDE_SHELLS=1: the shell meshes are not occluders).
 *   FFCP_COVERS=1 with --at: also tally the first-hit objects in front of clipped furniture (how the shell names
 *   in tools/lib/furniture-clip-control.ts were chosen).
 * Cost: rays are the bulk; a 96x48 grid over 64 spots x 8 headings ran past 15 min, so search coarse, then --at.
 */
import * as THREE from 'three';
import { TIER_ROWS } from '../packages/renderer/src/dreamweave/gfx/qualityTiers.js';
import { punchWorldTriangles, wallMeshClipped } from '../packages/renderer/src/dreamweave/world/doorwayRectCull.js';
import { furnitureClipped } from '../packages/renderer/src/dreamweave/world/furnitureClip.js';
import { headingYaw, tierConfigRows } from './lib/draw-census-lib.js';
import { assembleCensusWorld, openCensusDats } from './lib/draw-census/world.js';
import { frameStep, placeCamera, streamSettled, terrainHeightAt } from './lib/draw-census/frame.js';
import { isControlShellName } from './lib/furniture-clip-control.ts';

const arg = (k: string, d: number): number => Number(process.argv.find((a) => a.startsWith(`--${k}=`))?.split('=')[1] ?? d);
const STEP = arg('step', 24), HEADINGS = arg('headings', 12), TOP = arg('top', 8);
/** --at=<lx>,<ly>: one position only (block-local metres), with a per-heading breakdown of what the rays hit. */
/** --hide-shells: the probe's HIDE_SHELLS control (tools/lib/furniture-clip-control.ts): those meshes cover nothing. */
const HIDE_SHELLS = process.argv.includes('--hide-shells');
const AT = process.argv.find((a) => a.startsWith('--at='))?.slice(5).split(',').map(Number) ?? null;
const BX = 0xa9, BY = 0xb4;
const GRID_W = arg('gridw', 96), GRID_H = arg('gridh', 48); // ray samples across the census viewport

const config = tierConfigRows(TIER_ROWS.classic as Record<string, unknown>);
const world = assembleCensusWorld(openCensusDats(), {
  blockX: BX, blockY: BY, ldd: 3, degMul: 1, timeOfDay: 0.5, dayGroup: 0,
  degrade: { degradeDistance: config.degradeDistance, adaptiveDegradeBias: config.adaptiveDegradeBias, adaptiveDegrade: config.adaptiveDegrade },
  buildingDetailTextures: config.buildingDetailTextures,
});
const camera = world.sceneManager.camera;
const registry = world.landblockObjects.surfaceCellRegistry;

/** Every drawn mesh (all ancestors visible) that can cover a pixel outside the punch, clip off. */
function occluders(): THREE.Object3D[] {
  const out: THREE.Object3D[] = [];
  const walk = (o: THREE.Object3D): void => {
    if (!o.visible) return;
    const m = o as THREE.Mesh;
    if (HIDE_SHELLS && isControlShellName(o.name)) return; // hidden with its subtree
    if (m.isMesh && !(m.userData.cellGeometry && wallMeshClipped(m))) out.push(m);
    for (const c of o.children) walk(c);
  };
  walk(world.sceneManager.scene);
  return out;
}

/** The visible punch triangles in NDC (x, y per vertex), for a point-in-triangle test. */
function punchNdcTris(vp: THREE.Matrix4): number[][] {
  const tris: number[][] = [];
  const v = new THREE.Vector4();
  for (const blk of registry.values()) {
    for (const gate of blk.gates ?? []) {
      if (!gate.punch?.visible) continue;
      const t = punchWorldTriangles(gate.punch);
      if (!t) continue;
      for (let i = 0; i < t.length; i += 9) {
        const tri: number[] = [];
        let behind = false;
        for (let k = 0; k < 3; k++) {
          v.set(t[i + k * 3], t[i + k * 3 + 1], t[i + k * 3 + 2], 1).applyMatrix4(vp);
          if (v.w <= 1e-5) { behind = true; break; }
          tri.push(v.x / v.w, v.y / v.w);
        }
        if (behind) tris.push([]); else tris.push(tri);
      }
    }
  }
  return tris;
}

function inTri(px: number, py: number, t: number[]): boolean {
  if (t.length === 0) return true; // a punch triangle crossing the eye plane: count its whole screen as punched
  const s = (ax: number, ay: number, bx: number, by: number) => (bx - ax) * (py - ay) - (by - ay) * (px - ax);
  const d1 = s(t[0], t[1], t[2], t[3]), d2 = s(t[2], t[3], t[4], t[5]), d3 = s(t[4], t[5], t[0], t[1]);
  return !((d1 < 0 || d2 < 0 || d3 < 0) && (d1 > 0 || d2 > 0 || d3 > 0));
}

interface Pose { lx: number; ly: number; feet: number; yawDeg: number; samples: number; seeThrough: number; meshes: Set<string> }

/** Whether a hit surface may let what is behind it show (alpha-tested or blended): a ray test treats it as solid. */
function seeThroughHit(h: THREE.Intersection): boolean {
  const mesh = h.object as THREE.Mesh;
  const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
  const m = (h.face && Array.isArray(mesh.material) ? mesh.material[h.face.materialIndex] : mats[0]) as THREE.Material | undefined;
  return !!m && (m.alphaTest > 0 || m.transparent || !!(m as THREE.MeshBasicMaterial).alphaMap);
}
const poses: Pose[] = [];
const coverNames = new Map<string, number>();
const ray = new THREE.Raycaster();
ray.far = 400;
const ndc = new THREE.Vector2();
const spots: Array<[number, number]> = [];
if (AT) spots.push([AT[0], AT[1]]);
else for (let ly = STEP / 2; ly < 192; ly += STEP) for (let lx = STEP / 2; lx < 192; lx += STEP) spots.push([lx, ly]);
for (const [lx, ly] of spots) {
  {
    const x = BX * 192 + lx, z = BY * 192 + ly;
    streamSettled(world, x, z, 0);
    const feetY = terrainHeightAt(world, x, z);
    for (let k = 0; k < HEADINGS; k++) {
      const yaw = headingYaw(k, HEADINGS);
      placeCamera(world, { kind: 'rig', x, z, yaw }, feetY);
      try {
        frameStep(world, { playerX: x, playerZ: z, feetY, surfaceCellId: 0, objects: null, doorwayCull: false, furnitureClip: true });
      } catch (e) {
        if (/inside interior cell/.test(String(e))) break; // not an outdoor spot
        throw e;
      }
      // The renderer updates world matrices at draw time; this tool never draws, so do it here (rays read matrixWorld).
      world.sceneManager.scene.updateMatrixWorld(true);
      camera.updateMatrixWorld();
      const vp = new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
      const tris = punchNdcTris(vp);
      const occ = occluders();
      let samples = 0, seeThrough = 0, insidePunchFirst = 0, behindSolid = 0, clippedInView = 0;
      if (AT) {
        const seen = new Set<THREE.Object3D>();
        for (const o of occ) if (furnitureClipped(o)) seen.add(o);
        clippedInView = seen.size;
      }
      const meshes = new Set<string>();
      for (let gy = 0; gy < GRID_H; gy++) {
        for (let gx = 0; gx < GRID_W; gx++) {
          ndc.set(((gx + 0.5) / GRID_W) * 2 - 1, ((gy + 0.5) / GRID_H) * 2 - 1);
          const inPunch = tris.some((t) => inTri(ndc.x, ndc.y, t));
          if (inPunch && !AT) continue;
          ray.setFromCamera(ndc, camera);
          if (inPunch) {
            const h0 = ray.intersectObjects(occ, false)[0];
            if (h0 && furnitureClipped(h0.object)) insidePunchFirst++;
            continue;
          }
          const hits = ray.intersectObjects(occ, false);
          const hit = hits[0];
          if (!hit) continue;
          if (!furnitureClipped(hit.object)) {
            // Clipped furniture behind only see-through surfaces (a window's alpha-tested texture): a weaker candidate.
            let i = 0;
            while (i < hits.length && !furnitureClipped(hits[i].object) && seeThroughHit(hits[i])) i++;
            if (AT && hits.some((h) => furnitureClipped(h.object))) {
              behindSolid++;
              if (process.env.FFCP_COVERS) {
                const chain: string[] = [];
                for (let q: THREE.Object3D | null = hits[0].object; q && chain.length < 4; q = q.parent) chain.push(q.name || q.type);
                const key = chain.join(' < ');
                coverNames.set(key, (coverNames.get(key) ?? 0) + 1);
              }
            }
            if (i > 0 && i < hits.length && furnitureClipped(hits[i].object)) {
              seeThrough++;
              meshes.add(`(through ${(hits[0].object.name || hits[0].object.type)}) ${hits[i].object.parent?.name || hits[i].object.parent?.type}/${hits[i].object.name || hits[i].object.type}`);
            }
            continue;
          }
          samples++;
          meshes.add(`${hit.object.parent?.name || hit.object.parent?.type}/${hit.object.name || hit.object.type}`);
        }
      }
      if (AT) console.log(`[at ${lx},${ly} yaw ${Math.round((yaw * 180) / Math.PI)}] clipped furniture meshes drawn ${clippedInView}, punch tris ${tris.length}; `
        + `samples: first hit clipped furniture inside a punch ${insidePunchFirst}, outside ${samples}; clipped furniture behind an unclipped surface outside ${behindSolid} (see-through ${seeThrough})`);
      if (samples + seeThrough > 0) console.log(`[found] local ${lx},${ly} yaw ${Math.round((yaw * 180) / Math.PI)}: ${samples} direct, ${seeThrough} see-through`);
      if (samples + seeThrough > 0) poses.push({ lx, ly, feet: feetY, yawDeg: Math.round((yaw * 180) / Math.PI), samples, seeThrough, meshes });
    }
  }
}

poses.sort((a, b) => b.samples - a.samples || b.seeThrough - a.seeThrough);
const cellOf = (lx: number, ly: number) => Math.floor(lx / 24) * 8 + Math.floor(ly / 24) + 1;
const hex = (n: number, w: number) => n.toString(16).toUpperCase().padStart(w, '0');
console.log(`[find-furniture-clip-poses] ${poses.length} pose(s) with an estimated change; grid ${GRID_W}x${GRID_H} of the viewport, step ${STEP} m, ${HEADINGS} headings`);
for (const p of poses.slice(0, TOP)) {
  const pct = ((100 * p.samples) / (GRID_W * GRID_H)).toFixed(2);
  console.log(`TELE='@teleloc 0x${hex(BX, 2)}${hex(BY, 2)}${hex(cellOf(p.lx, p.ly), 4)} [${p.lx.toFixed(1)} ${p.ly.toFixed(1)} ${(p.feet + 0.01).toFixed(2)}] 1 0 0 0' YAW=${p.yawDeg}`
    + `  est ${p.samples} direct + ${p.seeThrough} see-through samples (${pct}% of the view direct)  ${[...p.meshes].slice(0, 4).join(', ')}`);
}
if (process.env.FFCP_COVERS) for (const [k, n] of [...coverNames].sort((a, b) => b[1] - a[1]).slice(0, 25)) console.log('COVER', n, k);

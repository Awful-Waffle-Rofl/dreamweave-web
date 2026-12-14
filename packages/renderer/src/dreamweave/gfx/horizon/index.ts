/**
 * Enhanced Graphics: the horizon ring (effect `horizon`, Medium and up). A low-poly, vertex-coloured terrain ring from the edge
 * of the drawn landscape out past the fog end, so the longer haze fog (haze/index.ts) never shows the grid edge. Registers
 * through the GfxRuntime only: one frame hook (`horizon`), one debug switch (`horizonProbe`) and one debug report (`horizon`).
 *
 * Geometry: the world is cut into sectors of HORIZON_SECTOR_BLOCKS x HORIZON_SECTOR_BLOCKS landblocks on a fixed grid, and each
 * sector holding ring blocks is one mesh built by buildRingSector (ringGeometry.ts) from the read-only landblock source
 * (env.landHeights(): TerrainManager.readBlock, which neither loads nor caches a block). Block reads are kept in a bounded
 * LRU (HORIZON_BLOCK_CACHE): data and absent blocks only, never a block a streamed DAT has not delivered yet.
 *
 * Placement:
 * - The HOLE follows the terrain actually drawn: the Chebyshev square of min(effectiveDrawDistance, loadedDrawDistance)
 *   landblocks around the loaded grid's centre block (env.terrainCentre()), the same square the terrain grid is.
 * - The REACH is measured from an anchor block that follows the centre with HORIZON_HYSTERESIS_BLOCKS of hysteresis: it
 *   moves to the centre once the centre is that far from it (Chebyshev). The reach is horizonOuterM(tier) (the tier's
 *   UNSCALED fog target + 2 x MARGIN_M; night does not rebuild, the fog hides the excess) plus HORIZON_REACH_INFLATE_M, so a
 *   ring anchored up to the hysteresis away still covers the published circle. So an ordinary one-block move restales only
 *   the sectors touching the hole; the outer edge is rebuilt once every hysteresis blocks of travel.
 *
 * Rebuild: a sector's content is fully decided by which of its blocks are in the ring and which of their sides border the hole
 * (the skirt, ringGeometry.ts) - its mask - so only sectors whose mask
 * changed are queued: first those holding blocks that just entered the hole (their old mesh draws inside the drawn grid), then
 * oldest first, then nearest the centre. Each frame spends at most HORIZON_FRAME_BUDGET_MS (measured from
 * the start of the hook, planning included) and at most HORIZON_MAX_SECTORS_PER_FRAME sectors, so no frame rebuilds the
 * whole ring, and a sector's old mesh stays drawn until its new one is built. One exception: the sectors holding blocks that
 * were inside the OLD hole and are outside the new one (nothing draws there now: the terrain left and the old ring had a
 * hole) are built at once, in the same frame, outside the cap and the budget. On a move that is a strip of 1 to 4 sectors;
 * on a draw-distance DROP it is the whole band between the two radii, an over-budget frame accepted so the published ring
 * never has a hole in it. Drops are NOT one-offs: DynamicResolution steps the draw distance down its ladder under load
 * (scene/DynamicResolution.ts, main.ts), and at High a 25 -> 15 step rebuilds about 1600 blocks in one frame. The debug report
 * carries the band's build time (lastUrgentMs, maxUrgentMs) so a live run can measure it; if the worst frame passes 33 ms the
 * ruled fallback is to defer the hole shrink until the terrain actually unloads (final review M3). A centre more than the hysteresis from the anchor (a teleport) drops the old ring at once.
 * While an arrival's terrain is pending (loadedDrawDistance 0 with a draw distance set) nothing is planned or built, so the
 * ring is built once, for the terrain that arrives.
 *
 * farState.ringOuterM (read by haze's frame hook to choose its fog end) is published only for ring that is actually drawn:
 * - the outer radius once the ring is complete (no sector queued, no sector waiting on a pending block);
 * - while a rebuild runs, min(the complete ring's outer, the new outer), if a complete ring is still drawn, no sector waits on
 *   a pending block, and the centre is within the hysteresis of that ring's anchor (completeCentre);
 * - null otherwise: first engage, after a teleport, during an arrival, while hidden, with no source, with the effect off.
 * Haze then clamps its fog to the grid edge, so the fog never exposes unbuilt ring. GFX_FEATURES installs this BEFORE haze,
 * so haze reads this frame's value. farState.ringDrawnM is the outer radius of the COMPLETE ring still on screen (kept while a
 * move rebuilds it and through a shed; null before completion, after a teleport's drop and while hidden): with both null,
 * haze SNAPS a fog end above its goal instead of easing it over ring that is no longer there (final review I2). Sectors waiting on a pending block, and sectors drawn with HORIZON_FALLBACK_COLOR for a
 * terrain colour not known yet, are re-queued every HORIZON_RETRY_MS (the fallback ones once a colour resolves).
 *
 * Visibility: the ring root (a plain Object3D, never a Group: CLAUDE.md renderOrder trap) is shown only between this hook's
 * `before` and `after`, so nothing outside an Enhanced frame (Classic, the portal-space renderer) ever draws it. It is hidden in
 * map view, in sealed interiors and during an arrival. Material: MeshLambertMaterial with vertex colours, FrontSide (the ring's
 * triangles face +y, tests pin it), retail-lit as the `landscape` kind (applyRetailLighting, without the landscape detail
 * pass, which fades to nothing at ring distance), so it is lit and fogged like terrain and takes the haze sky-matched fog
 * colour (the haze step's kinds are landscape and object). It is sunk RING_SINK_M below the real heights and drawn with a
 * polygon offset, so where it meets or briefly overlaps real terrain the terrain wins the depth test. Its inner edge hangs a skirt
 * (ringGeometry.ts) so no slot opens where the drawn terrain's coarse edge runs below the ring's. Debug switch
 * `horizonProbe` draws it flat magenta, unfogged.
 *
 * Shed below Medium (effects.horizon false, not NO_EFFECTS): ringOuterM goes null at once and rebuilds stop; the ring stays
 * drawn until haze has finished easing to a goal computed without it: farState.fogGoalRingM is null (haze's goal no longer
 * uses a ring; on the first shed frame it still holds last frame's value, because this hook runs before haze's) and
 * |fogEndM - fogGoalM| < 1 (the fog shown has arrived). With haze inert (effect off, distance fog off, sealed), after a
 * teleport (the centre more than the hysteresis from the anchor) or during an arrival (loadedDrawDistance 0) it goes at once,
 * since a stopped ring would otherwise draw in its old place; HORIZON_SHED_HIDE_S is a backstop. NO_EFFECTS (Classic or uninstall) disposes everything synchronously inside the
 * listener: frame hooks never run on Classic.
 */
import * as THREE from 'three';
import { applyRetailLighting } from '../../../models/RetailLighting.js';
import { LruMap } from '../../../utils/LruMap.js';
import { NO_EFFECTS, type GfxEffects } from '../contract.js';
import type { GfxWorldEnv } from '../env.js';
import type { GfxFrameContext } from '../GfxPipeline.js';
import { HAZE_FOG_TARGET_M, MARGIN_M, farState } from '../haze/fogReach.js';
import { sameEffects, type GfxFeatureInstaller } from '../runtime.js';
import { HORIZON_FALLBACK_COLOR, LAND_PENDING, type GfxLandHeights } from './landHeights.js';
import { RING_WORLD_BLOCKS, buildRingSector, ringIncludesBlock, type RingBlockData, type RingSectorGeometry, type RingSectorInput } from './ringGeometry.js';

export const HORIZON_HOOK_ID = 'horizon';
export const HORIZON_DEBUG_SWITCH = 'horizonProbe';
export const HORIZON_DEBUG_INFO = 'horizon';
/** The ring root's name (a plain Object3D, a direct child of the scene while drawn). */
export const HORIZON_ROOT_NAME = 'dw-horizon-ring';
/**
 * The live ring root (the last installer made), for the acgl2 adopter (dreamweave/acgl2/horizonAdopter.ts), which draws the sectors instead of three while
 * acgl2 draws the frame. Read only; the installer stays the owner of the meshes and of the root's visibility.
 */
export const horizonShared: { root: THREE.Object3D | null } = { root: null };
/** Sector side in landblocks (sectors sit on a fixed world grid). */
export const HORIZON_SECTOR_BLOCKS = 8;
/** Building time allowed per frame, ms (the hook's whole run, planning included). */
export const HORIZON_FRAME_BUDGET_MS = 2;
/** Sectors built per frame at most, however cheap: no frame rebuilds the whole ring (uncovered-gap sectors excepted). */
export const HORIZON_MAX_SECTORS_PER_FRAME = 8;
/** Landblocks whose heights are kept (a whole High ring is about 3400 blocks; about 0.5 KB each). */
export const HORIZON_BLOCK_CACHE = 4096;
/** Backstop: after a shed the ring hides at the latest this long after it starts, whatever haze reports. */
export const HORIZON_SHED_HIDE_S = 5;
/** The reach anchor follows the terrain centre once it is this far from it (Chebyshev, blocks); further at once = a teleport. */
export const HORIZON_HYSTERESIS_BLOCKS = 2;
/**
 * The reach's inflation over the published radius, so a ring anchored up to the hysteresis away still covers the FOG. At 2
 * blocks the anchor midpoint can be 2 x sqrt(2) x 192 = 543 m away diagonally; the published fog end sits 2 x MARGIN_M inside
 * the published radius and the camera at most 136 m from its block's midpoint, so the circle the fog shows needs
 * 543 + 136 - 384 = 295 m, within 384. That is the binding bound. A wider circle (the published radius less one margin,
 * around the camera) would need 543 + 136 - 192 = 487 m and is NOT covered at the worst diagonal offset; it is beyond the fog.
 */
export const HORIZON_REACH_INFLATE_M = HORIZON_HYSTERESIS_BLOCKS * 192;
/** How often sectors waiting on a pending block or drawn with a fallback colour are retried, ms. */
export const HORIZON_RETRY_MS = 250;

/** three's Lambert colour chunk (`diffuseColor.rgb *= vColor` with vertex colours), which the ring's program replaces. */
export const RING_COLOR_ANCHOR = '#include <color_fragment>';
/**
 * The ring's colour line: the vertex colour clamped to 0..1. The ring is the only landscape material whose albedo is an
 * unclamped varying; on MSAA sliver triangles along far ridges the varying is evaluated outside the triangle and overshoots
 * past 1 and below 0, the sRGB encode then multiplies the negatives by 12.92, and a channel past the composite's light-source
 * ramp trips the (removed) composite's light-source restore, which drew pure blue dots with a bloom halo (final review I1).
 */
export const RING_COLOR_CLAMP = 'diffuseColor.rgb *= clamp( vColor.rgb, 0.0, 1.0 );';
/** Program cache key suffix for the clamp (the ring must never share a program with an unclamped landscape material). */
export const RING_COLOR_CLAMP_KEY = 'dwRingClamp';

/** Replace the colour chunk with the clamped line. Throws when three's anchor is missing (a three upgrade moved it). */
export function clampRingVertexColour(fragmentShader: string): string {
  if (!fragmentShader.includes(RING_COLOR_ANCHOR)) throw new Error('horizon: the Lambert fragment shader lost its color_fragment anchor');
  return fragmentShader.replace(RING_COLOR_ANCHOR, RING_COLOR_CLAMP);
}

/**
 * The ring's lit material: vertex colours, FrontSide, polygon offset, retail-lit as the landscape kind without the landscape
 * detail pass, and the colour clamp chained AFTER the retail patch (applyRetailLighting assigns its own onBeforeCompile; the
 * shader registry's rekey only sets needsUpdate, it never reassigns it). The cache key calls the previous key function on
 * every call, because the retail key carries the live shader-extension key.
 */
export function createRingMaterial(): THREE.MeshLambertMaterial {
  const mat = applyRetailLighting(new THREE.MeshLambertMaterial({
    vertexColors: true, side: THREE.FrontSide, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 4,
  }), 'landscape', undefined, { landscapeDetail: false });
  const prevCompile = mat.onBeforeCompile;
  const prevKey = mat.customProgramCacheKey;
  mat.onBeforeCompile = (shader, renderer) => {
    prevCompile.call(mat, shader, renderer);
    shader.fragmentShader = clampRingVertexColour(shader.fragmentShader);
  };
  mat.customProgramCacheKey = () => `${prevKey.call(mat)}|${RING_COLOR_CLAMP_KEY}`;
  return mat;
}

type Tier = keyof typeof HAZE_FOG_TARGET_M;
const isTier = (t: string): t is Tier => t === 'low' || t === 'medium' || t === 'high';
const cheb = (a: { x: number; y: number }, b: { x: number; y: number }): number => Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y));

/** The ring's published outer radius for a tier: the unscaled fog target plus two margins (the fog end sits a margin inside it). */
export function horizonOuterM(tier: Tier): number {
  return HAZE_FOG_TARGET_M[tier] + 2 * MARGIN_M;
}

/** The ring's hole in landblocks: the terrain actually drawn (min of effective and loaded; Infinity loaded = no lag). */
function innerBlocks(env: GfxWorldEnv): number {
  const v = Math.min(env.effectiveDrawDistance(), env.loadedDrawDistance());
  return Number.isFinite(v) ? Math.max(0, Math.floor(v)) : 0;
}

const SECTORS = Math.ceil(RING_WORLD_BLOCKS / HORIZON_SECTOR_BLOCKS);

export type HorizonReason = 'off' | 'init' | 'mapView' | 'sealed' | 'no-source' | 'arrival' | 'building' | 'complete' | 'shedding';

export interface HorizonInstallerDeps {
  /** Clock in ms (default performance.now). */
  now?: () => number;
  /** Sector builder (default buildRingSector); tests cost it on the fake clock. */
  build?: (i: RingSectorInput) => RingSectorGeometry;
}

interface Built { mask: string; mesh: THREE.Mesh | null; fallbackTypes: Set<number> | null }
interface Plan { cx: number; cy: number; ax: number; ay: number; inner: number; reach: number; desired: Map<number, string> }

export function createHorizonInstaller(deps: HorizonInstallerDeps = {}): GfxFeatureInstaller {
  const now = deps.now ?? (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()));
  const build = deps.build ?? buildRingSector;
  return (rt) => {
    const root = new THREE.Object3D();
    root.name = HORIZON_ROOT_NAME;
    horizonShared.root = root;
    root.visible = false;
    root.matrixAutoUpdate = false;
    const built = new Map<number, Built>();
    const cache = new LruMap<number, RingBlockData | null>(HORIZON_BLOCK_CACHE);
    let plan: Plan | null = null;
    /** The reach anchor (null: none yet). */
    let anchor: { x: number; y: number } | null = null;
    /** Stale sector keys, oldest first; staleSince holds exactly the queued keys and the epoch each became stale in. */
    let queue: number[] = [];
    let staleSince = new Map<number, number>();
    let epoch = 0;
    /** Sectors last built with a pending (not yet delivered) block, and sectors drawn with a fallback colour. */
    const pendingKeys = new Set<number>();
    const fallbackKeys = new Set<number>();
    let lastRetry = -Infinity;
    /** The last ring that was complete and is still drawn: its published outer and its anchor (null: none). */
    let completeOuter: number | null = null;
    let completeCentre: { x: number; y: number } | null = null;
    /** The outer radius of the complete ring on screen, as last published to farState.ringDrawnM while shown (null: none). */
    let drawnOuter: number | null = null;
    let wanted = false;
    let hazeOn = false;
    let shedding = false;
    let shedStart: number | null = null;
    let probeOn = false;
    let litMat: THREE.MeshLambertMaterial | null = null;
    let probeMat: THREE.MeshBasicMaterial | null = null;
    let reason: HorizonReason = 'off';
    let reads = 0;
    let lastFrameMs = 0;
    let maxFrameMs = 0;
    let lastFrameSectors = 0;
    let lastUrgent = 0;
    /** Build time of the last non-empty uncovered-gap band, and the worst one, ms (live measurement of the M3 frame). */
    let lastUrgentMs = 0;
    let maxUrgentMs = 0;
    let tris = 0;

    const material = (): THREE.Material => {
      if (probeOn) return (probeMat ??= new THREE.MeshBasicMaterial({ color: 0xff00ff, fog: false, side: THREE.FrontSide }));
      return (litMat ??= createRingMaterial());
    };

    const dropMesh = (b: Built | undefined): void => {
      if (!b?.mesh) return;
      tris -= (b.mesh.geometry.index?.count ?? 0) / 3;
      root.remove(b.mesh);
      b.mesh.geometry.dispose();
      b.mesh = null;
    };

    const unqueueAll = (): void => { queue = []; staleSince = new Map(); };

    const dropRing = (): void => {
      for (const b of built.values()) dropMesh(b);
      built.clear();
      pendingKeys.clear();
      fallbackKeys.clear();
      tris = 0;
      completeOuter = null;
      completeCentre = null;
      drawnOuter = null;
      farState.ringDrawnM = null; // nothing past the grid edge is drawn now: haze snaps its fog in (haze/index.ts)
    };

    const teardown = (): void => {
      farState.ringOuterM = null;
      dropRing();
      root.removeFromParent();
      root.visible = false;
      litMat?.dispose(); litMat = null;
      probeMat?.dispose(); probeMat = null;
      cache.clear();
      plan = null; anchor = null; unqueueAll(); epoch = 0; lastRetry = -Infinity;
      shedding = false; shedStart = null;
    };

    const holeHas = (bx: number, by: number, c: { x: number; y: number }, inner: number): boolean => cheb({ x: bx, y: by }, c) <= inner;
    /** Bits W, E, S, N (1, 2, 4, 8): which sides of block (bx, by) border the hole. */
    const skirtSides = (bx: number, by: number, c: { x: number; y: number }, inner: number): number =>
      (holeHas(bx - 1, by, c, inner) ? 1 : 0) | (holeHas(bx + 1, by, c, inner) ? 2 : 0) | (holeHas(bx, by - 1, c, inner) ? 4 : 0) | (holeHas(bx, by + 1, c, inner) ? 8 : 0);

    const maskOf = (sx: number, sy: number, c: { x: number; y: number }, inner: number, reach: number, a: { x: number; y: number }): string => {
      const x0 = sx * HORIZON_SECTOR_BLOCKS, y0 = sy * HORIZON_SECTOR_BLOCKS;
      const x1 = Math.min(RING_WORLD_BLOCKS, x0 + HORIZON_SECTOR_BLOCKS), y1 = Math.min(RING_WORLD_BLOCKS, y0 + HORIZON_SECTOR_BLOCKS);
      let m = '', any = false;
      for (let bx = x0; bx < x1; bx++) {
        for (let by = y0; by < y1; by++) {
          const on = ringIncludesBlock(bx, by, c, inner, reach, a);
          any ||= on;
          // A ring block's skirt sides (ringGeometry: the sides that border the hole) are part of the sector's content too:
          // a hole move can change them while every block of this sector stays in the ring.
          m += on ? String.fromCharCode(97 + skirtSides(bx, by, c, inner)) : '0';
        }
      }
      return any ? m : '';
    };

    const sectorOf = (bx: number, by: number): number =>
      Math.floor(bx / HORIZON_SECTOR_BLOCKS) * SECTORS + Math.floor(by / HORIZON_SECTOR_BLOCKS);

    /** Queue `k` (keeping its stale epoch if it is already queued). */
    const enqueue = (k: number): void => {
      if (staleSince.has(k)) return;
      staleSince.set(k, epoch);
      queue.push(k);
    };

    /** Plan the ring for this hole and reach. Returns the uncovered-gap sectors to build at once (see the header). */
    const replan = (c: { x: number; y: number }, a: { x: number; y: number }, inner: number, reach: number): number[] => {
      const old = plan;
      const s0 = (v: number): number => Math.max(0, Math.min(SECTORS - 1, Math.floor(v / HORIZON_SECTOR_BLOCKS)));
      const span = Math.ceil(reach / 192) + 1;
      const desired = new Map<number, string>();
      for (let sx = s0(a.x - span); sx <= s0(a.x + span); sx++) {
        for (let sy = s0(a.y - span); sy <= s0(a.y + span); sy++) {
          const m = maskOf(sx, sy, c, inner, reach, a);
          if (m) desired.set(sx * SECTORS + sy, m);
        }
      }
      plan = { cx: c.x, cy: c.y, ax: a.x, ay: a.y, inner, reach, desired };
      const stale = new Map<number, number>();
      for (const [k, m] of desired) if ((built.get(k)?.mask ?? '') !== m) stale.set(k, staleSince.get(k) ?? epoch);
      for (const k of built.keys()) if (!desired.has(k)) stale.set(k, staleSince.get(k) ?? epoch);
      // Uncovered gap: blocks the old hole held (so neither the terrain nor the old ring draws them now) that the new ring wants.
      const urgent = new Set<number>();
      if (old && built.size > 0) {
        const oc = { x: old.cx, y: old.cy };
        for (let bx = Math.max(0, oc.x - old.inner); bx <= Math.min(RING_WORLD_BLOCKS - 1, oc.x + old.inner); bx++) {
          for (let by = Math.max(0, oc.y - old.inner); by <= Math.min(RING_WORLD_BLOCKS - 1, oc.y + old.inner); by++) {
            if (!ringIncludesBlock(bx, by, c, inner, reach, a)) continue;
            const k = sectorOf(bx, by);
            if (stale.has(k)) urgent.add(k);
          }
        }
      }
      // Entering: sectors holding blocks the new hole holds and the old one did not. Their old mesh still draws ring (and the
      // skirt) inside the drawn grid now, so they go to the head of the queue, ahead of older stale work (still budgeted).
      const entering = new Set<number>();
      if (old && built.size > 0) {
        for (let bx = Math.max(0, c.x - inner); bx <= Math.min(RING_WORLD_BLOCKS - 1, c.x + inner); bx++) {
          for (let by = Math.max(0, c.y - inner); by <= Math.min(RING_WORLD_BLOCKS - 1, c.y + inner); by++) {
            if (cheb({ x: bx, y: by }, { x: old.cx, y: old.cy }) <= old.inner) continue;
            const k = sectorOf(bx, by);
            if (stale.has(k) && built.has(k)) entering.add(k);
          }
        }
      }
      epoch++;
      const dist = (k: number): number => {
        const sx = Math.floor(k / SECTORS), sy = k % SECTORS;
        return Math.hypot((sx + 0.5) * HORIZON_SECTOR_BLOCKS - c.x - 0.5, (sy + 0.5) * HORIZON_SECTOR_BLOCKS - c.y - 0.5);
      };
      const order = (p: number, q: number): number =>
        (Number(entering.has(q)) - Number(entering.has(p))) || (stale.get(p)! - stale.get(q)!) || (dist(p) - dist(q));
      for (const k of urgent) stale.delete(k);
      staleSince = stale;
      queue = [...stale.keys()].sort(order);
      return [...urgent].sort((p, q) => dist(p) - dist(q));
    };

    /** Build or drop one sector. Returns whether it called the builder (counts toward the per-frame cap). */
    const processSector = (k: number, src: GfxLandHeights): boolean => {
      const p = plan!;
      staleSince.delete(k);
      const want = p.desired.get(k) ?? '';
      const b = built.get(k);
      if (!want) { dropMesh(b); built.delete(k); pendingKeys.delete(k); fallbackKeys.delete(k); return false; }
      const sx = Math.floor(k / SECTORS), sy = k % SECTORS;
      const x0 = sx * HORIZON_SECTOR_BLOCKS, y0 = sy * HORIZON_SECTOR_BLOCKS;
      let pending = false;
      let fallback: Set<number> | null = null;
      // Negatives too: an unknown colour asks the texture source once per build, not once per vertex.
      const colours = new Map<number, [number, number, number] | null>();
      const g = build({
        centerBlock: { x: p.cx, y: p.cy }, reachCenter: { x: p.ax, y: p.ay }, innerRadiusBlocks: p.inner, outerRadiusM: p.reach,
        sector: { x0, y0, x1: x0 + HORIZON_SECTOR_BLOCKS, y1: y0 + HORIZON_SECTOR_BLOCKS },
        heightsAt: (bx, by) => {
          const key = bx * 256 + by;
          const hit = cache.get(key);
          if (hit !== undefined) return hit;
          reads++;
          const d = src.read(bx, by);
          if (d === LAND_PENDING) { pending = true; return null; }
          cache.set(key, d);
          return d;
        },
        colorOf: (t) => {
          let col = colours.get(t);
          if (col === undefined && !colours.has(t)) { col = src.colorOf(t); colours.set(t, col); }
          if (col) return col;
          (fallback ??= new Set()).add(t);
          return [HORIZON_FALLBACK_COLOR[0], HORIZON_FALLBACK_COLOR[1], HORIZON_FALLBACK_COLOR[2]];
        },
      });
      const entry: Built = b ?? { mask: want, mesh: null, fallbackTypes: null };
      entry.mask = want;
      entry.fallbackTypes = fallback;
      built.set(k, entry);
      if (pending) pendingKeys.add(k); else pendingKeys.delete(k);
      if (fallback) fallbackKeys.add(k); else fallbackKeys.delete(k);
      if (g.indices.length === 0) { dropMesh(entry); return true; }
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(g.positions, 3));
      geo.setAttribute('normal', new THREE.BufferAttribute(g.normals, 3));
      geo.setAttribute('color', new THREE.BufferAttribute(g.colors, 3));
      geo.setIndex(new THREE.BufferAttribute(g.indices, 1));
      geo.computeBoundingSphere();
      if (entry.mesh) {
        tris -= (entry.mesh.geometry.index?.count ?? 0) / 3;
        const oldGeo = entry.mesh.geometry;
        entry.mesh.geometry = geo;
        oldGeo.dispose();
      } else {
        const mesh = new THREE.Mesh(geo, material());
        mesh.name = 'dw-horizon-sector';
        mesh.matrixAutoUpdate = false;
        mesh.castShadow = false;
        mesh.receiveShadow = false;
        root.add(mesh);
        entry.mesh = mesh;
      }
      tris += g.indices.length / 3;
      return true;
    };

    /** Re-queue sectors waiting on a pending block, and fallback-coloured sectors whose colour has since resolved. */
    const retry = (t: number, src: GfxLandHeights): void => {
      if (t - lastRetry < HORIZON_RETRY_MS || (pendingKeys.size === 0 && fallbackKeys.size === 0)) return;
      lastRetry = t;
      for (const k of pendingKeys) enqueue(k);
      const resolved = new Map<number, boolean>();
      for (const k of fallbackKeys) {
        const types = built.get(k)?.fallbackTypes;
        if (!types) continue;
        for (const ty of types) {
          let ok = resolved.get(ty);
          if (ok === undefined) { ok = src.colorOf(ty) !== null; resolved.set(ty, ok); }
          if (ok) { enqueue(k); break; }
        }
      }
    };

    const show = (ctx: GfxFrameContext): void => {
      if (ctx.scene && root.parent !== ctx.scene) ctx.scene.add(root);
      const mat = material();
      let any = false;
      for (const m of root.children as THREE.Mesh[]) { any = true; if (m.material !== mat) m.material = mat; }
      root.visible = any;
    };

    const before = (ctx: GfxFrameContext): void => {
      const t0 = now(); // the frame budget covers planning too
      root.visible = false;
      if (!wanted && !shedding) { reason = 'off'; return; }
      const env = rt.env();
      const hidden = env.mapView() ? 'mapView' : env.sealedInterior() ? 'sealed' : null;
      if (shedding) {
        farState.ringOuterM = null;
        reason = 'shedding';
        shedStart ??= t0;
        const inert = !hazeOn || !env.distanceFogEnabled() || env.sealedInterior();
        const eased = farState.fogGoalRingM === null && Math.abs(farState.fogEndM - farState.fogGoalM) < 1;
        // A teleport or an arrival during the shed: the ring would draw in its old place (rebuilds have stopped), so it goes now.
        const sc = env.terrainCentre();
        const moved = (sc !== null && anchor !== null && cheb(sc, anchor) > HORIZON_HYSTERESIS_BLOCKS) || env.loadedDrawDistance() === 0;
        if (inert || eased || moved || t0 - shedStart >= HORIZON_SHED_HIDE_S * 1000) { teardown(); reason = 'off'; return; }
        if (hidden) farState.ringDrawnM = null; // set again on the next shown frame; haze is guarded in map view anyway
        else { show(ctx); farState.ringDrawnM = drawnOuter; }
        return;
      }
      const tier = rt.state().active;
      const src = env.landHeights();
      const c = env.terrainCentre();
      if (hidden || !isTier(tier) || !src || !c) {
        farState.ringOuterM = null;
        farState.ringDrawnM = null;
        reason = hidden ?? 'no-source';
        return;
      }
      if (env.loadedDrawDistance() === 0 && env.effectiveDrawDistance() > 0) {
        // An arrival's terrain is pending: nothing is drawn yet, so plan nothing (the hole would be 0, then rebuilt).
        farState.ringOuterM = null;
        farState.ringDrawnM = null;
        reason = 'arrival';
        return;
      }
      const inner = innerBlocks(env);
      const reach = horizonOuterM(tier) + HORIZON_REACH_INFLATE_M;
      if (anchor && cheb(c, anchor) > HORIZON_HYSTERESIS_BLOCKS) {
        dropRing(); // a teleport: the old ring is in the wrong place, so it is not kept while the new one builds
        unqueueAll();
        anchor = null;
      }
      if (!anchor || cheb(c, anchor) >= HORIZON_HYSTERESIS_BLOCKS) anchor = { x: c.x, y: c.y };
      let urgent: number[] = [];
      if (!plan || plan.cx !== c.x || plan.cy !== c.y || plan.inner !== inner || plan.reach !== reach || plan.ax !== anchor.x || plan.ay !== anchor.y) {
        urgent = replan(c, anchor, inner, reach);
      }
      const tUrgent = now();
      for (const k of urgent) processSector(k, src); // outside the cap and the budget (see the header)
      lastUrgent = urgent.length;
      if (urgent.length > 0) { lastUrgentMs = now() - tUrgent; maxUrgentMs = Math.max(maxUrgentMs, lastUrgentMs); }
      retry(t0, src);
      let n = 0;
      while (queue.length > 0 && n < HORIZON_MAX_SECTORS_PER_FRAME && now() - t0 < HORIZON_FRAME_BUDGET_MS) {
        if (processSector(queue.shift()!, src)) n++;
      }
      // Empty-sector drops cost nothing: finish any left at the head of the queue so completion is not held a frame for them.
      while (queue.length > 0 && !plan!.desired.has(queue[0]!)) processSector(queue.shift()!, src);
      lastFrameSectors = n + urgent.length;
      lastFrameMs = now() - t0;
      if (lastFrameSectors > 0) maxFrameMs = Math.max(maxFrameMs, lastFrameMs);
      const outer = horizonOuterM(tier);
      const complete = queue.length === 0 && pendingKeys.size === 0;
      if (complete) { completeOuter = outer; completeCentre = { x: anchor.x, y: anchor.y }; }
      farState.ringOuterM = complete ? outer
        : pendingKeys.size === 0 && completeOuter !== null && completeCentre && cheb(c, completeCentre) <= HORIZON_HYSTERESIS_BLOCKS
          ? Math.min(completeOuter, outer) : null;
      reason = complete ? 'complete' : 'building';
      show(ctx);
      // The COMPLETE ring still on screen: a partial ring building after a teleport does not hold the fog out.
      drawnOuter = root.children.length > 0 ? completeOuter : null;
      farState.ringDrawnM = drawnOuter;
    };

    const after = (): void => { root.visible = false; };

    rt.pipeline.addFrameHook({ id: HORIZON_HOOK_ID, before, after });
    rt.debugSwitch(HORIZON_DEBUG_SWITCH, (on) => { probeOn = on; });
    rt.onEffects((e: Readonly<GfxEffects>) => {
      hazeOn = e.haze;
      if (sameEffects(e, NO_EFFECTS)) { wanted = false; teardown(); reason = 'off'; return; }
      if (e.horizon) {
        if (!wanted && !shedding) reason = 'init';
        wanted = true; shedding = false; shedStart = null;
        return;
      }
      if (!wanted) return;
      // A shed below Medium (or an override off): the fog eases in first, the ring hides after (see the header).
      wanted = false;
      farState.ringOuterM = null;
      if (root.children.length > 0) { shedding = true; shedStart = null; } else teardown();
    });
    rt.debugInfo(HORIZON_DEBUG_INFO, () => ({
      // pending: gfx-ab waits until no report says so before it captures (WARM_PENDING_JS), so a capture sees the whole ring.
      wanted, shedding, reason, pending: wanted && (reason === 'init' || reason === 'building' || reason === 'arrival'),
      sectors: root.children.length, desired: plan?.desired.size ?? 0, queue: queue.length, inner: plan?.inner ?? null,
      reach: plan?.reach ?? null, centre: plan ? [plan.cx, plan.cy] : null, anchor: anchor ? [anchor.x, anchor.y] : null,
      ringOuterM: farState.ringOuterM, ringDrawnM: farState.ringDrawnM, completeOuter, completeCentre: completeCentre ? [completeCentre.x, completeCentre.y] : null,
      pendingSectors: pendingKeys.size, fallbackSectors: fallbackKeys.size, tris, reads, cached: cache.size,
      lastFrameSectors, lastUrgent, lastUrgentMs, maxUrgentMs, lastFrameMs, maxFrameMs, horizonProbe: probeOn,
    }));
  };
}

export const installHorizon: GfxFeatureInstaller = createHorizonInstaller();

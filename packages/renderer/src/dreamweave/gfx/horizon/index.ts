/**
 * Enhanced Graphics: the horizon ring (effect `horizon`, Medium and up). A low-poly, vertex-coloured terrain ring from the edge
 * of the drawn landscape out past the fog end, so the longer haze fog (haze/index.ts) never shows the grid edge. Registers
 * through the GfxRuntime only: one frame hook (`horizon`), one debug switch (`horizonProbe`) and one debug report (`horizon`).
 *
 * Geometry: the world is cut into sectors of HORIZON_SECTOR_BLOCKS x HORIZON_SECTOR_BLOCKS landblocks on a fixed grid, and each
 * sector holding ring blocks is one mesh built by buildRingSector (ringGeometry.ts) from the read-only landblock source
 * (env.landHeights(): TerrainManager.readBlockData, which neither loads nor caches a block). Block reads are kept in a bounded
 * LRU (HORIZON_BLOCK_CACHE), so a move re-reads nothing already read.
 *
 * Placement: centred on the loaded terrain grid's centre block (env.terrainCentre()), holed out to the terrain actually drawn
 * (min(effectiveDrawDistance, loadedDrawDistance) landblocks, Chebyshev, the same square the terrain grid is) and reaching
 * horizonOuterM(tier) = the tier's UNSCALED fog target + 2 x MARGIN_M. Night scales haze's fog end down; the ring is not
 * rebuilt for that, the fog hides the excess.
 *
 * Rebuild: a sector's content is fully decided by which of its blocks are in the ring (its mask), so when the centre, the hole or
 * the reach changes only the sectors whose mask changed are queued. The queue runs oldest first (then nearest the centre), at
 * most HORIZON_FRAME_BUDGET_MS of building and at most HORIZON_MAX_SECTORS_PER_FRAME sectors a frame, so no frame rebuilds the
 * whole ring. Until a sector's new mesh is built its old one stays drawn. A centre jump of more than HORIZON_TELEPORT_BLOCKS
 * (a teleport) drops the old ring at once instead: it would be drawn in the wrong place.
 *
 * farState.ringOuterM (read by haze's frame hook to choose its fog end) is published only for ring that is actually drawn:
 * the outer radius once the ring around the current centre is complete; while a rebuild runs over a previously complete ring,
 * min(that ring's outer, the new outer); null on first engage, after a teleport, while hidden, with no source, and whenever the
 * effect is off. Haze then clamps its fog to the grid edge, so the fog never exposes unbuilt ring. GFX_FEATURES installs this
 * BEFORE haze, so haze reads this frame's value, not last frame's.
 *
 * Visibility: the ring root (a plain Object3D, never a Group: CLAUDE.md renderOrder trap) is shown only between this hook's
 * `before` and `after`, so nothing outside an Enhanced frame (Classic, the portal-space renderer) ever draws it. It is hidden in
 * map view and in sealed interiors. Material: MeshLambertMaterial with vertex colours, retail-lit as the `landscape` kind
 * (applyRetailLighting), so it is lit and fogged like terrain and takes the haze sky-matched fog colour (the haze step's kinds
 * are landscape and object). It is sunk RING_SINK_M below the real heights and drawn with a polygon offset, so where it meets or
 * briefly overlaps real terrain the terrain wins the depth test. Debug switch `horizonProbe` draws it flat magenta, unfogged.
 *
 * Shed below Medium (effects.horizon false, not NO_EFFECTS): ringOuterM goes null at once so haze's fog end eases in; the ring
 * stays drawn (no rebuilds) until farState.fogEndM, the fog end the fog actually shows, is at or under the drawn grid edge
 * (min(effective, loaded) x 192 - MARGIN_M), or HORIZON_SHED_HIDE_S has passed (haze's no-ring fog end never goes below the
 * retail fog end, which can sit above the grid edge, e.g. 2400 m at draw distance 8), then it is disposed. NO_EFFECTS (Classic
 * or uninstall) disposes everything synchronously inside the listener: frame hooks never run on Classic.
 */
import * as THREE from 'three';
import { applyRetailLighting } from '../../../models/RetailLighting.js';
import { LruMap } from '../../../utils/LruMap.js';
import { NO_EFFECTS, type GfxEffects } from '../contract.js';
import type { GfxWorldEnv } from '../env.js';
import type { GfxFrameContext } from '../GfxPipeline.js';
import { HAZE_FOG_TARGET_M, MARGIN_M, farState } from '../haze/fogReach.js';
import { sameEffects, type GfxFeatureInstaller } from '../runtime.js';
import type { GfxLandHeights } from './landHeights.js';
import { RING_WORLD_BLOCKS, buildRingSector, ringIncludesBlock, type RingBlockData, type RingSectorGeometry, type RingSectorInput } from './ringGeometry.js';

export const HORIZON_HOOK_ID = 'horizon';
export const HORIZON_DEBUG_SWITCH = 'horizonProbe';
export const HORIZON_DEBUG_INFO = 'horizon';
/** The ring root's name (a plain Object3D, a direct child of the scene while drawn). */
export const HORIZON_ROOT_NAME = 'dw-horizon-ring';
/** Sector side in landblocks (sectors sit on a fixed world grid). */
export const HORIZON_SECTOR_BLOCKS = 8;
/** Building time allowed per frame, ms. */
export const HORIZON_FRAME_BUDGET_MS = 2;
/** Sectors built per frame at most, however cheap: no frame rebuilds the whole ring. */
export const HORIZON_MAX_SECTORS_PER_FRAME = 8;
/** Landblocks whose heights are kept (a whole High ring is about 3400 blocks; about 0.5 KB each). */
export const HORIZON_BLOCK_CACHE = 4096;
/** After a shed, the ring hides at the latest this long after it starts (haze's ease is 1 s, its fog tick about 0.8 s). */
export const HORIZON_SHED_HIDE_S = 2.5;
/** A centre move larger than this (Chebyshev, blocks) is a teleport: the old ring is dropped, not kept while rebuilding. */
export const HORIZON_TELEPORT_BLOCKS = 1;

type Tier = keyof typeof HAZE_FOG_TARGET_M;
const isTier = (t: string): t is Tier => t === 'low' || t === 'medium' || t === 'high';

/** The ring's outer radius for a tier: the unscaled fog target plus two margins (the fog end sits a margin inside it). */
export function horizonOuterM(tier: Tier): number {
  return HAZE_FOG_TARGET_M[tier] + 2 * MARGIN_M;
}

/** The ring's hole in landblocks: the terrain actually drawn (min of effective and loaded; Infinity loaded = no lag). */
function innerBlocks(env: GfxWorldEnv): number {
  const v = Math.min(env.effectiveDrawDistance(), env.loadedDrawDistance());
  return Number.isFinite(v) ? Math.max(0, Math.floor(v)) : 0;
}

const SECTORS = Math.ceil(RING_WORLD_BLOCKS / HORIZON_SECTOR_BLOCKS);

export type HorizonReason = 'off' | 'init' | 'mapView' | 'sealed' | 'no-source' | 'building' | 'complete' | 'shedding';

export interface HorizonInstallerDeps {
  /** Clock in ms (default performance.now). */
  now?: () => number;
  /** Sector builder (default buildRingSector); tests cost it on the fake clock. */
  build?: (i: RingSectorInput) => RingSectorGeometry;
}

interface Built { mask: string; mesh: THREE.Mesh | null }
interface Plan { cx: number; cy: number; inner: number; outer: number; desired: Map<number, string> }

export function createHorizonInstaller(deps: HorizonInstallerDeps = {}): GfxFeatureInstaller {
  const now = deps.now ?? (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()));
  const build = deps.build ?? buildRingSector;
  return (rt) => {
    const root = new THREE.Object3D();
    root.name = HORIZON_ROOT_NAME;
    root.visible = false;
    root.matrixAutoUpdate = false;
    const built = new Map<number, Built>();
    const cache = new LruMap<number, RingBlockData | null>(HORIZON_BLOCK_CACHE);
    let plan: Plan | null = null;
    /** Stale sector keys, oldest first, and the epoch each became stale in. */
    let queue: number[] = [];
    let staleSince = new Map<number, number>();
    let epoch = 0;
    /** The outer radius of the last ring that was complete around its centre and is still drawn (null: none). */
    let completeOuter: number | null = null;
    let wanted = false;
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
    let tris = 0;

    const material = (): THREE.Material => {
      if (probeOn) return (probeMat ??= new THREE.MeshBasicMaterial({ color: 0xff00ff, fog: false, side: THREE.DoubleSide }));
      return (litMat ??= applyRetailLighting(new THREE.MeshLambertMaterial({
        vertexColors: true, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 4,
      }), 'landscape'));
    };

    const dropMesh = (b: Built | undefined): void => {
      if (!b?.mesh) return;
      tris -= (b.mesh.geometry.index?.count ?? 0) / 3;
      root.remove(b.mesh);
      b.mesh.geometry.dispose();
      b.mesh = null;
    };

    const dropRing = (): void => {
      for (const b of built.values()) dropMesh(b);
      built.clear();
      tris = 0;
      completeOuter = null;
    };

    const teardown = (): void => {
      farState.ringOuterM = null;
      dropRing();
      root.removeFromParent();
      root.visible = false;
      litMat?.dispose(); litMat = null;
      probeMat?.dispose(); probeMat = null;
      cache.clear();
      plan = null; queue = []; staleSince = new Map(); epoch = 0;
      shedding = false; shedStart = null;
    };

    const maskOf = (sx: number, sy: number, cx: number, cy: number, inner: number, outer: number): string => {
      const x0 = sx * HORIZON_SECTOR_BLOCKS, y0 = sy * HORIZON_SECTOR_BLOCKS;
      const x1 = Math.min(RING_WORLD_BLOCKS, x0 + HORIZON_SECTOR_BLOCKS), y1 = Math.min(RING_WORLD_BLOCKS, y0 + HORIZON_SECTOR_BLOCKS);
      let m = '', any = false;
      const c = { x: cx, y: cy };
      for (let bx = x0; bx < x1; bx++) {
        for (let by = y0; by < y1; by++) {
          const on = ringIncludesBlock(bx, by, c, inner, outer);
          any ||= on;
          m += on ? '1' : '0';
        }
      }
      return any ? m : '';
    };

    const replan = (cx: number, cy: number, inner: number, outer: number): void => {
      if (plan && Math.max(Math.abs(cx - plan.cx), Math.abs(cy - plan.cy)) > HORIZON_TELEPORT_BLOCKS) {
        dropRing(); // a teleport: the old ring is in the wrong place, so it is not kept while the new one builds
        staleSince = new Map();
      }
      const reach = Math.ceil(outer / 192) + 1;
      const s0 = (v: number): number => Math.max(0, Math.min(SECTORS - 1, Math.floor(v / HORIZON_SECTOR_BLOCKS)));
      const desired = new Map<number, string>();
      for (let sx = s0(cx - reach); sx <= s0(cx + reach); sx++) {
        for (let sy = s0(cy - reach); sy <= s0(cy + reach); sy++) {
          const m = maskOf(sx, sy, cx, cy, inner, outer);
          if (m) desired.set(sx * SECTORS + sy, m);
        }
      }
      plan = { cx, cy, inner, outer, desired };
      const stale = new Map<number, number>();
      for (const [k, m] of desired) if ((built.get(k)?.mask ?? '') !== m) stale.set(k, staleSince.get(k) ?? epoch);
      for (const k of built.keys()) if (!desired.has(k)) stale.set(k, staleSince.get(k) ?? epoch);
      staleSince = stale;
      epoch++;
      const dist = (k: number): number => {
        const sx = Math.floor(k / SECTORS), sy = k % SECTORS;
        const mx = (sx + 0.5) * HORIZON_SECTOR_BLOCKS, my = (sy + 0.5) * HORIZON_SECTOR_BLOCKS;
        return Math.hypot(mx - cx - 0.5, my - cy - 0.5);
      };
      queue = [...stale.keys()].sort((a, b) => (stale.get(a)! - stale.get(b)!) || (dist(a) - dist(b)));
    };

    /** Build or drop one stale sector. Returns whether it called the builder (counts toward the per-frame cap). */
    const processSector = (k: number, src: GfxLandHeights): boolean => {
      const p = plan!;
      staleSince.delete(k);
      const want = p.desired.get(k) ?? '';
      const b = built.get(k);
      if (!want) { dropMesh(b); built.delete(k); return false; }
      const sx = Math.floor(k / SECTORS), sy = k % SECTORS;
      const x0 = sx * HORIZON_SECTOR_BLOCKS, y0 = sy * HORIZON_SECTOR_BLOCKS;
      const g = build({
        centerBlock: { x: p.cx, y: p.cy }, innerRadiusBlocks: p.inner, outerRadiusM: p.outer,
        sector: { x0, y0, x1: x0 + HORIZON_SECTOR_BLOCKS, y1: y0 + HORIZON_SECTOR_BLOCKS },
        heightsAt: (bx, by) => {
          const key = bx * 256 + by;
          const hit = cache.get(key);
          if (hit !== undefined) return hit;
          reads++;
          const d = src.read(bx, by);
          cache.set(key, d);
          return d;
        },
        colorOf: (t) => src.colorOf(t),
      });
      const entry: Built = b ?? { mask: want, mesh: null };
      entry.mask = want;
      built.set(k, entry);
      if (g.indices.length === 0) { dropMesh(entry); return true; }
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(g.positions, 3));
      geo.setAttribute('normal', new THREE.BufferAttribute(g.normals, 3));
      geo.setAttribute('color', new THREE.BufferAttribute(g.colors, 3));
      geo.setIndex(new THREE.BufferAttribute(g.indices, 1));
      geo.computeBoundingSphere();
      if (entry.mesh) {
        tris -= (entry.mesh.geometry.index?.count ?? 0) / 3;
        const old = entry.mesh.geometry;
        entry.mesh.geometry = geo;
        old.dispose();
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

    const show = (ctx: GfxFrameContext): void => {
      if (ctx.scene && root.parent !== ctx.scene) ctx.scene.add(root);
      const mat = material();
      let any = false;
      for (const m of root.children as THREE.Mesh[]) { any = true; if (m.material !== mat) m.material = mat; }
      root.visible = any;
    };

    const before = (ctx: GfxFrameContext): void => {
      root.visible = false;
      if (!wanted && !shedding) { reason = 'off'; return; }
      const env = rt.env();
      const hidden = env.mapView() ? 'mapView' : env.sealedInterior() ? 'sealed' : null;
      if (shedding) {
        farState.ringOuterM = null;
        reason = 'shedding';
        const t = now();
        shedStart ??= t;
        const gridEdgeM = innerBlocks(env) * 192 - MARGIN_M;
        if (farState.fogEndM <= gridEdgeM + 0.5 || t - shedStart >= HORIZON_SHED_HIDE_S * 1000) { teardown(); reason = 'off'; return; }
        if (!hidden) show(ctx);
        return;
      }
      const tier = rt.state().active;
      const src = env.landHeights();
      const c = env.terrainCentre();
      if (hidden || !isTier(tier) || !src || !c) {
        farState.ringOuterM = null;
        reason = hidden ?? 'no-source';
        return;
      }
      const inner = innerBlocks(env);
      const outer = horizonOuterM(tier);
      if (!plan || plan.cx !== c.x || plan.cy !== c.y || plan.inner !== inner || plan.outer !== outer) replan(c.x, c.y, inner, outer);
      const t0 = now();
      let n = 0;
      while (queue.length > 0 && n < HORIZON_MAX_SECTORS_PER_FRAME && now() - t0 < HORIZON_FRAME_BUDGET_MS) {
        if (processSector(queue.shift()!, src)) n++;
      }
      // Empty-sector drops cost nothing: finish any left at the head of the queue so completion is not held a frame for them.
      while (queue.length > 0 && !plan!.desired.has(queue[0]!) ) processSector(queue.shift()!, src);
      lastFrameSectors = n;
      lastFrameMs = now() - t0;
      if (n > 0) maxFrameMs = Math.max(maxFrameMs, lastFrameMs);
      if (queue.length === 0) completeOuter = outer;
      farState.ringOuterM = queue.length === 0 ? outer : completeOuter === null ? null : Math.min(completeOuter, outer);
      reason = queue.length === 0 ? 'complete' : 'building';
      show(ctx);
    };

    const after = (): void => { root.visible = false; };

    rt.pipeline.addFrameHook({ id: HORIZON_HOOK_ID, before, after });
    rt.debugSwitch(HORIZON_DEBUG_SWITCH, (on) => { probeOn = on; });
    rt.onEffects((e: Readonly<GfxEffects>) => {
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
      wanted, shedding, reason, pending: wanted && (reason === 'init' || reason === 'building'),
      sectors: root.children.length, queue: queue.length, inner: plan?.inner ?? null, outer: plan?.outer ?? null,
      centre: plan ? [plan.cx, plan.cy] : null, ringOuterM: farState.ringOuterM, completeOuter, tris,
      reads, cached: cache.size, lastFrameSectors, lastFrameMs, maxFrameMs, horizonProbe: probeOn,
    }));
  };
}

export const installHorizon: GfxFeatureInstaller = createHorizonInstaller();

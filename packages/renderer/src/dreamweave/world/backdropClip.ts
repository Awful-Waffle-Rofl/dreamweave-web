/**
 * DreamWeave perf, Round 1 H (the Round 1 B+H design, step 6): clip the indoor frame's landscape BACKDROP pass to the
 * outside openings the viewer actually sees.
 *
 * An indoor frame (scene/IndoorView.ts renderIndoorView) draws the landscape over the whole screen, clears depth, then draws the viewer's cells over
 * it. A backdrop pixel survives only where no cell surface covers it, so the pass is needed inside the frame's OPENINGS only: the portals that lead
 * outside the flood, the cell surfaces that blend or alpha-test (tent fabric, windows: owner ruling 2026-12-07, "no visible change is allowed"), and the
 * polygons a cell does not draw (IndoorView.openingsFor). The tent measured 3.98 ms GPU for the backdrop against 1.07 ms for its cells, 376 backdrop draws
 * per pose, 49.8 of them "visible in its own pass, covered by the viewer's cells" (visibility-sweep-20261208T022656Z.json).
 *
 * One switch, ON by default in the DreamWeave edition (owner ruling 2026-12-08; `?backdropclip=0` and config.json `"backdropClip": false` turn it off, see `backdropClipOn`), with a dry
 * twin that tags exactly what the live rule would hide and hides nothing:
 *   `?backdropclip=`     (acDebug.setBackdropClip)    hide the backdrop draws whose bounds lie wholly outside every opening, as the doorway planes stage does
 *                        (portalViews.ts: the conservative-bounds rule; a draw is skipped only when it is outside at least one padded half-space of EVERY opening).
 *   `?backdropclipdry=1` tag userData.dwWouldCull on exactly those draws and hide nothing.
 * A second switch, `?backdropscissor=`, scissored the backdrop render to the union rectangle of the openings. It was built, measured at the tent on 2026-12-08
 * (paired GPU: no saving at any of 8 headings, though its box was 26% of the view; pixel A/B: 1 px of 48/255 at a cell-polygon seam, where the cleared colour
 * replaced a sliver of landscape) and removed: it fails "no visible change" and buys nothing.
 *
 * Only meshes the cull can bound are touched: a Mesh or InstancedMesh with frustum culling on, a geometry, no children (so no light under it is hidden), not
 * skinned or batched. Everything else (sky, particles, punch controls, anything with frustumCulled false) is kept. A hide lasts ONE backdrop render: `end`
 * restores it right after that render, so nothing outlives its window (and `begin` restores its own hides if it throws). A hidden caster is also listed in
 * `cullHiddenCasters` for that render, as the doorway cull's casters are; the sun cascades are drawn BEFORE the indoor view (SceneManager frame hook), so the list is
 * not what keeps the shadows unchanged here: the order is. It is kept for symmetry with the doorway cull. With no openings known, nothing is clipped.
 */
import * as THREE from 'three';
import { BACKDROP_CLIP_PAD, PASS_OUTSIDE, backdropTrace, type TaggedTraceItem, type BackdropClipFrame, type BackdropClipHook, type BackdropClipMode, type BackdropClipSwitch } from '../../scene/IndoorView.js';
import { casterShadowsLive, cullHiddenCasters } from '../gfx/shadows/live.js';
import { backdropClipConfigOff, isDreamWeave } from '../edition.js';
import { pagePerfSwitch } from '../perf/perfSwitch.js';
import { doorwayCullOn } from './doorwayRectCull.js';
import { PortalViews } from './portalViews.js';

/** The DreamWeave edition's default: on (owner ruling 2026-12-08 after the pixel A/B; the upstream edition's is off). */
export const BACKDROP_CLIP_DREAMWEAVE_DEFAULT = true;
const backdropClipPage = pagePerfSwitch('backdropclip', BACKDROP_CLIP_DREAMWEAVE_DEFAULT);
/**
 * perf/indoor-backdrop-skip: the two refinements of the clip, each its own switch (DreamWeave default on; `?backdropskipempty=0`, `?backdropbackportals=0` off) and only read while the
 * clip itself is on. acDebug.setBackdropSkips overrides either for a live A/B.
 */
export const BACKDROP_SKIP_EMPTY_DREAMWEAVE_DEFAULT = true;
export const BACKDROP_BACK_PORTALS_DREAMWEAVE_DEFAULT = true;
export const backdropSkipEmptyOn: () => boolean = pagePerfSwitch('backdropskipempty', BACKDROP_SKIP_EMPTY_DREAMWEAVE_DEFAULT);
export const backdropBackPortalsOn: () => boolean = pagePerfSwitch('backdropbackportals', BACKDROP_BACK_PORTALS_DREAMWEAVE_DEFAULT);
/**
 * Whether the backdrop clip is on. Resolution, in order (terrainCull's and the doorway planes' shape):
 *   - the master `?doorwaycull=0` / config.json `"doorwayCull": false` stands the whole doorway cull down, this clip with it;
 *   - config.json `"backdropClip": false` (DreamWeave edition only; handed over by setEdition) is this clip's own deployment kill switch: off for everyone, whatever the URL says;
 *   - `?backdropclip=0` turns it off on every build; `?backdropclip=1` turns it on only where URL overrides are honoured (the upstream edition never runs the clip anyway: `backdropClipHook` gives it no hook, so this function is only read there by tests);
 *   - otherwise the DreamWeave edition's default, on; the upstream edition's, off.
 */
export const backdropClipOn: () => boolean = () => doorwayCullOn() && !backdropClipConfigOff() && backdropClipPage();
export const backdropClipDryOn: () => boolean = pagePerfSwitch('backdropclipdry', false);

/** userData tag the dry twins set (the census oracle reads it on the object or an ancestor; doorwayRectCull.ts DOORWAY_WOULD_CULL_KEY). */
export const WOULD_CULL_KEY = 'dwWouldCull';
/** Set with the tag on a shadow caster the live rule would hide for the world draw and hand to the shadow pass. */
export const WOULD_CULL_CASTER_KEPT_KEY = 'dwWouldCullCasterKept';

export interface BackdropClipStats {
  /** Backdrop passes seen with a switch on: frames, and those with openings bounded (the rest drew as ever). */
  frames: number;
  framesBounded: number;
  /** Openings of the latest bounded frame (after merging). */
  openings: number;
  /** Backdrop meshes the rule could bound / hid (or tagged) in the latest bounded frame, and over all frames. */
  evaluated: number;
  culled: number;
  evaluatedTotal: number;
  culledTotal: number;
  /** Of `culled`, those the sphere test alone could not decide (the box test did). */
  culledByBox: number;
  /** Casters among the culled, handed to the shadow pass. */
  castersListed: number;
  /** Backdrop meshes kept because the rule cannot bound them (frustumCulled false, children, skinned, batched, no usable bound). */
  unbounded: number;
  /** Top-level backdrop draws left alone because they are PVS cells the flood did not reach, or stand in one (latest bounded frame). */
  pvsKept: number;
  /** Bounded frames with no opening at all, whose landscape meshes were all hidden (or tagged): the empty-backdrop skip (`skipEmpty`). */
  framesEmpty: number;
  /** Indoor frames with a backdrop pass, whatever the switch says (a perf-ablate control reads it to know a frame was drawn). */
  seen: number;
}

export function zeroStats(): BackdropClipStats {
  return { frames: 0, framesBounded: 0, openings: 0, evaluated: 0, culled: 0, evaluatedTotal: 0, culledTotal: 0, culledByBox: 0, castersListed: 0, unbounded: 0, pvsKept: 0, framesEmpty: 0, seen: 0 };
}

/** A mesh's world bounding sphere into `out` (x, y, z, r); false when it has no usable bound. Mirrors three's Frustum.intersectsObject. */
export function meshWorldSphere(m: THREE.Mesh, out: Float64Array): boolean {
  const inst = m as THREE.Mesh & { boundingSphere?: THREE.Sphere | null; computeBoundingSphere?: () => void };
  let s: THREE.Sphere | null | undefined;
  if (inst.boundingSphere !== undefined) {
    if (inst.boundingSphere === null) inst.computeBoundingSphere?.();
    s = inst.boundingSphere;
  } else {
    const g = m.geometry;
    if (!g) return false;
    if (g.boundingSphere === null) g.computeBoundingSphere();
    s = g.boundingSphere;
  }
  if (!s || !Number.isFinite(s.radius) || s.radius < 0) return false;
  const e = m.matrixWorld.elements;
  const c = s.center;
  out[0] = e[0] * c.x + e[4] * c.y + e[8] * c.z + e[12];
  out[1] = e[1] * c.x + e[5] * c.y + e[9] * c.z + e[13];
  out[2] = e[2] * c.x + e[6] * c.y + e[10] * c.z + e[14];
  const sx = e[0] * e[0] + e[1] * e[1] + e[2] * e[2], sy = e[4] * e[4] + e[5] * e[5] + e[6] * e[6], sz = e[8] * e[8] + e[9] * e[9] + e[10] * e[10];
  out[3] = s.radius * Math.sqrt(Math.max(sx, sy, sz));
  return Number.isFinite(out[0] + out[1] + out[2] + out[3]);
}

/** A mesh's 8 world-space bounding-box corners into `out` (24 numbers); false when there is no box (an InstancedMesh's is only used once computed). */
export function meshWorldCorners(m: THREE.Mesh, out: Float64Array): boolean {
  const inst = m as THREE.Mesh & { boundingBox?: THREE.Box3 | null };
  let b: THREE.Box3 | null | undefined;
  if (inst.boundingBox !== undefined) b = inst.boundingBox;
  else {
    const g = m.geometry;
    if (!g) return false;
    if (g.boundingBox === null) g.computeBoundingBox();
    b = g.boundingBox;
  }
  if (!b || b.isEmpty()) return false;
  const e = m.matrixWorld.elements;
  for (let i = 0; i < 8; i++) {
    const x = (i & 1) ? b.max.x : b.min.x, y = (i & 2) ? b.max.y : b.min.y, z = (i & 4) ? b.max.z : b.min.z;
    out[i * 3] = e[0] * x + e[4] * y + e[8] * z + e[12];
    out[i * 3 + 1] = e[1] * x + e[5] * y + e[9] * z + e[13];
    out[i * 3 + 2] = e[2] * x + e[6] * y + e[10] * z + e[14];
  }
  return Number.isFinite(out[0] + out[10] + out[23]);
}

/** Whether the rule may bound this node: a drawn Mesh it can cull whole. */
export function cullableMesh(o: THREE.Object3D): o is THREE.Mesh {
  const m = o as THREE.Mesh & { isSkinnedMesh?: boolean; isBatchedMesh?: boolean };
  return m.isMesh === true && !m.isSkinnedMesh && !m.isBatchedMesh && o.frustumCulled && o.children.length === 0 && !!m.geometry;
}

export class BackdropClip implements BackdropClipHook {
  /** null follows the page switch, a boolean overrides it (acDebug.setBackdropClip). */
  clipDebug: boolean | null = null;
  /** The same for the two refinements (acDebug.setBackdropSkips). */
  skipEmptyDebug: boolean | null = null;
  backPortalsDebug: boolean | null = null;
  clipDry = false;
  stats: BackdropClipStats = zeroStats();

  /** The one handle every `begin` returns: `end` is `release`, so no closure or object is made per frame. */
  private readonly handle: { end(): void } = { end: () => this.release() };
  private readonly views = new PortalViews();
  private readonly ids: number[] = [];
  private readonly viewProj = new THREE.Matrix4();
  private readonly sphere = new Float64Array(4);
  private readonly corners = new Float64Array(24);
  private readonly stack: THREE.Object3D[] = [];
  private readonly hidden: THREE.Mesh[] = [];
  /** The meshes whose dry tag (and kept-caster tag) THIS clip created, and so deletes at `expire`. */
  private readonly tagged: THREE.Object3D[] = [];
  private readonly taggedKept: THREE.Object3D[] = [];

  /** The switches in force: acDebug's override wins over the page switch, and a dry flag (either source) tags instead of acting, but only while the clip is on (an off switch leaves the dry twin inert, as the planes stage's does). */
  mode(): BackdropClipMode {
    this.stats.seen++;
    const on = this.clipDebug ?? backdropClipOn();
    const clip = resolve(on, this.clipDry || backdropClipDryOn());
    if (clip === 0) return MODES[0];
    return MODES[modeIndex(clip, this.skipEmptyDebug ?? backdropSkipEmptyOn(), this.backPortalsDebug ?? backdropBackPortalsOn())];
  }

  begin(frame: BackdropClipFrame): { end(): void } {
    const st = this.stats;
    st.frames++;
    this.release();
    this.expire();
    // No openings means none are KNOWN, not that none exist: keep everything, unless the caller says they ARE known (renderIndoorView calls begin with an empty list only for a bounded
    // frame, and only while `skipEmpty` is on). (PortalViews skips every bound against an empty set, so this must be decided here.)
    if (frame.openings.length === 0 && !frame.mode.skipEmpty) return this.handle;
    try {
      this.clipFrame(frame);
    } catch (e) {
      // A throw mid-traversal must not leave the meshes already hidden hidden: the caller has no handle yet to end them with.
      this.release();
      throw e;
    }
    return this.handle;
  }

  private clipFrame(frame: BackdropClipFrame): void {
    const st = this.stats;
    const { views, ids } = this;
    this.viewProj.multiplyMatrices(frame.camera.projectionMatrix, frame.camera.matrixWorldInverse);
    const e = this.viewProj.elements;
    views.clear();
    ids.length = 0;
    const mode = frame.mode;
    for (const r of frame.openings) ids.push(views.addRect(e, r, BACKDROP_CLIP_PAD));
    st.framesBounded++;
    st.openings = frame.openings.length;
    const none = frame.openings.length === 0;
    if (none) st.framesEmpty++;
    let evaluated = 0, culled = 0, unbounded = 0, pvsKept = 0;
    const stack = this.stack;
    const layers = frame.camera.layers;
    const sphere = this.sphere, corners = this.corners;
    for (let i = 0; i < frame.kids.length; i++) {
      if (frame.pass[i] !== PASS_OUTSIDE || !frame.shown[i]) continue;
      // A PVS cell the flood did not reach (and what stands in it) is interior geometry behind the viewer's walls: a hairline gap in the cell pass shows it, so it is not the landscape this clip may skip.
      if (frame.pvs[i]) { pvsKept++; continue; }
      stack.length = 0;
      stack.push(frame.kids[i]);
      while (stack.length > 0) {
        const o = stack.pop()!;
        if (!o.visible || !layers.test(o.layers)) continue;
        if (!(o as THREE.Mesh).isMesh) {
          for (let k = 0; k < o.children.length; k++) stack.push(o.children[k]);
          continue;
        }
        if (!cullableMesh(o)) {
          if ((o as THREE.Mesh).isMesh && o.children.length > 0) for (let k = 0; k < o.children.length; k++) stack.push(o.children[k]);
          unbounded++;
          continue;
        }
        const m = o as THREE.Mesh;
        if (!meshWorldSphere(m, sphere)) { unbounded++; continue; }
        evaluated++;
        let byBox = false;
        // No opening at all (a known-empty frame): wholly outside every one of them, trivially.
        let out = none || views.sphereOutsideAll(ids, ids.length, sphere[0], sphere[1], sphere[2], sphere[3]);
        if (!out && meshWorldCorners(m, corners) && views.cornersOutsideAll(ids, ids.length, corners, 8)) { out = true; byBox = true; }
        if (!out) continue;
        culled++;
        if (byBox) st.culledByBox++;
        if (backdropTrace.on && backdropTrace.cur) backdropTrace.cur.tagged.push(this.traceOf(m, frame.kids[i], byBox, ids, frame.openings.length));
        if (mode.clip === 1) {
          m.visible = false;
          this.hidden.push(m);
          if (m.castShadow) { cullHiddenCasters.push(m); this.castersBase ??= cullHiddenCasters.length - 1; st.castersListed++; }
        } else {
          // Only a key this clip CREATES is this clip's to delete: the doorway cull writes the same keys (doorwayRectCull.ts), and a tag it set first or sets later is its own.
          if (m.userData[WOULD_CULL_KEY] !== true) { m.userData[WOULD_CULL_KEY] = true; this.tagged.push(m); }
          // A caster the live clip would hide for the world draw and still hand to the shadow pass: its shadow-pass samples are expected, its main-pass ones are not.
          if (m.castShadow && casterShadowsLive() && m.userData[WOULD_CULL_CASTER_KEPT_KEY] !== true) { m.userData[WOULD_CULL_CASTER_KEPT_KEY] = true; this.taggedKept.push(m); }
        }
      }
    }
    st.evaluated = evaluated;
    st.culled = culled;
    st.unbounded = unbounded;
    st.pvsKept = pvsKept;
    st.evaluatedTotal += evaluated;
    st.culledTotal += culled;
  }

  /** A probe's record of one mesh the rule skipped (acDebug.backdropClipTrace): its bounds, where its box lands on screen and which half-space of each opening rejected it. */
  private traceOf(m: THREE.Mesh, root: THREE.Object3D, byBox: boolean, ids: number[], nOpenings: number): TaggedTraceItem {
    const sphere = Array.from(this.sphere);
    const have = meshWorldCorners(m, this.corners);
    const c = this.corners;
    const aabb = have ? [Math.min(...[0, 1, 2, 3, 4, 5, 6, 7].map((i) => c[i * 3])), Math.min(...[0, 1, 2, 3, 4, 5, 6, 7].map((i) => c[i * 3 + 1])), Math.min(...[0, 1, 2, 3, 4, 5, 6, 7].map((i) => c[i * 3 + 2])),
      Math.max(...[0, 1, 2, 3, 4, 5, 6, 7].map((i) => c[i * 3])), Math.max(...[0, 1, 2, 3, 4, 5, 6, 7].map((i) => c[i * 3 + 1])), Math.max(...[0, 1, 2, 3, 4, 5, 6, 7].map((i) => c[i * 3 + 2]))] : [];
    let ndc: TaggedTraceItem['ndc'] = null;
    let behind = 0;
    if (have) {
      const e = this.viewProj.elements;
      for (let i = 0; i < 8; i++) {
        const x = c[i * 3], y = c[i * 3 + 1], z = c[i * 3 + 2];
        const w = e[3] * x + e[7] * y + e[11] * z + e[15];
        if (!(w > 1e-4)) { behind++; continue; }
        const nx = (e[0] * x + e[4] * y + e[8] * z + e[12]) / w, ny = (e[1] * x + e[5] * y + e[9] * z + e[13]) / w;
        ndc = ndc ? { x0: Math.min(ndc.x0, nx), y0: Math.min(ndc.y0, ny), x1: Math.max(ndc.x1, nx), y1: Math.max(ndc.y1, ny) } : { x0: nx, y0: ny, x1: nx, y1: ny };
      }
    }
    const names: string[] = [];
    for (let o: THREE.Object3D | null = m; o && o !== root.parent; o = o.parent) names.unshift(o.name || o.type);
    const perOpening: TaggedTraceItem['perOpening'] = [];
    for (let k = 0; k < nOpenings; k++) perOpening.push({ sphere: this.views.spherePlane(ids[k], sphere[0], sphere[1], sphere[2], sphere[3]), box: have ? this.views.cornersPlane(ids[k], c, 8) : -1 });
    return { path: names.join('/'), root: root.name, objCellId: (root.userData?.objCellId as number | undefined) ?? null, by: byBox ? 'box' : 'sphere', sphere, aabb, ndc, behind, perOpening };
  }

  /** Where this backdrop render's entries start in cullHiddenCasters (null: none were listed). */
  private castersBase: number | null = null;

  /** Restore every hide and take this render's casters off the shadow pass's list. Idempotent. The dry tags stay: see `expire`. */
  private release(): void {
    for (const m of this.hidden) m.visible = true;
    this.hidden.length = 0;
    if (this.castersBase !== null) {
      if (cullHiddenCasters.length > this.castersBase) cullHiddenCasters.length = this.castersBase;
      this.castersBase = null;
    }
  }

  /**
   * Drop the dry tags. They outlive the backdrop render on purpose (as the doorway cull's do): the visibility sweep reads them while it replays the frame, after the
   * game's own draws, so a tag cleared with the render would never be seen. main.ts calls `reset` once per frame BEFORE the doorway cull tags, so a tag is never
   * older than the frame that set it (no stale tag outdoors, none after a switch is turned off) and never deletes a tag the doorway cull set this frame; begin() calls it too.
   */
  expire(): void {
    for (const o of this.tagged) delete o.userData[WOULD_CULL_KEY];
    for (const o of this.taggedKept) delete o.userData[WOULD_CULL_CASTER_KEPT_KEY];
    this.tagged.length = 0;
    this.taggedKept.length = 0;
  }

  /** Put everything back: every hide restored, the casters off the shadow list, every tag this clip made dropped. main.ts calls it at the top of each frame, before the doorway cull tags. */
  reset(): void {
    this.release();
    this.expire();
  }
}

/** One shared, never-mutated mode object per switch value, so `mode()` allocates nothing per frame (the default is off, and off must cost nothing). */
const MODES: readonly Readonly<BackdropClipMode>[] = Object.freeze([
  Object.freeze({ clip: 0 as const, skipEmpty: false, backPortals: false }),
  ...[1, 2].flatMap((clip) => [0, 1, 2, 3].map((k) => Object.freeze({ clip: clip as 1 | 2, skipEmpty: (k & 2) !== 0, backPortals: (k & 1) !== 0 }))),
]);

/** MODES' index for a live (1) or dry (2) clip with the two refinements: 0 is the off mode, then four per clip value. */
export function modeIndex(clip: 1 | 2, skipEmpty: boolean, backPortals: boolean): number { return 1 + (clip - 1) * 4 + (skipEmpty ? 2 : 0) + (backPortals ? 1 : 0); }

/** Off is off: the dry twin is a way of running the clip without acting, so it follows the switches that turn the clip off (`?backdropclip=0`, the config kill switch, the master cull). */
function resolve(on: boolean, dry: boolean): BackdropClipSwitch {
  return !on ? 0 : dry ? 2 : 1;
}

/**
 * The indoor context's clip hook: the DreamWeave edition's only (the clip is a DreamWeave perf stage, so the upstream edition's indoor frame never calls `mode()`).
 * main.ts hands `backdropClipHook(backdropClip)` to the indoor view context.
 */
export function backdropClipHook(clip: BackdropClip): BackdropClipHook | undefined {
  return isDreamWeave() ? clip : undefined;
}

/** What a world frame runs after the clip's reset: the indoor view's refresh, and the doorway cull (DreamWeave edition; a no-op upstream). */
export interface WorldFrameSteps {
  updateIndoorView(): void;
  doorwayCull(): void;
}

/**
 * The start of a drawn world frame, in the order that matters: the clip puts its state back (hides, shadow list, dry tags) BEFORE the indoor view refreshes and before the doorway
 * cull tags anything. Both write the same `dwWouldCull` keys, and the clip deletes only the keys it created, so a reset that ran after the doorway cull would delete the fresh
 * doorway tags at `expire` (review of #327, F3). main.ts calls this once per drawn frame; a test drives it with recording steps.
 */
export function startWorldFrame(clip: BackdropClip, steps: WorldFrameSteps): void {
  clip.reset();
  steps.updateIndoorView();
  steps.doorwayCull();
}

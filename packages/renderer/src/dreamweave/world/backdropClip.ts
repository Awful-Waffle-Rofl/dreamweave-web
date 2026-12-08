/**
 * DreamWeave perf, Round 1 H (design: /home/danie/repos/dw-web-r1-bh-design.md step 6): clip the indoor frame's landscape BACKDROP pass to the
 * outside openings the viewer actually sees.
 *
 * An indoor frame (scene/IndoorView.ts renderIndoorView) draws the landscape over the whole screen, clears depth, then draws the viewer's cells over
 * it. A backdrop pixel survives only where no cell surface covers it, so the pass is needed inside the frame's OPENINGS only: the portals that lead
 * outside the flood, the cell surfaces that blend or alpha-test (tent fabric, windows: owner ruling 2026-12-07, "no visible change is allowed"), and the
 * polygons a cell does not draw (IndoorView.openingsFor). The tent measured 3.98 ms GPU for the backdrop against 1.07 ms for its cells, 376 backdrop draws
 * per pose, 49.8 of them "visible in its own pass, covered by the viewer's cells" (visibility-sweep-20261208T022656Z.json).
 *
 * Two switches, each off by default, each with a dry twin that tags exactly what the live rule would hide and hides nothing:
 *   `?backdropclip=1`    (acDebug.setBackdropClip)    hide the backdrop draws whose bounds lie wholly outside every opening, as the doorway planes stage does
 *                        (portalViews.ts: the conservative-bounds rule; a draw is skipped only when it is outside at least one padded half-space of EVERY opening).
 *   `?backdropscissor=1` (acDebug.setBackdropScissor) scissor the backdrop render to the union rectangle of the openings (IndoorView.backdropScissor); the frame
 *                        is cleared whole first because a scissored clear touches only the box.
 *   `?backdropclipdry=1`, `?backdropscissordry=1` tag userData.dwWouldCull. The clip's dry tags are exactly what the live clip hides. The scissor hides no draw, so its
 *                        dry twin is APPROXIMATE by construction: it tags the draws that lie wholly outside the padded union rectangle, which are the draws the live scissor
 *                        removes whole. A draw the scissor only clips in part is not tagged. The oracle still applies to what IS tagged (a tagged draw that reaches the
 *                        final image is a true false cull for the scissor), but an empty note says nothing about the partly clipped draws: those are the pixel A/B's job.
 *                        With both dry twins on, the one dwWouldCull key merges the two sets, so the census cannot tell them apart: run them one at a time.
 *
 * Only meshes the cull can bound are touched: a Mesh or InstancedMesh with frustum culling on, a geometry, no children (so no light under it is hidden), not
 * skinned or batched. Everything else (sky, particles, punch controls, anything with frustumCulled false) is kept. A hide lasts ONE backdrop render: `end`
 * restores it right after that render, so nothing outlives its window (and `begin` restores its own hides if it throws). A hidden caster is also listed in
 * `cullHiddenCasters` for that render, as the doorway cull's casters are; the sun cascades are drawn BEFORE the indoor view (SceneManager frame hook), so the list is
 * not what keeps the shadows unchanged here: the order is. It is kept for symmetry with the doorway cull. With no openings known, nothing is clipped.
 */
import * as THREE from 'three';
import { BACKDROP_CLIP_PAD, PASS_OUTSIDE, type BackdropClipFrame, type BackdropClipHook, type BackdropClipMode, type BackdropClipSwitch, type PixelRect } from '../../scene/IndoorView.js';
import { cullHiddenCasters, sunShadowsLive } from '../gfx/shadows/live.js';
import { pagePerfSwitch } from '../perf/perfSwitch.js';
import { doorwayCullOn } from './doorwayRectCull.js';
import { PortalViews } from './portalViews.js';

/** The DreamWeave edition's default for both switches: off until the pixel A/B and the census prove them (owner ruling 2026-12-07). */
export const BACKDROP_CLIP_DREAMWEAVE_DEFAULT = false;
export const BACKDROP_SCISSOR_DREAMWEAVE_DEFAULT = false;
const backdropClipPage = pagePerfSwitch('backdropclip', BACKDROP_CLIP_DREAMWEAVE_DEFAULT);
const backdropScissorPage = pagePerfSwitch('backdropscissor', BACKDROP_SCISSOR_DREAMWEAVE_DEFAULT);
/** `?backdropclip=1` under the master `?doorwaycull=` switch (and config.json's `doorwayCull: false` kill switch). */
export const backdropClipOn: () => boolean = () => doorwayCullOn() && backdropClipPage();
export const backdropScissorOn: () => boolean = () => doorwayCullOn() && backdropScissorPage();
export const backdropClipDryOn: () => boolean = pagePerfSwitch('backdropclipdry', false);
export const backdropScissorDryOn: () => boolean = pagePerfSwitch('backdropscissordry', false);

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
  /** Backdrop renders the live scissor was applied to, and the latest box's area in CSS pixels (0: the latest bounded frame was not scissored). */
  scissorFrames: number;
  scissorArea: number;
  /** Indoor frames with a backdrop pass, whatever the switches say (a perf-ablate control reads it to know a frame was drawn), and the latest frame's scissor box as a share of the view (1: not scissored). */
  seen: number;
  scissorShare: number;
}

export function zeroStats(): BackdropClipStats {
  return { frames: 0, framesBounded: 0, openings: 0, evaluated: 0, culled: 0, evaluatedTotal: 0, culledTotal: 0, culledByBox: 0, castersListed: 0, unbounded: 0, scissorFrames: 0, scissorArea: 0, seen: 0, scissorShare: 1 };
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
  /** null follows the page switch, a boolean overrides it (acDebug.setBackdropClip / setBackdropScissor). */
  clipDebug: boolean | null = null;
  clipDry = false;
  scissorDebug: boolean | null = null;
  scissorDry = false;
  stats: BackdropClipStats = zeroStats();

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

  /** The switches in force: acDebug's override wins over the page switch, and a dry flag (either source) tags instead of acting. */
  mode(): BackdropClipMode {
    this.stats.seen++;
    this.stats.scissorShare = 1;
    return { clip: resolve(this.clipDebug ?? backdropClipOn(), this.clipDry || backdropClipDryOn()), scissor: resolve(this.scissorDebug ?? backdropScissorOn(), this.scissorDry || backdropScissorDryOn()) };
  }

  begin(frame: BackdropClipFrame): { end(): void } {
    const st = this.stats;
    st.frames++;
    this.release();
    this.expire();
    // No openings means none are KNOWN, not that none exist: keep everything. (PortalViews skips every bound against an empty set, so this must be decided here.)
    if (frame.openings.length === 0) return { end: () => this.release() };
    try {
      this.clipFrame(frame);
    } catch (e) {
      // A throw mid-traversal must not leave the meshes already hidden hidden: the caller has no handle yet to end them with.
      this.release();
      throw e;
    }
    return { end: () => this.release() };
  }

  private clipFrame(frame: BackdropClipFrame): void {
    const st = this.stats;
    const { views, ids } = this;
    this.viewProj.multiplyMatrices(frame.camera.projectionMatrix, frame.camera.matrixWorldInverse);
    const e = this.viewProj.elements;
    views.clear();
    ids.length = 0;
    const mode = frame.mode;
    if (mode.clip !== 0) for (const r of frame.openings) ids.push(views.addRect(e, r, BACKDROP_CLIP_PAD));
    const unionId = mode.scissor === 2 ? views.addRect(e, frame.union, BACKDROP_CLIP_PAD) : -1;
    st.framesBounded++;
    st.scissorArea = 0;
    st.openings = frame.openings.length;
    let evaluated = 0, culled = 0, unbounded = 0;
    const stack = this.stack;
    const layers = frame.camera.layers;
    const sphere = this.sphere, corners = this.corners;
    for (let i = 0; i < frame.kids.length; i++) {
      if (frame.pass[i] !== PASS_OUTSIDE || !frame.shown[i]) continue;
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
        let out = mode.clip !== 0 && views.sphereOutsideAll(ids, ids.length, sphere[0], sphere[1], sphere[2], sphere[3]);
        if (!out && mode.clip !== 0 && meshWorldCorners(m, corners) && views.cornersOutsideAll(ids, ids.length, corners, 8)) { out = true; byBox = true; }
        let scissorOut = false;
        if (!out && unionId >= 0) {
          scissorOut = views.sphereOutside(unionId, sphere[0], sphere[1], sphere[2], sphere[3]) || (meshWorldCorners(m, corners) && views.cornersOutside(unionId, corners, 8));
        }
        if (!out && !scissorOut) continue;
        culled++;
        if (byBox) st.culledByBox++;
        if (out && mode.clip === 1) {
          m.visible = false;
          this.hidden.push(m);
          if (m.castShadow) { cullHiddenCasters.push(m); this.castersBase ??= cullHiddenCasters.length - 1; st.castersListed++; }
        } else {
          // Only a key this clip CREATES is this clip's to delete: the doorway cull writes the same keys (doorwayRectCull.ts), and a tag it set first or sets later is its own.
          if (m.userData[WOULD_CULL_KEY] !== true) { m.userData[WOULD_CULL_KEY] = true; this.tagged.push(m); }
          // A caster the live clip would hide for the world draw and still hand to the shadow pass: its shadow-pass samples are expected, its main-pass ones are not.
          if (out && m.castShadow && sunShadowsLive.on && m.userData[WOULD_CULL_CASTER_KEPT_KEY] !== true) { m.userData[WOULD_CULL_CASTER_KEPT_KEY] = true; this.taggedKept.push(m); }
        }
      }
    }
    st.evaluated = evaluated;
    st.culled = culled;
    st.unbounded = unbounded;
    st.evaluatedTotal += evaluated;
    st.culledTotal += culled;
  }

  scissored(box: Readonly<PixelRect>, size: { x: number; y: number }): void {
    this.stats.scissorFrames++;
    this.stats.scissorArea = box.w * box.h;
    this.stats.scissorShare = size.x * size.y > 0 ? (box.w * box.h) / (size.x * size.y) : 1;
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

function resolve(on: boolean, dry: boolean): BackdropClipSwitch {
  return dry ? 2 : on ? 1 : 0;
}

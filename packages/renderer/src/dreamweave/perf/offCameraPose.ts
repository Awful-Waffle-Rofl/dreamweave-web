/**
 * DreamWeave perf (off-camera limb posing, `?offcamerapose=0` off): a body that neither shows nor throws a shadow into the frame is not posed into acgl2.
 * The object feed (dreamweave/acgl2/objectFeed.ts) hides it in the layer once and skips `setPose` while it stays out; the frame it can be seen again it is
 * posed from its current record and frames before the draw (the feed runs after the camera pose of the frame is published, so no stale frame and no margin for
 * a camera turn is needed). The animation, hooks, sounds and root motion are the host's and are not touched.
 *
 * The geometry is the shadow pass's own (@ac/acgl2 draw/ShadowPass.ts): the object's sphere, and that sphere carried along the light to where its shadow meets
 * the ground, against the camera frustum. The pass's 64 / 69 m caster band is not read here (a far body only ever poses more than it needs to).
 */
import type { PoseEnds } from '@ac/world-geom';
import { pagePerfSwitch } from './perfSwitch.js';
import { capsuleOutsideFrustum } from './offCamera.js';

export const OFF_CAMERA_POSE_DREAMWEAVE_DEFAULT = true;
const page: () => boolean = pagePerfSwitch('offcamerapose', OFF_CAMERA_POSE_DREAMWEAVE_DEFAULT);
let override: boolean | null = null;

/** acDebug live toggle: true / false force the switch, null hands it back to the page switch. */
export function setOffCameraPoseOverride(on: boolean | null): void { override = on; }
export function offCameraPoseOverride(): boolean | null { return override; }
export function offCameraPoseOn(): boolean { return override ?? page(); }

/** Added to the body's reach (m, `ServerObjects.offCameraBounds`, which already holds every drawn part and held item): slack for the drawn place against the record's. */
export const OFF_CAMERA_BODY_MARGIN_M = 2;
/** draw/ShadowCoverage.ts `SHADOW_COVER_SLACK_M` and `SHADOW_COVER_MIN_SUN_Y` (this package cannot import @ac/acgl2 at runtime; a test pins them equal). */
export const OFF_CAMERA_SHADOW_SLACK_M = 2;
export const OFF_CAMERA_MIN_SUN_Y = 0.05;

/** What the test reads: the frame's camera frustum and the frame's shadow record (`valid` false: no shadow is drawn this frame). */
export interface OffCameraView {
  frustum: ArrayLike<number>;
  shadow: { readonly valid: boolean; readonly map: ArrayLike<number>; readonly charAnchored: boolean; readonly wholeObjects: boolean };
}

const capsule = new Float64Array(7);

/**
 * Whether the body at `pos` (three.js world) with `bounds` = [sphere radius about the origin, height of its top above it] shows nothing and shadows nothing on
 * screen. Arrays only, no number arguments from the caller: allocates nothing.
 */
export function bodyOffCamera(view: OffCameraView, pos: ArrayLike<number>, bounds: ArrayLike<number>): boolean {
  const c = capsule;
  c[0] = c[3] = pos[0]; c[1] = c[4] = pos[1]; c[2] = c[5] = pos[2];
  c[6] = bounds[0] + OFF_CAMERA_BODY_MARGIN_M;
  const s = view.shadow;
  if (s.valid) {
    const m = s.map;
    const kw = Math.sqrt(m[2] * m[2] + m[6] * m[6] + m[10] * m[10]) || 1;
    const sx = -m[2] / kw, sy = -m[6] / kw, sz = -m[10] / kw; // unit, toward the sun, as ShadowPass.prepareAnchored reads it
    const len = (bounds[1] + OFF_CAMERA_BODY_MARGIN_M + OFF_CAMERA_SHADOW_SLACK_M) / Math.max(sy, OFF_CAMERA_MIN_SUN_Y);
    c[3] -= sx * len; c[4] -= sy * len; c[5] -= sz * len;
  }
  return capsuleOutsideFrustum(view.frustum, c);
}

/** Counters since the last acDebug report, summed over frames: bodies skipped, bodies posed, and fixtures posed although off camera by position. */
export const offCameraPoseStats = { skipped: 0, posed: 0, fixtures: 0 };

/**
 * The feed source `createGameObjectFeed` installs: the switch decides, the answer is one object rewritten in place. Null = pose every body.
 * A shadow drawn without the character anchor or without whole objects is not the shape the capsule assumes (a caster above a cliff),
 * so nothing is skipped while either holds.
 */
export function offCameraPoseSource(frustum: () => ArrayLike<number>, shadow: OffCameraView['shadow']): () => OffCameraView | null {
  const view: OffCameraView = { frustum: [], shadow };
  return () => {
    if (!offCameraPoseOn()) return null;
    if (shadow.valid && (!shadow.charAnchored || !shadow.wholeObjects)) return null;
    view.frustum = frustum();
    return view;
  };
}

/** What the off-camera cull needs from the game. */
export interface OffCameraHost {
  /** The frame's camera frustum (the camera record's six planes). */
  frustum(): ArrayLike<number>;
  shadow: OffCameraView['shadow'];
  /** The server object manager, read fresh: it is built at login. */
  objects(): { partFrameEndsOf(guid: number, out: PoseEnds): void } | null | undefined;
}

/** The object feed's two off-camera sources. */
export function offCameraFeedSources(host: OffCameraHost): { offCamera: () => OffCameraView | null; frameEnds: (guid: number, out: PoseEnds) => boolean } {
  return {
    offCamera: offCameraPoseSource(host.frustum, host.shadow),
    frameEnds: (guid, out) => {
      const m = host.objects();
      if (!m) return false;
      m.partFrameEndsOf(guid, out);
      return true;
    },
  };
}

/**
 * The portal-space tunnel (A4.8), drawn on a second viewport - which is where retail draws it. `gmSmartBoxUI::PostInit @ 004d6b60` builds the
 * viewport element 0x10000436 as a CreatureMode (UIElement_Viewport, the same class as the paperdoll's) holding one object, with
 * `UseSmartboxFOV` on, so the tunnel is a viewport drawn after the world's frame, not a pass of the world's own frame.
 *
 * What PostInit and UseTime set (values are the decompiled constants; the DAT ids come from the DidMapper 0x25000010 the way
 * `DBObj::GetDIDByEnum` reads them):
 *   - the object: Setup `GetDIDByEnum(0x10000001)` = 0x02000306 (two half-annulus parts, GfxObj 0x0100080B, with the opaque backing 0x08000C32
 *     and the translucent membrane 0x08000C31);
 *   - the light: `AddLight(DISTANT_LIGHT, 2.0)` + `SetLightDirection(0.3, -1.9, 0.65)` (0x3e99999a, 0xbff33333, 0x3f266666);
 *   - the camera: `SetCameraPosition(0.24, -2.7, 0.88)` (0x3e75c28f, 0xc02ccccd, 0x3f6147ae), direction (0, roll, 0) every UseTime pass;
 *   - the animation (`gmSmartBoxUI::UseTime @ 004d6e30`): `set_sequence_animation(GetDIDByEnum(0x10000002) = 0x030005AC, 1, 1, TELEPORT_ANIM_FPS)`,
 *     120 frames at 40 fps, looped: the animation turns the two parts, which is what makes the walls stream;
 *   - the lens: UseSmartboxFOV, so the world's `m_fGameFOV / (aspect - 0.1)` with the fade's view-distance override (`set_vdst`), and the near plane
 *     `Render::set_vdst @ 0054b240` gives (`nearForViewDistance`).
 * The roll, the fade ratio, the spew notice, the sounds and the state machine are the HOST's (`PortalSpaceModel.TeleportAnimation`): `render` takes
 * the roll and the ratio it computed. The tunnel's walls are seen from inside, so the viewport draws unculled (as the three.js path does).
 *
 * Seam: `new PortalTunnel(viewport, portalDat)` then `start(nowMs)`, `render(target, { nowMs, rollDeg, viewDistanceRatio, gameFovDeg })` per frame.
 */
import { DatReader } from '@ac/dat-parser/DatReader.js';
import { Animation } from '@ac/dat-parser/file-types/Animation.js';
import { readDidMapper } from '@ac/dat-parser/file-types/DidMapper.js';
import type { PoseFrame } from './DynamicParts.js';
import { CREATURE_MODE_AMBIENT, type AcVec3, type Viewport, type ViewportDrawStats, type ViewportTarget } from './Viewports.js';

/** The client's DidMapper (`DBObj::GetDIDByEnum`'s table). */
export const PORTAL_DID_MAPPER = 0x25000010;
/** `gmSmartBoxUI::PostInit`: `GetDIDByEnum(0x10000001)`, the portal-space object's Setup. */
export const PORTAL_SETUP_ENUM = 0x10000001;
/** `gmSmartBoxUI::UseTime`: `GetDIDByEnum(0x10000002)`, the tunnel animation. */
export const PORTAL_ANIMATION_ENUM = 0x10000002;
/** The EoL DidMapper's values for those enums (used only when the mapper cannot be read). */
export const PORTAL_SETUP_ID = 0x02000306;
export const PORTAL_ANIMATION_ID = 0x030005ac;
/** `CreatureMode::SetCameraPosition` in PostInit. */
export const PORTAL_CAMERA_POSITION: AcVec3 = [0.24, -2.7, 0.88];
/** `AddLight(DISTANT_LIGHT, 2.0)` and `SetLightDirection` in PostInit. */
export const PORTAL_LIGHT_INTENSITY = 2.0;
export const PORTAL_LIGHT_DIRECTION: AcVec3 = [0.3, -1.9, 0.65];
/** The far plane the tunnel needs (its ring has radius 51 about the camera's centre line). */
export const PORTAL_FAR = 1000;
/** TELEPORT_ANIM_FPS: the tunnel animation's frame rate. */
export const TELEPORT_ANIM_FPS = 40;

/** The tunnel animation's frame at `seconds` since it started (looped, 40 fps, whole frames). */
export function portalAnimFrame(seconds: number, numFrames: number): number {
  if (numFrames <= 0) return 0;
  return Math.floor(Math.max(0, seconds) * TELEPORT_ANIM_FPS) % numFrames;
}

/** What the host hands `render` each frame. */
export interface PortalTunnelFrame {
  /** Milliseconds on the host's animation clock (the tunnel's start is `start(nowMs)`). */
  nowMs: number;
  /** `teleportRotationCurAngle`, degrees. */
  rollDeg: number;
  /** g / v while a fade overrides the view distance, else null. */
  viewDistanceRatio: number | null;
  /** The game's Field of View preference (degrees); omitted = retail's 90. */
  gameFovDeg?: number;
}

/** The dat access the tunnel needs: the portal dat's `getFileData`. */
export interface PortalTunnelDat { getFileData(fileId: number): ArrayBuffer | null }

export function resolvePortalDids(dat: PortalTunnelDat): { setup: number; animation: number } {
  let setup = PORTAL_SETUP_ID, animation = PORTAL_ANIMATION_ID;
  try {
    const data = dat.getFileData(PORTAL_DID_MAPPER);
    if (data) {
      const mapper = readDidMapper(new DatReader(data));
      setup = mapper.client.enumToId.get(PORTAL_SETUP_ENUM) ?? setup;
      animation = mapper.client.enumToId.get(PORTAL_ANIMATION_ENUM) ?? animation;
    }
  } catch { /* the shipped values stand */ }
  return { setup, animation };
}

type SmartboxLens = { kind: 'smartbox'; gameFovDeg: number | undefined; viewDistanceRatio: number | null };

export class PortalTunnel {
  private handle = -1;
  private anim: Animation | null = null;
  private startMs: number | null = null;
  private lastFrame = -1;
  private readonly lens: SmartboxLens = { kind: 'smartbox', gameFovDeg: undefined, viewDistanceRatio: null };
  private static readonly IDENTITY = new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  readonly dids: { setup: number; animation: number };

  private disposed = false;

  /**
   * `onDispose` is the owner's release of `viewport` (Acgl2.createPortalTunnel passes `viewports.destroy(viewport)`: the tunnel owns the viewport it
   * was made with, and `dispose` frees it, its uniform objects and its band rows). A tunnel built on a viewport the caller keeps passes none.
   */
  constructor(readonly viewport: Viewport, private readonly dat: PortalTunnelDat, private readonly onDispose?: () => void) {
    this.dids = resolvePortalDids(dat);
    viewport.cullNone = true;
    viewport.far = PORTAL_FAR;
    // Black behind the tunnel, as retail: the frame starts with a colour clear to (0, 0, 0, 1) (`SceneTool::BeginScene @ 0043dad0`,
    // `SceneTool::StartFrame @ 0043e500`) and `gmSmartBoxUI::UseTime @ 004d6e30` hides the SmartBox while in portal space, so nothing is drawn
    // behind the tunnel's depth-only UI-viewport clear. Clearing the rect to black here gives that picture without relying on the host's clear.
    viewport.clearColor = [0, 0, 0, 1];
    viewport.setCamera(PORTAL_CAMERA_POSITION, 0);
    viewport.setLight(PORTAL_LIGHT_DIRECTION, PORTAL_LIGHT_INTENSITY);
    viewport.setAmbient(CREATURE_MODE_AMBIENT);
    viewport.setLens(this.lens);
    this.build();
  }

  /** The band handle of the tunnel's object (-1 until built). */
  get objectHandle(): number { return this.handle; }

  /** The object and its animation were found. False means a file is not here yet (a streamed dat): call `build()` again once it lands. */
  get ready(): boolean { return this.handle >= 0 && this.anim !== null; }

  /** (Re)try the build of what is missing. True when ready. */
  build(): boolean {
    if (this.disposed) return false;
    if (this.handle < 0) this.handle = this.viewport.objects.create({ setupId: this.dids.setup });
    if (this.anim === null) {
      try {
        const data = this.dat.getFileData(this.dids.animation);
        if (data) this.anim = new Animation(new DatReader(data));
      } catch { this.anim = null; }
    }
    if (this.handle >= 0 && this.anim !== null && this.lastFrame < 0) this.poseFrame(0);
    return this.ready;
  }

  /** `set_sequence_animation(anim, ..., TELEPORT_ANIM_FPS)`: (re)start the loop at frame 0. */
  start(nowMs: number): void {
    if (this.disposed) return;
    this.startMs = nowMs;
    if (this.ready) this.poseFrame(0);
  }

  /** `clear_sequence_anims`. */
  stop(): void { this.startMs = null; }

  get running(): boolean { return this.startMs !== null; }

  /** The tunnel animation's frame number at `nowMs` (0 before `start`). */
  frameAt(nowMs: number): number {
    if (this.startMs === null || !this.anim) return 0;
    return portalAnimFrame((nowMs - this.startMs) / 1000, this.anim.partFrames.length);
  }

  private poseFrame(frame: number): void {
    const f = this.anim?.partFrames[frame];
    if (!f) return;
    this.viewport.objects.setPose(this.handle, PortalTunnel.IDENTITY, f.frames as unknown as ArrayLike<PoseFrame>);
    this.lastFrame = frame;
  }

  /** Draw one frame of the tunnel into the viewport's rect. */
  render(target: ViewportTarget, f: PortalTunnelFrame): ViewportDrawStats {
    if (this.disposed) throw new Error('acgl2: portal tunnel disposed');
    if (!this.ready) this.build();
    if (this.ready) {
      const frame = this.running ? this.frameAt(f.nowMs) : 0;
      if (frame !== this.lastFrame) this.poseFrame(frame);
    }
    this.viewport.rollDeg = f.rollDeg;
    this.lens.gameFovDeg = f.gameFovDeg;
    this.lens.viewDistanceRatio = f.viewDistanceRatio;
    return this.viewport.render(target, 0);
  }

  /** Terminal: removes the object, releases the viewport through the owner's callback; `render` throws afterwards. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.handle >= 0) this.viewport.objects.remove(this.handle);
    this.handle = -1; this.anim = null; this.startMs = null; this.lastFrame = -1;
    this.onDispose?.();
  }
}

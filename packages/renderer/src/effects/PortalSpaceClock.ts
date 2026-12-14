import { AnimationHookType, type AnimationHook, type SoundHookData, type SoundTweakedHookData } from '@ac/dat-parser/file-types/AnimationHook.js';
import type { DatDatabase } from '@ac/dat-parser/DatDatabase.js';
import { DatReader } from '@ac/dat-parser/DatReader.js';
import { Animation } from '@ac/dat-parser/file-types/Animation.js';
import { readDidMapper, type DidMapper } from '@ac/dat-parser/file-types/DidMapper.js';
import { retailVerticalFovDeg } from '../scene/RetailCamera.js';
import { HOOK_DIR_BOTH, HOOK_DIR_FORWARD } from '../animation/AnimationPlayer.js';
import { TELEPORT_ANIM_FPS } from './PortalSpaceModel.js';

/**
 * The portal-space tunnel's three-free pieces (C9): the DidMapper enums and ids, the game-FOV rule, the tunnel animation's clock and hook sounds.
 * The tunnel itself is drawn by acgl2 (packages/acgl2/src/world/PortalTunnel.ts, `Acgl2Installation.portalTunnel`); GameUI keeps the clock here because
 * the sound hooks run on the host's side whether or not a frame was drawn (retail executes them in CSequence::execute_hooks).
 *
 * gmSmartBoxUI::PostInit @ 004d6b60 / gmSmartBoxUI::UseTime @ 004d6e30: the object is Setup 0x02000306 (DidMapper 0x25000010, enum 0x10000001) and its
 * looped animation Animation 0x030005AC (enum 0x10000002, 120 frames at TELEPORT_ANIM_FPS). Frame 2 carries a SoundTweaked hook (Wave 0x0A000316, 3.01 s,
 * vol 0.3, prob 1), so every 3 s loop restarts the wave: the continuous portal-space drone.
 */

/** DBObj::GetDIDByEnum's client table (the same DidMapper the chargen views read). */
export const PORTAL_DID_MAPPER = 0x25000010;
/** gmSmartBoxUI::PostInit: GetDIDByEnum(0x10000001) — the portal-space object's Setup. */
export const PORTAL_SETUP_ENUM = 0x10000001;
/** gmSmartBoxUI::UseTime: GetDIDByEnum(0x10000002) — its tunnel animation. */
export const PORTAL_ANIMATION_ENUM = 0x10000002;
/** The EoL DidMapper's values for those enums (asserted against the DAT by the tests; used only without a mapper). */
export const PORTAL_SETUP_ID = 0x02000306;
export const PORTAL_ANIMATION_ID = 0x030005ac;
/** Retail default m_fGameFOV (π/2) when the host cannot report the preference. */
const DEFAULT_GAME_FOV_DEG = 90;

/**
 * The portal viewport's VERTICAL angle: UseSmartboxFOV → the world camera's
 * projection, Render::SetFOVRad(m_fGameFOV / (aspect − 0.1)).
 */
export function portalSpaceVerticalFovDeg(gameFovDeg: number | undefined, aspect: number): number {
  return retailVerticalFovDeg(gameFovDeg ?? DEFAULT_GAME_FOV_DEG, aspect)
    ?? retailVerticalFovDeg(DEFAULT_GAME_FOV_DEG, aspect)
    ?? DEFAULT_GAME_FOV_DEG;
}

/** Resolve the Setup + Animation DIDs through the DidMapper (the shipped values without one). */
export function resolvePortalSpaceDids(mapper: DidMapper | null): { setup: number; animation: number } {
  return {
    setup: mapper?.client.enumToId.get(PORTAL_SETUP_ENUM) ?? PORTAL_SETUP_ID,
    animation: mapper?.client.enumToId.get(PORTAL_ANIMATION_ENUM) ?? PORTAL_ANIMATION_ID,
  };
}

/**
 * How a sound hook on the tunnel animation plays (CAnimHook::Execute on the
 * teleport object): a SoundTweaked hook passes PlayProbability (`rand <
 * prob`) and plays its wave at its own volume (SoundTweakedHook::Execute @
 * 00526a80); a plain Sound hook plays its wave at the effect-volume
 * preference (SoundManager::PlaySoundA(DID, obj) @ 00550730). Anything else
 * (a SoundTable hook — the teleport object has no sound table) is silent.
 */
export function portalSpaceHookSound(
  hook: AnimationHook,
  effectsPref: number,
  rng: () => number = Math.random,
): { waveId: number; volume: number } | null {
  if (hook.hookType === AnimationHookType.SoundTweaked) {
    const h = hook as SoundTweakedHookData;
    if (!(rng() < h.probability)) return null;
    return { waveId: h.soundId >>> 0, volume: h.volume };
  }
  if (hook.hookType === AnimationHookType.Sound) {
    return { waveId: (hook as SoundHookData).soundId >>> 0, volume: effectsPref };
  }
  return null;
}

/** The tunnel animation's frame at `seconds` since it started (looped, 40 fps, whole frames). */
export function portalAnimFrame(seconds: number, numFrames: number): number {
  if (numFrames <= 0) return 0;
  return Math.floor(Math.max(0, seconds) * TELEPORT_ANIM_FPS) % numFrames;
}

/** The part of the tunnel's Animation PortalAnimClock reads: each frame's hooks. */
export interface PortalAnimHookFrames {
  readonly partFrames: ReadonlyArray<{ readonly hooks: readonly AnimationHook[] }>;
}

/**
 * The tunnel animation's clock (milliseconds): set_sequence_animation's start,
 * the current frame number, and CSequence::execute_hooks over the frames the
 * loop has left. Needs no renderer, so the sound hooks can run where the
 * frames are not drawn.
 */
export class PortalAnimClock {
  /** Milliseconds clock (performance.now; capture tooling pins it, GameUI.pinPortalSpace). */
  clock: () => number = () => performance.now();
  /** CSequence::execute_hooks' target: every forward/both hook on a frame the loop leaves. */
  onHook: ((hook: AnimationHook) => void) | null = null;
  /** The animation whose frames and hooks run (null: frame 0, no hooks). */
  anim: PortalAnimHookFrames | null;
  private startMs: number | null = null;
  /** Whole frames since start whose hooks have run. */
  private hooksThrough = 0;

  constructor(anim: PortalAnimHookFrames | null = null) {
    this.anim = anim;
  }

  /** Started and not stopped. */
  get running(): boolean { return this.startMs !== null; }

  /** The tunnel animation's current frame number (CPhysicsObj::get_curr_frame_number). */
  get frame(): number {
    if (this.startMs === null || !this.anim) return 0;
    return portalAnimFrame((this.clock() - this.startMs) / 1000, this.anim.partFrames.length);
  }

  /** set_sequence_animation(anim, ..., TELEPORT_ANIM_FPS): (re)start the loop at frame 0. */
  start(nowMs: number = this.clock()): void {
    this.startMs = nowMs;
    this.hooksThrough = 0;
  }

  /**
   * Run the hooks of every frame the loop has left since the last call - the
   * frames' order and rule are AnimationPlayer's (a frame's hooks fire as the
   * sequence steps past it; direction Both or Forward).
   */
  runHooks(): void {
    if (this.startMs === null || !this.anim) return;
    const n = this.anim.partFrames.length;
    if (n <= 0) return;
    const reached = Math.floor(Math.max(0, (this.clock() - this.startMs) / 1000) * TELEPORT_ANIM_FPS);
    if (!this.onHook) { this.hooksThrough = reached; return; }
    // A long stall (hidden tab) runs at most one loop's hooks, not a backlog.
    if (reached - this.hooksThrough > n) this.hooksThrough = reached - n;
    for (; this.hooksThrough < reached; this.hooksThrough++) {
      for (const hook of this.anim.partFrames[this.hooksThrough % n].hooks) {
        if (hook.direction !== HOOK_DIR_BOTH && hook.direction !== HOOK_DIR_FORWARD) continue;
        this.onHook(hook);
      }
    }
  }

  /** clear_sequence_anims. */
  stop(): void {
    this.startMs = null;
    this.hooksThrough = 0;
  }
}

/**
 * The tunnel's Animation from the interface portal (DidMapper 0x25000010 -> enum 0x10000002, the shipped id without a mapper), or null while the file is
 * not there (a streamed dat that has not landed: ask again) or cannot be read.
 */
export function loadPortalAnimation(portalDb: DatDatabase | null | undefined): Animation | null {
  if (!portalDb) return null;
  try {
    let mapper: DidMapper | null = null;
    try {
      const data = portalDb.getFileData(PORTAL_DID_MAPPER);
      if (data) mapper = readDidMapper(new DatReader(data));
    } catch { mapper = null; }
    const data = portalDb.getFileData(resolvePortalSpaceDids(mapper).animation);
    return data ? new Animation(new DatReader(data)) : null;
  } catch { return null; }
}

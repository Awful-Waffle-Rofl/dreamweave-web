/**
 * DreamWeave perf-lab candidate `anim-freeze-far` (owner hypothesis 2026-12-04: "if we stop drawing animations at a distance, that
 * would be a large gain. NPC animations in particular are just slow up/down breathing and would be entirely unnoticeable if halted at
 * 20+m"). A FIDELITY TRADE, not a transparent saving.
 *
 * A server-object CREATURE (ItemType.Creature: never a bindstone, lifestone, fountain or other scenery) that stands in the plain Ready
 * (idle) cycle, still, out of combat, more than `animfreezem` metres (default 20) from the camera, and that is neither our own character
 * nor the selected target, stops advancing its animation: its parts hold
 * the pose they last showed and ServerObjectManager.updateAnimations skips AnimatedEntity.update for it (the sequence step, the part
 * transform copy and the per-part position / quaternion writes). It resumes on the next frame it comes inside the range, is selected,
 * or its motion changes (a walk, an action, a style change, death): the decision is re-made every frame from live state.
 *
 * What is NOT skipped: the object's physics (body.update, corrections, the mesh sync) runs as before, so a far NPC is still placed and
 * still moves when the server moves it; only the idle breathing stops. A creature still interpolating toward a server position is not
 * frozen (it animates until it arrives).
 * What is lost, and the owner chose to keep it (option a, 2026-12-04):
 *  - the frozen cycle's animation HOOKS. Ready cycles do carry them: 140 of the 338 motion tables have sound hooks on some cycle, the
 *    human table fires a SoundTable Speak1 hook at frame 0 of its idle, and 3 tables toggle Ethereal from an idle cycle. A frozen
 *    creature fires none: distant idle creatures go silent, and an Ethereal-toggling idle holds the collision state it had when it
 *    froze. Nothing is replayed on thaw (the sequence resumes from the held frame, one normal step per frame, no burst).
 *  - phase: a frozen NPC resumes from the frame it stopped on, it does not catch up.
 *
 * Switch: `pagePerfSwitch('animfreeze', true)` (this is the candidate's default, so the lab's candidate build differs from its base by
 * the default alone); `?animfreeze=0` turns it off everywhere. `?animfreezem=<metres>` sets the range where URL overrides are honoured.
 * Cost (measured, tools/bench-anim-idle.ts): about 4 us per humanoid NPC-frame in the animation path, so 21 frozen NPCs save about
 * 0.1 ms per frame in Node. Expect a neutral A/B.
 */
import { pagePerfSwitch } from './perfSwitch.js';
import { urlOverridesEnabled } from '../../config/urlOverrides.js';

/** The candidate's default: on in the DreamWeave edition (off in the upstream edition, as every perf switch). */
export const ANIM_FREEZE_DREAMWEAVE_DEFAULT = true;
/** `?animfreeze=`: far idle creatures hold their pose (ServerObjectManager.animFreeze). */
export const animFreezeOn: () => boolean = pagePerfSwitch('animfreeze', ANIM_FREEZE_DREAMWEAVE_DEFAULT);

/** The default range: a creature farther than this from the camera may freeze. */
export const ANIM_FREEZE_DEFAULT_M = 20;

/** `?animfreezem=` as a range in metres: a finite number above 0 where URL overrides are honoured, else the default (pure). */
export function animFreezeRangeM(search: string, urlOverrides: boolean): number {
  if (!urlOverrides) return ANIM_FREEZE_DEFAULT_M;
  const raw = new URLSearchParams(search).get('animfreezem');
  const m = raw === null || raw.trim() === '' ? NaN : Number(raw);
  return Number.isFinite(m) && m > 0 ? m : ANIM_FREEZE_DEFAULT_M;
}

/** What ServerObjectManager.updateAnimations needs of the page to decide (set by main.ts when the switch is on; null = off). */
export interface AnimFreezeConfig {
  /** Range in metres: farther than this from the camera may freeze. */
  rangeM: number;
  /** The camera's world position (three.js axes), or null when there is none yet (nothing freezes). */
  camera: () => { x: number; y: number; z: number } | null;
  /** The selected object's guid, 0 for none. */
  selectedGuid: () => number;
}

/** The NonCombat style id (MotionStance.NonCombat): the only style a creature freezes in. */
export const ANIM_FREEZE_STYLE = 0x8000003d;

/**
 * What main.ts hands ServerObjectManager.animFreeze: the config when the switch is on, null when off (pure: the tests call it with
 * every input; main.ts passes `animFreezeOn()` and the page's search).
 */
export function animFreezeConfigFor(
  on: boolean, search: string, urlOverrides: boolean,
  camera: AnimFreezeConfig['camera'], selectedGuid: AnimFreezeConfig['selectedGuid'],
): AnimFreezeConfig | null {
  return on ? { rangeM: animFreezeRangeM(search, urlOverrides), camera, selectedGuid } : null;
}

/** The page's config: the switch, `?animfreezem=` and the URL-override gate read from the page. */
export function animFreezeConfigFromPage(camera: AnimFreezeConfig['camera'], selectedGuid: AnimFreezeConfig['selectedGuid']): AnimFreezeConfig | null {
  return animFreezeConfigFor(animFreezeOn(), typeof location !== 'undefined' ? location.search : '', urlOverridesEnabled(), camera, selectedGuid);
}

/** One creature as the decision reads it, all measured by the manager this frame. */
export interface AnimFreezeSubject {
  guid: number;
  /** ItemType.Creature: only creatures freeze (a bindstone, lifestone or fountain on an idle cycle does not). */
  isCreature: boolean;
  /** Our own character (playerGuid / localPlayerGuid). */
  isLocalPlayer: boolean;
  /** Squared distance from the camera in metres, three.js axes. */
  distSq: number;
  /** AnimatedEntity.idleFreezable: the plain Ready cycle, nothing queued, and the parts hold the pose update() last wrote. */
  idleFreezable: boolean;
  /** The motion manager's style id (a combat or magic stance is not frozen). */
  styleId: number;
  /** The interpreted motion state asks for nothing but Ready: no forward, sidestep or turn command (undefined state counts as Ready). */
  stateReady: boolean;
  /** The body stands still on the ground: no velocity, no omega, in contact, no MoveTo / TurnTo in progress, not interpolating toward a server position. */
  stillOnGround: boolean;
}

export type AnimFreezeVerdict = 'freeze' | 'not-creature' | 'near' | 'local-player' | 'selected' | 'not-idle' | 'combat' | 'moving';

/**
 * Whether `s` holds its pose this frame, and if not why not (pure). The order is the order the reasons are cheapest to read; every
 * reason independently keeps the animation running, so the verdict is `freeze` only when none holds.
 */
export function animFreezeVerdict(s: AnimFreezeSubject, rangeM: number, selectedGuid: number): AnimFreezeVerdict {
  if (!s.isCreature) return 'not-creature';
  if (s.isLocalPlayer) return 'local-player';
  if (selectedGuid !== 0 && s.guid === selectedGuid) return 'selected';
  if (!(s.distSq > rangeM * rangeM)) return 'near';
  if (s.styleId !== ANIM_FREEZE_STYLE) return 'combat';
  if (!s.idleFreezable || !s.stateReady) return 'not-idle';
  if (!s.stillOnGround) return 'moving';
  return 'freeze';
}

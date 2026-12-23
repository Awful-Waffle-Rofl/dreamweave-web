/**
 * The retail 96 m physics-activity gate (perf-lab candidate `activity-gate-96m`, replacing `anim-freeze-far`). This is RETAIL FIDELITY,
 * not a fidelity trade: the retail client itself leaves an object more than 96 m from the player inert, so a creature, NPC, remote
 * player or moving object that far away holds its pose and only changes position when the server sends one.
 *
 * What retail does (decomp, re-read with `decomp.mjs show`):
 *  - `CPhysicsObj::update_object @ 00515d10` measures the 3D distance from the object to the PLAYER object (not the camera). At 96.0 m
 *    or less (`<= 96.0`) it calls `set_active(1)`; beyond it, it clears the active bit (transient_state 0x80). An object with no cell,
 *    a parented one, or one in the Frozen state (state bit 0x1000000) is never active. Two clauses are deliberate non-ports: the
 *    `|| obj_maint->is_active == 0` that activates everything (`SmartBox` test mode only, never in play), and the Frozen skip (this
 *    client already skips the no-cell and parented objects, and has never treated a Frozen one differently here).
 *  - `CPhysicsObj::UpdateObjectInternal @ 005156b0` does its work only while that bit is set: UpdatePositionInternal (the sequence's
 *    root motion, the velocity quanta, the interpolation / sticky / constraint offsets), `CPartArray::Update` (the animation sequence
 *    and its hooks, the part pose), the transition (collision) step, `MovementManager::UseTime` (MoveTo), the detection / targeting
 *    managers and `CPartArray::HandleMovement`. An inactive object still runs `ParticleManager::UpdateParticles` and
 *    `ScriptManager::UpdateScripts`, which are separate loops here (nothing this gate skips feeds them).
 *  - `CPhysicsObj::set_active @ 0050fc40` re-stamps `update_time` when an object turns active, and update_object itself advances
 *    `update_time` every call, so reactivation never catches up: no burst of steps, no burst of hooks.
 *  - A creature or part posed while inactive keeps what `CPartArray::SetFrame @ 00519310` gave it: `set_frame`, `add_obj_to_cell` and
 *    `InitObjectEnd @ 0050ffe0` pose the parts from `CSequence::get_curr_animframe @ 00524970` (the default state's first frame once the
 *    motion table is initialised, the placement frame before), and `CPartArray::DoObjDescChanges @ 00519210` swaps parts without
 *    touching the sequence. AnimatedEntity.poseCurrent does that for a creation and an appearance rebuild (no step, no hooks).
 *  - `CPhysicsObj::MoveOrTeleport @ 00516330` (a received position) interpolates only when the object's CACHED `player_distance`
 *    (the value update_object measured, from where the object stands now) is under 96 m, and otherwise snaps with
 *    `SetPositionSimple`. world/RemotePhysics.ts already ports that rule (MAX_PHYSICS_DISTANCE).
 *  - `CPhysicsObj::animate_static_object @ 00513df0` (a default-animation static object) has no distance gate: StaticAnimationDriver
 *    is untouched.
 * There is no selected-target exemption in retail, and our own character is never gated (its distance is 0).
 *
 * What ServerObjectManager.updateAnimations does with it: an object that is more than 96 m from the player skips its whole update
 * (the MoveTo step, the sequence step and part pose, the physics step and the mesh sync); a position received for it still reaches the
 * mesh (a snap is placed at once, applyPositionUpdate). Time is the frame's `dt` in the animation, physics and interpolation paths, so
 * the first frame back inside the range is an ordinary single step. The absolute clocks are the sticky timeout, the placement wait
 * and `MoveToManager.checkProgressMade` (performance.now); retail's `MoveToManager::CheckProgressMade @ 005290f0` also reads the
 * absolute `Timer::cur_time` (previous_distance_time, original_distance_time) and runs only under `MovementManager::UseTime`, which
 * an inactive object skips, so a MoveTo that was inactive for seconds sees the same stale progress timestamps in retail: a
 * retail-matching delay of its arrival check, not a bug.
 *
 * Missiles follow the same rule on their own loop (ServerObjectManager.updateProjectiles): past 96 m one hangs where it is, with no
 * flight step and no collision sweep, until the server deletes or places it or the player is back in range.
 *
 * Not ported: the default-animation loop (see animate_static_object).
 *
 * Switch: `pagePerfSwitch('activitygate', true)`: on by default in the DreamWeave edition, off in upstream; `?activitygate=0` turns it
 * off everywhere (A/B and kill switch).
 */
import { pagePerfSwitch } from './perfSwitch.js';
import { MAX_PHYSICS_DISTANCE } from '../../world/RemotePhysics.js';

/** On by default in DreamWeave: it is retail's own rule. */
export const ACTIVITY_GATE_DREAMWEAVE_DEFAULT = true;

/** `?activitygate=`: objects beyond the retail activity range are not stepped (ServerObjectManager.activityGate). */
export const activityGateOn: () => boolean = pagePerfSwitch('activitygate', ACTIVITY_GATE_DREAMWEAVE_DEFAULT);

/**
 * Install the gate on a ServerObjectManager: main.ts calls this once, with the page's switch. A function (not a bare assignment in
 * main.ts) so a test sees what the runtime receives. Returns the value set.
 */
export function installActivityGate(som: { activityGate: boolean }, on: boolean = activityGateOn()): boolean {
  som.activityGate = on;
  return on;
}

/** `update_object @ 00515d10`: the range in metres, inclusive (the same constant `MoveOrTeleport @ 00516330` uses). */
export const ACTIVITY_RANGE_M = MAX_PHYSICS_DISTANCE;

const RANGE_SQ = ACTIVITY_RANGE_M * ACTIVITY_RANGE_M;

/**
 * Whether an object `distSq` (metres squared) from the player is active: `distance <= 96`. A NaN distance (no usable
 * position) counts as active, so bad data never silences an object.
 */
export function physicsActive(distSq: number): boolean {
  return !(distSq > RANGE_SQ);
}

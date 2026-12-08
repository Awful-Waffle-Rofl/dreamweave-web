/**
 * Enhanced Graphics Phase 3: elemental weapon lights. A wielded item whose UiEffects carry an element
 * glows in that element's colour (spike: EnhancedGraphics.ts elementLightColor / syncWeaponLights).
 *
 * Wielded items are found without walking the scene: every server object's mesh, and the local player's
 * root, carry their held items as `wielded_<ParentLocation>` children of a part (`root > part_N > wielded_*`,
 * see ServerObjectManager.takeHeldAttachments), each with `userData.wieldedGuid`. Discovery runs every
 * WEAPON_SCAN_FRAMES frames; the positions of the weapons found are read every frame, so the glow moves
 * with the swing.
 *
 * A launched missile (an arrow, a dart, a thrown axe) is no longer a held item: it is a server object of its own
 * in flight, so the scan above never sees it and the glow it had in the hand went out at the throw (owner report
 * 2026-12-04: "Projectile in flight loses its glow"). The env hands over the missiles in flight (`liveProjectiles`:
 * ServerObjectManager's tracked projectiles that still have the Missile bit, so a landed one goes dark), and each
 * one whose UiEffects name an element carries the same light as it did in the hand, at its own origin. The set is
 * tiny and read every frame (a missile lives well under a second, a scan every WEAPON_SCAN_FRAMES would light it late),
 * and every glowing one is offered: the LightPicker ranks all offered lights by distance into its DW_L_MAX slots, so a
 * volley cannot crowd out the nearest arrow.
 *
 * UiEffects: the player's own equipment list first (it is what the player's item panel shows), then the
 * item's server-object mirror (`uiEffects`, set by updates), then what CreateObject sent (`wireUiEffects`).
 */
import * as THREE from 'three';
import type { GfxWorldEnv } from '../env.js';
import type { WorldLight } from './staticLights.js';
import { isOffscreenHidden } from '../../perf/offscreenObjects.js';

/** UiEffects element bits (ACE UiEffects.cs). */
export const UI_EFFECTS_FIRE = 0x20;
export const UI_EFFECTS_LIGHTNING = 0x40;
export const UI_EFFECTS_FROST = 0x80;
export const UI_EFFECTS_ACID = 0x100;

/** Weapon light intensity and range (spike: PointLight(color, 1.8, 8)). */
export const WEAPON_INTENSITY = 1.8;
export const WEAPON_RANGE = 8;
/** Where the light sits on the held item, in its own space (spike). */
export const WEAPON_LIGHT_OFFSET = Object.freeze({ x: 0, y: 0.6, z: 0 });
/** How often the wielded items are looked for (frames). */
export const WEAPON_SCAN_FRAMES = 15;

/**
 * The holders whose wielded item glows, as the last scan found them (the page has one tracker, GfxLights.weapons). Read by
 * dreamweave/perf/offscreenLightKeep.ts: such a root is never suppressed off screen, since its light reaches on-screen ground.
 */
const GLOW_SCAN: unique symbol = Symbol('dwWeaponGlowScan');
type GlowStamped = THREE.Object3D & { [GLOW_SCAN]?: number };
/** A holder stamped with the current id is a glow holder; bumping the id forgets them all (no allocation). */
let glowScanId = 1;
export function isWeaponGlowHolder(root: THREE.Object3D): boolean { return (root as GlowStamped)[GLOW_SCAN] === glowScanId; }

/**
 * An element's light colour (rgb 0..1), or null for none. One element per item: Fire, then Lightning,
 * Frost, Acid (the spike's order).
 */
export function elementLightColor(uiEffects: number | undefined): readonly [number, number, number] | null {
  const u = uiEffects ?? 0;
  if (u & UI_EFFECTS_FIRE) return [1.0, 0.55, 0.22];      // orange
  if (u & UI_EFFECTS_LIGHTNING) return [0.72, 0.55, 1.0]; // violet
  if (u & UI_EFFECTS_FROST) return [0.5, 0.75, 1.0];      // pale blue
  if (u & UI_EFFECTS_ACID) return [0.45, 1.0, 0.4];       // green
  return null;
}

interface ServerObjectLike {
  guid: number;
  mesh: THREE.Object3D | null;
  uiEffects?: number;
  wireUiEffects?: number;
}

/** The UiEffects of an item: own equipment, then the update mirror, then CreateObject's value. */
export function weaponUiEffects(guid: number, env: GfxWorldEnv, obj: ServerObjectLike | undefined): number | undefined {
  return env.ownItemUiEffects(guid) ?? obj?.uiEffects ?? obj?.wireUiEffects;
}

/** Held-item meshes under a holder root: two levels down (root > part > wielded_*). */
export function wieldedUnder(root: THREE.Object3D, out: THREE.Object3D[]): void {
  for (const part of root.children) {
    for (const child of part.children) {
      if (child.name?.startsWith('wielded_') && typeof child.userData?.wieldedGuid === 'number') out.push(child);
    }
  }
}

interface Tracked { mesh: THREE.Object3D; holder: THREE.Object3D; light: WorldLight }

const tmpV = new THREE.Vector3();

export class WeaponLightTracker {
  private tracked: Tracked[] = [];
  /** The light of each glowing missile in flight, by guid (reused frame to frame; dropped when it lands or is deleted). */
  private readonly missileLights = new Map<number, WorldLight>();
  private readonly missileSeen = new Set<number>();
  private lastScan = -Infinity;
  /** Scratch reused by every scan. */
  private readonly holders: THREE.Object3D[] = [];
  private readonly held: THREE.Object3D[] = [];
  private readonly heldBy: THREE.Object3D[] = [];

  /** How many glowing weapons were found by the last scan, plus the glowing missiles in flight. */
  get count(): number { return this.tracked.length + this.missileLights.size; }

  /** Forget the weapons (lights off, or back to Classic). The next `collect` scans again. */
  reset(): void {
    this.tracked = [];
    this.missileLights.clear();
    this.lastScan = -Infinity;
    glowScanId++;
  }

  /**
   * Look for glowing wielded items now. The guid lookup over the server objects is built only when a
   * wielded item was found (most scans, with nobody holding anything near, build nothing).
   */
  scan(env: GfxWorldEnv): void {
    const holders = this.holders, held = this.held, heldBy = this.heldBy;
    holders.length = 0; held.length = 0; heldBy.length = 0;
    for (const o of env.serverObjects() as Iterable<ServerObjectLike>) if (o.mesh) holders.push(o.mesh);
    const player = env.playerRoot();
    if (player && !holders.includes(player)) holders.push(player);
    for (const holder of holders) {
      const before = held.length;
      wieldedUnder(holder, held);
      for (let i = before; i < held.length; i++) heldBy.push(holder);
    }
    if (held.length === 0) {
      if (this.tracked.length) this.tracked = [];
      glowScanId++;
      holders.length = 0;
      return;
    }
    const byGuid = new Map<number, ServerObjectLike>();
    for (const o of env.serverObjects() as Iterable<ServerObjectLike>) byGuid.set(o.guid, o);
    const found: Tracked[] = [];
    for (let i = 0; i < held.length; i++) {
      const mesh = held[i];
      const guid = mesh.userData.wieldedGuid as number;
      const c = elementLightColor(weaponUiEffects(guid, env, byGuid.get(guid)));
      if (c) {
        found.push({
          mesh, holder: heldBy[i],
          light: { x: 0, y: 0, z: 0, r: c[0] * WEAPON_INTENSITY, g: c[1] * WEAPON_INTENSITY, b: c[2] * WEAPON_INTENSITY, range: WEAPON_RANGE, w: 1 },
        });
      }
    }
    this.tracked = found;
    glowScanId++;
    for (const t of found) (t.holder as GlowStamped)[GLOW_SCAN] = glowScanId;
    holders.length = 0; held.length = 0; heldBy.length = 0;
  }

  /**
   * Offer this frame's weapon lights (world space) to `sink`, scanning first when WEAPON_SCAN_FRAMES
   * have passed since the last scan. A weapon no longer held, or whose holder is hidden or out of the
   * scene, gives no light. Each weapon's light object is reused frame to frame (moved in place).
   */
  collect(env: GfxWorldEnv, frame: number, sink: { push(l: WorldLight): unknown }): void {
    if (frame - this.lastScan >= WEAPON_SCAN_FRAMES || frame < this.lastScan) {
      this.scan(env);
      this.lastScan = frame;
    }
    for (const t of this.tracked) {
      const part = t.mesh.parent;
      // A holder hidden for this draw only because it is off screen (dreamweave/perf/offscreenObjects.ts) still lights what is on screen.
      if (!part || part.parent !== t.holder || !t.holder.parent || !(t.holder.visible || isOffscreenHidden(t.holder)) || !t.mesh.visible) continue;
      t.mesh.updateWorldMatrix(true, false);
      tmpV.set(WEAPON_LIGHT_OFFSET.x, WEAPON_LIGHT_OFFSET.y, WEAPON_LIGHT_OFFSET.z).applyMatrix4(t.mesh.matrixWorld);
      t.light.x = tmpV.x; t.light.y = tmpV.y; t.light.z = tmpV.z;
      sink.push(t.light);
    }
    this.collectMissiles(env, sink);
  }

  /**
   * Offer a light for each glowing missile in flight, at its origin. Read every frame (the set is the few
   * projectiles the object manager is flying), a missile out of the scene or hidden gives none, and the light of one
   * that is gone is forgotten.
   */
  private collectMissiles(env: GfxWorldEnv, sink: { push(l: WorldLight): unknown }): void {
    const seen = this.missileSeen;
    seen.clear();
    for (const o of env.liveProjectiles() as Iterable<ServerObjectLike>) {
      const mesh = o.mesh;
      if (!mesh || !mesh.parent || !(mesh.visible || isOffscreenHidden(mesh))) continue;
      const c = elementLightColor(o.uiEffects ?? o.wireUiEffects);
      if (!c) continue;
      let light = this.missileLights.get(o.guid);
      if (!light) {
        light = { x: 0, y: 0, z: 0, r: c[0] * WEAPON_INTENSITY, g: c[1] * WEAPON_INTENSITY, b: c[2] * WEAPON_INTENSITY, range: WEAPON_RANGE, w: 1 };
        this.missileLights.set(o.guid, light);
      }
      seen.add(o.guid);
      mesh.updateWorldMatrix(true, false);
      tmpV.setFromMatrixPosition(mesh.matrixWorld);
      light.x = tmpV.x; light.y = tmpV.y; light.z = tmpV.z;
      sink.push(light);
    }
    if (this.missileLights.size !== seen.size) {
      for (const guid of this.missileLights.keys()) if (!seen.has(guid)) this.missileLights.delete(guid);
    }
  }
}

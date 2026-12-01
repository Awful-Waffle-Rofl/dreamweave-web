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
 * UiEffects: the player's own equipment list first (it is what the player's item panel shows), then the
 * item's server-object mirror (`uiEffects`, set by updates), then what CreateObject sent (`wireUiEffects`).
 */
import * as THREE from 'three';
import type { GfxWorldEnv } from '../env.js';
import type { WorldLight } from './staticLights.js';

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

interface Tracked { mesh: THREE.Object3D; holder: THREE.Object3D; r: number; g: number; b: number }

const tmpV = new THREE.Vector3();

export class WeaponLightTracker {
  private tracked: Tracked[] = [];
  private lastScan = -Infinity;

  /** How many glowing weapons were found by the last scan. */
  get count(): number { return this.tracked.length; }

  /** Forget the weapons (lights off, or back to Classic). The next `collect` scans again. */
  reset(): void {
    this.tracked = [];
    this.lastScan = -Infinity;
  }

  /** Look for glowing wielded items now. */
  scan(env: GfxWorldEnv): void {
    const byGuid = new Map<number, ServerObjectLike>();
    const holders: THREE.Object3D[] = [];
    for (const o of env.serverObjects() as Iterable<ServerObjectLike>) {
      byGuid.set(o.guid, o);
      if (o.mesh) holders.push(o.mesh);
    }
    const player = env.playerRoot();
    if (player && !holders.includes(player)) holders.push(player);
    const found: Tracked[] = [];
    const held: THREE.Object3D[] = [];
    for (const holder of holders) {
      held.length = 0;
      wieldedUnder(holder, held);
      for (const mesh of held) {
        const guid = mesh.userData.wieldedGuid as number;
        const c = elementLightColor(weaponUiEffects(guid, env, byGuid.get(guid)));
        if (c) found.push({ mesh, holder, r: c[0] * WEAPON_INTENSITY, g: c[1] * WEAPON_INTENSITY, b: c[2] * WEAPON_INTENSITY });
      }
    }
    this.tracked = found;
  }

  /**
   * Append this frame's weapon lights to `out` (world space), scanning first when WEAPON_SCAN_FRAMES
   * have passed since the last scan. A weapon no longer held, or whose holder is hidden or out of the
   * scene, gives no light.
   */
  collect(env: GfxWorldEnv, frame: number, out: WorldLight[]): void {
    if (frame - this.lastScan >= WEAPON_SCAN_FRAMES || frame < this.lastScan) {
      this.scan(env);
      this.lastScan = frame;
    }
    for (const t of this.tracked) {
      const part = t.mesh.parent;
      if (!part || part.parent !== t.holder || !t.holder.parent || !t.holder.visible || !t.mesh.visible) continue;
      t.mesh.updateWorldMatrix(true, false);
      tmpV.set(WEAPON_LIGHT_OFFSET.x, WEAPON_LIGHT_OFFSET.y, WEAPON_LIGHT_OFFSET.z).applyMatrix4(t.mesh.matrixWorld);
      out.push({ x: tmpV.x, y: tmpV.y, z: tmpV.z, r: t.r, g: t.g, b: t.b, range: WEAPON_RANGE, w: 1 });
    }
  }
}

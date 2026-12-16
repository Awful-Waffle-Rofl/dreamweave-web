/**
 * Texture scroll of a Setup's DefaultScript (retail `CPhysicsObj::InitDefaults @ 005139d0` plays it for every physics object, a DAT static included).
 *
 * A PhysicsScript's TextureVelocity hook (`TextureVelocityHook::Execute @ 00526fb0` -> `CPartArray::SetTextureVelocityInternal @ 00518cb0`) gives every part's GfxObj the velocity, a
 * TextureVelocityPart hook (`@ 00526f50` -> `SetPartTextureVelocity`) one part's: `CPhysics::AddGfxVelocity @ 00509b60` SETS the velocity (it is never added to), and
 * `UpdateTexVelocity @ 00509820` advances the offset by velocity * dt, so a part scrolls at that velocity in uv units per second. Eleven shipped scripts carry the hook (lava and magma
 * floors, portal tiles, weeping black glass, acid, the Matron's lava flow), all of them a Setup's DefaultScript, all firing once at 1 s with a velocity that is never changed or stopped.
 *
 * A DAT static (a landblock object, a cell stab) has no host object a script can write to, so acgl2 reads the Setup's DefaultScript itself and files each part with its velocity
 * (`World.addObject`'s `uvVel`): the shader integrates it against the frame time, no per-frame call. A server object's scrolls are the host's: its script player writes the velocity
 * its hooks set (`ServerObjects.setUvVelocity`). This module is the one reading of the script's hooks.
 */
import { AnimationHookType, type TextureVelocityHookData, type TextureVelocityPartHookData } from '@ac/dat-parser/file-types/AnimationHook.js';
import type { PhysicsScript } from '@ac/dat-parser/file-types/PhysicsScript.js';

/**
 * The velocities `script` leaves on a Setup of `partCount` parts, as (u, v) pairs by SETUP part index (`ObjectPart.index`), or null when no part ends up scrolling. The hooks are taken in
 * start-time order (equal times keep the script's order) and each SETS the velocity of the parts it names, so the last one wins; a (0, 0) hook removes the entry (retail
 * `AddGfxVelocity`).
 */
export function scriptScrollVelocities(script: PhysicsScript | null, partCount: number): Float32Array | null {
  if (!script || partCount <= 0) return null;
  const steps = script.steps.map((s, i) => ({ s, i })).filter((e) => e.s.hook !== null).sort((a, b) => a.s.startTime - b.s.startTime || a.i - b.i);
  let out: Float32Array | null = null;
  const set = (part: number, u: number, v: number): void => {
    if (part < 0 || part >= partCount) return;
    if (out === null) out = new Float32Array(partCount * 2);
    out[part * 2] = u; out[part * 2 + 1] = v;
  };
  for (const { s } of steps) {
    const h = s.hook!;
    if (h.hookType === AnimationHookType.TextureVelocity) {
      const d = h as TextureVelocityHookData;
      for (let p = 0; p < partCount; p++) set(p, d.uSpeed, d.vSpeed);
    } else if (h.hookType === AnimationHookType.TextureVelocityPart) {
      const d = h as TextureVelocityPartHookData;
      set(d.partIndex, d.uSpeed, d.vSpeed);
    }
  }
  if (out === null) return null;
  const o: Float32Array = out;
  for (let i = 0; i < o.length; i++) if (o[i] !== 0) return o;
  return null;
}

/**
 * The period (seconds) the host wraps the frame time at (`FrameInput.timeSec`), so a scrolling surface never loses float32 precision to a large clock. The wrap is invisible when
 * velocity * period is a whole number of uv units for every velocity in use: the shipped ones are 0.03, 0.05 and 0.1 (x 10000 = 300, 500 and 1000), and any velocity of at most four decimals
 * divides it. A texture repeats at every whole uv unit.
 */
export const TEXTURE_SCROLL_PERIOD_S = 10000;

/** The UV offset the shaders add for velocity `v` (uv units per second) at frame time `timeSec`: `v * time` in float32, as the vertex stage computes it (`(surface + part velocity) * Frame.fogParams.w`). */
export function scrollOffset(v: number, timeSec: number): number {
  return Math.fround(Math.fround(v) * Math.fround(timeSec));
}

/**
 * The contact shadow record (Enhanced V3): this frame's list of ground ellipses for acgl2's contact (blob) shadows (packages/acgl2/src/world/ContactShadows.ts), as three-free data.
 * The host's contact shadow hook (dreamweave/acgl2/contactShadowHost.ts) WRITES it once per frame, before the world draw; acgl2's frame input
 * (dreamweave/acgl2/frameInput.ts) READS it into `FrameInput.contactShadows` while `active`. The record is structurally what acgl2's `ContactShadowInput` takes.
 *
 * Per instance, CONTACT_SHADOW_FLOATS doubles in `data`: the ellipse's centre on the ground (x, y, z), its first semi-axis VECTOR (x, y, z), its second semi-axis vector (x, y, z) and its
 * opacity 0..1 (before acgl2's fade with distance). World metres, the renderer's Y-up frame. The two vectors are 3-D so the host can lay the quad in the slope under the creature.
 *
 * Imports nothing: tools/check-acgl2-boundary.ts and tests/verify-world-geom-records-three-free.ts keep three out of this directory. No allocation after construction.
 */

/** Instances a frame lists (acgl2's pass holds the same number; a test pins them equal). */
export const CONTACT_SHADOW_MAX = 64;
/** Doubles per instance: centre xyz, semi-axis a xyz, semi-axis b xyz, opacity. */
export const CONTACT_SHADOW_FLOATS = 10;

/** The darkest a contact shadow gets (opacity at the ellipse's centre, on the ground, in full view). */
export const CONTACT_SHADOW_OPACITY = 0.42;
/** The height above the ground (metres) a shadow keeps its full strength up to, and the height it is gone at (smoothstep between). A jump or a flyer's hover fades it. */
export const CONTACT_FADE_HEIGHT_FULL = 0.35;
export const CONTACT_FADE_HEIGHT_GONE = 2.5;
/** How much smaller the ellipse is once the object is fully faded out by height (it shrinks as it rises: 1 - this). */
export const CONTACT_SHRINK_AT_GONE = 0.3;

/** 1 on the ground, easing to 0 by CONTACT_FADE_HEIGHT_GONE: the factor on opacity for an object `h` metres above the ground (negative or NaN h reads as 0). */
export function contactHeightFade(h: number): number {
  if (!(h > CONTACT_FADE_HEIGHT_FULL)) return 1;
  if (h >= CONTACT_FADE_HEIGHT_GONE) return 0;
  const t = (h - CONTACT_FADE_HEIGHT_FULL) / (CONTACT_FADE_HEIGHT_GONE - CONTACT_FADE_HEIGHT_FULL);
  return 1 - t * t * (3 - 2 * t);
}

export class ContactShadowRecord {
  /** True while this frame's list is for acgl2 to draw (the host sets it with the list, clears it in the frame's `after`). */
  active = false;
  /** Instances in `data`. */
  count = 0;
  readonly data = new Float64Array(CONTACT_SHADOW_MAX * CONTACT_SHADOW_FLOATS);

  /** Start a list. */
  begin(): void { this.count = 0; this.active = false; }

  /** Append an instance; false when the list is full (nothing is written). */
  push(cx: number, cy: number, cz: number, ax: number, ay: number, az: number, bx: number, by: number, bz: number, opacity: number): boolean {
    if (this.count >= CONTACT_SHADOW_MAX) return false;
    const o = this.count * CONTACT_SHADOW_FLOATS, d = this.data;
    d[o] = cx; d[o + 1] = cy; d[o + 2] = cz;
    d[o + 3] = ax; d[o + 4] = ay; d[o + 5] = az;
    d[o + 6] = bx; d[o + 7] = by; d[o + 8] = bz;
    d[o + 9] = opacity;
    this.count++;
    return true;
  }

  /** Drop the list (the frame is spent). */
  clear(): void { this.count = 0; this.active = false; }
}

/** The shared record the contact shadow hook writes and acgl2's frame input reads. */
export const contactShadowRecord = new ContactShadowRecord();

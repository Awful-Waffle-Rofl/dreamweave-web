/**
 * C5c: the scenarios of tests/verify-acgl2-held-effects.ts and of the golden generator tools/c5c-held-effects-golden-gen.ts.txt.
 *
 * A held item's PhysicsScript restyles it: a fade (Transparent), a fade of one part (TransparentPart), a glow (Luminous, LuminousPart) and a dimming (Diffuse, DiffusePart). Before
 * C1b-3d-3 the copy was a three node tree and the script player wrote those on the NODE (`setObjectTranslucency`, `setPartTranslucency`, `setPartMaterialValue`), which mirrored them into
 * the copy's record; the golden values are what that old path left in the record. This file is plain data, no three: the generator drives the OLD rig with it, the test drives the NEW one.
 */

/** The item: three parts, the item's own translucency (a Crystal Caul orb at 0.5). */
export const ITEM_PART_COUNT = 3;
export const ITEM_FLOOR = 0.5;

export interface HeldEffectsScenario {
  name: string;
  /** The script's hooks at their start times (an `AnimationHook` each: plain data). */
  steps: ReadonlyArray<{ startTime: number; hook: Record<string, unknown> }>;
  /** The object clock (s) the record is read at, ascending: the player is updated by the difference before each read. */
  samples: readonly number[];
}

/** AnimationHookType numbers are not imported (this file stays three-free and dat-parser-free): the caller maps these names. */
export const SCENARIOS: readonly HeldEffectsScenario[] = [
  {
    // The Create script's fade-in (0x33000232: translucency 1 -> 0 over 1 s) on an item whose own translucency is 0.5: the floor clamps it.
    name: 'fade-in-over-the-floor',
    steps: [{ startTime: 0, hook: { type: 'Transparent', start: 1, end: 0, time: 1 } }],
    samples: [0, 0.25, 0.5, 0.75, 1, 1.5],
  },
  {
    // One part fades out to nothing (translucency 1: the part's no-draw bit) and a second one comes back.
    name: 'one-part-fades-out-and-back',
    steps: [
      { startTime: 0, hook: { type: 'TransparentPart', part: 1, start: 0.5, end: 1, time: 0.5 } },
      { startTime: 0.75, hook: { type: 'TransparentPart', part: 1, start: 1, end: 0.25, time: 0.5 } },
      { startTime: 0, hook: { type: 'TransparentPart', part: 2, start: 0.5, end: 0.75, time: 1 } },
    ],
    samples: [0, 0.25, 0.5, 0.6, 0.8, 1, 1.25, 1.5],
  },
  {
    // A glow (the whole item) with one part glowing harder, and a dimming of the item with one part's own.
    name: 'glow-and-dim',
    steps: [
      { startTime: 0, hook: { type: 'Luminous', start: 0, end: 1, time: 0.5 } },
      { startTime: 0, hook: { type: 'LuminousPart', part: 2, start: 0.25, end: 0.75, time: 1 } },
      { startTime: 0.25, hook: { type: 'Diffuse', start: 1, end: 0.3, time: 0.5 } },
      { startTime: 0.5, hook: { type: 'DiffusePart', part: 0, start: 0.3, end: 1, time: 0.5 } },
    ],
    samples: [0, 0.125, 0.25, 0.5, 0.75, 1, 1.5],
  },
  {
    // A fade of the whole item AFTER a part was faded on its own: the object value reaches every part again (CPhysicsObj::SetTranslucencyInternal hands it to each).
    name: 'part-then-whole',
    steps: [
      { startTime: 0, hook: { type: 'TransparentPart', part: 0, start: 0.5, end: 1, time: 0.25 } },
      { startTime: 0.5, hook: { type: 'Transparent', start: 0.75, end: 0.5, time: 0.5 } },
    ],
    samples: [0, 0.25, 0.4, 0.5, 0.75, 1, 1.25],
  },
];

/** What the feed reads of a copy, as the effective state (the same shape from the old node rig and the new record): the object's live translucency and each part's. */
export interface EffectiveState {
  live: number;
  parts: Array<{ t: number; lum: number | null; dif: number | null }>;
}

/**
 * The copy record as the object feed reads it: a part with no slot (a copy no script has touched) draws at the object's translucency with no luminosity or diffusion; a hidden or
 * undrawn part is translucency 1. Millionths and float32 as the record stores them. `floor` is the item's own translucency (what a record nobody wrote draws at).
 */
export function effectiveOf(rec: {
  partCount: number; liveTranslucency: number; partLive: ArrayLike<number>; partHidden: ArrayLike<number>; undrawnKids: ArrayLike<number>;
  translucencyQ: ArrayLike<number>; luminous: ArrayLike<number>; diffuse: ArrayLike<number>;
}, floor: number, parts: number): EffectiveState {
  const live = rec.liveTranslucency === rec.liveTranslucency ? rec.liveTranslucency : floor;
  const out: EffectiveState = { live: Math.round(live * 1e6) / 1e6, parts: [] };
  for (let i = 0; i < parts; i++) {
    if (i < rec.partCount && rec.partLive[i] !== 0) {
      const t = rec.partHidden[i] !== 0 || rec.undrawnKids[i] !== 0 ? 1 : rec.translucencyQ[i] / 1e6;
      const l = rec.luminous[i], d = rec.diffuse[i];
      out.parts.push({ t, lum: l === l ? l : null, dif: d === d ? d : null });
    } else {
      out.parts.push({ t: Math.round(live * 1e6) / 1e6, lum: null, dif: null });
    }
  }
  return out;
}

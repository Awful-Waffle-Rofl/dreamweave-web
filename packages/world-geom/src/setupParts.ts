/**
 * Which parts of a Setup get built, and with what: SetupModelRenderer.buildSetupMesh's per-part decisions, three-free. The
 * three.js renderer builds meshes from the result; the acgl2 renderer (creatures and players) builds its draw items from it.
 *
 * For each Setup part, in placement order: the GfxObj it uses (the Setup's, or the ObjDesc's AnimPartChange replacement), the
 * texture changes that apply to that part alone (TextureMapChange carries a part index), its placement frame and default
 * scale (AC axes, model-local), its degrade chain, and whether it is elided - a part that can never draw (DegradeLod.neverDrawn:
 * a human's 17 placeholder parts of GfxObj 0x010001EC) is recorded, not built (ElidedParts, `?elideparts=`).
 */
import type { SetupModel } from '@ac/dat-parser/file-types/SetupModel.js';
import type { Frame } from '@ac/dat-parser/file-types/Frame.js';
import type { DegradeChain } from './degrade.js';
import { getPartPlacements, PLACEMENT_RESTING } from './SetupModelGroup.js';

/** What the part resolution reads of a Setup (a SetupModel, or any object with these fields). */
export type SetupPartsSource = Pick<SetupModel, 'parts' | 'placementFrames' | 'defaultScale' | 'parentIndex' | 'holdingLocations' | 'connectionPoints'> & {
  /** The Setup's LightInfo (A3.4: the lights an object carries); optional because the part resolvers do not read it. Typed from `SetupModel`, so a rename there fails the build. */
  lights?: SetupModel['lights'];
};

/** An ObjDesc's changes to a Setup's parts. */
export interface SetupPartOverrides {
  /** AnimPartChange: part index to the replacement GfxObj id. */
  partChanges?: Map<number, number>;
  /** TextureMapChange: part index to (old SurfaceTexture id to new). A change applies to its own part only. */
  perPartTextureOverrides?: Map<number, Map<number, number>>;
}

/** The degrade system as the part resolution uses it (DegradeLod implements it). */
export interface SetupPartsDegrade {
  /** Whether a part built from this GfxObj can never draw at any distance. */
  neverDrawn(gfxObjId: number): boolean;
  /** CPhysicsPart::LoadGfxObjArray: the GfxObj's degrade chain, or null when it has none. */
  chainFor(gfxObjId: number): DegradeChain | null;
}

/** One resolved part. */
export interface ResolvedSetupPart {
  partIndex: number;
  /** The GfxObj the part is built from: the ObjDesc's replacement when it has one. */
  gfxObjId: number;
  /** This part's texture changes (old SurfaceTexture id to new), or undefined when it has none. Kept on elided parts too; they are never applied. */
  texOverrides: Map<number, number> | undefined;
  /** True when the part is dormant: recorded, not built. */
  elided: boolean;
  /** The part's degrade chain (null: none, or no degrade system given). The three.js renderer ignores it (DegradeLod.attachPart resolves its own); it is here for the acgl2 consumer. */
  chain: DegradeChain | null;
  /** The placement frame (AC axes, model-local; identity when the Setup has none for this part). */
  frame: Frame;
  /** The Setup's default scale for the part (AC axes), or undefined for unscaled. */
  scale: { x: number; y: number; z: number } | undefined;
}

/**
 * The part indices the Setup hangs something on: a held item attaches by holding location (main.ts attachWieldedToCreature)
 * and a connection point is the same kind of anchor. Such a part is never elided: 380 holding or connection points in the dat
 * sit on a never-drawn part (setup 0x020006a3's hands, for one).
 */
export function anchoredPartIndices(setup: Pick<SetupModel, 'holdingLocations' | 'connectionPoints'>): Set<number> {
  const anchored = new Set<number>();
  for (const loc of setup.holdingLocations.values()) anchored.add(loc.partId);
  for (const loc of setup.connectionPoints.values()) anchored.add(loc.partId);
  return anchored;
}

/**
 * Resolve every part of `setup` at `placementKey` (a missing key falls back to Default, as getPartPlacements does).
 *
 * Elision needs both a degrade system and `elideNeverDrawn`: a part is elided when it is not anchored (anchoredPartIndices)
 * and `degrade.neverDrawn` says its EFFECTIVE GfxObj never draws, so a placeholder an ObjDesc swaps for a real part is built.
 * With `degrade` null nothing is elided and every `chain` is null.
 */
export function resolveSetupParts(
  setup: SetupPartsSource,
  placementKey: number = PLACEMENT_RESTING,
  overrides: SetupPartOverrides = {},
  degrade: SetupPartsDegrade | null = null,
  elideNeverDrawn = false,
): ResolvedSetupPart[] {
  const anchored = elideNeverDrawn && degrade ? anchoredPartIndices(setup) : null;
  const out: ResolvedSetupPart[] = [];
  for (const placement of getPartPlacements(setup, placementKey)) {
    // AnimPartChange: a replacement GfxObj for this part.
    const gfxObjId = overrides.partChanges?.get(placement.partIndex) ?? placement.gfxObjId;
    out.push({
      partIndex: placement.partIndex,
      gfxObjId,
      // Per part only (per ACE/ACViewer behavior): a TextureMapChange carries its part index.
      texOverrides: overrides.perPartTextureOverrides?.get(placement.partIndex),
      elided: anchored !== null && !anchored.has(placement.partIndex) && degrade!.neverDrawn(gfxObjId),
      chain: degrade ? degrade.chainFor(gfxObjId) : null,
      frame: placement.frame,
      scale: placement.scale,
    });
  }
  return out;
}

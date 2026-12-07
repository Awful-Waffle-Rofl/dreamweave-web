import * as THREE from 'three';
import type { DatDatabase } from '@ac/dat-parser/DatDatabase.js';
import { DatReader } from '@ac/dat-parser/DatReader.js';
import { SetupModel } from '@ac/dat-parser/file-types/SetupModel.js';
import { Animation } from '@ac/dat-parser/file-types/Animation.js';
import type { ModelRenderer } from './ModelRenderer.js';
import { OBJECT_BUILD_SIG_KEY } from './MaterialFactory.js';
import { disposeOwnedMaterials } from './MaterialOwnership.js';
import { INVALID_DID, type DegradeLod } from './DegradeLod.js';
import { getPartPlacements, PLACEMENT_RESTING } from './SetupModelGroup.js';
import { LruMap } from '../utils/LruMap.js';
import { wavePrefetch } from '../audio/WavePrefetch.js';
import { elidePart, elidedPartIndices, elidedPartOf } from './ElidedParts.js';

/**
 * SetupModelRenderer — assembles multi-part SetupModel into Three.js Group.
 * Loads SetupModel from portal.dat, creates child GfxObj meshes per part,
 * positions them using placement frames and parent hierarchy.
 */
/** A placement frame on a part mesh (AC Z-up to Three.js Y-up: swap Y and Z). */
function poseSetupPart(part: THREE.Object3D, frame: { origin: { x: number; y: number; z: number }; orientation: { w: number; x: number; y: number; z: number } }): void {
  part.position.set(frame.origin.x, frame.origin.z, frame.origin.y);
  part.quaternion.set(-frame.orientation.x, -frame.orientation.z, -frame.orientation.y, frame.orientation.w);
}

/** Scratch node buildSetupMesh poses a dormant part's placement on (poseSetupPart's maths, no allocation per part). */
const dormantScratch = new THREE.Object3D();

/**
 * A transform-only anchor (a batched static's DefaultScript, EnvCellRenderer / LandblockObjectStreamer) has no
 * `part_N` nodes, so an emitter whose CreateParticle hook names a part (PhysicsScriptPlayer.emitterParentNode)
 * fell back to the anchor's own frame and lost the part's placement: a Setup whose part rests above the object
 * origin drew its flames that far low (the Viamont Staging Area chandeliers, Setup 0x02000b50: part 0 rests 1.77 m
 * up, its six candle hooks sit 1.33 m below the part). Retail's ParticleEmitter::SetParenting @ 0051c190 rides the
 * CPhysicsPart, which sits at the placement frame.
 *
 * Record the Setup's Resting placement of every part that is not at the object origin as a dormant part
 * (ElidedParts): the node is built only if an emitter asks for it (partOrMaterialize), so an anchor whose script
 * names no part, or a part at the origin (every one-part pine), costs nothing and keeps the anchor as the frame.
 * Returns how many parts were recorded.
 */
export function recordAnchorParts(anchor: THREE.Object3D, setup: Pick<SetupModel, 'parts' | 'placementFrames' | 'defaultScale' | 'parentIndex'>): number {
  let recorded = 0;
  for (const placement of getPartPlacements(setup)) {
    const o = placement.frame.origin, q = placement.frame.orientation;
    if (o.x === 0 && o.y === 0 && o.z === 0 && q.x === 0 && q.y === 0 && q.z === 0 && q.w === 1) continue;
    poseSetupPart(dormantScratch, placement.frame);
    dormantScratch.scale.set(1, 1, 1);
    if (placement.scale) dormantScratch.scale.set(placement.scale.x, placement.scale.z, placement.scale.y);
    elidePart(anchor, placement.partIndex, {
      gfxObjId: placement.gfxObjId,
      position: dormantScratch.position.clone(),
      quaternion: dormantScratch.quaternion.clone(),
      scale: placement.scale ? dormantScratch.scale.clone() : null,
    });
    recorded++;
  }
  return recorded;
}

export class SetupModelRenderer {
  private portalDb: DatDatabase;
  private modelRenderer: ModelRenderer;
  // ASSESS: bounded leak backstop (fresh-eyes audit 2026-06-10). Parsed
  // SetupModels are small plain objects (a few KB); 2048 exceeds the distinct
  // creature/object models a long session touches, and a miss just re-parses
  // from the in-memory portal DAT. No disposal needed on evict — pure data.
  private setupCache = new LruMap<number, SetupModel>(2048);
  /** Parsed Setup DefaultAnimations (DAT statics' loops; StaticAnimationDriver). */
  private animationCache = new LruMap<number, Animation>(512);
  /** CORE.17.h.g.c.c — retail's per-part degrade (LOD) system; parts of
   *  every setup built here register with it (CPhysicsPart::SetPart →
   *  LoadGfxObjArray). Null = every part draws its level 0 only. */
  private degradeLod: DegradeLod | null = null;
  /** PERF.lod-material-share - each built object's DegradeLod-registered parts: the GfxObj and the level mesh builder (buildDegradeLevel). */
  private readonly lodParts = new WeakMap<THREE.Group, Map<number, { gfxObjId: number; create: (levelId: number) => THREE.Object3D | null }>>();

  constructor(portalDb: DatDatabase, modelRenderer: ModelRenderer) {
    this.portalDb = portalDb;
    this.modelRenderer = modelRenderer;
  }

  /** Wire the degrade system (main.ts) — parts built afterwards get LOD chains. */
  setDegradeLod(lod: DegradeLod | null): void {
    this.degradeLod = lod;
  }

  /**
   * Load and parse a SetupModel from portal.dat.
   */
  loadSetupModel(setupId: number): SetupModel | null {
    const cached = this.setupCache.get(setupId);
    if (cached) return cached;

    const data = this.portalDb.getFileData(setupId);
    if (!data) return null;

    const setup = new SetupModel(new DatReader(data));
    this.setupCache.set(setupId, setup);
    return setup;
  }

  /** Load and parse an Animation (0x03…) from portal.dat; null when not readable (not cached). */
  loadAnimation(animId: number): Animation | null {
    const cached = this.animationCache.get(animId);
    if (cached) return cached;
    const data = this.portalDb.getFileData(animId);
    if (!data) return null;
    const anim = new Animation(new DatReader(data));
    this.animationCache.set(animId, anim);
    wavePrefetch().hooks(anim.partFrames); // SOUND.wave-precache
    return anim;
  }

  /**
   * Create a Three.js Group from a SetupModel ID.
   * Each part is a child GfxObj mesh positioned using placement frames.
   * Parts are assembled into a parent-child hierarchy if parentIndex exists.
   */
  createSetupMesh(setupId: number, placementKey: number = PLACEMENT_RESTING, buildingPass = false): THREE.Group | null {
    return this.createSetupMeshWithOverrides(setupId, placementKey, undefined, undefined, undefined, buildingPass);
  }

  /**
   * Create a setup mesh with ObjDesc-style overrides for character rendering.
   * partChanges: maps part index → replacement GfxObj ID
   * perPartTextureOverrides: maps part index → (old SurfaceTexture ID → new SurfaceTexture ID)
   *   In AC, each TextureMapChange has a partIndex — texture swaps only apply to that specific part.
   * paletteColors: composite palette for palette-indexed textures (applied globally to all parts)
   */
  createSetupMeshWithOverrides(
    setupId: number,
    placementKey: number = PLACEMENT_RESTING,
    partChanges?: Map<number, number>,
    perPartTextureOverrides?: Map<number, Map<number, number>>,
    paletteColors?: number[],
    /** A LandBlockInfo building's parts (ModelRenderer.createMesh `buildingPass`). */
    buildingPass = false,
    /** DreamWeave perf (ModelRenderer.createMesh `oneProgram`): a server object's opaque double-sided parts draw FrontSide. */
    oneProgram = false,
    /** DreamWeave perf (ElidedParts, `?elideparts=`): a server object's never-drawn placeholder parts stay out of the scene graph. */
    elideNeverDrawn = false,
  ): THREE.Group | null {
    // PERF.override-material-share — one object build: an object identical to
    // an earlier one (same override materials in the same order) draws that
    // object's materials, part for part (MaterialFactory.endObjectBuild).
    const factory = (this.modelRenderer as Partial<ModelRenderer>).factory;
    if ((!perPartTextureOverrides && !paletteColors) || !factory) return this.buildSetupMesh(setupId, placementKey, partChanges, perPartTextureOverrides, paletteColors, buildingPass, oneProgram, elideNeverDrawn);
    factory.beginObjectBuild();
    let group: THREE.Group | null = null;
    try {
      group = this.buildSetupMesh(setupId, placementKey, partChanges, perPartTextureOverrides, paletteColors, buildingPass, oneProgram, elideNeverDrawn);
    } finally {
      factory.endObjectBuild(group);
    }
    return group;
  }

  private buildSetupMesh(
    setupId: number,
    placementKey: number,
    partChanges: Map<number, number> | undefined,
    perPartTextureOverrides: Map<number, Map<number, number>> | undefined,
    paletteColors: number[] | undefined,
    buildingPass: boolean,
    oneProgram: boolean,
    elideNeverDrawn: boolean,
  ): THREE.Group | null {
    const setup = this.loadSetupModel(setupId);
    if (!setup || setup.parts.length === 0) return null;

    const placements = getPartPlacements(setup, placementKey);

    const group = new THREE.Group();
    group.name = `setup_${setupId.toString(16).padStart(8, '0')}`;

    // Create a Three.js Object3D for each part
    const partObjects: (THREE.Object3D | null)[] = [];

    // A part the setup hangs something on is never dormant: a held item attaches by holding location
    // (main.ts attachWieldedToCreature) and a connection point is the same kind of anchor. 380 holding or
    // connection points in the dat sit on a never-drawn part (setup 0x020006a3's hands, for one).
    let anchored: Set<number> | null = null;
    if (elideNeverDrawn && this.degradeLod) {
      anchored = new Set<number>();
      for (const loc of setup.holdingLocations.values()) anchored.add(loc.partId);
      for (const loc of setup.connectionPoints.values()) anchored.add(loc.partId);
    }

    for (const placement of placements) {
      // Check for part replacement via AnimPartChange
      const gfxObjId = partChanges?.get(placement.partIndex) ?? placement.gfxObjId;

      // ElidedParts: a part that can never draw (DegradeLod.neverDrawn) is recorded, not built. No mesh, no
      // DegradeLod registration, no node for the matrix walk; the node comes from materializePart if an emitter
      // needs it. The effective GfxObj decides: a placeholder an ObjDesc swaps for a real part is built.
      if (anchored && !anchored.has(placement.partIndex) && this.degradeLod!.neverDrawn(gfxObjId)) {
        poseSetupPart(dormantScratch, placement.frame);
        dormantScratch.scale.set(1, 1, 1);
        if (placement.scale) dormantScratch.scale.set(placement.scale.x, placement.scale.z, placement.scale.y);
        elidePart(group, placement.partIndex, {
          gfxObjId,
          position: dormantScratch.position.clone(),
          quaternion: dormantScratch.quaternion.clone(),
          scale: placement.scale ? dormantScratch.scale.clone() : null,
        });
        partObjects.push(null);
        continue;
      }

      // Get texture overrides for THIS specific part only (per ACE/ACViewer behavior)
      const partTexOverrides = perPartTextureOverrides?.get(placement.partIndex);

      const partMesh = this.modelRenderer.createMesh(gfxObjId, partTexOverrides, paletteColors, buildingPass, oneProgram);

      if (!partMesh) {
        partObjects.push(null);
        continue;
      }

      partMesh.name = `part_${placement.partIndex}`;
      // The part's GfxObj — CPhysics::AddGfxVelocity keys texture scroll by it
      // (PhysicsScriptPlayer, DECOMP.texture-velocity-shared).
      partMesh.userData.gfxObjId = gfxObjId;

      // CORE.17.h.g.c.c — CPhysicsPart::LoadGfxObjArray: a part GfxObj with
      // a DIDDegrade draws one of its chain's GfxObjs by viewer distance;
      // the level meshes are built lazily with this part's overrides/palette
      // (the level GfxObjs list the identical surfaces as level 0).
      if (this.degradeLod) {
        const create = (levelId: number): THREE.Object3D | null =>
          this.modelRenderer.createMesh(levelId, partTexOverrides, paletteColors, buildingPass, oneProgram);
        let parts = this.lodParts.get(group);
        if (!parts) { parts = new Map(); this.lodParts.set(group, parts); }
        parts.set(placement.partIndex, { gfxObjId, create });
        this.degradeLod.attachPart(partMesh, gfxObjId,
          (levelId, level) => this.buildDegradeLevel(group, placement.partIndex, level, levelId, create));
      }

      poseSetupPart(partMesh, placement.frame);

      // Apply scale if present (swap Y↔Z)
      if (placement.scale) {
        partMesh.scale.set(placement.scale.x, placement.scale.z, placement.scale.y);
      }

      partObjects.push(partMesh);
    }

    // Add all parts directly to root group with absolute positions.
    // Placement frame positions are in model-local (absolute) space,
    // NOT relative to parent. Parent indices define animation hierarchy
    // (for bone-based animation), not spatial nesting.
    for (let i = 0; i < partObjects.length; i++) {
      const obj = partObjects[i];
      if (!obj) continue;
      group.add(obj);
    }

    return group;
  }

  /**
   * PERF.lod-material-share - a degrade level is built lazily, long after its object's build scope closed, so its
   * override materials used to be one fresh copy per level per object (MaterialFactory.getMaterial outside a scope).
   * An object whose build recorded a signature (OBJECT_BUILD_SIG_KEY, set once its build ends) builds the level
   * inside a scope tagged with that signature, the part and the level: identical objects then draw the same level
   * materials, part for part. The part index in the tag keeps two parts of one object on distinct materials (an
   * object's parts must not share one: three.js sorts opaque draws by material id first, so a shared material
   * reorders coplanar layers). An object with no signature (no overrides, or a build that met a DAT miss) builds
   * as before.
   *
   * Draw order: that same id sort means the ids of one object's level materials should ascend with the part index,
   * which is the order the level sets get when an object crosses all its parts in one pass. Parts cross at
   * different distances, so the first object of a family to reach level L could otherwise create part 1's set
   * before part 0's and hand every twin that order. So the ids follow part index for a family's first reach of a
   * level: the sets of ALL the family's parts at L are created in ascending part index (the other parts' meshes are
   * built only for their materials and dropped; each part builds its own mesh when it gets there, from the set).
   * That is all it promises: a set later swept (a warmed set no mesh uses goes with the periodic sweep) or missed
   * during the warm (a streamed DAT not resident yet) is rebuilt above the survivors, as on main, where each
   * object's order depended on its own crossing order too.
   */
  private buildDegradeLevel(group: THREE.Group, partIndex: number, level: number, levelId: number, create: (levelId: number) => THREE.Object3D | null): THREE.Object3D | null {
    const factory = (this.modelRenderer as Partial<ModelRenderer>).factory;
    const sig = group.userData[OBJECT_BUILD_SIG_KEY];
    if (!factory || typeof sig !== 'string') return create(levelId);
    const tagOf = (index: number, id: number): string => `${sig}\n#lod:${index}:${level}:${id.toString(16)}`;
    const scoped = (tag: string, make: () => THREE.Object3D | null): THREE.Object3D | null => {
      factory.beginObjectBuild(tag);
      let built: THREE.Object3D | null = null;
      try {
        built = make();
      } finally {
        factory.endObjectBuild(built);
      }
      return built;
    };
    const mine = tagOf(partIndex, levelId);
    const parts = this.lodParts.get(group);
    if (!this.degradeLod || !parts || factory.hasTaggedSet(mine)) return scoped(mine, () => create(levelId));
    // First reach of this level by the family: every part's set, in ascending part index, this part's real build in its place.
    let built: THREE.Object3D | null = null;
    for (const index of [...parts.keys()].sort((x, y) => x - y)) {
      if (index === partIndex) { built = scoped(mine, () => create(levelId)); continue; }
      const rec = parts.get(index)!;
      const id = this.degradeLod.chainFor(rec.gfxObjId)?.levelIds[level];
      if (id === undefined || id === INVALID_DID || factory.hasTaggedSet(tagOf(index, id))) continue;
      const warm = scoped(tagOf(index, id), () => rec.create(id));
      if (warm) warm.traverse(o => { if ((o as THREE.Mesh).isMesh) disposeOwnedMaterials((o as THREE.Mesh).material); });
    }
    return built;
  }

  /**
   * ElidedParts: give `target` (an Object3D.clone of `source`, which carries no dormant records) the parts `source` holds
   * dormant, built in full. Retail's CPartArray::GetBoundingBox (@ 00518ef0) grows its box over every non-null part
   * whatever it draws, and the examine figure frames itself from that box, so a figure cloned from an elided mesh must
   * hold the same parts the old build had (the examine camera for setup 0x02000d7d moves 1.57 m without them). The
   * part is not registered with DegradeLod and draws nothing (it never could); the figure's poser poses it like any
   * `part_N`.
   */
  restoreDormantParts(source: THREE.Object3D, target: THREE.Object3D): number {
    let restored = 0;
    for (const index of elidedPartIndices(source)) {
      const rec = elidedPartOf(source, index);
      if (!rec || target.getObjectByName(`part_${index}`)) continue;
      const part = this.modelRenderer.createMesh(rec.gfxObjId);
      if (!part) continue;
      part.name = `part_${index}`;
      part.userData.gfxObjId = rec.gfxObjId;
      part.position.copy(rec.position);
      part.quaternion.copy(rec.quaternion);
      if (rec.scale) part.scale.copy(rec.scale);
      target.add(part);
      restored++;
    }
    return restored;
  }

  /**
   * CPhysicsObj::SetPlacementFrame on a built setup mesh: every part moves to
   * the placement's frame (a missing placement falls back to Default, as
   * getPartPlacements does). Parts are found by their `part_<index>` names.
   */
  posePlacement(group: THREE.Object3D, setupId: number, placementKey: number): boolean {
    const setup = this.loadSetupModel(setupId);
    if (!setup) return false;
    for (const placement of getPartPlacements(setup, placementKey)) {
      const part = group.getObjectByName(`part_${placement.partIndex}`);
      if (part && part.parent === group) { poseSetupPart(part, placement.frame); continue; }
      // A dormant part holds the pose a later materializePart starts from.
      const rec = elidedPartOf(group, placement.partIndex);
      if (rec) {
        poseSetupPart(dormantScratch, placement.frame);
        rec.position.copy(dormantScratch.position);
        rec.quaternion.copy(dormantScratch.quaternion);
      }
    }
    return true;
  }

  /**
   * Get the number of cached SetupModels.
   */
  get cacheSize(): number {
    return this.setupCache.size;
  }

  /**
   * Clear all cached SetupModel data.
   */
  clear(): void {
    this.setupCache.clear();
  }
}

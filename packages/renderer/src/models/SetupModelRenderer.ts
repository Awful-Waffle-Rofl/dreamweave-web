import type { DatDatabase } from '@ac/dat-parser/DatDatabase.js';
import { DatReader } from '@ac/dat-parser/DatReader.js';
import { SetupModel } from '@ac/dat-parser/file-types/SetupModel.js';
import { Animation } from '@ac/dat-parser/file-types/Animation.js';
import type { ModelRenderer } from './ModelRenderer.js';
import { type DegradeLod } from './DegradeLod.js';
import { resolveSetupParts } from '@ac/world-geom/setupParts.js';
import { LruMap } from '../utils/LruMap.js';
import { wavePrefetch } from '../audio/WavePrefetch.js';

/**
 * SetupModelRenderer - a SetupModel's plain data from portal.dat (the parsed Setup, its Animations, the live part indices of an object's record). No three object is
 * built: acgl2 draws every Setup from the DAT itself.
 */
export class SetupModelRenderer {
  private portalDb: DatDatabase;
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
  /** `_modelRenderer` is unread since the mesh builders went; the parameter stays while C13c is open so its 77 construction sites do not churn (drop it in the C14z sweep). */
  constructor(portalDb: DatDatabase, _modelRenderer?: ModelRenderer) {
    this.portalDb = portalDb;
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
   * The part indices a server object keeps live on its record (C1b-3f-5: no node is built, so this is what "built" means). Every placement part of the Setup at `placementKey`; with
   * `elideNeverDrawn` (`?elideparts=`) the parts that can never draw (DegradeLod.neverDrawn on the EFFECTIVE GfxObj, never an anchored part) are left out, as the node build left them
   * dormant. Three-free.
   */
  livePartIndices(setupId: number, placementKey: number, partChanges: Map<number, number> | undefined, elideNeverDrawn: boolean): number[] | null {
    const setup = this.loadSetupModel(setupId);
    if (!setup || setup.parts.length === 0) return null;
    const out: number[] = [];
    for (const p of resolveSetupParts(setup, placementKey, { partChanges }, this.degradeLod, elideNeverDrawn)) if (!p.elided) out.push(p.partIndex);
    return out;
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

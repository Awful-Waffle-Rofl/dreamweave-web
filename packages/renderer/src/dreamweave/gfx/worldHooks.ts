/**
 * Enhanced Graphics (Wave B seam): world events the streamer reports in the DreamWeave edition
 * (main.ts forwards LandblockObjectStreamer's `staticPlaced` / `blockUnloaded` deps here). Stubs:
 * Phase 3 (lights) fills them. Called whatever the preset, so they must stay cheap.
 */
import type * as THREE from 'three';

export const gfxWorldHooks = {
  /** A landblock static with a Setup id was placed at `world` (read-only: copy it to keep it). */
  staticPlaced(_blockKey: number, _setupId: number, _world: THREE.Matrix4): void {},
  /** Every object of the block is gone (unload or rebuild). */
  blockUnloaded(_blockKey: number): void {},
};

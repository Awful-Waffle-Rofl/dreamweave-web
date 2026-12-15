/**
 * The host half of acgl2's far shading (docs/acgl2-dropped-enhanced.md section 10): WHEN it is on. acgl2 owns the build option (`buildTerrainGeometry`'s `fullResNormals`: a reduced
 * terrain block takes the normals of the full-resolution grid at its vertices, so distant hills keep their slopes); this file follows the `farShading` effect (Low, Medium and High,
 * the Graphics panel is unchanged) and writes it, once per frame before the frame input is built, into the far-shading record (packages/world-geom/src/records/farShading.ts), which
 * the frame input reads into `FrameInput.farShading`.
 *
 * It replaces the pre-acgl2 build's farshading installer (gfx/farshading/index.ts at 95ea11c5), which called `terrainHost().setFullResFarNormals`. That one rebuilt the blocks already
 * loaded; this one gets the same result from the mesh-cache key (World.lodKey carries the mode, so a change re-plans the reduced blocks and the other variant is built).
 */
import { farShadingRecord, type FarShadingRecord } from '@ac/world-geom/records/farShading.js';
import type { GfxFrameContext } from '../gfx/GfxPipeline.js';
import type { GfxFeatureInstaller } from '../gfx/runtime.js';

export interface FarShadingHostOptions {
  /** The record the hook writes (tests inject their own). Default: the shared one the frame input reads. */
  record?: FarShadingRecord;
}

export class FarShadingHost {
  private readonly record: FarShadingRecord;

  constructor(opts: FarShadingHostOptions = {}) {
    this.record = opts.record ?? farShadingRecord;
  }

  /** The frame hook's `before`: write this frame's switch. */
  frame(ctx: Pick<GfxFrameContext, 'effects'>): void { this.record.on = ctx.effects.farShading; }

  /** The frame hook's `after`: the frame is spent. */
  endFrame(): void { this.record.on = false; }
}

export const installFarShading: GfxFeatureInstaller = (rt) => {
  const host = new FarShadingHost();
  // Not `rendersWithThree`: the switch is data acgl2 reads.
  rt.pipeline.addFrameHook({ id: 'farShading', before: (ctx) => host.frame(ctx), after: () => host.endFrame() });
  rt.debugInfo('farShading', () => ({ on: farShadingRecord.on }));
};

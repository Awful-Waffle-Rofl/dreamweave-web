// @ac/acgl2 - a WebGL2 retail-style Asheron's Call world renderer.
//
// Coordinates are the renderer's world space, Y up: AC (x, y, z) -> (x, z, y), quaternion
// (-x, -z, -y, w), index winding reversed. This package must not import three.js or anything from
// @ac/renderer; tools/check-acgl2-boundary.ts fails CI if either enters the compile graph.

import { clearReadyMarks, readyMarks } from './gl/ReadyMarks.js';
import { MAX_BLOCKS, assertLimitsUsable, flatFromFirstCorner, partsPerRow, readCapabilities, runSelfCheck, surfacesPerRow, type Capabilities } from './gl/Capabilities.js';
import { GlStateCache } from './gl/GlStateCache.js';
import { MeshArena, type MeshArenaOptions } from './gl/MeshArena.js';
import { TextureArrays, RETAIL_MAX_MIP_LEVELS, type FilterSpace, type MipFilter, type TextureArraysOptions } from './gl/TextureArrays.js';
import { PartMatrices, SurfaceRecords } from './gl/DataTextures.js';
import { FrameUbos } from './gl/Ubo.js';
import { LightTable, LightUbo, MAX_LIGHT_SETS } from './gl/Lights.js';
import { HighlightUbo } from './gl/Highlight.js';
import { ProgramSet, LOOK_PLAIN, LOOK_GRADE, LOOK_VIVID, type LinkedProgram, type Look, type ProgramSetOptions } from './gl/ProgramSet.js';
import { RAIN_COVER_UNIT, TEX_UNIT_CELLS, TEX_UNIT_HAZE, TEX_UNIT_PART_UV, TEX_UNIT_PARTS, TEX_UNIT_SURFACES } from './gl/Units.js';
import { DetailTextures } from './gl/DetailTextures.js';
import { FramePacer, deferredLinks, linkHoldsUploads, linkInFlight, linkQueueFor, type LinkQueue } from './gl/LinkQueue.js';
import { primeOffscreenLimits } from './world/ViewportOffscreen.js';
import type { ProgramSource } from './shaders/index.js';
import { softProgramSources } from './shaders/softDepth.js';
import { shaderParamsFor } from './shaderParams.js';
import { farProgramSources } from './shaders/far.js';
import { FarScenery, type FarStats } from './far/FarScenery.js';
import type { FarInput } from './far/contract.js';
import { rainProgramSources } from './shaders/rain.js';
import { RAIN_AT_AMOUNT, RAIN_AT_HEIGHT, RAIN_AT_TIME, RainPass } from './rain/RainPass.js';
import { RainCover } from './rain/RainCover.js';
import type { RainInput } from './rain/contract.js';
import { fadeProgramSources, grassProgramSources, multiProgramSources, programSources, swayProgramSources, viewportProgramSources, waterLevel2ProgramSources, waterProgramSources, type ShaderParams } from './shaders/index.js';
import { WaterSystem, type WaterFrameInput, type WaterStats } from './water/WaterSystem.js';
import { ParticleSplitter } from './draw/ParticleSplit.js';
import { Executor, clipBox, type ExecContext, type ExecOptions, type ExecPipeline, type ExecSummary, type PartClip } from './draw/Executor.js';
import { PIPE_LAND, PIPE_PUNCH_MARK, PIPE_SHADOW, doorProbeFrom, makeA2cPipelines, makeMultiPassAlphaPipelines, makeMeshPipelines, makeMultiPassAlphaDepthPipelines, makeStandardPipelines, type PipelineOptions } from './draw/Pipelines.js';
import { DoorwayQueries, chooseDoorwayQueries, type QueryGL } from './draw/DoorwayQueries.js';
export * from './draw/DoorwayQueries.js';
import { ShadowPass, type ShadowReceiverInput } from './draw/ShadowPass.js';
import { SoftDepth } from './draw/SoftDepth.js';
import { PICK_NO_ROOM, World, type ModelStore, type ObjectLightPicker } from './world/World.js';
import { StaticAnimations } from './world/StaticAnimations.js';
import type { BackdropIndoorInput } from './world/BackdropClip.js';
import { WorldLoader, type LoaderSources } from './world/WorldLoader.js';
import type { WorldReadiness } from './world/Readiness.js';
import { BatchTable, ModelLib } from './world/ModelLib.js';
import { AppearanceLib } from './world/Appearance.js';
import type { SurfaceRemap } from './world/DynamicParts.js';
import { ServerObjects } from './world/ServerObjects.js';
import { ViewportSet, type ViewportHost, type ViewportRect } from './world/Viewports.js';
import { PortalTunnel } from './world/PortalTunnel.js';
import { Particles } from './particles/Particles.js';
import { GpuStore } from './particles/GpuStore.js';
import { HorizonRing } from './world/HorizonRing.js';
import { MarkerPass } from './world/Markers.js';
import { ContactShadowPass, type ContactShadowInput } from './world/ContactShadows.js';
import { GrassField } from './grass/GrassField.js';
import { GrassPass } from './grass/GrassPass.js';
import { grassProgramMask, grassProgramsOfMask, type GrassFieldApi, type GrassInput, type GrassStats } from './grass/contract.js';
import { PostChain } from './post/PostChain.js';
import { GPU_PASS, GpuPassTimer, type GpuPassRecord } from './gl/GpuPassTimer.js';
import { createGradeStage } from './post/GradeStage.js';
import { createGodRaysStage } from './post/GodRaysStage.js';
import { SkyPass, type SkyFrameInput } from './sky/SkyPass.js';
import { SkyGradient } from './sky/SkyGradient.js';
import { SKY_PROBE_HAZE, SKY_PROBE_WATER, SkyProbe, type SkyProbeOptions } from './sky/SkyProbe.js';
import { CellLib } from './world/CellLib.js';
import { CellLoader, type CellLoaderStats, type CellStabs } from './world/CellLoader.js';
import { CellBakeCache, StaticLightPool, SEALED_CELL_AMBIENT, MAX_STATIC_LIGHTS, type CellBakeResult } from './world/CellBake.js';
import { CellLightGather, CellLightStore } from './world/CellLights.js';
import { GlowIndex } from './world/GlowLights.js';
import { CellIdLookup, DYNAMIC_LIGHT_BUDGET, LightList, OBJECT_LIGHT_SLOTS, pickCellLights, pickObjectLights } from './world/ObjectLights.js';
import { SKY_OBJ_SCALE, ac1999LightCapsOf, skyAfterPassDrawn, degradeLevelDerived, type DoorwayJudge, type FarLodScheme } from '@ac/world-geom';
import type { ParticleEmitterInfo } from '@ac/dat-parser/file-types/ParticleEmitterInfo.js';
import type { DatFileSource } from '@ac/dat-parser/RangedDat.js';
import { onDatMissResolved } from '@ac/dat-parser/streaming/DatMiss.js';
import { MISS_POLL_MS, structuralMisses } from './world/MissGate.js';
import { CellLayerTexture, TerrainTextures } from './world/Terrain.js';
import { TEX_UNIT_ALPHA, TEX_UNIT_TERRAIN, WATER_SKY_CUBE_UNIT } from './gl/Units.js';
import { WATER_LEVEL2 } from './water/contract.js';

export * from './post/PostStage.js';
export * from './post/PostChain.js';
export * from './post/IdentityStage.js';
export * from './post/GradeStage.js';
export * from './post/GodRaysStage.js';
export { GRADE_EXPOSURE, GRADE_FRAGMENT, GRADE_SATURATION, GRADE_SOURCE_RAMP, HDR_LIGHT_CEILING } from './shaders/grade.js';
export { compilePostProgram, POST_VERTEX, POST_COPY_FRAGMENT, POST_COPY_DEPTH_FRAGMENT } from './post/shaders.js';
export * from './gl/Capabilities.js';
export * from './gl/GlStateCache.js';
export * from './gl/GpuPassTimer.js';
export * from './gl/MeshArena.js';
export * from './gl/TextureArrays.js';
export * from './gl/DataTextures.js';
export * from './gl/Ubo.js';
export * from './gl/Lights.js';
export * from './gl/DetailTextures.js';
export * from './gl/ProgramSet.js';
export * from './gl/Units.js';
export * from './shaders/index.js';
export * from './draw/Executor.js';
export * from './gl/LinkQueue.js';
export * from './gl/ProgramBank.js';
export { particleStoreGate } from './particles/GpuStore.js';
export * from './programPlan.js';
export * from './shaderParams.js';
export * from './draw/Pipelines.js';
export * from './draw/ShadowPass.js';
export { CASCADE_FAR, CASCADE_NEAR, CASTER_CLIP, CASTER_FADED, CASTER_FAR, CASTER_NEAR, CasterCursor, SURF_CLIP, SURF_NO_CAST, SURF_OPAQUE, partCasterBits, surfaceCasterClass } from './world/PartCaster.js';
export { ListFill, PART_ID_BASE, MAX_PLANNED_CELLS, type ListStats } from './world/ListFill.js';
export { World, CELL_SIZE, BLOCK_SIZE, PART_BUILDING, PART_CELL, PART_CELL_MESH, PART_NO_DEGRADE, DEFAULT_DEGRADE_DISTANCE, STAMP_LIMIT, LOD_BUILDS_PER_FRAME, type ModelStore, type WorldStats, type WorldOptions } from './world/World.js';
export { DynamicParts, SurfaceRemap, MAX_DYNAMIC_RADIUS, PART_DYNAMIC, type PoseFrame, type DynamicStats } from './world/DynamicParts.js';
export * from './world/Viewports.js';
export { ViewportOffscreen } from './world/ViewportOffscreen.js';
export * from './world/PortalTunnel.js';
export * from './world/tunnelTypes.js';
export { tunnelFiles, tunnelDats } from './world/tunnelFiles.js';
export { createTunnelCore } from './world/TunnelCore.js';
export * from './world/ObjectLights.js';
export * from './world/GlowLights.js';
export { PART_FADED, PART_UNDRAWN, fadeBitsOf, fadedPipeline, partAlphaOf, emissiveOf } from './world/PartFade.js';
export { DETAIL_FADE_S, DETAIL_FADE_STEPS, DETAIL_FADE_SHIFT, DETAIL_FADE_SLOT_MASK, detailFadeStep, detailFadeCode, detailFadeKeeps, bayer8 } from './world/DetailFade.js';
export * from './world/Pick.js';
export { ServerObjects, type ServerObjectBand, type ServerObjectInit, type ServerObjectLib, type ServerObjectStats, type ObjDesc } from './world/ServerObjects.js';
export { TEXTURE_SCROLL_PERIOD_S, scriptScrollVelocities, scrollOffset } from './world/ScriptScroll.js';
export { StaticAnimations, MIN_QUANTUM, STATIC_EPSILON, animationNeedsHost, type StaticAnimationStats } from './world/StaticAnimations.js';
export { WorldLoader, type LoaderSources, type LoadedBlockInfo } from './world/WorldLoader.js';
export { isWorldReady, type WorldReadiness } from './world/Readiness.js';
export { AppearanceLib, type RemapSink, type AppearanceInput, type ResolvedSurface, type AppearanceStats } from './world/Appearance.js';
export { ModelLib, BatchTable, IDLE_OBJECT_LIMIT, OVERRIDE_GRACE_LIMIT, OVERRIDE_REFUSED, type OverrideBinding, type ChainRec, type MeshEntry, type ObjectRec, type ModelLibStats } from './world/ModelLib.js';
export { CellLib, OUTSIDE_CELL, type CellRec, type CellSource, type CellDats, type PunchRegistry } from './world/CellLib.js';
export { CellLoader, DEFAULT_STAB_POLICY, type CellData, type CellReader, type CellSlots, type CellStabPolicy, type CellLoaderStats, type CellStabs, type UnfiledStab, type UnfiledReason } from './world/CellLoader.js';
export { Frustum } from './world/Frustum.js';
export * from './particles/Particles.js';
export { SkyPass, type SkyFrameInput, type SkyStats } from './sky/SkyPass.js';
export { type WaterFrameInput, type WaterStats } from './water/WaterSystem.js';
export { SkyGradient, GRADIENT_IDLE_FREE_FRAMES } from './sky/SkyGradient.js';
export { SkyVeil } from './sky/SkyVeil.js';
export {
  SkyProbe, SkyProbeSchedule, SKY_PROBE_HAZE, SKY_PROBE_WATER, SKY_PROBE_TOD_JUMP, SKY_PROBE_MOVE_M, SKY_PROBE_NEAR, SKY_PROBE_FAR, SKY_PROBE_FACE_FORWARD, SKY_PROBE_FACE_UP, skyProbeFaceView, skyProbeProjection,
  type SkyProbeOptions, type SkyProbeState, type SkyProbeStars,
} from './sky/SkyProbe.js';
export { SkyCloudDetail } from './sky/SkyCloudDetail.js';
export * from './world/Markers.js';
export * from './world/ContactShadows.js';
export * from './grass/contract.js';
export * from './far/contract.js';
export type { FarStats } from './far/FarScenery.js';
export * from './rain/contract.js';
export { GrassPass, grassLattice, GRASS_MIN_DENSITY, GRASS_MIN_RADIUS_M, type GrassDeps, type GrassLattice, type GrassProgramName } from './grass/GrassPass.js';
export { CoverCapture } from './grass/CoverCapture.js';
export { COVER_FEEDBACK, COVER_POINT_BYTES, coverDrawSource, coverPlaceSource } from './shaders/groundCover.js';
export { GRASS_VERTS_PER_BLADE, GRASS_MAX_INSTANCES, grassTerrainHeight } from './shaders/grass.js';
export { HorizonRing, IDLE_FREE_FRAMES, RING_POLY_OFFSET_FACTOR, RING_POLY_OFFSET_UNITS, type HorizonRingStats } from './world/HorizonRing.js';
export { ParticleEmitter, newParentFrame, PARENT_GONE, PARENT_POSED, PARENT_WAIT, type ParentFrame, type ParentReader, type ParentState } from './particles/ParticleEmitter.js';
export * from './world/CellBake.js';
export * from './world/CellLights.js';

export interface FrameStats {
  draws: number;
  glCalls: number;
  programSwitches: number;
  textureBinds: number;
  triangles: number;
  partsTested: number;
  partsDrawn: number;
  cullMs: number;
  submitMs: number;
  /** Landblock slots in use and the capacity (MAX_BLOCKS). */
  blocksLoaded: number;
  blocksCapacity: number;
  /** Cumulative block requests refused for lack of a slot (`loadBlock` returned false), and loaded blocks evicted for a nearer one. Non-zero = terrain is missing. */
  blocksRefused: number;
  blocksEvicted: number;
  /** Env cells drawn this frame (the host's `CellFrame.drawn`), and the static lights pooled for them. */
  cellsDrawn?: number;
  cellLights?: number;
  /** Light sets refused this frame because the table was full (MAX_LIGHT_SETS); an object of such a cell gets no lights. */
  cellSetsDropped?: number;
}

export interface FrameInput {
  view: Float64Array;
  proj: Float32Array;
  cameraPos: Float64Array;
  /**
   * The distance anchor's position (3 numbers, f64: the centre of the anchor landblock, y 0), written by the host from the character once per frame. Reused: valid until the next frame.
   * Absent: no anchor was placed, and a consumer measures from `cameraPos`. Nothing reads it yet.
   */
  anchorPos?: Float64Array;
  /** The anchor landblock as [bx, by] (the `anchorPos` block). Absent exactly when `anchorPos` is. Reused like `anchorPos`. The terrain LOD rings (`World.planLods`) centre on it; absent, on the camera's block. */
  anchorBlock?: Int32Array;
  /**
   * The character's position [x, feet y, z] as the host last fed the anchor: exact, so it moves every frame (unlike `anchorPos`). Present exactly when `anchorPos` is. Reused like `anchorPos`.
   * In a dungeon these (and `anchorBlock`) are in the stream-offset frame the terrain streamer uses (`playerWorldX/Z`), not global landblock ids.
   * Read by: the passive grass (lattice centre, draw radius, edge fade and terrain window centre) and the level 2 water (ripple and foam distance fades), through `writeAnchorRel` (anchorRel.ts), which places it at the character, or
   * (past ANCHOR_REL_MAX_M from `cameraPos`, as at full zoom-out pitched steeply down, where the boom is about 100 m) at the character's x and z with the height pulled in until the offset is ANCHOR_REL_MAX_M, and ignores it only when it is more than
   * ANCHOR_MISMATCH_MAX_M from `cameraPos` (a frame mismatch).
   * `World.cull` measures every object detail decision from it (the part degrade level and the level that hides a part, the billboard level) with a band: finer exactly where the camera rule turns finer, coarser only a band (max(2 m, 10%)) past it. The camera stays the origin of the frustum, the draw-sort key and the billboard heading. Absent: from the camera, as before.
   */
  anchorChar?: Float64Array;
  /** Particle records on the card (`Acgl2Init.particleRecords`): false sends every emitter down the attribute path this frame. Absent: the store is used where it was built. */
  particleRecords?: boolean;
  /**
   * Distance rule (fog): the fog factor of this frame is measured PER PIXEL from the character (`anchorChar`) instead of retail's per-vertex fog from the eye. The host sets it on every Enhanced preset and leaves it
   * off (absent) on Classic, which keeps retail's fog bit for bit. Takes effect only with an anchor `writeAnchorRel` accepts (within ANCHOR_MISMATCH_MAX_M of the camera, its offset's height clamped so it is at most ANCHOR_REL_MAX_M long) and fog on; with no anchor (Map View, before login) the frame fogs
   * from the eye exactly as before. Same near, far, ramp and colour as the per-vertex fog; only the origin and the per-pixel evaluation change (`Frame.fogOrigin`, shaders/common.ts `fragFog`).
   */
  fogFromCharacter?: boolean;
  env: {
    sunDir: Float32Array;
    sunColor: Float32Array;
    ambient: Float32Array;
    objectAmbientScale: number;
    fog: { color: Float32Array; near: number; far: number } | null;
  };
  degMul: number;
  /** Render.DegradeDistance (the user's Degrade Distance slider, 0..100 m). 50 when omitted. */
  degradeDistance?: number;
  /**
   * `Render::object_distance_2dsq` as the host's degrade controller holds it (A5.4): the squared 2-D distance beyond which every part of an object is measured from the
   * object's origin. Retail sets it ONLY from `Render::SetDegradeLevelInternal @ 0054c3c0` (called only by `Render::CalcDegLevel @ 0054caf0`'s auto path, from the
   * controller's `deg_mul`), and starts it at 25.0 UNSQUARED (static initialiser `$E235 @ 007060c0`): never from the user's bias slider, which is what `degMul` becomes
   * when Adaptive Degrade is off. Omitted: derived from `degMul` (the old behaviour; right only while Adaptive Degrade is on).
   */
  objectDistance2dSq?: number;
  /** `Render::particle_distance_2dsq`, the same rule for particle emitters (startup 16.0 unsquared, `$E237 @ 007060d0`). Omitted: derived from `degMul`. */
  particleDistance2dSq?: number;
  /**
   * `Render::deg_mul`, the degrade CONTROLLER's value in [-1, 1] (A5.4). `SetDegradeLevelInternal @ 0054c3c0` derives `max_static_lights` and `max_dynamic_lights` from it
   * (the same call that sets the two distance cut-offs above), so they never follow the bias slider that `degMul` becomes when Adaptive Degrade is off; the startup caps
   * (40 and 7, `.data 0x81ec94/98`) equal the deg_mul 0 derivation, so the controller's initial 0 is exact. Omitted: derived from `degMul`.
   */
  controllerDegMul?: number;
  /**
   * The host's light pool is the 1999 era's (`eraRules.world.lightPool === 'ac1999'`): the caps then come from `Render_SetDegradeLevelInternal` @ 0x43ffd0 (static
   * `trunc(20 + 10 p)`, dynamic `trunc(7 + 3 p)` or `trunc(7 + 2 p)`; 20 / 7 at 0) instead of the ToD / EoR rule (40 / 7 at 0). Three picks the same way
   * (`main.ts`, `ac1999LightCaps`). False when omitted. The host does not start acgl2 on a 1999 world today; this keeps the two in step if it ever does.
   */
  ac1999LightCaps?: boolean;
  /**
   * Terrain texture coordinates per 24 m cell: the merged cell size over the 512 px terrain image (TextureSamplerPrefs.landscapeMergedSize
   * / 512 on the host): 1 shows the whole image once per cell (retail Medium), 2 twice (High / Very High, the default Landscape Texture
   * Detail of the EoL region), 0.5 the top-left half (Low). 1 when omitted.
   */
  landscapeTexScale?: number;
  /**
   * The glow lights' gain this frame (the lamp / torch light, world/GlowLights.ts): the colour of every picked light is multiplied by it. 0 or omitted: the feature is off and
   * the frame carries no glow light. The host computes it (full at night, nearly gone at noon, 0 in a sealed interior or when the effect is off).
   */
  glowGain?: number;
  /**
   * Soft glow edges (shaders/softDepth.ts, draw/SoftDepth.ts): the fade distance in metres. A particle, an additive dat surface and a marker flagged soft fade out over this distance where
   * they sink into the opaque world, so the glow does not stop on the hard line the depth test cuts. Absent or 0: off, and the frame takes no depth snapshot and draws exactly as before. Needs a perspective `proj`.
   */
  softGlow?: number;
  /**
   * V4, the detail-level dither fade (world/DetailFade.ts): true cross-fades a part's switch between degrade levels over 0.25 s (both levels draw during the fade, one pixel
   * of each by an ordered dither) instead of retail's one-frame pop. The host sets it while Enhanced is active; false or omitted is retail's pop, byte for byte. Needs `timeSec`.
   */
  detailFade?: boolean;
  /**
   * The `foliage` effect is on: alpha-tested (clip) surfaces draw with alpha-to-coverage and a sharpened alpha INTO A MULTISAMPLED TARGET (the host's canvas or offscreen target;
   * `DrawTarget.samples`, else what GL says the bound framebuffer has), and cut-out textures take coverage-preserving alpha mips (gl/CoverageMips.ts). False or omitted: neither,
   * the frame is exactly what it was before the effect existed (the standard pipeline table, the box mip chains, no extra GL call).
   */
  foliageA2c?: boolean;
  /**
   * The contact (blob) shadows of this frame (Enhanced V3, world/ContactShadows.ts): ground ellipses the host lists (the nearest 64, in no particular order). Absent or a count of 0: the frame draws none, and nothing
   * of the pass touches GL. The data is read inside `beginFrame` and not kept.
   */
  contactShadows?: ContactShadowInput | null;
  /**
   * Passive grass (Enhanced PoC, grass/contract.ts): short wind-swayed blades on grassy terrain near the camera, one instanced draw after the opaque world. Absent or null: no grass this frame, and nothing is
   * created (no field, no program compile, no buffer, no GL call); a frame that stops asking releases all of it. The first frame that asks compiles the `grass` program in a ProgramSet of its own and draws
   * nothing until it has linked; a link failure turns the grass off for good (one console.warn) and the renderer stays healthy. The host sets it from the `grass` effect.
   */
  grass?: GrassInput | null;
  /** Far scenery (Enhanced, far/FarScenery.ts): trees past the object ring as cards baked from their real models. Absent or null: none, and everything of it is released. */
  farScenery?: FarInput | null;
  /**
   * Falling rain drops (rain/contract.ts) in place of the sky's two rain sheets. Absent or null: the sheets, and everything of the drops is released. The sheets also keep drawing until
   * the `rain` program has linked, wherever the after-world sky pass does not draw, and for good after a failure (one console.warn).
   */
  rain?: RainInput | null;
  /**
   * The hemisphere ambient tint (docs/acgl2-dropped-enhanced.md section 4): the render ambient is tinted by the world-up component of each surface normal, cool sky colour above, warm
   * ground colour below (`hemiTint`, shaders/common.ts), on the landscape, objects and the env cells (not the horizon ring, which the old step never tinted). true: on (Frame.look.x = 1). false or omitted: off, and every program computes
   * exactly what it did before. A sealed interior (cell frame mode 2) is off whatever this says. The host sets it from the `hemi` effect.
   */
  hemi?: boolean;
  /**
   * Foliage wind sway (docs/acgl2-dropped-enhanced.md, V5): the vertices of scenery vegetation (an object with an alpha-tested leaf surface, flagged at load) move with the wind, by an amount that grows
   * with the height above the object's base and is exactly 0 in its lowest tenth (`partSway`, shaders/common.ts; the shadow caster applies the same offset). The clock is `timeSec`. true: on (the sway program variants are compiled the first frame it is on and bound once they are linked, by program, not by a uniform: the Frame block carries nothing for it).
   * false or omitted: off, and every program draws exactly what it did before (the base programs are byte-identical to before V5). The host sets it from the `foliage` effect.
   */
  sway?: boolean;
  /**
   * The haze colour tint (docs/acgl2-dropped-enhanced.md section 14): the `haze` effect is in force. true: acgl2 makes its 16 px sky probe (`SKY_PROBE_HAZE`) and, once the probe has drawn all six faces, the fog of the
   * landscape, objects, env cells and the horizon ring mixes toward the sky colour along the view ray at the horizon band (`HAZE_K`, capped at 1.15 x the fog colour's luminance). false or omitted: no probe exists,
   * nothing is bound for it and every program computes exactly what it did before. The host sets it from the `haze` effect.
   */
  haze?: boolean;
  /** How much of the haze tint applies this frame, 0..1 (1 when omitted): 0 where the host's guards say no (map view, no distance fog, a sealed interior), `1 - transition` while an environs override fades the fog in. */
  hazeFade?: number;
  /**
   * The weapon glow's gain this frame (the DreamWeave elemental weapon light, `ServerObjects.setGlow`; docs/acgl2-dropped-enhanced.md section 7): the intensity of every glowing object's
   * light is multiplied by it, in BOTH tables the light reaches - the outdoor glow region (land, mesh and grass) and the dynamic lights of the env cells (the cell program). 0 or omitted: the
   * feature is off and no weapon light is collected. It is separate from `glowGain` because the viewer's own gain rule differs (a lamp never lights a dungeon, a weapon does).
   */
  weaponGlowGain?: number;
  /**
   * The HDR light ceiling (docs/acgl2-dropped-enhanced.md section 5): the highest light the `land` and `mesh` programs let a LIT surface reach (`texel * clamp(light, 0, ceiling)`),
   * 1.0 being retail's clamp. Above 1.0 only while the world draws into a float (RGBA16F) post target, which the HOST guarantees (dreamweave/acgl2/frame.ts lowers it to 1 otherwise) and
   * only outdoors: a sealed interior (cell frame mode 2) is 1 whatever this says, and the cell program never reads it. Luminous surfaces keep 1.0. 1 (retail) when omitted or below 1.
   */
  hdrCeiling?: number;
  /** The colour grade runs inside the programs (the frame has no scene target for it): `PostChain.gradeInline()`, set by the frame. */
  gradeInline?: boolean;
  /** The drawing buffer's size, for the inline grade's vignette. */
  gradeWidth?: number;
  gradeHeight?: number;
  /** The vivid grade's parameters (W1, vividGrade): exposure, saturation, S-curve, warmth, shadow lift, vignette (shaders/gradeMath.ts GRADE_PARAM_*); read only while `gradeInline`. Absent/null: the plain grade. */
  gradeParams?: ArrayLike<number> | null;
  /**
   * Anisotropic filtering for every texture array: the model and surface textures and both terrain arrays (colour and alpha maps,
   * which three's TextureSamplerPrefs filters the same way as every registered texture). Retail's Texture Filtering = Anisotropic
   * samples at the device's cap. The max anisotropy wanted, clamped to the device's (EXT_texture_filter_anisotropic; 1 or an absent
   * extension = isotropic). 1 when omitted.
   */
  anisotropy?: number;
  /**
   * true: the model, building and env-cell texture arrays sample their WHOLE stored mip chain (TEXTURE_MAX_LEVEL at the last level) instead of retail's 4 levels
   * (`ImgTex::CreateD3DTexture @ 0053edb0`), so a distant surface stops shimmering. The chain is stored and uploaded in full either way: only the sampler's cap changes, live, with no
   * upload. The host sets it from the `aniso` effect (Low and up). false / omitted: retail's 4 (Classic). The terrain arrays are not capped and are not affected.
   */
  fullMipChain?: boolean;
  /**
   * Retail's Texture Filtering as the mip filter it picks (RenderDeviceD3D::SetSamplerFilterMode @ 005a3350): 'linear' (Trilinear, Sharp, Anisotropic; the
   * default), 'nearest' (Bilinear: the mip filter drops to POINT) or 'none' (a sampler with no mips, the AC1999 client). Every texture array.
   */
  mipFilter?: MipFilter;
  /**
   * The texture LOD bias every colour sample adds: retail's Sharp filtering is -1.4 (RenderDeviceD3D::BeginScene @ 0059fc80 -> SetSamplerMipmapLODBias),
   * every other choice 0 (the default; [?] retail reads that value from a field of `Render::m_pRenderer` whose initial value is not traced). Every colour sample
   * and the terrain's alpha maps take it (retail sets it on all 16 sampler stages).
   */
  mipBias?: number;
  /**
   * Environment Texture Detail as retail's texture scale (Render::UpdateFromPreferences @ 0054d850 -> ImgTex::CreateD3DTexture @ 0053edb0 allocates every
   * object / building / env-cell texture at `size >> scale`, floored at min_tex_size): a power-of-two shift, 0 = full size (the default). Applied as the base mip
   * level of the model and surface texture arrays (never the terrain's: its detail is `landscapeTexScale`), live, with no upload. The host sends 0 for High and for Very High
   * (the highres level is drawn at its own full size, retail's scale 0); Very High's own switch is `environmentHighRes`.
   */
  environmentTextureShift?: number;
  /**
   * Environment Texture Detail "Very High" (retail's DropUnwantedLevels keeps the HiFi dat's level 0): the mounted client_highres.dat while Very High is chosen AND the HiFi dat is
   * mounted (`TextureSamplerPrefs.usesHighResLevel('environment')`), else null or omitted. A textured object, building, env-cell or sky surface whose SurfaceTexture lists more than one level
   * then draws level 0 (read from client_highres.dat, or from the portal dat for the ~500 two-level textures that keep it there) instead of the portal level; a texture with no such level, and
   * the terrain (its SurfaceTextures list one level), draw as before. A level-0 file that has not streamed in yet draws the portal level and is upgraded in place when it lands. A change
   * re-levels the loaded surfaces a few per frame. Null (every other graphics level, and Classic) reads and uploads nothing extra: the check is one reference compare per frame.
   */
  environmentHighRes?: import('@ac/dat-parser/DatDatabase.js').DatDatabase | null;
  /**
   * The Distant Terrain Detail row (the DreamWeave tier rows): which far-terrain LOD scheme the landscape blocks are meshed with. 'retail' (the default) is
   * retail's bands; 'medium' draws finer ones and 'high' full cells everywhere (world-geom farLod.ts). A change re-plans every block's level (nothing is rebuilt that is cached).
   */
  farLodScheme?: FarLodScheme;
  /**
   * Far shading (docs/acgl2-dropped-enhanced.md section 10): reduced terrain blocks (side 4 / 2 / 1) are built with the normals of the FULL-resolution grid at their vertices instead of the
   * coarse grid's, so distant hills keep their slopes. true: a reduced block takes them. false or omitted: the retail coarse normals. The mode is part of the mesh-cache key, so a change re-plans every
   * loaded reduced block (the other variant is built under the LOD build budget and the block switches at once; the old variant stays cached until the block unloads). The host sets it from the `farShading` effect.
   */
  farShading?: boolean;
  /**
   * PENDING: the AC1999 Landscape Detail Textures box. Retail's landscape detail pass is off in the ToD / EoL client and acgl2 draws none, so it is only carried
   * into `Acgl2.options`. true when omitted.
   */
  landscapeDetailTextures?: boolean;
  /**
   * Multiple Pass Alpha (retail's `Render.MultiPassAlpha`, `D3DPolyRender::DrawMesh @ 0059d4a0`): true draws every alpha-tested (clip-map) surface blended instead of cut out, the way retail's
   * delayed clip list does with the option on: SRC_ALPHA / ONE_MINUS_SRC_ALPHA, no alpha test, no depth write (draw/Pipelines.ts `makeMultiPassAlphaPipelines`). The host joins the retail
   * Options row with the `multiPassAlpha` effect. It wins over `foliageA2c` for the clip draw. Also recorded in `Acgl2.options`. false when omitted.
   */
  multiPassAlpha?: boolean;
  /**
   * With `multiPassAlpha` on: true (the default) draws each span of the opaque list with the clip records depth only FIRST, then blended against that depth (LEQUAL), so a pixel blends only the nearest
   * card that survived the alpha test; false is the order #871 shipped (blended first with LESS and no canopy depth, then a depth-only redraw), where a farther card drawn later in the list blends over a
   * nearer one. The host's `mpaDepthFirst` debug switch (an A/B). Also recorded in `Acgl2.options`. true when omitted.
   */
  multiPassAlphaDepthFirst?: boolean;
  /**
   * With `multiPassAlpha` and `multiPassAlphaDepthFirst` on: the alpha a texel needs to write DEPTH in the depth-only pass, as `max(surface reference, this)` (the host sends 0.9, the `mpaDepthCut` debug value changes it). 0 (when omitted)
   * is the standard clip alpha-test reference, the depth-first order's own output; a higher cut lets a farther card draw at a near card's soft edge, where it would otherwise blend with the sky (a pale rim).
   * Ignored (0) when the order is the legacy one. 0 when omitted.
   */
  multiPassAlphaDepthCut?: number;
  /**
   * The "Environment Detail Textures" option (Render.BuildingDetailTextures, default ON in the EoL client): true draws the region's detail texture over
   * building shells and env-cell structure (A4.6, README "Detail textures"). Omitted = false, so a caller that never heard of the option draws what it drew before.
   */
  detailTexturing?: boolean;
  /**
   * true = the target holds display-encoded (sRGB) values: the canvas, or any scene target three.js treats as sRGB whatever its storage format
   * (the Enhanced scene target is tagged sRGB in both its 8-bit and HalfFloat forms). false = only a target three.js treats as linear. The host
   * sets it by three's own encode rule.
   */
  outputSrgb: boolean;
  frameNo: number;
  /** Seconds, for animated surfaces (UV scroll); 0 when omitted. */
  timeSec?: number;
  /**
   * The sky (A4.5): the clock, the day group and the draw-state switches SkyboxRenderer owns. Present = `drawSky` can draw this frame's sky objects;
   * omitted = no sky state is evaluated (a host that keeps three.js drawing the sky passes none).
   */
  sky?: SkyFrameInput;
  /**
   * Enhanced water (E11, `water/`): level 1 (Low) drifts the water terrain's textures, flows running water along the way it runs and tints the lit water toward the sky by view angle.
   * Omitted or `level` 0 = off: the frame is exactly what it is without the feature (the plain `land` program, no field, no extra upload or bind).
   */
  water?: WaterFrameInput;
  /**
   * The colour the host cleared this frame to (fog colour while the fog is on outdoors, else the scene background, else black; display-encoded rgb), for a sky probe's faces to clear to the
   * same colour where no sky draw covers them. Read during the frame only (the host may reuse the array). Absent: a probe clears to the fog colour, else black.
   */
  skyProbeClear?: ArrayLike<number>;
}

/**
 * One frame of env-cell visibility as the host's cell feed hands it over: the host's `CellFrame` (dreamweave/acgl2/cellFeed.ts), restated STRUCTURALLY
 * (this package never imports the renderer). Its sets are `CellIdSet` / `CellRects` classes (typed arrays plus a `count`), not `Set`s: `ids[0 .. count)`
 * lists the members, `CellRects.vals[4i .. 4i+4)` is the rectangle of `ids[i]`. The host REUSES the object and its sets: read it during the call, copy
 * what is kept. `tests/verify-acgl2-cell-filing.ts` pins `Acgl2` to the host's `Acgl2CellFeed`, so a change to either shape fails tsc there.
 */
export interface CellIdListInput { readonly ids: Uint32Array; readonly count: number }
export interface CellRectsInput { readonly ids: Uint32Array; readonly vals: Float64Array; readonly count: number }
export interface CellFrameInput {
  mode: number;
  frameNo: number;
  landscape: boolean;
  readonly drawn: CellIdListInput;
  readonly rects: CellRectsInput;
  readonly openGate: CellIdListInput;
  readonly pool: CellIdListInput;
  /** The indoor view's record (mode 1 only): what the landscape backdrop clip bounds its openings from (`BackdropClip.ts`). Absent or null: the landscape draws whole. */
  readonly indoor?: BackdropIndoorInput | null;
  /** The frame's outdoor doorway cull (the host's `DoorwayCull`, structurally `DoorwayJudge`); absent or null: nothing is skipped. */
  readonly doorway?: DoorwayJudge | null;
}

/** What `setCellFrame` last recorded (scalars only: no per-frame allocation). */
export interface CellFrameRecord { frames: number; mode: number; frameNo: number; landscape: boolean; drawn: number; rects: number; openGate: number; pool: number }

export interface DrawTarget {
  framebuffer: WebGLFramebuffer | null;
  width: number;
  height: number;
  /**
   * The sample count of `framebuffer` when the host knows it (an offscreen target it built). Omitted: acgl2 asks GL (`SAMPLES` of the bound draw framebuffer) once per
   * (framebuffer, size) and remembers it; only the `foliage` effect needs it (alpha-to-coverage does nothing into a single-sampled target).
   */
  samples?: number;
  /**
   * The target's alpha is read later as how much of each pixel the solid world covers (`PostStage.needsCoverage`; the host cleared it to 0): `drawSky` and `drawAlpha` leave it as it is. Omitted: every
   * pass writes alpha by its own blend.
   */
  coverage?: boolean;
}

export interface PlacedObject {
  objId: number;
  /** 16 floats, column-major, world space. */
  m: Float64Array;
}

export type StaticKind = 'static' | 'building' | 'scenery';

export interface Acgl2Init {
  gl: WebGL2RenderingContext;
  /** Run the startup driver self-check (default true). See Acgl2.health. */
  selfCheck?: boolean;
  /** Draw-list executor switches (default both off). */
  executor?: Partial<ExecOptions>;
  /** Arena starting capacities (tests and the smoke tool shrink them to exercise growth). */
  arena?: MeshArenaOptions;
  /** Texture-array limits and starting layers. */
  textures?: TextureArraysOptions;
  /**
   * Part rows reserved for dynamic parts (server objects the host poses per frame: `world.dyn`). Default 0 = no band, so the part rows of an
   * existing host do not move; a host that poses server objects passes RECOMMENDED_DYNAMIC_PARTS or its own size. Static parts take the rows
   * after the band, so this is also where the first static part's row index starts.
   */
  dynamicParts?: number;
  /**
   * Default-animation statics (A4.3): with a dynamic band, a landblock static or scenery whose Setup has a DefaultAnimation loops it in the band (README "Default-animation
   * statics"). false = file them at their Resting pose as a static row (the pre-A4.3 behaviour, and what a world with no band always does).
   */
  animatedStatics?: boolean;
  /** Retail's pacing for those statics, seconds: `MIN_QUANTUM` (1/30) when omitted; 0 steps on every `updateStatics` like the three.js driver. */
  staticMinQuantum?: number;
  /**
   * World particle emitters whose blend needs no order are drawn from records on the graphics card (particles/GpuStore.ts; README "Particle records on the card"):
   * the particle programs are compiled with the record branch and the store is made. A context that fails the store's gate or self-check keeps the attribute path.
   */
  particleRecords?: boolean;
  /**
   * The colour look the host's graphics settings ask for at start: `grade` = the inline colour grade, `vivid` = the vivid one. The scene programs are built for it at once (`ProgramSet`), so
   * no copy is compiled to be thrown away. Omitted = `none`: the plain programs, raised by the first frame that asks for more.
   */
  look?: 'none' | 'grade' | 'vivid';
  /**
   * One copy of each scene program, at the highest look wanted (default true). false (`?onecopy=0`, the paired measurement): the plain programs at start (`look` is ignored), a grade and a
   * vivid copy compiled beside them when asked, the lower copies kept and bound for the lower looks.
   */
  oneCopy?: boolean;
  /**
   * Never wait for a shader link with the page stopped (gl/LinkQueue.ts; default false, `?linkqueue=0` on the page). On a context without KHR_parallel_shader_compile the
   * links go through the context's queue, one at a time, and the constructor returns with the core still building: draw no world until `coreReady` (`onCoreReady`). With
   * the extension everything links as without this. Either way `prepare` may start the feature programs ahead of the first frame and `readiness` then covers them.
   */
  linkQueue?: boolean;
  /**
   * Which programs the instance builds. 'world' (default): the whole base family. 'viewport': only what a creature viewport draws (`viewportProgramSources`), for a
   * host that never draws a world frame (the front door's preview): `beginFrame` throws, `prepare` does nothing and there is no gl_DrawID form.
   */
  family?: 'world' | 'viewport';
}

/** What the graphics settings will draw with, for `Acgl2.prepare`: each field asks for the program set the first such frame would compile. */
export interface ProgramPlan {
  /** Foliage sway (`FrameInput.sway`). */
  sway: boolean;
  /** The detail-level dither fade (`FrameInput.detailFade`). */
  detailFade: boolean;
  /** Soft glow edges (`FrameInput.softGlow` above 0). */
  softGlow: boolean;
  /** The Enhanced water level (`FrameInput.water.level`): 0 none, 1, 2. */
  water: number;
  /** The grass programs as a `GRASS_PROGRAM_BITS` mask and whether they receive the sun shadow; null: no grass. */
  grass: { programs: number; receiver: boolean } | null;
  /** The god rays post stage. */
  godRays: boolean;
  /** Far scenery (`FrameInput.farScenery`): its programs, and the GPU memory its pictures go in. */
  farScenery?: boolean;
  /** Falling rain drops (`FrameInput.rain`). */
  rain?: boolean;
}

/** A dynamic band size for a host that poses server objects: 4096 parts (a humanoid is about 25, so roughly 160 of them; 16 rows of the part texture). */
export const RECOMMENDED_DYNAMIC_PARTS = 4096;

export interface Acgl2Health {
  ok: boolean;
  /** Why not (self-check failure, program link failure, device below the WebGL2 minimums). */
  reason?: string;
}

/** The projection `softProj` holds before a first frame (no perspective: the fade cannot run). */
const ZERO_PROJ: ArrayLike<number> = new Float32Array(16);
const NOT_READY = 'acgl2: the world is not available (unhealthy GL core, or beginFrame was not called)';
const lookOfName = (look: Acgl2Init['look']): Look => (look === 'vivid' ? LOOK_VIVID : look === 'grade' ? LOOK_GRADE : LOOK_PLAIN);

/** The dat access `attachDats` needs: client_portal (0x13000000 region, surfaces, models, textures) and client_cell_1 (landblocks). */
export interface Acgl2Dats extends LoaderSources {
  /** client_highres.dat for TextureDecoder (optional). */
  highRes?: import('@ac/dat-parser/DatDatabase.js').DatDatabase | null;
  portal: LoaderSources['portal'] & import('@ac/dat-parser/RangedDat.js').DatFileSource;
}

/**
 * The GL core. The constructor reads the device limits, runs the self-check, starts compiling the program family (all at once,
 * KHR_parallel_shader_compile when present) and builds the arenas, data textures and uniform buffers. It issues raw GL calls
 * (self-check, program compile, buffer and texture creation).
 *
 * ---- HOST CONTRACT (the world context belongs to acgl2; C13b removed three.js from it) -----------------------------------
 * Before our passes the host calls `acgl2.invalidateGlState()` (forget OUR shadow, because the host's own raw GL, the frame's clear or an
 * overlay, ran in between). The executor and the uploads also set the state they depend on explicitly (depth func, frontFace,
 * alpha-to-coverage, stencil, pixel store); framebuffer, viewport, scissor box and bound buffers are the host's.
 *
 * ---- HOST CALL ORDER (M1-6) ------------------------------------------------------------------------------------------------
 *   once:    `new Acgl2({ gl })`, `finishPrograms()`, `attachDats({ cell, portal, region })`.
 *   streaming: `loadBlock(landblockId, objects)` for every terrain block of the grid (objects = inside the object ring),
 *            `unloadBlock(id)`, and `setObjectsLoaded(id, bool)` as the ring moves. `loadBlock` returns false for a block with no file AND for
 *            a full world (MAX_BLOCKS slots): `stats.blocksRefused` counts those, and a non-zero count means terrain is missing.
 *            `setFocus(id)` (optional) says which block "nearest" is measured from when full (default: the last frame's camera block).
 *   per frame: acgl2.invalidateGlState(); `beginFrame(frame)`; `drawOpaque(target)` (terrain, punch, opaque
 *            + clip objects); the host draws what it still owns between the two (sky, creatures, particles); `drawAlpha(target)`;
 *            read `stats`.
 */
/** The staging capacity of each sky particle layer (instances): the weather emitters are a few hundred particles. */
const SKY_PARTICLE_CAPACITY = 4096;

/**
 * What the indoor view's opening mask paints outside the openings (`maskOutsideOpenings`): a dim warm brown, near an interior's shadow. It shows only through the pinholes of a
 * room's geometry, where the landscape showed before; the frame's fog colour there made bright specks that flickered as the camera turned (measured in the Holtburg inn and a shop).
 */
const MASK_R = 40 / 255, MASK_G = 32 / 255, MASK_B = 22 / 255; // three constants: read out of an array on the way into a GL call, each would box per frame
export const OPENING_MASK_FILL: readonly [number, number, number] = [MASK_R, MASK_G, MASK_B];

/** Whether the sky (objects, gradient, weather layers) draws this frame: only with the landscape (retail GameSky::Draw runs inside LScape::draw). No world yet = the outdoor default. */
export function skyDrawnThisFrame(world: { readonly landscapeDraws: boolean } | null | undefined): boolean {
  return world ? world.landscapeDraws : true;
}

export class Acgl2 {
  readonly gl: WebGL2RenderingContext;
  readonly caps: Capabilities;
  readonly cache: GlStateCache;
  readonly executor: Executor;
  readonly arena: MeshArena | null = null;
  readonly textures: TextureArrays | null = null;
  readonly parts: PartMatrices | null = null;
  readonly surfaces: SurfaceRecords | null = null;
  readonly ubos: FrameUbos | null = null;
  /**
   * The `Lights` uniform block (gl/Lights.ts) and its CPU table. Per frame the host fills `lightTable` (`reset(camera)`, `addLight`, `addSet`) and calls
   * `lights.update(lightTable)`; both the draw paths bind the block, so a `cell` draw sees whatever the last update wrote (count 0 before the first).
   */
  readonly lights: LightUbo | null = null;
  /** The `Highlight` uniform block (gl/Highlight.ts): the hover highlight's ranges and look, written by `setHighlight`, read by the `mesh` and `cell` programs. */
  readonly highlight: HighlightUbo | null = null;
  /** The building and environment detail images and their tilings (A4.6), set from the region by `attachDats`. Null while the GL core is unhealthy. */
  readonly detail: DetailTextures | null = null;
  readonly lightTable = new LightTable();
  /**
   * The glow lights (the DreamWeave outdoor lamp / torch light, world/GlowLights.ts): the landblock statics' Setup lights, fed by the loader
   * for a frame. Picked into the Lights block's glow region by `beginFrame` when the frame's `glowGain` is above 0.
   */
  readonly glow = new GlowIndex();
  private glowWasLive = false;
  /** The weapon glow lights of this frame (`ServerObjects.collectGlow` with no pool): they go to the glow region through `glow.setWeapons`. Cleared every frame. */
  private readonly weaponLights = new LightList();
  /** The camera `beginFrame` was last given (f64, copied: the Frame block and the light positions must be relative to the SAME camera). */
  private readonly frameCamera = new Float64Array(3);
  private cameraKnown = false;
  readonly programs: ProgramSet | null = null;
  /** The world model (null while the GL core is unhealthy). */
  readonly world: World | null = null;
  /** Dat-backed loading (set by `attachDats`). */
  readonly loader: WorldLoader | null = null;
  readonly lib: ModelLib | null = null;
  /** ObjDesc -> surfaces for dynamic objects (A3.1): `appearance.set(handle, { perPartTextureOverrides, paletteColors })`. Set by `attachDats` when the world has a dynamic band. */
  readonly appearance: AppearanceLib | null = null;
  /** Env cells (M2): the cell library and the loader that files cells into the world (set by `attachDats`). */
  readonly cellLib: CellLib | null = null;
  readonly cellLoader: CellLoader | null = null;
  /** The server-object build layer over the dynamic band (A3.2): null until `attachDats`, and null when the band is off (`dynamicParts` 0). */
  readonly serverObjects: ServerObjects | null = null;
  /**
   * Second viewports (A4.8, retail's CreatureMode): `viewports.create({ rect })` returns a `Viewport` with its own camera, light, ambient and server
   * objects, drawn into a rectangle of the target by `viewport.render(target)` after the main frame. Null while the GL core is unhealthy; `create`
   * needs `attachDats` and a non-zero `dynamicParts` (its objects take rows of the band). See world/Viewports.ts.
   */
  readonly viewports: ViewportSet | null = null;
  private portalDat: Acgl2Dats['portal'] | null = null;
  private viewportHostObj: ViewportHost | null = null;
  /** The particle emitters (A4.4): `start` / `stop` / `update(dt)`; drawn by `drawOpaque` / `drawAlpha`. Null until `attachDats`. */
  readonly particles: Particles | null = null;
  /** The retail sky (A4.5): `beginFrame` evaluates it from `FrameInput.sky`, `drawSky(target, 0 | 1)` draws it. Null until `attachDats`. */
  readonly sky: SkyPass | null = null;
  /** The horizon ring (M6): DreamWeave's distant terrain ring, handed over by the host and drawn at the end of `drawOpaque` while `horizon.active`. Null until the programs are built. */
  readonly horizon: HorizonRing | null = null;
  /** The world markers (M6): the host's quest glyphs, pin and nav beams, patrol rings and labels, handed over as data and drawn at the end of `drawAlpha` while `markers.active`. Null until the programs are built. */
  readonly markers: MarkerPass | null = null;
  /** The contact (blob) shadows (Enhanced V3): the host's list of ground ellipses (`FrameInput.contactShadows`), drawn in one instanced draw at the end of `drawOpaque`. Null until the programs are built. */
  readonly contactShadows: ContactShadowPass | null = null;
  /**
   * The post chain (F1): the host's frame draws into its offscreen scene target while a registered stage is enabled, and finishes with a composite onto the default framebuffer (post/PostChain.ts).
   * Always present; it allocates nothing and issues no GL call until a stage is enabled. Register stages with `post.register`.
   */
  readonly post: PostChain;
  /**
   * The per-pass GPU timer (U0b): TIME_ELAPSED queries around the shadow pass, the sky passes, opaque, alpha, the markers and every post-chain pass. OFF by default and then issues no GL call at all;
   * a perf tool (or the DreamWeave GPU meter, through the page handle) turns it on with `gpuTimer.setEnabled(true)` and reads `gpuPassMs()` / `gpuTimer.drain`. See gl/GpuPassTimer.ts.
   */
  readonly gpuTimer: GpuPassTimer;
  /** The sky gradient sphere (M6): DreamWeave's layer under the sky objects, handed over by the host and drawn first by `drawSky(t, 0)` while `skyGradient.active`. Null until the programs are built. */
  readonly skyGradient: SkyGradient | null = null;
  /** The sky's weather-carrier particle layers (A4.5b), [before the world, after it]: started with `startSkyParticle`, laid out in `beginFrame`, drawn by `drawSky`. Null until `attachDats`. */
  readonly skyParticles: readonly [Particles, Particles] | null = null;
  private healthState: Acgl2Health = { ok: true };
  private pipelines: ExecPipeline[] | null = null;
  /** The `foliage` effect's table (the standard one with the clip pipelines swapped, `makeA2cPipelines`), built on first use and rebuilt with the standard table. */
  private a2cTable: { base: readonly ExecPipeline[]; table: ExecPipeline[] } | null = null;
  /** The `foliage` effect this frame (`FrameInput.foliageA2c`). */
  private foliageWanted = false;
  /** The multi-pass alpha table (the standard one with the clip pipelines blended, `makeMultiPassAlphaPipelines`), built on first use and rebuilt with the standard table. */
  private mpaTable: { base: readonly ExecPipeline[]; table: ExecPipeline[]; legacy: ExecPipeline[]; depth: ExecPipeline[] } | null = null;
  /** Multiple Pass Alpha this frame (`FrameInput.multiPassAlpha`: the retail Options row or the `multiPassAlpha` effect). */
  private mpaWanted = false;
  /** Multiple Pass Alpha's order this frame (`FrameInput.multiPassAlphaDepthFirst`): true = the clip rows depth only first, then blended LEQUAL; false = blended first (LESS), then the depth-only redraw. */
  private mpaDepthFirst = true;
  /** Multi-pass alpha report: world lists drawn with the blended clip table. */
  readonly multiPassAlphaStats = { lists: 0, depthPasses: 0 };
  /** The `SAMPLES` of the last framebuffer asked about (see `targetSamples`). */
  private sampleProbe: { fb: WebGLFramebuffer | null; w: number; h: number; n: number } | null = null;
  /** GL `SAMPLES` queries `targetSamples` made, for any caller (foliage or grass). */
  private sampleProbes = 0;
  /** Foliage report: frames whose world lists drew the A2C table, frames the effect was on but the target had no samples, GL `SAMPLES` queries the foliage path made. */
  readonly foliage = { a2cLists: 0, noSamples: 0, probes: 0, lastSamples: -1 };
  private programsDone = false;
  private programFailure: string | null = null;
  private shaderParams: ShaderParams = { partsPerRow: 0, surfacesPerRow: 0 };
  /** The particle record store (`Acgl2Init.particleRecords`; `usable` false with a `reason` when this context cannot keep records), or null when not asked for. */
  readonly particleStore: GpuStore | null = null;
  private filterSpace: FilterSpace = 'gamma';
  private multiBuilt = false;
  /** V4: the fade variants of the mesh / cell programs (plain pair, gl_DrawID pair) are compiled the first time a frame asks for the fade, so Classic never links them. */
  private fadeSingleBuilt = false;
  private fadeMultiBuilt = false;
  /** V4: the fade variants live in their own ProgramSet, so linking them never touches the standard programs, pipelines or the shadow pass. Null until a frame asks for the fade. */
  private fadeSet: ProgramSet | null = null;
  /** The fade variants were compiled and their links are being waited for (`fadeProgramsReady` resolves them at a frame boundary once they are done). */
  private fadePending = false;
  /** The fade variants are linked and in the pipeline table. */
  private fadeResolved = false;
  /** A fade variant failed to compile or link: the fade is off for this context (the renderer is not), the reason is here and was logged once. */
  fadeFailure: string | null = null;
  /**
   * V5: the foliage-sway variants (`meshSway`, `shadowSway`, `meshMultiSway`, and the fade+sway pair when the detail fade is wanted too) live in a ProgramSet of their own, like V4's fade
   * variants: linking them never touches the standard programs or blocks a draw (`swayProgramsReady`). Null until a frame with the foliage switch on asks for them.
   */
  private swaySet: ProgramSet | null = null;
  /** Which sway program groups were compiled into `swaySet` (so a later frame compiles only what is still missing). */
  private readonly swayBuilt = { single: false, multi: false, fadeSingle: false, fadeMulti: false };
  /** Sway variants were compiled and their links are being waited for. */
  private swayPending = false;
  /** The base sway variants (`meshSway`, `shadowSway`, `meshMultiSway`) are linked. */
  private swayResolved = false;
  /** The fade+sway pair is linked too, so a fading foliage part keeps swaying. */
  private swayFadeLinked = false;
  /** What the pipeline table and the shadow pass use right now: 0 = today's programs, 1 = the sway variants, 2 = the sway variants and the fade+sway pair. */
  private swayKey = 0;
  /** A sway variant failed to compile or link: the sway is off for this context (the renderer is not), the reason is here and was logged once. */
  swayFailure: string | null = null;

  // ---- Enhanced water (E11): created when a frame first asks for it, released when a frame stops asking.
  private waterSys: WaterSystem | null = null;
  /** The `landWater` program's own ProgramSet (a link failure there costs the water, not the world). */
  private waterProgs: ProgramSet | null = null;
  /*
   * The colour looks (gl/ProgramSet.ts `Look`: plain < grade < vivid). Each program set holds ONE copy of each scene program, at the highest look wanted; that copy draws every lower look through
   * the Frame block's uniforms, so lowering compiles nothing and takes effect at once. Raising builds the higher copies beside the drawing ones and switches every set in one frame.
   */
  /** A grade copy of a program failed to link: the grade falls back to the post chain's stage for this context (logged once). */
  private gradeFailure: string | null = null;
  /** A vivid copy of a program failed to link (W1, vividGrade): said once; the inline grade then runs the plain grade and the stage path its plain program, the effect off. */
  private vividFailure: string | null = null;
  /** One copy per program (`Acgl2Init.oneCopy`, default true). */
  private readonly oneCopy: boolean;
  /** The highest look this context can give (lowered by a failed copy, back to vivid on a context restore). */
  private lookCap: Look = LOOK_VIVID;
  /** The look the program sets build at. */
  private lookTarget: Look = LOOK_PLAIN;
  /** Every set that draws holds at least this look. */
  private lookShown: Look = LOOK_PLAIN;
  /** The highest look ever asked for (by `Acgl2Init.look` or a frame): what a context restore builds. */
  private lookAsked: Look = LOOK_PLAIN;
  /** The look the frame in progress draws. */
  private lookDrawn: Look = LOOK_PLAIN;
  /** The frame draws graded right now. */
  private gradeUsing = false;
  /** Bumped by every context restore: the host re-arms the inline grade (a failure latch it keeps) when it changes. */
  gradeEpoch = 0;
  /** What `beginFrame` actually did, cumulative: graded (twins bound and a picture size packed), twins bound with no size, plain programs. Integers only: nothing allocates. */
  readonly gradeStats = { graded: 0, twinsNoSize: 0, plain: 0 };
  /** Milliseconds the vivid copies took from start to linked (W1, vividGrade; 0 until they have), the longest of the sets; read by tools/w1-grade-shots.ts. */
  vividLinkMs = 0;
  // ---- Enhanced passive grass (PoC): created when a frame first asks for it, released when a frame stops asking. Its program has a ProgramSet of its own (a link failure costs the grass, not the world).
  private grassProgs: ProgramSet | null = null;
  private grassField: GrassFieldApi | null = null;
  private grassPass: GrassPass | null = null;
  private grassProgState: 'none' | 'compiling' | 'ready' | 'failed' = 'none';
  /** The grass programs the current set was (or is being) compiled with, as a `GRASS_PROGRAM_BITS` mask: what frames asked for so far, never more. */
  private grassCompiled = 0;
  /** Whether the current grass set was compiled WITH the shadow receiver (GrassInput.receiveShadow at the time); a frame that asks otherwise recompiles. */
  private grassRecv = false;
  /** The set being compiled to replace the live one (a look switch, or the receiver flag flipping): the live set keeps drawing until this one has linked, then they swap. */
  private grassNext: ProgramSet | null = null;
  private grassNextMask = 0;
  private grassNextRecv = false;
  /** A set compiled WITH the receiver failed to link: the grass stays on the receiver-less programs (the receiver is a refinement, never worth losing the grass) until a release or a context restore. */
  private grassRecvBroken = false;
  private grassRecvWarned = false;
  private grassFailure: string | null = null;
  private grassWarned = false;
  private waterProgState: 'none' | 'compiling' | 'ready' | 'failed' = 'none';
  private waterFailure: string | null = null;
  private waterWarned = false;
  /** The reusable `landWater` land pipeline `waterSwapIn` puts in the table. */
  private waterPipe: ExecPipeline | null = null;
  // ---- Enhanced water level 2 (E12): the `landWater2` program (its own set: a failure costs the level 2 look, not the water) and the sky probe whose cube it reflects; both exist only while a frame asks for level 2.
  private water2Progs: ProgramSet | null = null;
  private water2State: 'none' | 'compiling' | 'ready' | 'failed' = 'none';
  private water2Failure: string | null = null;
  private water2Warned = false;
  private waterProbe: SkyProbe | null = null;
  /** The plain land pipeline while `runWorldList` has the water one swapped into the table (restored after the list). */
  private waterSwapped: ExecPipeline | null = null;

  private readonly initOpts: Acgl2Init;
  /** The queue the links wait in: `Acgl2Init.linkQueue` on a context without parallel compile; null: they are issued at once. */
  private links: LinkQueue | null = null;
  /** `Acgl2Init.linkQueue`: `prepare` works and `readiness` waits for the feature sets too. */
  private linkWait: boolean = false;
  /** Queue mode's mesh-only table, for the portal tunnel while the base set is still linking. */
  private tunnelPipelines: ExecPipeline[] | null = null;
  /** `Acgl2Init.family` 'viewport'. */
  private viewportOnly: boolean = false;
  private readonly tunnelPacer = new FramePacer();
  private coreListener: ((failure: string | null) => void) | null = null;

  constructor(init: Acgl2Init) {
    this.initOpts = init;
    this.linkWait = init.linkQueue === true;
    this.viewportOnly = init.family === 'viewport';
    this.oneCopy = init.oneCopy !== false;
    const gl = init.gl;
    this.gl = gl;
    this.gpuTimer = new GpuPassTimer(gl);
    this.post = new PostChain(gl);
    this.post.timer = this.gpuTimer;
    this.post.register(createGradeStage(() => this.post.grade, () => (this.vividFailure === null ? this.post.gradeParams : null))); // E3: the built-in colour grade, on while the host's `post.grade` switch is
    this.post.register(createGodRaysStage(() => this.post.godRays)); // W4: the god rays, on while the host's `post.godRays.strength` is above 0
    this.caps = readCapabilities(gl);
    flatFromFirstCorner(gl);
    this.cache = new GlStateCache(gl);
    this.executor = new Executor(this.cache, this.caps.multiDraw, init.executor);
    this.softDepth = new SoftDepth(gl, this.cache);
    this.executor.programHook = (p) => { this.shadowPass?.armProgram(p); this.softDepth.armProgram(p); }; // the shadow receiver and the soft glow fade reach whatever program a draw binds (draw/ShadowPass.ts, draw/SoftDepth.ts armProgram)
    try { assertLimitsUsable(this.caps); } catch (e) {
      this.healthState = { ok: false, reason: e instanceof Error ? e.message : String(e) };
      return;
    }
    const check = init.selfCheck === false ? { ok: true } : runSelfCheck(gl);
    if (!check.ok) { this.healthState = { ok: false, reason: check.reason }; return; }
    const mutable = this as { -readonly [K in 'programs' | 'arena' | 'textures' | 'parts' | 'surfaces' | 'ubos' | 'lights' | 'highlight' | 'detail']: Acgl2[K] };
    this.filterSpace = init.textures?.filterSpace ?? 'gamma';
    // The linearTex key is present only in the measurement mode, so the default params object is exactly what it was.
    this.shaderParams = shaderParamsFor(this.caps, this.filterSpace);
    if (init.particleRecords === true) { // before the program family: the particle programs read records only when the store works
      const store = new GpuStore(gl, this.cache);
      (this as { particleStore: GpuStore | null }).particleStore = store;
      if (store.usable) this.shaderParams = shaderParamsFor(this.caps, this.filterSpace, true);
      else console.warn(`[acgl2] particle records are off; particles keep the attribute path (${store.reason})`);
    }
    // The gl_DrawID programs are an extra compile and link: build them up front only when multidraw is already switched on,
    // else lazily in setExecutorOptions (multidraw defaults off).
    this.lookTarget = this.lookShown = this.lookAsked = this.oneCopy ? lookOfName(init.look) : LOOK_PLAIN;
    if (init.linkQueue === true) {
      const queue = linkQueueFor(gl, { parallel: this.caps.parallelShaderCompile });
      if (!queue.parallel) { this.links = queue; primeOffscreenLimits(gl); } // asked here, while nothing is in flight
    }
    const build = (): ProgramSet => this.buildBase(this.wantsMulti(init.executor));
    mutable.programs = build();
    // The store's self-check runs small programs of its own; a driver can pass it and still not link the `particle` program that reads records, which would take all of
    // acgl2 with it. So that one link is asked for here (every link is already issued; `finishPrograms` would wait for it anyway): refused, the family is built plain.
    // In queue mode nothing is asked here: the answer is taken when that link settles (`baseLinked`).
    if (this.shaderParams.particleGpu === true && this.links === null) {
      const why = mutable.programs.linkFailure('particle');
      if (why !== null) {
        this.particleStore!.turnOff(why);
        console.warn(`[acgl2] particle records are off; particles keep the attribute path (${why})`);
        const { particleGpu: _off, ...plain } = this.shaderParams;
        this.shaderParams = plain;
        mutable.programs.dispose();
        mutable.programs = build();
      }
    }
    this.multiBuilt = this.wantsMulti(init.executor);
    mutable.arena = new MeshArena(gl, init.arena);
    mutable.textures = new TextureArrays(gl, this.cache, this.caps, init.textures);
    mutable.textures.setMaxMipLevels(RETAIL_MAX_MIP_LEVELS); // retail builds at most 4 levels per object / building / env-cell texture (ImgTex::CreateD3DTexture @ 0053edb0)
    mutable.parts = new PartMatrices(gl, this.cache, this.caps);
    mutable.surfaces = new SurfaceRecords(gl, this.cache, this.caps);
    mutable.ubos = new FrameUbos(gl, this.cache);
    mutable.lights = new LightUbo(gl, this.cache);
    mutable.highlight = new HighlightUbo(gl, this.cache);
    mutable.detail = new DetailTextures(gl, this.cache);
    const empty: ModelStore = { batches: new BatchTable(), meshes: [], chains: [] };
    (this as { world: World | null }).world = new World(this.cache, this.arena!, this.parts!, this.ubos!, empty, { dynamicParts: init.dynamicParts ?? 0 });
    (this as { viewports: ViewportSet | null }).viewports = new ViewportSet(() => this.viewportHost());
    (this as { horizon: HorizonRing | null }).horizon = new HorizonRing({
      gl, cache: this.cache, executor: this.executor,
      program: () => this.programs?.programs.get('horizon') ?? null,
      bindFrame: () => { this.ubos?.bind(); },
    });
    (this as { markers: MarkerPass | null }).markers = new MarkerPass({
      gl, cache: this.cache, executor: this.executor,
      program: () => (this.softBound ? this.softSet?.programs.get('markerSoft') : undefined) ?? this.programs?.programs.get('marker') ?? null, // the soft variant while the soft glow is bound (a marker item with soft 0 draws the same through it)
      bindFrame: () => { this.ubos?.bind(); },
      softLive: () => this.softDepth.isLive,
    });
    (this as { contactShadows: ContactShadowPass | null }).contactShadows = new ContactShadowPass({
      gl, cache: this.cache, executor: this.executor,
      program: () => this.programs?.programs.get('contact') ?? null,
      bindFrame: () => { this.ubos?.bind(); },
    });
    (this as { skyGradient: SkyGradient | null }).skyGradient = new SkyGradient({
      gl, cache: this.cache, executor: this.executor,
      program: () => this.programs?.programs.get('skygrad') ?? null,
      bindFrame: () => { this.ubos?.bind(); },
    });
    this.cache.invalidate();
  }

  /** The viewports' view of this core (getters: the arena, uniform buffers and programs are replaced on a lost context). Null until `attachDats` with a dynamic band. */
  private viewportHost(): ViewportHost | null {
    const w = this.world;
    if (!w || !w.dyn || !this.lib) return null;
    if (this.viewportHostObj) return this.viewportHostObj;
    const self = this;
    const dyn = w.dyn;
    return this.viewportHostObj = {
      gl: this.gl, cache: this.cache, executor: this.executor, world: w, dyn,
      get lib() { return self.lib!; },
      get arena() { return self.arena!; },
      get textures() { return self.textures!; },
      get parts() { return self.parts!; },
      get surfaces() { return self.surfaces!; },
      get detail() { return self.detail; },
      get lights() { return self.lights; },
      get vao() { return self.arena!.vertexArray; },
      get particles() { return self.particles; },
      markerProgram: () => this.programs?.programs.get('marker') ?? null,
      standardPipelines: () => this.standardPipelines(),
      shadowOff: () => { this.shadowOff(); },
      shadowLeave: () => { this.shadowLeave(); },
    };
  }

  /**
   * The appearance layer's remap sink (A4.8c): a viewport object's surface remap goes to the VIEWPORT that holds the handle (its fill reads its own band's remap),
   * any other handle to the world band. A field, not a method: `AppearanceLib` keeps the function and calls it with no receiver.
   */
  private readonly routeRemap = (h: number, remap: SurfaceRemap | null): boolean => {
    const vp = this.viewports?.ownerOf(h) ?? null;
    if (vp !== null) return vp.setRemap(h, remap);
    return this.world?.dyn?.setRemap(h, remap) ?? false;
  };

  /**
   * The hover highlight (prototype): tint the objects named by `handles[0..n)` (at most 4; the rest are ignored; a dead handle is skipped). Call it when the handle set or the look
   * CHANGES (calling it every frame is fine too). The handles are COPIED, so the caller may reuse its array. The core keeps the request and re-resolves the handles to part-row ranges
   * (`DynamicParts.rowsOf`) itself on every world draw, so an object that moves in the band, is freed, or whose handle is reused is followed without another call. The `Highlight` block
   * (gl/Highlight.ts) is uploaded only when the packed bytes changed, so a steady hover, and nothing hovered (n = 0, style 0 or no live handle: the all-zero block the buffer starts with), cost no GL
   * call. The core allocates nothing, in the call or in the per-frame re-resolve (a fractional look passed through a non-inlined call is boxed by the caller).
   *   style     0 off; any other value (NaN excepted) is the tint, added to the lit term before retail's clamp. (The owner dropped glow and rim; the lane is kept so the host needs no change.)
   *   r, g, b   the colour (0..1, not clamped); `strength` its weight (above 0, else off); `pulseHz` 0 for steady, else the rate of a 0.65 +/- 0.35 sine on the frame clock.
   * Only the `mesh` and `cell` programs read it (objects, held items, env cells); land, particles, shadows, markers and the viewport scenes' own passes are untouched. Switching the
   * look is a buffer write: no shader is rebuilt. A held item or a viewport (paperdoll) object is a handle of its own, so it highlights only when its handle is passed.
   * A no-op while the GL core is unhealthy.
   */
  setHighlight(handles: Int32Array, n: number, style: number, r: number, g: number, b: number, strength: number, pulseHz: number): void {
    const dyn = this.world?.dyn;
    const ubo = this.highlight;
    if (!ubo || !dyn) return;
    ubo.style = style; ubo.r = r; ubo.g = g; ubo.b = b; ubo.strength = strength; ubo.pulseHz = pulseHz; // stored here, not passed on: no double crosses a call boundary
    ubo.takeHandles(handles, n);
    ubo.refresh(dyn);
  }

  /** The frame's re-resolve of the held highlight (see `setHighlight`). */
  private refreshHighlight(): void {
    const dyn = this.world?.dyn;
    if (dyn) this.highlight?.refresh(dyn);
  }

  /** The particle layer of the viewport that holds the object `h`, or null for a world object (`Particles.start` routes a viewport object's emitter there; A4.8b). */
  scopeFor(h: number): Particles | null {
    const vp = this.viewports?.ownerOf(h) ?? null;
    return vp ? vp.particleLayer() : null;
  }

  /**
   * The portal-space tunnel on a new second viewport covering `rect` (retail draws it on a CreatureMode viewport, gmSmartBoxUI::PostInit @ 004d6b60):
   * `tunnel.start(nowMs)`, then `tunnel.render(target, { nowMs, rollDeg, viewDistanceRatio, gameFovDeg })` each frame after the main frame. The roll,
   * the fade and the sounds stay the host's (A3.3). Needs `attachDats` and a dynamic band.
   */
  createPortalTunnel(rect: ViewportRect): PortalTunnel {
    if (!this.viewports || !this.portalDat) throw new Error('acgl2: attachDats first (and a non-zero dynamicParts)');
    const set = this.viewports, vp = set.create({ rect });
    vp.yieldsToLinks = this.links !== null;
    return new PortalTunnel(vp, this.portalDat, () => set.destroy(vp)); // the tunnel owns its viewport: dispose frees it
  }

  /** Whether the GL core is usable: false after a failed self-check, a device under the WebGL2 minimums or a link failure. */
  get health(): Acgl2Health { return this.healthState; }

  /** True when the programs finished linking (poll before the first frame to avoid a blocking link wait). */
  programsReady(): boolean { return this.programs ? this.programs.ready() : false; }

  /** The base set's links go through the queue: the constructor did not wait for them, and `finishPrograms` never does. */
  get linksAsync(): boolean { return this.links !== null; }
  /** The world can be drawn: the base programs are linked and the standard table is built. Always false before `finishPrograms` (queue mode: it runs itself). */
  get coreReady(): boolean { return this.programsDone && this.healthState.ok; }
  /** When each program of this context first became usable, by name, `performance.now()` ms (for the live tools; the same with the link queue on or off). */
  get programReadyAt(): Readonly<Record<string, number>> { return readyMarks(this.gl); }

  /** Queue mode: call `fn` once the base set has linked (null) or failed (why), after the constructor and after each `restoreContext`. One listener; it replaces the last. */
  onCoreReady(fn: (failure: string | null) => void): void { this.coreListener = fn; }

  /** The main-thread portal tunnel: may it draw a frame now? No while its mesh program is still linking, or while two of its own frames have not finished (they pile up behind a link). */
  tunnelFrameDue(): boolean {
    if (this.links === null) return true;
    if (!this.programsDone && this.tunnelPipelines === null) return false;
    return this.tunnelPacer.due(this.gl);
  }

  /** The tunnel drew one (pairs with `tunnelFrameDue`). */
  tunnelFrameDone(): void { if (this.links !== null) this.tunnelPacer.drawn(this.gl); }

  private buildBase(multiDraw: boolean): ProgramSet {
    const options = this.setOptions();
    if (this.links !== null) options.onLinked = this.baseLinked;
    const params = { ...this.shaderParams, multiDraw };
    return new ProgramSet(this.gl, this.caps, this.viewportOnly ? viewportProgramSources(params) : programSources(params), options);
  }

  /**
   * Queue mode: one link of the base set has been read, with nothing in flight. The portal tunnel gets its table as soon as `mesh` has linked, a refused particle-record
   * program rebuilds the family plain (what the constructor does without the queue), and the last link finishes the core.
   */
  private readonly baseLinked = (name: ProgramSource['name'], why: string | null, look: Look): void => {
    const set = this.programs;
    if (set === null) return;
    if (name === 'particle' && why !== null && look === LOOK_PLAIN && this.shaderParams.particleGpu === true) {
      this.particleStore!.turnOff(why);
      console.warn(`[acgl2] particle records are off; particles keep the attribute path (${why})`);
      const { particleGpu: _off, ...plain } = this.shaderParams;
      this.shaderParams = plain;
      this.tunnelPipelines = null;
      try { this.softSet?.dispose(); } catch { /* gone either way */ } this.softSet = null; this.softKey = -1; this.softPending = false; // its particle form read the records too
      (this as { programs: ProgramSet | null }).programs = this.buildBase(this.multiBuilt);
      set.dispose();
      return;
    }
    if (name === 'mesh' && why === null && !this.programsDone) this.makeTunnelTable();
    if (!set.ready()) return;
    if (!this.programsDone) {
      this.cache.invalidate(); // this runs from a timer: the host's own GL has been and gone since the shadow last knew the state
      const failure = this.finishPrograms();
      this.tunnelPipelines = null; // done, or a failed colour copy just took programs back (the mesh table is made again when the plain `mesh` links)
      if (this.programsDone) this.coreListener?.(failure);
    } else if (set.compiling && set.finish() === null) this.rebindTable(); // programs added since (the multidraw forms)
  };

  private makeTunnelTable(): void {
    const mesh = this.programs!.peek('mesh');
    if (mesh === null) return;
    this.cache.invalidate();
    this.tunnelPipelines = makeMeshPipelines(this.gl, { mesh });
    // The mesh program declares a shadow sampler: the pass gives it something valid to read, receiver off (as the tunnel's own core does).
    this.shadowPass ??= new ShadowPass(this.gl, this.cache, this.programs!);
  }

  /**
   * The live program sets, in a fixed ten-slot list (null where a set does not exist): the frame path asks every frame and allocates nothing. The length never changes, so the backing
   * store is never freed and regrown (a `length = 0` then `push` allocates every frame).
   */
  private gradeSets(): ReadonlyArray<ProgramSet | null> {
    const out = this.gradeScratch;
    out[0] = this.programs ?? null; out[1] = this.fadeSet; out[2] = this.swaySet; out[3] = this.waterProgs; out[4] = this.water2Progs; out[5] = this.grassProgs; out[6] = this.grassNext; out[7] = this.softSet; out[8] = this.farProgs; out[9] = this.rainProgs;
    return out;
  }
  private readonly gradeScratch: Array<ProgramSet | null> = [null, null, null, null, null, null, null, null, null, null];

  /**
   * The inline colour grade (the grade compiled into each scene program, shaders/gradeInline.ts): `ready` when every program set that draws holds a graded copy, `pending` while they compile
   * (the first frames that ask draw without the grade; the host keeps the frame as it was), `failed` after a grade copy failed to link (logged once; the host then runs the grade as a post
   * stage). A call that asks for a higher look than the sets hold (the vivid grade: `post.gradeParams`, written by the host before the frame) starts the higher copies; the old look keeps
   * drawing until every set has them. Nothing here blocks a draw.
   */
  gradeInlineState(): 'ready' | 'pending' | 'failed' {
    if (this.gradeFailure !== null) return 'failed';
    if (!this.healthState.ok) return 'pending'; // not a grade failure (the frame is a clear anyway): never latch the chain's stage for it
    if (!this.programs || !this.programsDone) return 'pending';
    this.stepLooks(this.post.gradeParams !== null ? LOOK_VIVID : LOOK_GRADE);
    if ((this.gradeFailure as string | null) !== null) return 'failed'; // cast: a copy that failed inside the step
    return this.lookShown >= LOOK_GRADE ? 'ready' : 'pending';
  }

  /** Vivid copies are what draws (tools/lib/acgl2-smoke-page.ts polls it). */
  private get vividActive(): boolean { return this.lookShown === LOOK_VIVID; }

  /** Follow the look a frame wants: start the raise, poll it, and switch every set at once when all of them have it. */
  private stepLooks(wanted: Look): void {
    if (wanted > this.lookAsked) this.lookAsked = wanted;
    const sets = this.gradeSets(); // indexed below: a for-of allocates its iterator every frame
    const target = Math.min(wanted, this.lookCap) as Look;
    let changed = false;
    if (!this.oneCopy && target < this.lookTarget) { // `?onecopy=0`: the vivid grade going off frees its copies, as before
      this.lookTarget = target; this.lookShown = Math.min(this.lookShown, target) as Look;
      for (let i = 0; i < sets.length; i++) sets[i]?.dropFrom((target + 1) as Look);
      changed = true;
    }
    if (target > this.lookTarget) { // every link of every set is started before any status is read (below)
      this.lookTarget = target;
      for (let i = 0; i < sets.length; i++) sets[i]?.raiseTo(target);
    }
    for (let i = 0; i < sets.length; i++) sets[i]?.pollRaise();
    let held: Look = Math.min(this.lookTarget, this.lookCap) as Look;
    for (let i = 0; i < sets.length; i++) { const t = sets[i]; if (t !== null && t.holds < held) held = t.holds; }
    if (held > this.lookShown) {
      this.lookShown = held;
      for (let i = 0; i < sets.length; i++) sets[i]?.promote(held);
      changed = true;
    }
    this.noteLinkMs(sets);
    if (changed) this.rebindTable();
  }

  private noteLinkMs(sets: ReadonlyArray<ProgramSet | null>): void {
    for (let i = 0; i < sets.length; i++) { const t = sets[i]; if (t !== null && t.vividLinkMs > this.vividLinkMs) this.vividLinkMs = t.vividLinkMs; }
  }

  /** The pipeline table holds program handles, and the shadow pass wrote its receiver uniforms to whichever programs were bound: a change in what is bound rebuilds one and re-arms the other. */
  private rebindTable(): void {
    this.rebuildTable();
    this.shadowPass?.invalidate();
  }

  /**
   * A copy of `look` failed while the program works below it (`ProgramSetOptions.onLookFail`; the failing set is already on its way to the lower copies). Logged once per look. The copies the other
   * sets draw stay: they draw every lower look. The renderer stays healthy; only the look is off.
   */
  private readonly lookFail = (look: Look, why: string): void => {
    if (look === LOOK_VIVID) {
      if (this.vividFailure === null) { this.vividFailure = why; console.warn(`[acgl2] the vivid colour grade programs failed to link; the vivid grade is off (${why})`); }
    } else if (this.gradeFailure === null) { this.gradeFailure = why; console.warn(`[acgl2] the inline colour grade programs failed to link; the grade runs as a post stage (${why})`); }
    const top = (look - 1) as Look;
    this.lookCap = Math.min(this.lookCap, top) as Look;
    this.lookTarget = Math.min(this.lookTarget, this.lookCap) as Look;
    this.lookShown = Math.min(this.lookShown, this.lookCap) as Look;
    this.lookDrawn = Math.min(this.lookDrawn, this.lookCap) as Look;
    this.gradeUsing = this.lookDrawn >= LOOK_GRADE;
    const sets = this.gradeSets();
    for (let i = 0; i < sets.length; i++) {
      const t = sets[i];
      if (t === null) continue;
      if (!this.oneCopy) t.dropFrom(look);
      else if (look === LOOK_GRADE) t.dropRaises();
      t.limit(top); // a later `compile` (the multidraw programs, a feature's extension) does not try the failed look again
      t.show(this.boundLook());
      if (this.oneCopy && look === LOOK_VIVID) t.trim(top); // a raise from the grade leaves vivid copies that nothing would draw
    }
    this.rebindTable(); // a table may hold a handle that was just freed
  };

  /** The copy the sets hand out: the one held (it draws every lower look through uniforms), or under `?onecopy=0` the drawn look's own. */
  private boundLook(): Look { return this.oneCopy ? this.lookShown : this.lookDrawn; }

  /** A frame draws graded (`on`) with `wanted` at most: the lower of that and what every set holds. Called every frame; a set built after a change joins here. */
  private gradeApply(on: boolean, wanted: Look = LOOK_VIVID): void {
    this.lookDrawn = on ? Math.min(wanted, this.lookShown, this.lookCap) as Look : LOOK_PLAIN;
    this.gradeUsing = this.lookDrawn >= LOOK_GRADE;
    const sets = this.gradeSets(), bound = this.boundLook();
    let changed = false;
    for (let i = 0; i < sets.length; i++) { const t = sets[i]; if (t !== null && t.show(bound)) changed = true; } // indexed: a for-of allocates its iterator every frame
    if (changed) this.rebindTable();
  }

  /** The standard table holds program handles: rebuild it over what is bound now (before the programs finish, `finishPrograms` builds it). */
  private rebuildTable(): void {
    this.a2cTable = null; this.mpaTable = null;
    this.pipelines = this.programs && this.programsDone && this.healthState.ok ? this.makeTable(this.programs) : null;
  }

  /** The standard table over `programs`. A viewport-only family has no other row than the mesh ones. */
  private makeTable(programs: ProgramSet): ExecPipeline[] {
    return this.viewportOnly ? makeMeshPipelines(this.gl, { mesh: programs.get('mesh') }) : makeStandardPipelines(this.gl, programs, this.pipelineOptions());
  }

  private setOptions(): ProgramSetOptions {
    return { look: Math.min(this.lookTarget, this.lookCap) as Look, floor: Math.min(this.lookShown, this.lookCap) as Look, keepCopies: !this.oneCopy, onLookFail: this.lookFail, links: this.links };
  }

  /** A program set built for a feature that came on late: it is built at the look the other sets hold (or are being raised to), so its first draw is already graded. */
  private newSet(src: ProgramSource[]): ProgramSet {
    const s = new ProgramSet(this.gl, this.caps, src, this.setOptions());
    s.show(this.boundLook());
    return s;
  }

  /** A late set is usable once every copy it needs has linked (a failed look starts the next one down, and waits again): no frame is drawn with a program missing or below the frame's look. */
  private setReady(s: ProgramSet): boolean {
    if (!s.ready()) return false;
    s.settle();
    return !s.compiling;
  }

  /** A late set's answer: null on success, else the failure of a plain copy (the set's own: a failed look is the grade's, never the feature's). */
  private finishSet(s: ProgramSet): string | null {
    const fail = s.finish();
    if (fail) return fail;
    s.show(this.boundLook());
    return null;
  }

  /** What is left that would land on the first frame (see `world/Readiness.ts`). Cheap: a few counters and one pass over the data-texture row flags. */
  readiness(): WorldReadiness {
    return {
      programsReady: this.programsReady() && (!this.linkWait || this.featuresSettled()),
      uploadDebt: (this.arena?.pendingUploads ?? 0) + (this.textures?.pendingLayers ?? 0) + (this.parts?.tex.pendingRows ?? 0) + (this.parts?.uv.pendingRows ?? 0) + (this.surfaces?.tex.pendingRows ?? 0)
        + (this.world?.cellTex && this.terrainArrays ? this.terrainArrays.terr.pendingLayers + this.terrainArrays.alpha.pendingLayers + this.world.cellTex.pendingRows : 0)
        + this.farOwed(),
      waitingBlocks: this.loader?.waitingBlocks ?? 0,
    };
  }

  /** Every link a feature set or a post stage is waiting for has finished, well or badly (a failed one holds nothing back). Higher colour copies beside drawing ones do not count. */
  private featuresSettled(): boolean {
    const sets = this.gradeSets();
    for (let i = 1; i < sets.length; i++) { const t = sets[i]; if (t !== null && !t.ready()) return false; } // indexed: a for-of allocates its iterator
    return this.post.linksSettled();
  }

  /**
   * Start every program the settings will draw with, ahead of the first frame that draws them: the portal tunnel calls it under its cover and waits (`readiness`). Each
   * set is the one that frame would have compiled, and joins the frame the same way. A set that exists or has failed is left alone, so a second call does nothing. No-op
   * without `Acgl2Init.linkQueue`.
   */
  prepare(plan: ProgramPlan): void {
    if (!this.linkWait || this.viewportOnly || !this.healthState.ok || !this.programs) return;
    this.post.warm(plan.godRays);
    const multi = this.wantsMulti(this.executor.options);
    const sway = plan.sway && this.swayFailure === null;
    if (sway) this.startSway(plan.detailFade && this.fadeFailure === null, multi);
    if (plan.softGlow && this.softFailure === null) this.extendSoft((multi ? 1 : 0) | (sway ? 2 : 0), multi);
    if (plan.water > 0 && this.waterProgState !== 'failed') {
      if (plan.water >= WATER_LEVEL2 && this.water2State !== 'failed') {
        if (this.water2State === 'none') { this.water2Progs = this.newSet(waterLevel2ProgramSources(this.shaderParams)); this.water2State = 'compiling'; }
      } else if (this.waterProgState === 'none') { this.waterProgs = this.newSet(waterProgramSources(this.shaderParams)); this.waterProgState = 'compiling'; }
    }
    if (plan.detailFade && this.fadeFailure === null) this.startFade(multi);
    if (plan.farScenery === true && this.farState === 'none') { this.farProgs = this.newSet(farProgramSources(this.shaderParams)); this.farState = 'compiling'; }
    if (plan.rain === true && this.rainState === 'none') { this.rainProgs = this.newSet(rainProgramSources()); this.rainState = 'compiling'; }
    if (plan.grass !== null && this.grassProgState === 'none') {
      this.grassCompiled = plan.grass.programs;
      this.grassRecv = plan.grass.receiver && !this.grassRecvBroken;
      this.grassProgs = this.newSet(grassProgramSources(grassProgramsOfMask(this.grassCompiled), this.grassRecv));
      this.grassProgState = 'compiling';
    }
  }

  /**
   * Issue every pending upload (mesh arena, texture layers, part and surface rows, detail textures, and the landscape's terrain / alpha arrays and cell-layer rows) WITHOUT drawing: the prelude `runWorldList` runs, on its own. For a host
   * whose world is covered (a portal-space tunnel) and so draws no frame, which would leave all of it for the first uncovered one. Call `invalidateGlState()` first and
   * reset the host's own GL state cache after (the host contract of any raw GL call). A no-op when unhealthy or before `attachDats`. Returns `readiness().uploadDebt` after.
   */
  settleUploads(): number {
    if (!this.healthState.ok || !this.arena || !this.textures || !this.parts || !this.surfaces) return 0;
    if (linkHoldsUploads(this.gl)) return this.readiness().uploadDebt; // a long link is in flight: an upload now stalls the page, and the debt is still there after it
    this.arena.upload(this.cache);
    this.textures.flush();
    this.parts.flush();
    this.surfaces.flush();
    this.detail?.flush();
    if (this.world?.cellTex && this.terrainArrays) { // the landscape textures, the same guard and flushes as `runWorldList`'s prelude
      this.terrainArrays.terr.flush();
      this.terrainArrays.alpha.flush();
      this.world.cellTex.flush();
    }
    if (this.farOwed() > 0) this.farSetUp();
    return this.readiness().uploadDebt;
  }

  /** Resolve the program links (blocks if one is still running). Returns the failure reason or null; the same answer on every call. */
  finishPrograms(): string | null {
    if (!this.programs) return this.programFailure;
    if (this.programsDone) return this.programFailure;
    if (this.links !== null && !this.programs.ready()) return this.programFailure; // queue mode never blocks: `baseLinked` finishes when the last link has been read
    const fail = this.programs.finish();
    if (this.links !== null && this.programs.compiling) return null; // a colour copy failed and the look below is linking: not done yet
    this.programsDone = true;
    if (fail) { this.programFailure = fail; this.healthState = { ok: false, reason: fail }; return fail; }
    this.pipelines = this.makeTable(this.programs);
    this.shadowPass?.dispose();
    this.shadowPass = new ShadowPass(this.gl, this.cache, this.programs);
    if (this.fadeResolved) this.shadowPass.setFadePrograms(this.fadeSet);
    if (this.swayKey !== 0) this.shadowPass.setSwayPrograms(this.swaySet);
    return null;
  }

  /** The sun-shadow caster list and receiver state (M6; `draw/ShadowPass.ts`). Null until the programs are linked. */
  private shadowPass: ShadowPass | null = null;
  /** Before a draw of your own (a viewport) that must not be shadowed: receiver off, a valid placeholder on the shadow unit. Pair with `shadowLeave`. */
  shadowOff(): void { this.shadowPass?.enterOff(); }
  /** After it: the compare sampler leaves the shadow unit. */
  shadowLeave(): void { this.shadowPass?.leave(); }

  /** Free the near cascade's map (its depth texture and framebuffer) once shadows have been off a while; the next `drawShadowCasters` allocates it again. A no-op when none is held. */
  releaseShadowMap(): void { this.shadowPass?.freeMap(); }

  /** The map side acgl2 fell back to (a GPU limit, an incomplete framebuffer), 0 = none: the host's fit follows it. */
  get shadowMapCap(): number { return this.shadowPass?.sizeCap ?? 0; }

  /** What the last `drawShadowCasters` did (diagnostics). */
  get shadowStats(): Readonly<import('./draw/ShadowPass.js').ShadowStats> | null { return this.shadowPass?.stats ?? null; }

  /**
   * M6 sun shadows, step 1 of 2 (call after `beginFrame`, before `drawOpaque`): clear acgl2's own near-cascade map (`size` x `size`, allocated here on the first call and again when
   * `size` changes) and draw the NEAR-cascade casters (`world.casters`) depth-only into it; `map` is world -> [0,1]^3 (column-major f64, from the host's fit,
   * packages/world-geom/src/shadowFit.ts). The caller's GL state is left for the next pass to rebind (the framebuffer, the viewport). Returns the records drawn (0 = the map was
   * cleared and nothing is in the light box), or -1 when it did NOT clear and draw (the world or programs are not ready, acgl2 is unhealthy, no frame has begun, or the map could not
   * be allocated): the host then must not set a receiver, because the map holds nothing of this frame.
   * `anchored` (the host's fit is the character-anchored region, `ShadowRecord.charAnchored`) with `whole`: a caster is decided by its distance from the character (`FrameInput.anchorChar`) and the camera frustum, not by whether its shadow fits the map (draw/ShadowPass.ts).
   */
  drawShadowCasters(size: number, map: ArrayLike<number>, whole = false, anchored = false): number {
    const t = this.gpuTimer;
    t.begin(GPU_PASS.shadow);
    try { return this.drawShadowCastersBody(size, map, whole, anchored); } finally { t.end(); }
  }

  private drawShadowCastersBody(size: number, map: ArrayLike<number>, whole: boolean, anchored: boolean): number {
    const pl = this.standardPipelines(); // first: it may finish the programs, which replaces the shadow pass
    const w = this.world, sp = this.shadowPass;
    if (!this.healthState.ok || !this.programsDone || !w || !sp || !pl || !this.arena || !this.textures || !this.parts || !this.surfaces || !this.ubos || !this.frameBegun) return -1;
    if (!sp.ensureMap(size)) return -1;
    const n = sp.build(w, map, this.frameCamera, whole, anchored ? this.lastFrame : null);
    w.stats.shadowCasters = n;
    // The map is cleared here, every frame: nothing else writes it.
    this.cache.bindDrawFramebuffer(sp.mapFramebuffer);
    this.cache.viewport(0, 0, sp.mapSize, sp.mapSize);
    this.cache.setScissorTest(false);
    this.cache.depthMask(true);
    this.gl.clearDepth(1);
    this.gl.clear(this.gl.DEPTH_BUFFER_BIT);
    this.cache.note(2);
    if (n === 0) return 0;
    this.arena.upload(this.cache);
    this.textures.flush();
    this.parts.flush();
    this.surfaces.flush();
    this.cache.bindTexture2D(TEX_UNIT_PARTS, this.parts.tex.texture);
    this.cache.bindTexture2D(TEX_UNIT_PART_UV, this.parts.uv.texture);
    this.cache.bindTexture2D(TEX_UNIT_SURFACES, this.surfaces.tex.texture);
    this.ubos.bind();
    sp.applyLight();
    const ctx = this.execCtx;
    ctx.vao = this.arena.vertexArray; ctx.pipelines = pl;
    this.executor.execute(sp.list, n, ctx);
    return n;
  }

  /**
   * M6 sun shadows, step 2 of 2 (call after `beginFrame`): the receiver state the `land` and `mesh` programs sample this frame, or null for none (the default, and what a
   * frame that never calls it gets). `r.map` is the same matrix `drawShadowCasters` was given.
   */
  setShadowReceiver(r: ShadowReceiverInput | null): void { this.shadowPass?.setReceiver(r, this.frameCamera); }

  private wantsMulti(o?: Partial<ExecOptions>): boolean {
    return !!(o?.multidraw && this.caps.multiDraw) && !this.viewportOnly;
  }

  /**
   * Change the executor switches. Switching multidraw on compiles the gl_DrawID programs the first time (a normal compile and
   * link; poll `programsReady()` or call `finishPrograms()`), and rebuilds the standard pipeline table: a table obtained earlier
   * from `standardPipelines()` does not gain the multi programs.
   */
  setExecutorOptions(o: Partial<ExecOptions>): void {
    this.executor.setOptions(o);
    if (this.wantsMulti(this.executor.options) && !this.multiBuilt && this.programs) {
      this.multiBuilt = true;
      this.programs.compile(multiProgramSources(this.shaderParams));
      if (this.links !== null) return; // the table in force keeps drawing; `baseLinked` rebuilds it when the forms have linked
      this.programsDone = false;
      this.pipelines = null;
      this.a2cTable = null; this.mpaTable = null;
    }
  }

  /**
   * V4: true when the fade program variants are linked and in the pipeline table. They are a ProgramSet of their own: the first call that finds them missing starts the compile (the
   * plain pair, and the gl_DrawID pair when multidraw is on) and returns false; later calls wait for the links (KHR_parallel_shader_compile when the context has it, else the link is
   * read at the next call, a frame boundary) and then rebuild the pipeline table. Nothing here goes through `finishPrograms`, so the standard programs, `programsDone` and the
   * `ShadowPass` are never touched and no draw blocks on these links. A failed link turns the fade off for good (`fadeFailure`, logged once); the renderer stays healthy.
   */
  private fadeProgramsReady(forceMulti = false): boolean {
    if (!this.programs || this.fadeFailure !== null || !this.healthState.ok) return false;
    const multi = forceMulti || this.wantsMulti(this.executor.options);
    if (this.startFade(multi)) return false;
    if (this.fadePending) {
      if (!this.setReady(this.fadeSet!)) return false;
      this.fadePending = false;
      const fail = this.finishSet(this.fadeSet!);
      if (fail) {
        this.fadeFailure = fail; this.fadeSet!.dispose(); this.fadeSet = null;
        console.warn(`[acgl2] the detail-fade programs failed to link; the fade is off (${fail})`);
        return false;
      }
      this.fadeResolved = true;
      this.shadowPass?.setFadePrograms(this.fadeSet);
      if (this.programsDone && this.pipelines !== null) this.pipelines = makeStandardPipelines(this.gl, this.programs, this.pipelineOptions());
    }
    return this.fadeResolved && this.programsDone && this.pipelines !== null;
  }

  /** Compile the fade variants that are wanted and not built. True when it started any. */
  private startFade(multi: boolean): boolean {
    const needSingle = !this.fadeSingleBuilt, needMulti = multi && !this.fadeMultiBuilt;
    if (!needSingle && !needMulti) return false;
    const src = fadeProgramSources(this.shaderParams, needSingle, needMulti);
    if (this.fadeSet === null) this.fadeSet = this.newSet(src); else this.fadeSet.compile(src);
    this.fadeSingleBuilt = true; this.fadeMultiBuilt = this.fadeMultiBuilt || multi;
    this.fadePending = true; this.fadeResolved = false;
    return true;
  }

  /**
   * Compile and link the V4 fade variants now and wait for them (the GL smoke and tests; the frame path never blocks, it polls `fadeProgramsReady`). `multi` also builds the gl_DrawID
   * pair (needs WEBGL_multi_draw). Call after `finishPrograms()`. Returns the failure reason (a variant that does not compile or link) or null; false on timeout is reported as a reason.
   */
  linkFadeProgramsNow(multi = false, timeoutMs = 20000): string | null {
    const t0 = Date.now();
    while (!this.fadeProgramsReady(multi)) {
      if (this.fadeFailure !== null) return this.fadeFailure;
      if (!this.healthState.ok) return this.healthState.reason ?? 'unhealthy';
      if (Date.now() - t0 > timeoutMs) return `the fade programs did not finish linking in ${timeoutMs} ms`;
    }
    return null;
  }

  /** The standard pipeline table (finishes the programs first); null when unhealthy. */
  standardPipelines(): readonly ExecPipeline[] | null {
    this.finishPrograms();
    if (!this.healthState.ok) return null;
    return this.programsDone ? this.pipelines : this.tunnelPipelines; // queue mode, still building: the mesh-only table the tunnel draws with
  }

  /**
   * Execute a caller-built draw list (Executor.ts layout) against the arena, the data textures and the texture arrays: uploads
   * whatever is dirty, binds the data textures and the uniform buffers through the cache, then runs the list.
   */
  drawList(list: Int32Array, recordCount: number, pipelines?: readonly ExecPipeline[], shadowed = false): ExecSummary {
    const pl = pipelines ?? this.standardPipelines();
    if (!this.healthState.ok || !pl || !this.arena || !this.textures || !this.parts || !this.surfaces || !this.ubos) {
      throw new Error(`acgl2: unusable (${this.healthState.reason ?? 'unhealthy'})`);
    }
    this.arena.upload(this.cache);
    this.textures.flush();
    this.parts.flush();
    this.surfaces.flush();
    this.detail?.flush();
    this.cache.bindTexture2D(TEX_UNIT_PARTS, this.parts.tex.texture);
    this.cache.bindTexture2D(TEX_UNIT_PART_UV, this.parts.uv.texture);
    this.cache.bindTexture2D(TEX_UNIT_SURFACES, this.surfaces.tex.texture);
    this.ubos.bind();
    this.lights?.bind();
    this.highlight?.bind(); // through the state cache: a call only after `invalidateGlState`, like Frame and Lights (foreign GL may run between frames)
    this.refreshHighlight(); // the held handles' rows may have moved or died since `setHighlight`: re-resolve (4 rowsOf at most) and upload only on a change
    const tex = this.textures;
    if (shadowed) this.shadowPass?.enterWorld(); else this.shadowPass?.enterOff(); // a caller's own list is shadowed only when it says so (the frame's receiver, if set)
    try { return this.executor.execute(list, recordCount, { vao: this.arena.vertexArray, pipelines: pl, bucketTexture: (b) => tex.texture(b) }); } finally { this.shadowPass?.leave(); }
  }

  /**
   * Attach the client dats and build the model library, the terrain texture arrays and the loader. Call once, after `finishPrograms()`.
   * Returns the loader (`loadBlock` / `unloadBlock` / `setObjectsLoaded` are also available on `Acgl2` itself).
   */
  attachDats(dats: Acgl2Dats): WorldLoader {
    if (!this.world || !this.arena || !this.textures || !this.surfaces || !this.parts) throw new Error(`acgl2: unusable (${this.healthState.reason ?? 'unhealthy'})`);
    const mutable = this as { -readonly [K in 'loader' | 'lib' | 'appearance' | 'cellLib' | 'cellLoader' | 'serverObjects' | 'particles' | 'sky' | 'skyParticles']: Acgl2[K] };
    // A second attachDats: the old VAO, instance buffer and retained models go first, released into the library that retained them (before `lib` is replaced).
    try { this.softSet?.dispose(); this.softSet = null; } catch { /* gone either way */ }
    try { this.farRelease(); } catch { this.far = null; this.farProgs = null; } // its models are records of the old library
    this.farBlocks.clear(); // the new loader starts empty
    this.particles?.dispose();
    this.sky?.dispose();
    this.offArrival?.();
    this.stopPoll?.();
    this.detailList = null; this.detailWait = false; this.detailHi = false;
    const lib = new ModelLib({ portal: dats.portal, highRes: dats.highRes ?? null }, this.arena, this.textures, this.surfaces);
    mutable.lib = lib;
    this.world.store = lib;
    if (this.world.dyn) mutable.appearance = new AppearanceLib(this.world.dyn, lib, this.routeRemap);
    const terr = new TextureArrays(this.gl, this.cache, this.caps, { startLayers: 64, filterSpace: this.filterSpace });
    const alpha = new TextureArrays(this.gl, this.cache, this.caps, { startLayers: 64 });
    terr.setAnisotropy(this.wantAniso); alpha.setAnisotropy(this.wantAniso); terr.setMipFilter(this.wantMip); alpha.setMipFilter(this.wantMip);
    this.terrainArrays = { terr, alpha };
    const tt = new TerrainTextures(terr, alpha, lib.decoder);
    const texMerge = dats.region.terrainInfo.landSurfaces.texMerge;
    if (texMerge) {
      tt.load(texMerge);
      this.world.setTerrainTextures(tt, new CellLayerTexture(this.gl, this.cache), texMerge);
    }
    if (texMerge) this.loadDetail(texMerge.terrainDesc, lib);
    mutable.loader = new WorldLoader(this.world, lib, dats, this.arena, { animatedStatics: this.initOpts.animatedStatics, staticMinQuantum: this.initOpts.staticMinQuantum, glow: this.glow });
    // The cell side reads `getFileData` only; `hasFile` is the DatFileSource contract it never calls.
    mutable.cellLib = new CellLib(lib, { cell: dats.cell as unknown as DatFileSource, portal: dats.portal }, this.world);
    this.cellLib!.bake = this.cellBake;
    mutable.cellLoader = new CellLoader(this.world, lib, this.cellLib!, this.cellLib!, this.loader!, undefined, this.cellLightStore, this.loader!.statics);
    mutable.serverObjects = this.world.dyn ? new ServerObjects(this.world.dyn, lib, this.world.dyn) : null;
    this.portalDat = dats.portal;
    this.viewportHostObj = null;
    mutable.particles = new Particles(this, dats.portal);
    // The sky's weather carriers (A4.5b): two layers, before the world (`before_sky_cell`) and after it (props & 1), scaled with the sky objects.
    mutable.skyParticles = [mutable.particles.createSkyLayer(SKY_OBJ_SCALE, SKY_PARTICLE_CAPACITY), mutable.particles.createSkyLayer(SKY_OBJ_SCALE, SKY_PARTICLE_CAPACITY)];
    mutable.sky = new SkyPass(this, dats.region.skyInfo?.dayGroups ?? null);
    // Local dat streaming (dreamweave/localDats): a file that read as "not yet" arrives later. The signal is coalesced by the store (one call per burst) and each retry below is
    // free while nothing waits, so a whole-file dat (which never misses, so never signals) and a settled streamed one pay nothing.
    this.offArrival = onDatMissResolved(() => this.retryAfterArrival());
    // The slow poll: the signal can be lost (a hidden tab, a store that failed and recovered), and a wait that made no progress for a while is left out of the per-signal retry.
    // Everything still waiting is asked again on this clock, so nothing is forgotten. Free while nothing waits.
    let warned = false;
    const timer = setInterval(() => {
      try { this.retryAfterArrival(true); } catch (e) { if (!warned) { warned = true; console.warn('[acgl2] the streaming poll failed', e); } }
    }, MISS_POLL_MS);
    (timer as { unref?: () => void }).unref?.();
    this.stopPoll = () => { clearInterval(timer); this.stopPoll = null; };
    return this.loader!;
  }
  private offArrival: (() => void) | null = null;
  private stopPoll: (() => void) | null = null;

  /**
   * A streamed dat file arrived: finish what was waiting for it. Texture bindings that fell to a flat colour take their texture, blocks whose terrain had not arrived are
   * loaded, and blocks built while a model was on its way are rebuilt. Called by the dat store's arrival signal (`poll` false) and by the slow poll (`poll` true: it also asks
   * for what stopped getting per-signal retries); public so a host (or a test) can drive it.
   */
  retryAfterArrival(poll = false): void {
    // An unusable core or a lost context: nothing to rebuild into. A skipped signal costs nothing, because the slow poll asks again (it is gated on residency, not on the signal).
    if (!this.healthState.ok || this.gl.isContextLost?.()) return;
    this.lib?.retryOnArrival(poll);
    if (this.detailWait && this.lib && this.detailList !== null) this.loadDetail(this.detailList, this.lib);
    this.loader?.retryOnArrival(poll);
  }
  private terrainArrays: { terr: TextureArrays; alpha: TextureArrays } | null = null;

  /**
   * The region's detail surfaces (A4.6): `LScape::SetDetailTexturing` @ 00506b40 reads `terrain_desc[i].terrain_tex.detail_tex_gid / detail_tex_tiling` by LIST
   * index (0 landscape, 1 building, 2 environment, 3 object). Only 1 and 2 are ever drawn by the EoL client (landscape is forced off, object is passed 0), so
   * 0 and 3 are not read. An absent, invalid (0 / 0xffffffff) or undecodable image leaves its kind off (`GenerateDetailSurface` @ 00506230 returns null).
   */
  private loadDetail(list: ReadonlyArray<{ terrainTex: { detailTexGID: number; detailTexTiling: number } }>, lib: ModelLib): void {
    const detail = this.detail;
    if (!detail) return;
    this.detailList = list;
    let waiting = false;
    for (const [kind, index] of [['building', 1], ['environment', 2]] as const) {
      const t = list[index]?.terrainTex;
      const gid = t ? t.detailTexGID >>> 0 : 0;
      if (!t || gid === 0 || gid === 0xffffffff) { detail.set(kind, null, null); continue; }
      // Very High draws the detail surface's highres level too (fdf0e334's DetailTexturing.textureForSurface: the detail surfaces are RenderTextures like any other).
      const d = lib.detailImage(gid);
      if (d.wait) waiting = true;
      detail.set(kind, { gid, tiling: t.detailTexTiling >>> 0, ...(d.hi ? { level: 'hires' as const } : {}) }, d.img);
    }
    this.detailWait = waiting;
    this.detailHi = lib.highRes;
  }

  /** The region's detail list, and the level it was last loaded at (`loadDetail`); `detailWait`: a highres leaf was on its way, so the portal image stands in until `retryAfterArrival`. */
  private detailList: ReadonlyArray<{ terrainTex: { detailTexGID: number; detailTexTiling: number } }> | null = null;
  private detailHi = false;
  private detailWait = false;
  /** Reload the detail images when Very High switched (a compare per frame). */
  private stepDetail(lib: ModelLib): void {
    if (this.detailList !== null && lib.highRes !== this.detailHi) this.loadDetail(this.detailList, lib);
  }

  // ------------------------------------------------------------------------------------------------ cell lighting (M2, A2.5)
  /** The pooled static lights of this frame, the bake against them, each cell's own lights, and the gather that fills the pool. */
  readonly staticLights = new StaticLightPool();
  readonly cellBake = new CellBakeCache(this.staticLights);
  private readonly cellLightStore = new CellLightStore();
  private readonly cellLightGather = new CellLightGather(this.cellLightStore);
  private poolIds = new Int32Array(64);
  private poolN = 0;
  private readonly lightIdx = new Int32Array(MAX_STATIC_LIGHTS);
  private readonly pickIdx = new Int32Array(8);
  private readonly pickD = new Float64Array(8);
  private readonly centre = new Float64Array(3);
  /** The viewer light (retail `SmartBox::viewer_light`, a dynamic point light riding the player): x, y, z (world), r, g, b, intensity, falloff. */
  private readonly viewerLight = new Float64Array(8);
  private viewerLightOn = false;
  /** The host has handed over the player's pose (the viewer light's position, written whether or not the light is on) since the last clear. */
  private viewerPoseSet = false;
  private readonly viewerPick = new Int32Array(1);
  // ---- object lights (A3.4)
  /** The cells of the host's pool as a lookup: a server object's lights count only while its env cell is in it. */
  private readonly poolLookup = new CellIdLookup();
  /** The lights of server objects in the pool cells this frame, static and dynamic. */
  private readonly objStatic = new LightList();
  private readonly objDynamic = new LightList();
  /** The dynamic lights kept this frame (retail `max_dynamic_lights`, nearest the player first): world x, y, z, falloff, and each one's index in the Lights block. */
  private readonly dynSel = new Float64Array(DYNAMIC_LIGHT_BUDGET * 4);
  private readonly dynRank = new Float64Array(DYNAMIC_LIGHT_BUDGET);
  private readonly dynIdx = new Int32Array(DYNAMIC_LIGHT_BUDGET);
  private readonly dynSrcArr: Array<ArrayLike<number> | null> = new Array(DYNAMIC_LIGHT_BUDGET).fill(null);
  private readonly dynBase = new Int32Array(DYNAMIC_LIGHT_BUDGET);
  private dynN = 0;
  /** Retail's `max_dynamic_lights` (5..10 from deg_mul, the 1999 rule's when asked): what the cell fallback set and the era pins read. */
  private maxDynamic = 7;
  /**
   * How many dynamic lights the list keeps: `DYNAMIC_LIGHT_BUDGET` (above retail's `maxDynamic`, the owner's Drift-halls decision, see world/ObjectLights.ts) in a ToD / EoR-rule frame,
   * retail's own cap under the 1999 light rule (an era mode that stays retail's).
   */
  private dynBudget = DYNAMIC_LIGHT_BUDGET;
  private readonly cellBox = new Float64Array(6);
  private readonly partPick = new Int32Array(OBJECT_LIGHT_SLOTS);
  /** Counters of the per-part pick (reset every `prepareCells`): parts picked for, sets that had no room (the part keeps its cell's set). */
  readonly objectLightStats = { parts: 0, noRoom: 0, dynamicLights: 0, objectStatic: 0, objectDynamic: 0, cellMeshSets: 0, cellMeshNoRoom: 0 };
  private readonly picker: ObjectLightPicker = { pick: (part) => this.pickPartSet(part) };
  private readonly partSphere = new Float64Array(4);
  private readonly viewerRank = new Float64Array(3);
  /** Where the player is for ranking the dynamic lights (retail `Render::insert_light @ 0054d1b0` measures from `player_pos`, not from the eye): the viewer light's anchor 2 m below it when it is on, else the camera. */
  private readonly playerPos = new Float64Array(3);
  /** The sets of this frame by content (the light indices of a set, sorted): an open-addressing table over `setSig` so cells that pick the same lights share one set. */
  private readonly setHash = new Int32Array(512);
  private readonly setSig = new Int32Array(MAX_LIGHT_SETS * 9);
  private readonly sealedAmbient = Float32Array.from(SEALED_CELL_AMBIENT);
  private lastDegMul = NaN;
  private lastCapEra = false;
  private maxStatic = 40;
  private cellsDrawnN = 0;
  /** Push a rebaked cell's colours to its arena mesh (the caller's `upload` sends them). */
  private readonly recolor = (key: number, res: CellBakeResult): void => {
    const rec = this.cellLib?.get(key >>> 0);
    if (!rec || rec.mesh < 0 || !this.lib) return;
    this.lib.meshArena.updateColors(this.lib.meshes[rec.mesh].rec.id, res.colors, res.backColors ?? undefined);
  };

  /**
   * Load a landblock's terrain (and its statics, buildings and scenery when `objects`). Needs `attachDats`.
   * Returns false when the block has no file OR the world is full (MAX_BLOCKS slots, enough for Landscape Draw Distance 25) and the block is
   * not nearer the focus than the farthest loaded block: that is counted in `stats.blocksRefused`, and a host must treat a non-zero count
   * as missing terrain. A nearer block evicts the farthest (`stats.blocksEvicted`).
   */
  loadBlock(landblockId: number, objects: boolean): boolean {
    if (!this.loader) throw new Error('acgl2: attachDats first');
    this.farNote(landblockId, objects);
    return this.loader.loadBlock(landblockId, objects) !== null;
  }

  unloadBlock(landblockId: number): void { this.farNote(landblockId, null); this.loader?.unloadBlock(landblockId); }

  /** H12 (the host default is ON, `?acgl2listfix=0` turns it off): reuse a static landscape part's visit result while the camera state is unchanged (`World.reuseStatic`). Output-identical either way. */
  setListFix(on: boolean): void { const w = this.world; if (w) w.reuseStatic = on; }
  /** The host default is ON (`?cellbounds=0` turns it off): the landscape walk skips cells and blocks by the real bounds of their parts (`World.cellBounds`). Output-identical either way. */
  setCellBounds(on: boolean): void { const w = this.world; if (w) w.cellBounds = on; }
  /** The indoor view's landscape backdrop clip (`World.backdrop`, parity with fdf0e334): on by default; false draws the landscape whole in an indoor view (the A/B twin, and what a probe flips live). */
  setBackdropClip(on: boolean): void { const w = this.world; if (w) w.backdrop.enabled = on; }
  /** M6 (the host default is ON, `?acgl2feedfx=0` turns it off): a dynamic part larger than `MAX_DYNAMIC_RADIUS` is drawn from the wide list instead of being refused (`DynamicParts.widePartsOn`). */
  setWideParts(on: boolean): void { const d = this.world?.dyn; if (d) d.widePartsOn = on; }

  /** H4: the dynamic band's pose mode. 0 = every part composed and re-filed on every change (default), 1 = `skipUnchanged`, 2 = also `paddedFiling`. A world without a band ignores it. */
  setDynFeed(level: number): void { const d = this.world?.dyn; if (d) { d.skipUnchanged = level >= 1; d.paddedFiling = level >= 2; } }

  /**
   * A dynamic object for a Setup or GfxObj: `world.dyn.addObject` over the model library's record for `objId`. Returns the handle, or -1 when the
   * model has no drawable part or the dynamic band is full. Needs `attachDats`. Pose it with `world.dyn.setObjectPose(handle, entry, frames)`.
   */
  addDynamicObject(objId: number): number {
    const w = this.world;
    if (!w || !w.dyn || !this.lib) throw new Error('acgl2: attachDats first (and a non-zero dynamicParts)');
    const rec = this.lib.objectFor(objId, false);
    return rec ? w.dyn.addObject(rec) : -1;
  }

  /**
   * Step every default-animation static (A4.3, README "Default-animation statics"): call once per frame BEFORE `beginFrame`, with a monotonic clock in seconds
   * (retail's `Timer::cur_time`). Each static is stepped by retail's per-object gate whether or not it was drawn. A no-op without the dynamic band.
   */
  updateStatics(nowSec: number): void { this.loader?.statics?.update(nowSec); }
  /** `updateStatics` with the clock in a typed-array slot (`buf[i]`, seconds): what the host calls every frame, so no double crosses the call boxed (see `StaticAnimations.updateFrom`). */
  updateStaticsFrom(buf: Float64Array, i: number): void { this.loader?.statics?.updateFrom(buf, i); }

  /** The default-animation statics layer (null without a band, or with `animatedStatics: false`): `stats`, `holds`. */
  get statics(): StaticAnimations | null { return this.loader?.statics ?? null; }

  /** The landblock "nearest" is measured from when the world is full (the player's block). Optional: the last frame's camera block is the default. */
  setFocus(landblockId: number): void { this.loader?.setFocus(landblockId); }

  // Covered loading (WorldLoader "deferred builds"): for a host whose world is hidden and must not stall.
  /** On: a block's objects are queued for `stepBuild` instead of built in `loadBlock` / `setObjectsLoaded`. Off finishes what is queued. */
  setDeferredBuilds(on: boolean): void { this.loader?.setDeferredBuilds(on); }
  /** One step (about one model) of the queued build nearest the focus, within `maxRing` blocks of it. False when there is none. */
  stepBuild(maxRing?: number): boolean { return this.loader?.stepBuild(maxRing) ?? false; }
  /** Queued builds within `maxRing` blocks of the focus. */
  queuedBuilds(maxRing?: number): number { return this.loader?.queuedBuilds(maxRing) ?? 0; }
  /** Blocks within `maxRing` of the focus not whole yet: queued builds, and blocks waiting for a file. */
  owedBlocks(maxRing?: number): number { return this.loader?.owedBlocks(maxRing) ?? 0; }
  /** Block slots not taken: a host unloads first when fewer are free than it is about to ask for. */
  get freeBlockSlots(): number { return this.loader && this.world ? this.loader.capacity - this.world.liveBlocks : Infinity; }

  /** Move a block in or out of the object ring: its objects load or unload, its terrain stays. */
  setObjectsLoaded(landblockId: number, on: boolean): void {
    if (!this.loader) throw new Error('acgl2: attachDats first');
    this.farNote(landblockId, on);
    if (on) this.loader.loadBlock(landblockId, true); else this.loader.unloadObjects(landblockId);
  }

  // ------------------------------------------------------------------------------------------------------------ env cells (M2)
  // The host's `Acgl2CellFeed` (dreamweave/acgl2/cellFeed.ts): loadCell / unloadCell / setCellFrame. Cell ids are FULL ids.

  /**
   * Build env cell `cellId` from the dats and file it (its mesh and its static objects) into the world. False when acgl2 did not take the cell: the dats have
   * no such cell, or the world is full of blocks nearer the focus (counted in `cellStats.refused`); the host asks again later. True also when it already holds it.
   */
  loadCell(cellId: number): boolean {
    if (!this.cellLoader) throw new Error('acgl2: attachDats first');
    const missed = structuralMisses();
    const ok = this.cellLoader.loadCell(cellId);
    this.refusalWasMiss = !ok && structuralMisses() !== missed;
    return ok;
  }
  private refusalWasMiss = false;
  /** Whether the last `loadCell` that returned false did so because a streamed file (the cell, a Surface, a stab's model) is on its way. False for any other refusal (no such cell, the world is full). */
  lastRefusalWasMiss(): boolean { return this.refusalWasMiss; }

  /** Give a cell back (its parts, its mesh, surfaces and texture layers); a cell that is not held is ignored. */
  unloadCell(cellId: number): void { this.cellLoader?.unloadCell(cellId); }

  /** Which stabs of a loaded cell acgl2 filed (positions in the EnvCell's `staticObjects`) and which it did not, with the reason. Undefined: the cell is not held. */
  cellStabs(cellId: number): CellStabs | undefined { return this.cellLoader?.stabsOf(cellId); }

  /** Cell filing counters. */
  get cellStats(): Readonly<CellLoaderStats> {
    return this.cellLoader?.stats ?? { cells: 0, noData: 0, refused: 0, stabs: 0, animatedSkipped: 0, animatedHeld: 0, animatedRest: 0, animatedSeen: 0, scriptedSkipped: 0, spilled: 0, spillUnknown: 0, punchOnlyDropped: 0 };
  }

  /** The last `setCellFrame` snapshot, as scalars. */
  readonly cellFrameRecord: CellFrameRecord = { frames: 0, mode: 0, frameNo: 0, landscape: true, drawn: 0, rects: 0, openGate: 0, pool: 0 };

  /**
   * This frame's cell visibility (call it before `beginFrame`; it is kept until the next call). The drawn and pool ids are COPIED (the host reuses its sets).
   * Without a cell frame, or after `clearCellFrame`, the world draws the landscape alone, exactly as before M2.
   */
  setCellFrame(frame: CellFrameInput): void {
    const r = this.cellFrameRecord;
    r.frames++; r.mode = frame.mode; r.frameNo = frame.frameNo; r.landscape = frame.landscape;
    r.drawn = frame.drawn.count; r.rects = frame.rects.count; r.openGate = frame.openGate.count; r.pool = frame.pool.count;
    const w = this.world;
    if (!w) return;
    w.setCellDraw(frame.mode, frame.landscape, frame.drawn.ids, frame.drawn.count);
    w.backdrop.setFrame(frame);
    w.setDoorway(frame.mode === 0 ? frame.doorway ?? null : null);
    const n = frame.pool.count;
    if (n > this.poolIds.length) { let c = this.poolIds.length; while (c < n) c *= 2; this.poolIds = new Int32Array(c); }
    for (let i = 0; i < n; i++) this.poolIds[i] = frame.pool.ids[i] | 0;
    this.poolN = n;
    this.poolLookup.reset(this.poolIds, n);
  }

  /** The host's feed went away: draw the landscape alone again. */
  clearCellFrame(): void { this.world?.clearCellDraw(); this.world?.backdrop.clearFrame(); this.poolN = 0; this.poolLookup.reset(this.poolIds, 0); this.viewerLightOn = false; this.viewerPoseSet = false; }

  /**
   * The viewer light for this frame (call before `beginFrame`, with the cell frame): retail adds one white DYNAMIC point light to the player's cell every
   * frame (`SmartBox::set_viewer` @ 00452c40: intensity `s_fViewerLightIntensity`, falloff `s_fViewerLightFalloff`, 2 m above the player), and the cell draw
   * lights cell geometry and objects with the dynamic lights, so a wall near the player is lit by it. `on` false (the host's rule: the player is in a cell)
   * leaves it out. `falloff` is the DAT-style falloff (the range is 1.5 times it). Scalars, so a frame allocates nothing.
   */
  setViewerLight(on: boolean, x: number, y: number, z: number, r: number, g: number, b: number, intensity: number, falloff: number): void {
    this.viewerLightOn = on;
    this.viewerPoseSet = true;
    const v = this.viewerLight;
    v[0] = x; v[1] = y; v[2] = z; v[3] = r; v[4] = g; v[5] = b; v[6] = intensity; v[7] = falloff;
  }

  /**
   * A light set with these `n` light indices (sorted in place), reusing a set of this frame with the same content: adjacent cells nearly always pick the same lights, and
   * the table holds only MAX_LIGHT_SETS (192), which a dungeon view of 200+ drawn cells would otherwise exceed. -1 when the table is full. Allocation-free.
   */
  private setFor(pick: Int32Array, n: number): number {
    for (let i = 1; i < n; i++) { const v = pick[i]; let j = i - 1; while (j >= 0 && pick[j] > v) { pick[j + 1] = pick[j]; j--; } pick[j + 1] = v; }
    let h = n;
    for (let i = 0; i < n; i++) h = (Math.imul(h, 31) + pick[i]) | 0;
    const hash = this.setHash, sig = this.setSig;
    let slot = h & 511;
    for (let e = hash[slot]; e !== 0; e = hash[slot]) {
      const base = (e - 1) * 9;
      if (sig[base] === n) {
        let same = true;
        for (let i = 0; i < n; i++) if (sig[base + 1 + i] !== pick[i]) { same = false; break; }
        if (same) return e - 1;
      }
      slot = (slot + 1) & 511;
    }
    const set = this.lightTable.addSet(pick, n);
    if (set >= 0) {
      const base = set * 9;
      sig[base] = n;
      for (let i = 0; i < n; i++) sig[base + 1 + i] = pick[i];
      hash[slot] = set + 1;
    }
    return set;
  }

  /**
   * Offer one dynamic light to the list: kept (nearest `dynBudget`, by squared distance from the player (`playerPos`, not the eye) to its owner's origin `rank[rb ..]`, a later light after
   * an equal one) or dropped. `src[base .. base + 8)` is the light's record (x y z r g b intensity falloff). Arrays and offsets only: a call with doubles allocates.
   */
  private keepDynamic(src: ArrayLike<number>, base: number, rank: ArrayLike<number>, rb: number): void {
    const cap = this.dynBudget, cam = this.playerPos;
    const rx = rank[rb] - cam[0], ry = rank[rb + 1] - cam[1], rz = rank[rb + 2] - cam[2];
    const d2 = rx * rx + ry * ry + rz * rz;
    let n = this.dynN;
    if (cap <= 0 || (n === cap && !(d2 < this.dynRank[n - 1]))) return;
    let j = n < cap ? n++ : n - 1;
    const sel = this.dynSel, rk = this.dynRank, sa = this.dynSrcArr, bs = this.dynBase;
    while (j > 0 && rk[j - 1] > d2) {
      rk[j] = rk[j - 1]; sa[j] = sa[j - 1]; bs[j] = bs[j - 1];
      sel[j * 4] = sel[(j - 1) * 4]; sel[j * 4 + 1] = sel[(j - 1) * 4 + 1]; sel[j * 4 + 2] = sel[(j - 1) * 4 + 2]; sel[j * 4 + 3] = sel[(j - 1) * 4 + 3];
      j--;
    }
    rk[j] = d2; sa[j] = src; bs[j] = base; sel[j * 4] = src[base]; sel[j * 4 + 1] = src[base + 1]; sel[j * 4 + 2] = src[base + 2]; sel[j * 4 + 3] = src[base + 7];
    this.dynN = n;
  }

  /**
   * Retail `Render::minimize_object_lighting @ 0054d480` for one part of an object in a drawn cell (called by the cull per part): up to 8 lights, the dynamic ones first
   * and then the pooled static ones, each only when it reaches the part's drawing sphere (`lightReaches`). Returns the light set (shared by content with every other part
   * that picked the same lights), -1 for none, or PICK_NO_ROOM when the set table is full.
   */
  private pickPartSet(part: number): number {
    const pk = this.partPick, st = this.objectLightStats, w = this.world!, sp = this.partSphere;
    sp[0] = w.lcx[part]; sp[1] = w.lcy[part]; sp[2] = w.lcz[part]; sp[3] = w.lrad[part];
    const pool = this.staticLights;
    const np = pickObjectLights(this.dynSel, this.dynIdx, this.dynN, pool.data, this.lightIdx, pool.count, sp, pk);
    st.parts++;
    if (np === 0) return -1;
    const s = this.setFor(pk, np);
    if (s < 0) { st.noRoom++; return PICK_NO_ROOM; }
    return s;
  }

  /**
   * Per frame, after the camera is known and before the cull: the dungeon ambient, the pooled static lights (nearest `max_static_lights` of the cells in the pool),
   * the rebake of cells whose pool count changed, and the Lights block (the pool as static lights, one set per drawn cell for the cell's objects).
   */
  private prepareCells(f: FrameInput): void {
    const w = this.world!;
    this.cellsDrawnN = 0;
    if (!w.cellFrameActive) { w.ambientOverride = null; return; }
    w.ambientOverride = w.cellFrameMode === 2 ? this.sealedAmbient : null;
    const capMul = f.controllerDegMul ?? f.degMul; // Render::deg_mul (SetDegradeLevelInternal @ 0054c3c0), not the bias slider
    const capEra = f.ac1999LightCaps === true;
    if (capMul !== this.lastDegMul || capEra !== this.lastCapEra) { const dl = capEra ? ac1999LightCapsOf(capMul) : degradeLevelDerived(capMul); this.lastDegMul = capMul; this.lastCapEra = capEra; this.maxStatic = dl.maxStaticLights; this.maxDynamic = Math.min(dl.maxDynamicLights, this.dynIdx.length); this.dynBudget = capEra ? this.maxDynamic : Math.max(this.maxDynamic, DYNAMIC_LIGHT_BUDGET); }
    const pool = this.staticLights;
    // The lights of server objects standing in the pool cells: STATIC ones join the pooled lights (and so the bake), the rest compete for the dynamic list.
    const os = this.objStatic, od = this.objDynamic;
    os.clear(); od.clear();
    this.serverObjects?.collectLights(this.poolLookup, os, od);
    // The DreamWeave weapon glow (a wielded element weapon, a missile in flight) lights the cell too: its light joins the dynamic list, ranked from its object's origin like any other.
    const wg = f.weaponGlowGain ?? 0;
    if (wg > 0) this.serverObjects?.collectGlow(this.poolLookup, od, wg);
    // The player, not the eye: `Render::insert_light` @ 0054d1b0 ranks a static light by its squared distance to `player_pos`, so in third person the nearest-N follows the
    // player and not the boom. The pose is the viewer light's (the player 2 m up), handed over whether or not the light is on; before one arrives the camera stands in.
    const pp = this.playerPos;
    if (this.viewerPoseSet) { const v = this.viewerLight; pp[0] = v[0]; pp[1] = v[1] - 2; pp[2] = v[2]; } else { pp[0] = this.frameCamera[0]; pp[1] = this.frameCamera[1]; pp[2] = this.frameCamera[2]; }
    this.cellLightGather.gather(this.poolIds, this.poolN, pp, this.maxStatic, pool, os);
    const ost = this.objectLightStats;
    ost.parts = 0; ost.noRoom = 0; ost.cellMeshSets = 0; ost.cellMeshNoRoom = 0; ost.objectStatic = os.count; ost.objectDynamic = od.count;
    // Every DRAWN cell whose bake is at another pooled count is rebaked now, before anything draws, unthrottled (retail burns a mesh's static light as it draws it, D3DPolyRender::
    // SetStaticLightingVertexColors: a building of 100+ cells must not light up 8 a frame, and a cell loaded this frame, which `bake` lit against the last frame's pool, must not
    // draw stale). The cells that are loaded but not drawn (a dungeon holds 600+) are left to the throttled update, or to their first draw.
    const nDrawn = w.drawnCellCount;
    for (let k = 0; k < nDrawn; k++) this.cellBake.refresh(w.drawnCellKey(k), this.recolor);
    this.cellBake.update(this.recolor);
    this.beginLights();
    const t = this.lightTable, d = pool.data;
    for (let i = 0; i < pool.count; i++) {
      const o = i * 8;
      this.lightIdx[i] = t.addLightFrom(d, o, true);
    }
    const nl = pool.count, nd = w.drawnCellCount;
    this.cellsDrawnN = nd;
    // The dynamic list (retail `world_lights.sorted_dynamic_lights`): the viewer light and the dynamic lights of objects in the pool cells, nearest the player first
    // (`Render::insert_light` ranks by the owner's origin; the viewer's is the player, 2 m below the light), the nearest `max_dynamic_lights` kept.
    this.dynN = 0;
    const vr = this.viewerRank;
    if (this.viewerLightOn) {
      const v = this.viewerLight;
      vr[0] = v[0]; vr[1] = v[1] - 2; vr[2] = v[2]; // the player stands 2 m below the viewer light
      this.keepDynamic(v, 0, vr, 0);
    }
    for (let i = 0; i < od.count; i++) this.keepDynamic(od.data, i * 8, od.rank, i * 3);
    const nDyn = this.dynN;
    this.objectLightStats.dynamicLights = nDyn;
    for (let j = 0; j < nDyn; j++) {
      this.dynIdx[j] = t.addLightFrom(this.dynSrcArr[j]!, this.dynBase[j], false);
    }
    this.setHash.fill(0);
    w.cellMeshLightSet = -1; // the set tables restart every beginFrame
    w.clearDrawnCellMeshSets();
    // The cell's own geometry takes every dynamic light with no reach test (`Render::minimize_envcell_lighting @ 0054c170`; the hardware has 8 slots).
    if (nDyn > 0) {
      const pk = this.partPick; let m = 0;
      for (let j = 0; j < nDyn && m < OBJECT_LIGHT_SLOTS; j++) if (this.dynIdx[j] >= 0) pk[m++] = this.dynIdx[j];
      if (m > 0) w.cellMeshLightSet = this.setFor(pk, m);
      // Each drawn cell's geometry takes the dynamic lights that reach ITS box, not the shared nearest few (a hall of portals lights every cell by its own portals). A cell with no
      // box, or a full set table, keeps the shared set.
      const bx = this.cellBox;
      for (let k = 0; k < nd; k++) {
        if (!w.drawnCellBox(k, bx)) continue;
        const m2 = pickCellLights(this.dynSel, this.dynIdx, nDyn, bx, pk);
        let cs = -1;
        if (m2 > 0) { cs = this.setFor(pk, m2); if (cs < 0) { ost.cellMeshNoRoom++; continue; } }
        w.setDrawnCellMeshSet(k, cs);
        ost.cellMeshSets++;
      }
    }
    // The fallback set of the objects of a drawn cell (used only when the per-part set table is full): the dynamic lights and the nearest pooled static lights to the cell centre.
    w.objectLights = this.picker;
    if (nl > 0 || nDyn > 0) {
      const nFb = Math.min(nDyn, this.maxDynamic); // retail's own dynamic cap: the fallback set is what retail's per-cell rule would have chosen
      const cap = Math.max(0, OBJECT_LIGHT_SLOTS - nFb);
      const pick = this.pickIdx, pd = this.pickD, c = this.centre;
      for (let k = 0; k < nd; k++) {
        if (!w.drawnCellCentre(k, c)) continue;
        let np = 0;
        for (let i = 0; i < nl && cap > 0; i++) {
          const li = this.lightIdx[i];
          if (li < 0) continue;
          const o = i * 8;
          const dx = d[o] - c[0], dy = d[o + 1] - c[1], dz = d[o + 2] - c[2];
          const dist = dx * dx + dy * dy + dz * dz;
          if (np === cap && !(dist < pd[cap - 1])) continue;
          let j = np < cap ? np++ : cap - 1;
          while (j > 0 && pd[j - 1] > dist) { pd[j] = pd[j - 1]; pick[j] = pick[j - 1]; j--; }
          pd[j] = dist; pick[j] = li;
        }
        for (let j = 0; j < nFb && np < OBJECT_LIGHT_SLOTS; j++) if (this.dynIdx[j] >= 0) pick[np++] = this.dynIdx[j];
        w.setDrawnCellLightSet(k, np > 0 ? this.setFor(pick, np) : -1);
      }
    }
    // No upload here: the cull that follows adds the per-part sets (`pickPartSet`, retail minimize_object_lighting) to the same table, so `beginFrame` uploads it once,
    // AFTER the cull. Uploaded here, every set the cull added stayed CPU-only and the shader, reading the uploaded set count, lit those objects with the ambient alone.
  }

  /**
   * The glow lights of this frame (world/GlowLights.ts): the nearest GLOW_MAX of the landblock statics' lights, into the table's glow region times
   * `f.glowGain`. Nothing when the gain is 0 or less (the host's off switch, and its sealed-interior rule), or when the viewer is in a sealed interior (cell frame mode 2: only
   * cell geometry and cell objects draw there, and outdoor lamps never light an interior). A frame with no cell frame has not reset the table, so it is reset here.
   */
  private prepareGlow(f: FrameInput): number {
    const w = this.world!;
    const gain = f.glowGain ?? 0;
    const sealed = w.cellFrameActive && w.cellFrameMode === 2;
    const want = gain > 0 && !sealed;
    // The weapon lights: collected only while the host asks (the effect off = no list walk, nothing written), and not for a sealed viewer (no land, no mesh draws there).
    const wl = this.weaponLights;
    wl.clear();
    const wg = f.weaponGlowGain ?? 0;
    if (wg > 0 && !sealed) this.serverObjects?.collectGlow(null, wl, wg);
    if (wl.count > 0 || this.glow.weaponCount > 0) this.glow.setWeapons(wl);
    const wantW = wl.count > 0;
    if (!w.cellFrameActive && (want || wantW || this.glowWasLive)) this.beginLights(); // outdoors nothing else fills the table
    return this.glow.fill(this.lightTable, this.frameCamera, want ? gain : 0, f.anchorChar); // distance rule P7: from the character, banded; absent (Map View, before login) = the camera, as before
  }

  /** Time the cull and the draw submission into `stats.cullMs` / `stats.submitMs`. Off by default: reading the clock allocates per frame. */
  get profile(): boolean { return this.world?.profile ?? false; }
  set profile(on: boolean) { if (this.world) this.world.profile = on; if (!on) this.submitMs = 0; }

  /** The executor context, reused every frame; `bucketTexture` reads the CURRENT texture arrays (they are replaced on a context restore). */
  private readonly execCtx: ExecContext = { vao: null, pipelines: [], bucketTexture: (b) => (this.textures ? this.textures.texture(b) : null) };
  private frameBegun = false;
  /** This frame's sky-particle gates (`beginFrame`): the before-world layer draws with the sky state, the after-world one under `GameSky::Draw`'s pass-1 gate (outside AND weather enabled). */
  private skyBeforeOn = false;
  private skyAfterOn = false;
  private submitMs = 0;
  /** DreamWeave `/perfview record`: while set, `beginFrame` times the world particles' layout and sort into `particlePrepMs`, and a record flush adds its time to it. Null = not timed. */
  particleClock: (() => number) | null = null;
  particlePrepMs = 0;
  private lastFrame: FrameInput | null = null;
  /** The sky probes `createSkyProbe` made, stepped by `drawSky(t, 0)` (empty = nothing runs). */
  private readonly skyProbes: SkyProbe[] = [];
  /** Where the next `stepSkyProbes` starts looking for a probe with a face due (round robin: with two probes at periodS 0 neither starves). */
  private skyProbeNext = 0;

  /** The anisotropy last asked for, so a terrain array made by a later `attachDats` starts at it. */
  private wantAniso = 1;
  /** The mip filter last asked for, for the same reason. */
  private wantMip: MipFilter = 'linear';

  /**
   * The graphics options the last frame carried (the 1999 landscape detail box, which acgl2 does not act on: retail's pass is off in the EoL client; Multiple Pass Alpha, which it does,
   * see `FrameInput.multiPassAlpha`): read by the host-contract tests. Written in place each `beginFrame`.
   */
  readonly options = { landscapeDetailTextures: true, multiPassAlpha: false, multiPassAlphaDepthFirst: true };

  /** Every texture array: the model/surface textures and both terrain arrays (colour and alpha maps; three filters its landscape alpha maps like the rest). */
  private setAnisotropy(level: number): void {
    this.wantAniso = level;
    this.textures?.setAnisotropy(level);
    this.terrainArrays?.terr.setAnisotropy(level);
    this.terrainArrays?.alpha.setAnisotropy(level);
    this.detail?.setAnisotropy(level);
  }

  /** The mip filter, on every texture array (retail's sampler filter mode applies to every draw). */
  private setMipFilter(mode: MipFilter): void {
    this.wantMip = mode;
    this.textures?.setMipFilter(mode);
    this.terrainArrays?.terr.setMipFilter(mode);
    this.terrainArrays?.alpha.setMipFilter(mode);
  }

  /** The particle host's soft program: the soft variant of the particle program while the effect is bound, else null (Particles reads it through the ParticleHost this class is). */
  softParticle(): LinkedProgram | null { return (this.softBound ? this.softSet?.programs.get('particleSoft') : undefined) ?? null; }

  /** Soft glow edges: the soft variants of the mesh, cell, particle and marker programs (shaders/softDepth.ts), a ProgramSet of their own compiled the first frame the effect is on (V4 / V5 pattern). */
  private softSet: ProgramSet | null = null;
  /** The forms `softSet` was last brought in line with: bit 0 the gl_DrawID forms, bit 1 the sway forms (-1 = never built). */
  private softKey = -1;
  /** The programs compiled into `softSet` (linked or still linking). A source named here is never compiled again while the set lives, so the set only grows. */
  private readonly softNames = new Set<string>();
  private softPending = false;
  private softFailure: string | null = null;
  /** The soft variants are linked and the pipeline table and the marker and particle programs use them. */
  private softBound = false;

  /**
   * Bring the soft variants in line with the frame: compile them the first frame the effect is on (that frame is drawn without it), bind them once linked, unbind them (and free the depth snapshot) when
   * the effect goes off. The set is kept while it is off, so a toggle back on binds at once.
   *
   * A multidraw or sway form that needs programs the set does not have compiles ONLY those into it, and the whole set is unbound until they have linked: the table looks the soft variant up by the
   * name the current form needs (`makeStandardPipelines`), so a bound set that lacked one would draw that pipeline hard-edged beside soft particles. For the same reason a failed link in an added
   * program drops the whole set. A form that goes away compiles and unbinds nothing: the table never asks for a sway name while the sway is off, and the Executor reads `programMulti` only while
   * multidraw is on. An extension already linking is still waited for, even if its form has gone in the meantime.
   */
  private applySoft(want: boolean): void {
    if (!want || this.softFailure !== null || !this.programs || !this.programsDone || !this.healthState.ok) {
      if (this.softBound) { this.softBound = false; this.rebuildTable(); }
      if (this.softDepth.hasObjects) this.softDepth.release();
      return;
    }
    const multi = this.wantsMulti(this.executor.options);
    const key = (multi ? 1 : 0) | (this.swayKey !== 0 && this.swayResolved ? 2 : 0);
    if ((this.softKey !== key || this.softSet === null) && this.extendSoft(key, multi)) return;
    if (this.softPending) {
      if (!this.setReady(this.softSet!)) return;
      this.softPending = false;
      const fail = this.finishSet(this.softSet!);
      if (fail) {
        this.softFailure = fail; this.softSet!.dispose(); this.softSet = null;
        console.warn(`[acgl2] the soft glow programs failed to link; the soft glow is off (${fail})`);
        return;
      }
    }
    if (!this.softBound && !this.softPending && this.softSet !== null) { this.softBound = true; this.rebuildTable(); }
  }

  /**
   * The soft set's compile step: what the form `key` needs and the set does not have. True when it started any (the set is then unbound until they link). A method of its own because of the closure:
   * one in `applySoft`, which runs every frame, would allocate a context on every call, whether or not this branch ran.
   */
  private extendSoft(key: number, multi: boolean): boolean {
    if (this.softSet === null) this.softNames.clear(); // never built, or the set was dropped (context restore, a new attachDats): everything the form needs is missing
    const src = softProgramSources(programSources({ ...this.shaderParams, multiDraw: multi }));
    if ((key & 2) !== 0) src.push(...softProgramSources(swayProgramSources(this.shaderParams, { single: true, multi, fadeSingle: false, fadeMulti: false })));
    const missing = src.filter((s) => !this.softNames.has(s.name));
    this.softKey = key;
    if (missing.length === 0) return false;
    if (this.softBound) { this.softBound = false; this.rebuildTable(); }
    for (const s of missing) this.softNames.add(s.name);
    if (this.softSet === null) this.softSet = this.newSet(missing); else this.softSet.compile(missing); // `compile` builds the added programs at the set's colour look (gl/ProgramSet.ts)
    this.softPending = true;
    return true;
  }

  /** The program sets the pipeline table is built from: V4's fade variants once linked, V5's sway variants while the switch is on and they are linked, the soft glow variants while the effect is on and they are linked. */
  private pipelineOptions(): PipelineOptions {
    return { fadePrograms: this.fadeResolved ? this.fadeSet : null, swayPrograms: this.swayKey !== 0 ? this.swaySet : null, softPrograms: this.softBound ? this.softSet : null };
  }

  /**
   * V5: true when the foliage-sway variants are linked and may be bound. Same contract as `fadeProgramsReady` (V4): a ProgramSet of their own; the first call that finds a needed group missing
   * starts the compile and returns false (that frame is drawn without the sway); later calls wait for the links (KHR_parallel_shader_compile when the context has it, else the link is read at the
   * next call, a frame boundary). Nothing goes through `finishPrograms`, so the standard programs, `programsDone` and the shadow pass are never touched and no draw blocks on these links.
   * A failed link turns the sway off for good (`swayFailure`, logged once); the renderer stays healthy. `fade` also builds the fade+sway pair (a fading foliage part keeps swaying); it is an extra:
   * the base variants are usable as soon as they link, and the pair joins the table when it links.
   */
  private swayProgramsReady(fade: boolean, forceMulti = false): boolean {
    if (!this.programs || !this.programsDone || this.swayFailure !== null || !this.healthState.ok) return false;
    const multi = forceMulti || this.wantsMulti(this.executor.options);
    const b = this.swayBuilt;
    if (this.startSway(fade, multi)) return this.swayResolved && this.pipelines !== null; // the compiling call never reads a link (a frame boundary later it does)
    if (this.swayPending) {
      if (!this.setReady(this.swaySet!)) return this.swayResolved && this.pipelines !== null;
      this.swayPending = false;
      const fail = this.finishSet(this.swaySet!);
      if (fail) {
        this.swayFailure = fail; this.swayResolved = false; this.swayFadeLinked = false; this.swaySet!.dispose(); this.swaySet = null;
        console.warn(`[acgl2] the foliage-sway programs failed to link; the sway is off (${fail})`);
        return false;
      }
      this.swayResolved = true; this.swayFadeLinked = b.fadeSingle;
    }
    return this.swayResolved && this.pipelines !== null;
  }

  /** Compile the sway variants that are wanted and not built. True when it started any. */
  private startSway(fade: boolean, multi: boolean): boolean {
    const b = this.swayBuilt;
    const needSingle = !b.single, needMulti = multi && !b.multi;
    const needFadeSingle = fade && !b.fadeSingle, needFadeMulti = fade && multi && !b.fadeMulti;
    if (!needSingle && !needMulti && !needFadeSingle && !needFadeMulti) return false;
    const src = swayProgramSources(this.shaderParams, { single: needSingle, multi: needMulti, fadeSingle: needFadeSingle, fadeMulti: needFadeMulti });
    if (this.swaySet === null) this.swaySet = this.newSet(src); else this.swaySet.compile(src);
    b.single = true; b.multi = b.multi || multi; b.fadeSingle = b.fadeSingle || fade; b.fadeMulti = b.fadeMulti || (fade && multi);
    this.swayPending = true;
    if (needSingle || needMulti) this.swayResolved = false; // the base variants are missing from the table until they link
    return true;
  }

  /**
   * Compile and link the V5 sway variants now and wait for them (the GL smoke and tests; the frame path never blocks, it polls `swayProgramsReady`). `multi` also builds the gl_DrawID form
   * (needs WEBGL_multi_draw), `fade` the fade+sway pair. Call after `finishPrograms()`. Returns the failure reason (a variant that does not compile or link) or null.
   */
  linkSwayProgramsNow(multi = false, fade = false, timeoutMs = 20000): string | null {
    const t0 = Date.now();
    while (!(this.swayProgramsReady(fade, multi) && !this.swayPending)) {
      if (this.swayFailure !== null) return this.swayFailure;
      if (!this.healthState.ok) return this.healthState.reason ?? 'unhealthy';
      if (Date.now() - t0 > timeoutMs) return `the sway programs did not finish linking in ${timeoutMs} ms`;
    }
    return null;
  }

  /**
   * Bind (or stop binding) the sway variants for this frame. The first time they are bound, the sway records the loader kept aside are written (`PartMatrices.activateSway`); a build whose
   * switch never turns on (Classic) compiles nothing, writes nothing and draws with today's programs. The pipeline table and the shadow caster change together, only when what is in use changes.
   */
  private applySway(on: boolean): void {
    const key = on ? (this.swayFadeLinked ? 2 : 1) : 0;
    if (key === this.swayKey || !this.programs || !this.parts) return;
    if (key !== 0) this.parts.activateSway();
    this.swayKey = key;
    if (!this.programsDone) return; // finishPrograms builds the table (and the shadow pass) from `swayKey`
    this.pipelines = makeStandardPipelines(this.gl, this.programs, this.pipelineOptions());
    this.shadowPass?.setSwayPrograms(key !== 0 ? this.swaySet : null);
  }

  /** `timeSec` of the previous frame that had one, for `coverageFrameMs`. */
  private lastTimeSec = -1;
  /**
   * The frame's time in ms for the coverage-build credit: the step of `FrameInput.timeSec` since the last frame that gave one. `timeSec` is wrapped by the host and may be omitted or held
   * (a frozen clock), so a step that is not in (0, 250] ms yields NaN and the credit counts one old 16 ms window (`coverageCredit`).
   */
  private coverageFrameMs(timeSec: number | undefined): number {
    if (timeSec === undefined || !Number.isFinite(timeSec)) return NaN;
    const dt = (timeSec - this.lastTimeSec) * 1000;
    this.lastTimeSec = timeSec;
    return dt > 0 && dt <= 250 ? dt : NaN;
  }

  /** Cull, pick levels and fill the lists, then upload the uniforms. CPU work plus the uniform upload. */
  beginFrame(f: FrameInput): void {
    const w = this.world;
    if (this.viewportOnly) throw new Error('acgl2: built for creature viewports only (Acgl2Init.family), it draws no world frame');
    if (!this.healthState.ok || !w || !this.ubos) throw new Error(NOT_READY);
    this.gpuTimer.beginFrame(); // the per-pass GPU timer's frame (a no-op, no GL call, while it is off)
    // V5: a frame asks for the sway only once its program variants are linked (the first such frame compiles them and is drawn without it).
    this.gradeApply(f.gradeInline === true && this.gradeFailure === null, f.gradeParams ? LOOK_VIVID : LOOK_GRADE);
    this.applySway(f.sway === true && this.swayProgramsReady(f.detailFade === true && this.fadeFailure === null));
    this.applySoft(f.softGlow !== undefined && f.softGlow > 0);
    // Counted AFTER the sway step: a late set's grade copy that fails to link inside it turns the grade off (`lookFail`), and that frame draws plain.
    if (!this.gradeUsing) this.gradeStats.plain++;
    else if (f.gradeWidth !== undefined && f.gradeHeight !== undefined && f.gradeWidth >= 1 && f.gradeHeight >= 1) this.gradeStats.graded++;
    else this.gradeStats.twinsNoSize++;
    this.cache.resetFrame();
    this.shadowPass?.beginFrame();
    this.parts?.tex.resetFrameStats();
    this.submitMs = 0;
    this.setAnisotropy(f.anisotropy ?? 1);
    this.setMipFilter(f.mipFilter ?? 'linear');
    this.textures?.setBaseShift(f.environmentTextureShift ?? 0);
    if (this.lib) { this.lib.setHighRes(f.environmentHighRes ?? null); this.lib.stepLevel(); this.appearance?.refreshLevels(); this.stepDetail(this.lib); } // Very High's highres level: a compare per frame, a few bindings re-levelled after a switch
    // V1's cap is set BEFORE E9's coverage build so a Classic to Low switch (foliage and aniso both turn on) builds each coverage chain once, at its final depth.
    this.textures?.setMaxMipLevels(f.fullMipChain === true ? 0 : RETAIL_MAX_MIP_LEVELS);
    this.foliageWanted = f.foliageA2c === true;
    this.mpaWanted = f.multiPassAlpha === true;
    this.mpaDepthFirst = f.multiPassAlphaDepthFirst !== false;
    // The coverage-preserving alpha mips keep the share of texels above the alpha-test reference; a blended clip row has no test, and retail's plain box mips already average its alpha, so they stay off while Multiple Pass Alpha draws.
    if (this.textures) { this.textures.setCoverageMips(this.foliageWanted && !this.mpaWanted); this.textures.stepCoverage(this.coverageFrameMs(f.timeSec)); } // the credit sum and an empty-queue return while the effect is off
    const o = this.options;
    o.landscapeDetailTextures = f.landscapeDetailTextures ?? true; o.multiPassAlpha = f.multiPassAlpha ?? false; o.multiPassAlphaDepthFirst = this.mpaDepthFirst;
    // The detail option: tiling 0 turns a kind off in the Frame block (a kind with no detail image is 0 whatever the option says).
    const det = this.detail;
    if (det) w.setDetailTilings(f.detailTexturing ? det.tiling('building') : 0, f.detailTexturing ? det.tiling('environment') : 0);
    this.frameCamera[0] = f.cameraPos[0]; this.frameCamera[1] = f.cameraPos[1]; this.frameCamera[2] = f.cameraPos[2];
    this.cameraKnown = true;
    this.waterFrame(f);
    // The water land programs draw the terrain while the water is on: they are receivers of the sun shadow like `land` (a set still compiling, failed or released has none).
    // Only while the water is in use: a High to Classic switch releases the field (`waterRelease`) but keeps a level 1 program that was linked (a session that stayed at High never compiled one), and an unused program must cost the receiver writes nothing.
    const l1InUse = this.waterSys !== null && this.waterProgState === 'ready';
    this.shadowPass?.setWaterPrograms(l1InUse ? this.waterProgs : null, this.water2Drawing ? this.water2Progs : null);
    this.prepareCells(f);
    // V4: a frame asks for the detail fade only once its program variants are linked (the first such frame compiles them and is drawn without the fade); a coded record never meets a plain program.
    const fadeWanted = f.detailFade === true;
    const fadeReady = fadeWanted && this.fadeProgramsReady();
    // Not ready: the cull still records every part's level history (track only), so the first frame that can fade already has it.
    w.fadeTrackOnly = fadeWanted && !fadeReady;
    if (w.fadeTrackOnly) f.detailFade = false;
    try { w.cull(f); } finally { w.fadeTrackOnly = false; if (fadeWanted) f.detailFade = true; }
    const glowN = this.prepareGlow(f);
    if (w.cellFrameActive || glowN > 0 || this.glowWasLive) this.updateLights(); // after the cull: the per-part object sets are added during it (see prepareCells)
    this.glowWasLive = glowN > 0;
    this.prepareHaze(f, w);
    w.gradeLimit = this.gradeUsing ? this.lookDrawn : LOOK_PLAIN;
    w.updateUniforms(f);
    this.horizon?.beginFrame(f.view, f.proj);
    this.markers?.beginFrame(f.view);
    this.contactShadows?.stage(f.contactShadows, f.cameraPos, f.degradeDistance, f.anchorChar); // Enhanced V3: copies the host's list (nothing when the frame carries none)
    if (f.grass || this.grassPass !== null || this.grassProgs !== null || this.grassNext !== null || this.grassField !== null) this.grassFrame(f, w); // Enhanced passive grass: nothing at all, not even the call, unless the frame asks or something of it is still alive
    if (f.farScenery || this.far !== null || this.farProgs !== null) this.farFrame(f, w);
    const sg = f.softGlow;
    this.softDepth.fade[0] = this.softBound && sg !== undefined && sg > 0 ? sg : 0; // a typed-array cell of the pass, not a capture argument or a double field: no boxing whatever shapes the frame objects have
    this.softProj = f.proj;
    const pc = this.particleClock;
    if (pc === null) this.particles?.beginFrame(f);
    else { const t0 = pc(); this.particles?.beginFrame(f); this.particlePrepMs = pc() - t0; }
    if (this.skyParticles) {
      for (const layer of this.skyParticles) { if (f.sky) layer.partFogMode = f.sky.fogOverrideActive ? 2 : 1; layer.beginFrame(f); }
    }
    if (f.sky) this.sky?.update(f.sky, f.cameraPos);
    this.skyBeforeOn = f.sky !== undefined;
    this.skyAfterOn = f.sky !== undefined && skyAfterPassDrawn(f.sky.playerOutside, f.sky.weatherEnabled);
    if (f.rain || this.rain !== null || this.rainProgs !== null) this.rainFrame(f, w); // after the sky's update: the drop count is the rain sheet's opacity
    this.landAlphaDrawn = false;
    this.lastFrame = f;
    this.frameBegun = true;
  }

  /** The strength of the haze colour tint (old `haze/shader.ts:41` `HAZE_K`): how far the fog colour moves toward the sky colour. */
  static readonly HAZE_K = 0.6;
  /** The haze sky probe: alive exactly while `FrameInput.haze` is true (made on the first frame it is, disposed on the first frame it is not). */
  private hazeProbe: SkyProbe | null = null;
  /** The probe cube the world draws bind this frame (null = nothing is bound for haze). */
  private hazeCube: WebGLTexture | null = null;
  /** The ring was handed a haze cube last frame, so it must be told when that ends. */
  private hazeRingOn = false;

  /**
   * The haze colour tint's per-frame state, before the Frame block is written: the probe's life follows `f.haze`, the strength is `HAZE_K * hazeFade` once the probe has drawn all six faces (a
   * frame before that, or after a context loss, is the plain fog colour). The horizon ring is handed the same cube and strength, and told when they end.
   */
  private prepareHaze(f: FrameInput, w: World): void {
    const want = f.haze === true;
    if (want && !this.hazeProbe) this.hazeProbe = this.createSkyProbe(SKY_PROBE_HAZE);
    else if (!want && this.hazeProbe) {
      this.cache.bindTextureCube(TEX_UNIT_HAZE, null); // the state cache must not keep the deleted cube as unit 9's binding (a later cube may get the same GL name)
      this.hazeProbe.dispose(); this.hazeProbe = null;
    }
    const p = this.hazeProbe;
    const tex = p !== null && p.ready ? p.texture : null;
    const fade = f.hazeFade ?? 1;
    const k = tex !== null && fade > 0 ? Acgl2.HAZE_K * Math.min(1, fade) : 0;
    this.hazeCube = k > 0 ? tex : null;
    w.hazeStrength = k;
    if (k > 0 || this.hazeRingOn) { this.horizon?.setHaze(this.hazeCube, k, false); this.hazeRingOn = k > 0; }
  }

  // ---- Far scenery (far/FarScenery.ts): created when a frame first asks for it, released when a frame stops asking.
  private farProgs: ProgramSet | null = null;
  private farState: 'none' | 'compiling' | 'ready' | 'failed' = 'none';
  private far: FarScenery | null = null;
  /** Why the far scenery is off for good, or null. */
  farFailure: string | null = null;
  /** The terrain blocks the host loaded and whether their real objects are shown: what the far cards cover is the rest. */
  private readonly farBlocks = new Map<number, boolean>();
  get farStats(): Readonly<FarStats> | null { return this.far?.stats ?? null; }

  private farNote(landblockId: number, near: boolean | null): void {
    const id = (landblockId & 0xffff0000 | 0xffff) >>> 0;
    if (near === null) { this.farBlocks.delete(id); this.far?.remove(id); return; }
    this.farBlocks.set(id, near);
    this.far?.add(id, near);
  }

  /** Steps of the far scenery's set-up still to pay: from `prepare` on, so a covered frame pays them (`settleUploads`). */
  private farOwed(): number {
    if (this.farState !== 'compiling' && this.farState !== 'ready') return 0;
    return this.far?.setUpOwed ?? 1;
  }

  /** The far scenery's programs taken over and its object made; false while a link is still running. */
  private farStart(): boolean {
    if (this.farState === 'compiling') {
      if (!this.setReady(this.farProgs!)) return false;
      const fail = this.finishSet(this.farProgs!);
      if (fail) throw new Error(fail);
      this.farState = 'ready';
    }
    if (this.far === null) { this.far = this.makeFar(); for (const [id, near] of this.farBlocks) this.far.add(id, near); }
    return true;
  }

  /** One step of the set-up under cover. */
  private farSetUp(): void {
    try { if (this.programsDone && this.farStart()) this.far!.setUpStep(); } catch (e) { this.farFail(e); }
  }

  private farFail(e: unknown): void {
    this.farFailure = e instanceof Error ? e.message : String(e);
    console.warn('[acgl2] far scenery disabled:', this.farFailure);
    try { this.farRelease(); } catch { this.far = null; this.farProgs = null; }
    this.farState = 'failed';
  }

  private farFrame(f: FrameInput, w: World): void {
    const fi = f.farScenery;
    if (!fi || this.farState === 'failed' || !this.programsDone || !this.healthState.ok || !f.view || !f.proj) { if (this.far !== null || this.farProgs !== null) this.farRelease(); return; }
    try {
      if (this.farState === 'none') { this.farProgs = this.newSet(farProgramSources(this.shaderParams)); this.farState = 'compiling'; return; }
      if (!this.farStart()) return;
      const ab = f.anchorBlock; // the block the landscape's detail rings centre on (World.beginFrame)
      if (w.landscapeDraws) this.far!.beginFrame(fi, f.view, f.proj, f.cameraPos, this.farHeight, f.anchorChar, f.degMul, f.degradeDistance ?? 50, ab ? ab[0] : Math.floor(f.cameraPos[0] / 192), ab ? ab[1] : Math.floor(f.cameraPos[2] / 192), f.farLodScheme ?? 'retail');
      this.farOn = w.landscapeDraws;
    } catch (e) { this.farFail(e); }
  }
  private farOn = false;
  /** The height of the last opaque target, pixels. */
  private farHeight = 1080;

  private makeFar(): FarScenery {
    return new FarScenery({
      gl: this.gl, cache: this.cache, executor: this.executor,
      lib: () => this.lib,
      program: (n) => this.farProgs?.programs.get(n) ?? null,
      bindFrame: () => { this.ubos?.bind(); },
      prepareBake: () => { this.arena!.upload(this.cache); this.textures!.flush(); this.surfaces!.flush(); return this.arena!.vertexArray; },
      bucketTexture: (b) => this.textures!.texture(b),
      surfaceTexture: () => this.surfaces!.tex.texture,
      hazeCube: () => this.hazeCube,
      placements: (id) => this.loader?.farPlacements(id) ?? null,
      isLoaded: (id) => this.loader?.blocks.has(id) ?? false,
      now: () => (typeof performance !== 'undefined' ? performance.now() : Date.now()),
    });
  }

  private farRelease(): void {
    this.far?.dispose(); this.far = null;
    this.farProgs?.dispose(); this.farProgs = null;
    this.farOn = false;
    if (this.farState !== 'failed') this.farState = 'none';
  }

  private farDraw(t: DrawTarget): void {
    this.farHeight = t.height;
    if (this.far === null || !this.farOn) return;
    this.far.draw(this.targetSamples(t));
    if (this.terrainArrays) this.cache.bindTextureArray(TEX_UNIT_TERRAIN, this.terrainArrays.terr.texture(0)); // the alpha list and the grass read the terrain array from this unit
  }

  // ---- Falling rain drops (rain/RainPass.ts): created when a frame first asks for them, released when a frame stops asking. A program set of their own, so a failure costs the drops (the sheets come back), not the world.
  private rainProgs: ProgramSet | null = null;
  private rainState: 'none' | 'compiling' | 'ready' | 'failed' = 'none';
  private rain: RainPass | null = null;
  /** Why the drops are off for good, or null. */
  rainFailure: string | null = null;
  /** This frame's drops stand in for the rain sheets. */
  private rainReplacing = false;
  private readonly rainStatsOut = { drops: 0, draws: 0, amount: 0, replacing: false, coverRecords: 0, coverDraws: 0 };
  /** The roof cover map of the drops (rain/RainCover.ts), made when drops are first staged with it on, released with them. Its failure costs the cover only: the drops then fall everywhere. */
  private cover: RainCover | null = null;
  private coverFailed = false;
  /** The drops' counters (one object, refreshed on each read), or null while there are none. */
  get rainStats(): Readonly<{ drops: number; draws: number; amount: number; replacing: boolean; coverRecords: number; coverDraws: number }> | null {
    const p = this.rain;
    if (p === null) return null;
    const s = this.rainStatsOut, ps = p.stats;
    s.drops = ps.drops; s.draws = ps.draws; s.amount = this.rainReplacing ? p.at[RAIN_AT_AMOUNT]! : 0; s.replacing = this.rainReplacing;
    s.coverRecords = this.cover?.stats.records ?? 0; s.coverDraws = this.cover?.stats.draws ?? 0;
    return s;
  }

  /** Per frame, after `sky.update`: follow `f.rain`. The first frame that asks compiles the program (the sheets draw until it has linked). Nothing here may throw. */
  private rainFrame(f: FrameInput, w: World): void {
    const ri = f.rain, sky = this.sky;
    this.rainReplacing = false;
    if (sky) sky.hideRainSheets = false;
    if (!ri || this.rainState === 'failed' || !this.programs || !this.programsDone || !this.healthState.ok) { if (this.rain !== null || this.rainProgs !== null) this.rainRelease(); return; }
    try {
      if (this.rainState === 'none') { this.rainProgs = this.newSet(rainProgramSources()); this.rainState = 'compiling'; return; }
      if (this.rainState === 'compiling') {
        if (!this.setReady(this.rainProgs!)) return;
        const fail = this.finishSet(this.rainProgs!);
        if (fail) { this.rainFail(fail); return; }
        this.rainState = 'ready';
      }
      const pass = this.rain ??= this.makeRain();
      pass.coverShear[2] = 0;
      // Only where the after-world pass draws: indoors the back sheet still shows through the window, so nothing is replaced.
      if (sky && f.view && this.skyAfterOn && skyDrawnThisFrame(w)) {
        this.rainReplacing = true;
        sky.hideRainSheets = true;
        pass.at[RAIN_AT_AMOUNT] = sky.rainCell[0]!;
        pass.at[RAIN_AT_TIME] = f.timeSec ?? 0;
        if (pass.stage(ri, f.cameraPos, f.view) > 0 && ri.cover !== 0 && !this.coverFailed) this.rainCoverFrame(f, w, pass, ri.cover === 2);
      } else pass.stage(null, f.cameraPos, f.view);
    } catch (e) { this.rainFail(`rain frame threw: ${e instanceof Error ? e.message : String(e)}`); }
  }

  /**
   * The roof cover of a frame with drops: draw the map again when it is stale, and hand the drops this frame's terms. Called from `beginFrame` (after `updateUniforms`): the Frame block and the camera are
   * this frame's and no pass has drawn into the world target yet, and every later draw binds its own target. Nothing here may throw.
   */
  private rainCoverFrame(f: FrameInput, w: World, pass: RainPass, every: boolean): void {
    if (!(pass.vel[1]! <= -0.5)) return; // barely falling or rising: there is no slant to draw along
    try {
      const cover = this.cover ??= new RainCover(this.gl, this.cache);
      if (!cover.ensureMap()) { if (cover.dead) this.coverFail('no framebuffer for the cover map'); return; }
      cover.at[0] = f.timeSec ?? Number.NaN;
      if (cover.stale(w.coverRevision, pass.vel, this.frameCamera, every)) this.rainCoverDraw(w, cover);
      if (cover.drawn) cover.receiver(this.frameCamera, pass.coverAt, pass.coverShear);
    } catch (e) { this.coverFail(`cover threw: ${e instanceof Error ? e.message : String(e)}`); }
  }

  /** Draw the cover casters depth-only into the map, with the sun shadow's caster program and the uploads `drawShadowCastersBody` makes. */
  private rainCoverDraw(w: World, cover: RainCover): void {
    const pl = this.standardPipelines();
    if (!pl || !this.arena || !this.textures || !this.parts || !this.surfaces || !this.ubos) return;
    cover.build(w, this.frameCamera);
    cover.clear();
    if (cover.count > 0) {
      this.arena.upload(this.cache);
      this.textures.flush();
      this.parts.flush();
      this.surfaces.flush();
      this.cache.bindTexture2D(TEX_UNIT_PARTS, this.parts.tex.texture);
      this.cache.bindTexture2D(TEX_UNIT_PART_UV, this.parts.uv.texture);
      this.cache.bindTexture2D(TEX_UNIT_SURFACES, this.surfaces.tex.texture);
      this.ubos.bind();
      cover.applyLight(pl[PIPE_SHADOW]!.program.handle);
      const ctx = this.execCtx;
      ctx.vao = this.arena.vertexArray; ctx.pipelines = pl;
      this.executor.execute(cover.list, cover.count, ctx);
    }
    cover.commit();
  }

  private coverFail(why: string): void {
    this.coverFailed = true;
    console.warn('[acgl2] rain cover disabled:', why);
    try { this.cover?.release(); } catch { /* gone either way */ }
    this.cover = null;
  }

  /** Its own method, as `makeGrassPass`: a function holding a closure allocates its context on every call. */
  private makeRain(): RainPass {
    return new RainPass({
      gl: this.gl, cache: this.cache, executor: this.executor,
      program: () => this.rainProgs?.programs.get('rain') ?? null,
      bindFrame: () => { this.ubos?.bind(); this.lights?.bind(); },
    });
  }

  /** The drops, in the after-world sky pass, over the opaque world. */
  private rainDraw(t: DrawTarget): number {
    const pass = this.rain!;
    if (pass.stats.drops === 0) return 0;
    try {
      this.bindTarget(t);
      pass.at[RAIN_AT_HEIGHT] = t.height;
      if (pass.coverShear[2]! > 0 && this.cover !== null) this.cache.bindTexture2D(RAIN_COVER_UNIT, this.cover.texture);
      return pass.draw();
    } catch (e) { this.rainFail(`rain draw threw: ${e instanceof Error ? e.message : String(e)}`); return 0; }
  }

  private rainFail(why: string): void {
    this.rainFailure = why;
    console.warn('[acgl2] rain drops disabled:', why);
    try { this.rainRelease(); } catch { this.rain = null; this.rainProgs = null; }
    this.rainState = 'failed';
  }

  private rainRelease(): void {
    const pass = this.rain, progs = this.rainProgs;
    this.rain = null; this.rainProgs = null; this.rainReplacing = false;
    if (this.sky) this.sky.hideRainSheets = false;
    if (this.rainState !== 'failed') this.rainState = 'none';
    const cover = this.cover;
    this.cover = null;
    pass?.dispose();
    progs?.dispose();
    cover?.release();
  }

  /**
   * Enhanced passive grass, per frame: follow `f.grass`. Off (omitted or null, or the program failed to link): release everything and return. On: compile the `grass` program in its own set on the first
   * frame (that frame draws no grass), and once it has linked make the field and the pass and stage the frame's lattice (the field repacks only when the camera's cell or the world's terrain changed).
   * Nothing here may throw: a failure turns the grass off for good.
   */
  private grassFrame(f: FrameInput, w: World): void {
    const gi = f.grass;
    if (!gi || this.grassProgState === 'failed' || !this.programs || !this.programsDone || !this.healthState.ok) {
      if (this.grassPass !== null || this.grassProgs !== null || this.grassNext !== null || this.grassField !== null) this.grassRelease();
      return;
    }
    try {
      // Compile only the programs the frame draws with (the shipped look, ground cover, is three: grassCover, grassPlace, grassBake). A frame that needs a program the set lacks (the dev look switch), or whose receiver ask differs from the compiled
      // flag, compiles a REPLACEMENT set (the union of what the live set has and what the frame needs) while the live set keeps drawing, and swaps once the replacement has linked: no frame without grass.
      const need = grassProgramMask(gi);
      const recv = gi.receiveShadow === true && this.shadowPass !== null && !this.grassRecvBroken; // the receiver is compiled in only for a frame that asks AND can bind a map: Medium (no shadows) compiles the programs as they were
      if (this.grassProgState === 'ready') {
        const mismatch = (need & ~this.grassCompiled) !== 0 || recv !== this.grassRecv;
        if (!mismatch) {
          if (this.grassNext !== null) this.grassDropNext(); // the ask flipped back before the replacement was ready: the live set is right again
        } else {
          if (this.grassNext !== null && ((need & ~this.grassNextMask) !== 0 || recv !== this.grassNextRecv)) this.grassDropNext(); // the ask moved on: start over from what it is now
          if (this.grassNext === null) {
            this.grassNextMask = this.grassCompiled | need;
            this.grassNextRecv = recv;
            this.grassNext = this.newSet(grassProgramSources(grassProgramsOfMask(this.grassNextMask), recv));
          } else if (this.setReady(this.grassNext)) {
            const next = this.grassNext;
            const fail = this.finishSet(next);
            if (fail) {
              if (!this.grassNextRecv) { this.grassFail(fail); return; }
              this.grassRecvFallback(fail); // the live set keeps drawing; the next frame asks for the receiver-less programs it already has (or a receiver-less replacement)
            } else {
              const old = this.grassProgs;
              this.grassProgs = next; this.grassCompiled = this.grassNextMask; this.grassRecv = this.grassNextRecv;
              this.grassNext = null; this.grassNextMask = 0; this.grassNextRecv = false;
              old?.dispose();
            }
          }
        }
      }
      if (this.grassProgState === 'none') {
        this.grassCompiled |= need;
        this.grassRecv = recv;
        this.grassProgs = this.newSet(grassProgramSources(grassProgramsOfMask(this.grassCompiled), recv));
        this.grassProgState = 'compiling';
      } else if (this.grassProgState === 'compiling' && this.grassProgs && this.setReady(this.grassProgs)) {
        const fail = this.finishSet(this.grassProgs);
        if (fail) {
          if (!this.grassRecv) { this.grassFail(fail); return; }
          this.grassRecvFallback(fail); // the first compile carried the receiver and failed: start again without it, next frame
          return;
        }
        this.grassProgState = 'ready';
      }
      if (this.grassProgState !== 'ready') return;
      if (this.grassPass === null) this.grassPass = this.makeGrassPass();
      // No landscape this frame (a sealed dungeon frame, or the host hid it): stage nothing, but keep the pass, the field and the program, so a cell-mode flip back does not recompile or repack.
      this.grassPass.stage(w.landscapeDraws ? gi : null, f.cameraPos, w, f.anchorChar); // lattice, radius, fade and window measure from the character when the frame has an anchor
    } catch (e) { this.grassFail(`grass frame threw: ${e instanceof Error ? e.message : String(e)}`); }
  }

  /**
   * The pass over the compiled programs. Its own method on purpose: the two arrow functions below capture `this`, and a function containing a closure allocates its context on EVERY call, even when the closure
   * is not created (measured 40 B per frame when this lived inside `grassFrame`).
   */
  private makeGrassPass(): GrassPass {
    const field = this.grassField ??= new GrassField();
    return new GrassPass({
      gl: this.gl, cache: this.cache, executor: this.executor, field,
      program: (name = 'grass') => this.grassProgs?.programs.get(name) ?? null,
      bindFrame: () => { this.ubos?.bind(); this.lights?.bind(); this.bindGroundTextures(); }, // the Lights block: the glow term (GLSL_GRASS_GLOW)
    });
  }

  /**
   * The textures the grass programs read the drawn ground from (shaders/grassGround.ts): the land's alpha-map array and per-cell layer texture, on the units the `land` program uses. They are bound
   * since the world list ran; this binds them and the terrain-texture array again through the state cache (a no-op when nothing moved them) so the grass never depends on what drew in between. The block-offset texture
   * (TEX_UNIT_BLOCKS) is `ubos.bind()`'s. Allocates nothing.
   */
  private bindGroundTextures(): void {
    const w = this.world, arrays = this.terrainArrays;
    if (!w || !w.cellTex || !arrays) return;
    this.cache.bindTextureArray(TEX_UNIT_ALPHA, arrays.alpha.texture(0));
    this.cache.bindTexture2D(TEX_UNIT_CELLS, w.cellTex.texture);
    this.cache.bindTextureArray(TEX_UNIT_TERRAIN, arrays.terr.texture(0)); // ground cover: the road's joints, the rock's tone and its stones
  }

  /** The grass has failed (a link failure, or a throw): it is off for good (until a context restore), the world is not touched. Nothing here may throw. */
  private grassFail(why: string): void {
    this.grassFailure = why;
    if (!this.grassWarned) { this.grassWarned = true; console.warn('[acgl2] grass disabled:', why); }
    try { this.grassRelease(); } catch { this.grassPass = null; this.grassProgs = null; this.grassNext = null; this.grassField = null; }
    this.grassProgState = 'failed';
  }

  /** Free the pass, the field and the program (frames stopped asking, or a failure). The state returns to 'none' unless it is 'failed'. */
  private grassRelease(): void {
    const pass = this.grassPass, progs = this.grassProgs, next = this.grassNext;
    this.grassPass = null; this.grassProgs = null; this.grassNext = null; this.grassField = null;
    this.grassCompiled = 0; this.grassRecv = false; this.grassNextMask = 0; this.grassNextRecv = false; this.grassRecvBroken = false;
    if (this.grassProgState !== 'failed') this.grassProgState = 'none';
    pass?.dispose();
    progs?.dispose();
    next?.dispose();
  }

  /**
   * A grass set compiled WITH the receiver failed to link (the receiver text is the only thing that set had over a receiver-less one): the grass is not turned off for it. The failed set is dropped (the
   * replacement, or the first set, whichever it was), the receiver is off for good until a release or a context restore (`grassRecvBroken`), and the warning is logged once. A live receiver-less set keeps drawing.
   */
  private grassRecvFallback(why: string): void {
    this.grassRecvBroken = true;
    if (!this.grassRecvWarned) { this.grassRecvWarned = true; console.warn('[acgl2] grass shadow receiver disabled (the grass keeps drawing without it):', why); }
    if (this.grassNext !== null) { this.grassDropNext(); return; }
    const progs = this.grassProgs; // the first set: nothing has drawn from it yet
    this.grassProgs = null; this.grassCompiled = 0; this.grassRecv = false; this.grassProgState = 'none';
    progs?.dispose();
  }

  /** Throw away the replacement set that is still compiling (the ask changed again); the live set is untouched. */
  private grassDropNext(): void {
    const next = this.grassNext;
    this.grassNext = null; this.grassNextMask = 0; this.grassNextRecv = false;
    next?.dispose();
  }

  /** The grass program failed for good (a method, so a narrowed `grassProgState` does not hide a change `grassRelease` made). */
  private grassIsFailed(): boolean { return this.grassProgState === 'failed'; }

  /** Whether the grass pass has a lattice staged for this frame's draw (the program linked and the frame asked). */
  get grassDrawing(): boolean { return this.grassPass !== null && this.grassPass.stats.instances > 0; }
  /** The grass pass's counters (instances submitted, draw calls, window rebuilds), or null while no frame asks for grass. */
  get grassStats(): Readonly<GrassStats> | null { return this.grassPass?.stats ?? null; }
  /** The grass programs the current set was built from (compiling or linked; empty while there is no set): only what the frames asked for. */
  get grassProgramNames(): string[] { return this.grassProgs ? grassProgramsOfMask(this.grassCompiled) : []; }
  /** Whether the LIVE grass programs were compiled with the sun-shadow receiver (false while there is no live set, or while the first set is still linking). */
  get grassReceiver(): boolean { return this.grassProgState === 'ready' && this.grassProgs !== null && this.grassRecv; }
  /** Why the grass program was refused (a link failure) or the grass threw, or null. */
  get grassProgramFailure(): string | null { return this.grassFailure; }

  /**
   * Enhanced water, per frame: follow `f.water`. Off (omitted, level 0, or the program failed to link): release everything. On: make the field and the program on the first frame, drain
   * the field within its budget, upload what it wrote and write the Water block. Until a water program has linked the frame draws the plain `land` program (no stall on a link).
   * Only the level the frame will draw is compiled: a level 2 frame compiles `landWater2` alone, and `landWater` is compiled once a frame asks for level 1 or level 2 has failed.
   */
  private waterFrame(f: FrameInput): void {
    const wf = f.water, w = this.world;
    if (!wf || !(wf.level > 0) || this.waterProgState === 'failed' || !w || !this.programs) { if (this.waterSys) this.waterRelease(); return; }
    try {
      if (!this.waterSys) {
        const sys = new WaterSystem(this.gl, this.cache);
        w.forEachTerrainSource((id, t) => sys.addBlock(id, t));
        w.waterFeed = sys;
        this.waterSys = sys;
      }
      const sys = this.waterSys;
      const level2 = wf.level >= WATER_LEVEL2 && this.water2State !== 'failed';
      if (level2) this.water2Frame(f); else if (this.water2Progs !== null || this.waterProbe !== null) this.water2Release();
      // the sky reflection's weight: the probe's cube once all six faces exist, and not while a server environs override owns the sky (the old build faded it out then)
      sys.skyOn = this.waterProbe !== null && this.waterProbe.ready && !(f.sky?.fogOverrideActive === true) ? 1 : 0;
      sys.beginFrame(wf, f.cameraPos, f.anchorChar); // the ripple and foam fades measure from the character when the frame has an anchor
      if (this.waterProgState === 'none' && (wf.level < WATER_LEVEL2 || this.water2State === 'failed')) { // the state is read after `water2Frame`: a level 2 that fails there starts level 1 in this frame
        this.waterProgs = this.newSet(waterProgramSources(this.shaderParams));
        this.waterProgState = 'compiling';
      } else if (this.waterProgState === 'compiling' && this.waterProgs && this.setReady(this.waterProgs)) {
        const fail = this.finishSet(this.waterProgs);
        if (fail) this.waterFail(fail); else this.waterProgState = 'ready';
      }
    } catch (e) { this.waterFail(`water frame threw: ${e instanceof Error ? e.message : String(e)}`); }
  }

  /**
   * Level 2 (E12), per frame while the frame asks for it: make the sky probe (128 px, refreshed on F2's schedule, stepped by `drawSky`) and compile `landWater2` in its own set. Until the program has linked
   * the frame draws the level 1 water if that is already linked, else the plain `land` program (`waterSwapIn` picks). A failure here (a link failure, a throw) drops the level 2 look for good and falls back to the level 1 water.
   */
  private water2Frame(f: FrameInput): void {
    try {
      if (this.waterProbe === null) this.waterProbe = this.createSkyProbe(SKY_PROBE_WATER);
      if (this.water2State === 'none') {
        this.water2Progs = this.newSet(waterLevel2ProgramSources(this.shaderParams));
        this.water2State = 'compiling';
      } else if (this.water2State === 'compiling' && this.water2Progs && this.setReady(this.water2Progs)) {
        const fail = this.finishSet(this.water2Progs);
        if (fail) this.water2Fail(fail); else this.water2State = 'ready';
      }
    } catch (e) { this.water2Fail(`water level 2 frame threw: ${e instanceof Error ? e.message : String(e)}`); }
  }

  /** Level 2 has failed: the level 1 water takes over (`waterFrame` compiles it if it has not been), the probe and the program are freed, and the level 2 look stays off until a context restore. Nothing here may throw. */
  private water2Fail(why: string): void {
    this.water2Failure = why;
    this.water2State = 'failed';
    if (!this.water2Warned) { this.water2Warned = true; console.warn('[acgl2] water level 2 disabled:', why); }
    try { this.water2Release(); } catch { this.water2Progs = null; this.waterProbe = null; }
  }

  /** Free what only level 2 owns: the cube is unbound from its unit (the state cache must not keep naming a texture about to be deleted), then the probe and the program are freed. */
  private water2Release(): void {
    const probe = this.waterProbe, progs = this.water2Progs;
    this.waterProbe = null; this.water2Progs = null;
    if (this.water2State !== 'failed') this.water2State = 'none';
    if (probe) { this.cache.bindTextureCube(WATER_SKY_CUBE_UNIT, null); probe.dispose(); }
    if (progs) progs.dispose();
  }

  /** Whether the level 2 program (`landWater2`) is the one drawing the terrain: the field exists, the level 2 program has linked, and the frame asked for level 2. */
  get water2Drawing(): boolean { return this.waterSys !== null && this.waterSys.level2 && this.water2State === 'ready'; }
  /** Why level 2 was turned off (a link failure or a throw), or null. */
  get water2ProgramFailure(): string | null { return this.water2Failure; }
  /** The sky probe the level 2 reflection reads, or null while level 2 is not asked for. */
  get waterSkyProbe(): SkyProbe | null { return this.waterProbe; }

  /** The water has failed (a link failure, or a throw while building or binding it): it is off for good, the world is not touched. Nothing here may throw. */
  private waterFail(why: string): void {
    this.waterFailure = why;
    this.waterProgState = 'failed';
    if (!this.waterWarned) { this.waterWarned = true; console.warn('[acgl2] water disabled:', why); } // once: the water stays off for the life of the instance (a context restore clears it)
    try { this.waterProgs?.dispose(); } catch { /* the water is gone either way */ }
    this.waterProgs = null;
    try { this.waterRelease(); } catch { this.waterSys = null; if (this.world) this.world.waterFeed = null; }
  }

  private waterRelease(): void {
    if (this.water2Progs !== null || this.waterProbe !== null) this.water2Release(); // level 2 only exists on top of the water
    if (this.world) this.world.waterFeed = null;
    this.waterSys?.dispose();
    this.waterSys = null;
  }

  /** Whether a water program (`landWater` or `landWater2`) draws the terrain this frame (the field exists and the program linked). */
  get waterDrawing(): boolean { return this.waterSys !== null && (this.waterProgState === 'ready' || this.water2Drawing); }
  /** The water field's counters, or null while no frame asks for water. */
  get waterStats(): Readonly<WaterStats> | null { return this.waterSys?.stats ?? null; }
  /** Why the water program was refused (a link failure), or null. */
  get waterProgramFailure(): string | null { return this.waterFailure; }
  /** The water system (tests, tools), or null while no frame asks for water. */
  get waterSystem(): WaterSystem | null { return this.waterSys; }

  /** Swap the water land pipeline into the table for one world list (when the water draws), and put the plain one back after. */
  private waterSwapIn(pl: readonly ExecPipeline[]): void {
    const l2 = this.water2Drawing;
    const set = l2 ? this.water2Progs : this.waterProgs;
    if (!this.waterDrawing || !set) return;
    const table = pl as ExecPipeline[];
    this.waterSwapped = table[PIPE_LAND];
    // one scratch pipeline for the life of the instance, refreshed from the plain one each list (Object.assign into existing slots: no allocation per frame)
    const wp = (this.waterPipe ??= { ...this.waterSwapped });
    Object.assign(wp, this.waterSwapped);
    wp.program = set.get(l2 ? 'landWater2' : 'landWater');
    table[PIPE_LAND] = wp;
    try { this.waterSys!.bind(); if (l2 && this.waterProbe !== null) this.waterProbe.bind(WATER_SKY_CUBE_UNIT); } catch (e) { table[PIPE_LAND] = this.waterSwapped; this.waterSwapped = null; this.waterFail(`water bind threw: ${e instanceof Error ? e.message : String(e)}`); }
  }
  private waterSwapOut(pl: readonly ExecPipeline[]): void {
    if (this.waterSwapped) { (pl as ExecPipeline[])[PIPE_LAND] = this.waterSwapped; this.waterSwapped = null; }
  }

  /** Start this frame's light table: `lightTable.reset` with the camera `beginFrame` was given (call it after `beginFrame`). Then `addLight` / `addSet`, then `updateLights()`. */
  beginLights(): void {
    if (!this.cameraKnown) throw new Error(NOT_READY);
    this.lightTable.reset(this.frameCamera);
  }

  /**
   * Upload `lightTable` to the Lights block. Throws when the table was reset with a camera other than the one `beginFrame` was given (the
   * light positions would be shifted by the difference): use `beginLights()` and this cannot happen.
   */
  updateLights(): void {
    if (!this.lights || !this.cameraKnown) throw new Error(NOT_READY);
    const t = this.lightTable.camera, c = this.frameCamera;
    if (t[0] !== c[0] || t[1] !== c[1] || t[2] !== c[2]) throw new Error('acgl2: lightTable was reset with a camera other than the one beginFrame was given (use beginLights())');
    this.lights.update(this.lightTable);
  }

  /**
   * The sample count of the target the world lists draw into (call with `t` already bound): the host's `t.samples`, else GL's `SAMPLES` for the bound draw framebuffer, asked once per
   * (framebuffer, size). The default framebuffer of an `antialias: true` canvas answers its MSAA count; a context that got no MSAA (software GL) answers 0.
   */
  private targetSamples(t: DrawTarget): number {
    if (t.samples !== undefined) return t.samples;
    const p = this.sampleProbe;
    if (p !== null && p.fb === t.framebuffer && p.w === t.width && p.h === t.height) return p.n;
    if (linkInFlight(this.gl)) return 0; // asked of the context: not while a link is in flight (this frame takes the target for single-sampled, and asks again later)
    const n = Number(this.gl.getParameter(this.gl.SAMPLES)) || 0;
    this.sampleProbes++;
    this.sampleProbe = { fb: t.framebuffer, w: t.width, h: t.height, n };
    return n;
  }

  /**
   * The pipeline table a world list draws with. The `foliage` effect (`FrameInput.foliageA2c`) swaps the clip pipelines for their alpha-to-coverage variants (`makeA2cPipelines`), but only
   * when `t` is multisampled; into a single-sampled target the standard table is used (the hard alpha test), so nothing draws the half-pixel-dilated hard edge the ramp gives into one sample. Only called with the effect on.
   */
  private worldPipelines(std: readonly ExecPipeline[], t: DrawTarget): readonly ExecPipeline[] {
    const asked = this.sampleProbes;
    const n = this.targetSamples(t);
    if (this.sampleProbes !== asked) this.foliage.probes++; // only the probes THIS path caused: grass asks too (`gp.wantsSamples`) and must not move the foliage counter
    this.foliage.lastSamples = n;
    if (n < 2) { this.foliage.noSamples++; return std; }
    let c = this.a2cTable;
    if (c === null || c.base !== std) { c = { base: std, table: makeA2cPipelines(this.gl, std) }; this.a2cTable = c; }
    this.foliage.a2cLists++;
    return c.table;
  }

  /**
   * The table a world list draws with while Multiple Pass Alpha is on (`FrameInput.multiPassAlpha`): the standard one with the clip pipelines blended (`makeMultiPassAlphaPipelines`). It wins over the
   * foliage effect's alpha-to-coverage clip (the retail option and the sharpened-alpha antialiasing are two answers to the same hard edge, and retail has only the first), and needs no multisampled target.
   */
  private multiPassAlphaPipelines(std: readonly ExecPipeline[]): readonly ExecPipeline[] {
    let c = this.mpaTable;
    if (c === null || c.base !== std) { c = { base: std, table: makeMultiPassAlphaPipelines(this.gl, std), legacy: makeMultiPassAlphaPipelines(this.gl, std, false), depth: makeMultiPassAlphaDepthPipelines(this.gl, std) }; this.mpaTable = c; }
    this.multiPassAlphaStats.lists++;
    return this.mpaDepthFirst ? c.table : c.legacy;
  }

  /**
   * One span of the opaque list while Multiple Pass Alpha is on, in the DEPTH-FIRST order (`FrameInput.multiPassAlphaDepthFirst`, the default; a deliberate deviation from retail, which layers every
   * card): first `list[from, count)` through the depth-only table (`makeMultiPassAlphaDepthPipelines`: the opaque rows draw in colour with the entries of the table in force (the land slot is copied from it, so the water program draws), each clip record writes only DEPTH through the same alpha
   * test, LEQUAL), then the clip records again through the blended table (`ctx.pipelines` as handed in: SRC_ALPHA / ONE_MINUS_SRC_ALPHA, LEQUAL, depth write off). Each pixel therefore blends only the
   * nearest surviving card, with the alpha test's soft edge (`FrameInput.multiPassAlphaDepthCut` raises the depth pass's own cut), and the depth buffer keeps the canopy for the post stages (god rays' sky
   * mask, sun glare occlusion, soft-glow snapshot) that read it where retail has none. The blended pass draws exactly the runs `ListFill` noted while it emitted the list (`World.clipRanges`), clipped to
   * the span (a run can straddle the indoor split), so nothing but a clip record is drawn and no list is scanned or copied. `ctx.pipelines` and the colour mask are put back in a `finally`, and nothing is
   * allocated per frame (both tables were built together).
   *
   * Consequences, knowingly (no fix): (1) what is drawn AFTER the opaque list (the alpha list's water and glass, particles, grass) is depth-tested against the canopy and stays hidden behind it, as with
   * the option off; retail's clip entries write no depth, so retail draws those over the canopy. (2) The list is emitted segment by segment (a retail flush each: that segment's immediates, then its clip
   * records) and the first pass writes each clip card's depth in its own segment, so a LATER segment's farther immediate is now rejected behind an earlier canopy card (retail lets it overdraw the card's
   * colour); depth and colour agree, retail's colour does not. (3) A card edge that survives the alpha test blends with whatever the colour buffer holds, and the cards behind it were rejected by depth, so
   * with no depth cut the edge shows the sky (a pale rim) where retail would show the cards behind. The host's cut (0.9) keeps soft texels out of the depth buffer, so the cards behind still draw there. In the indoor split every point holds per
   * span (the landscape's before the depth clear, the cells' after it).
   */
  private multiPassAlphaSpan(c: { depth: ExecPipeline[] }, w: World, list: Int32Array, from: number, count: number, ctx: ExecContext): void {
    const blended = ctx.pipelines;
    let drew = false;
    // The depth table is a copy of the STANDARD table, so it does not see what `runWorldList` swapped into the table in force (`waterSwapIn` edits the land slot). This pass draws the land in colour, so it takes
    // the entry in force every time; nothing to restore, the slot is written before every use and the other reader of this table (`multiPassAlphaDepth`) draws clip records only.
    c.depth[PIPE_LAND] = blended[PIPE_LAND]!;
    try {
      ctx.pipelines = c.depth;
      this.executor.execute(list, count, ctx, from);
      ctx.pipelines = blended;
      const r = w.clipRanges, n = w.clipRangeCount;
      for (let i = 0; i < n; i++) {
        const a = Math.max(r[2 * i], from), b = Math.min(r[2 * i + 1], count); // a run can straddle the indoor split (ListFill does not cut it there): each span draws its own part of it
        if (a >= b) continue; // none of this span's
        this.executor.execute(list, b, ctx, a);
        drew = true;
      }
    } finally { ctx.pipelines = blended; this.cache.colorMask(true, true, true, true); }
    if (drew) this.multiPassAlphaStats.depthPasses++; // a span with no clip record has no second pass to count
  }

  /** One span of the opaque list: the plain draw, or (Multiple Pass Alpha, the opaque list) the depth-first two passes, or the legacy order (blended first, then the depth-only redraw). */
  private drawOpaqueSpan(c: { depth: ExecPipeline[] } | null, w: World, list: Int32Array, from: number, count: number, ctx: ExecContext): void {
    if (c === null) this.executor.execute(list, count, ctx, from);
    else if (this.mpaDepthFirst) this.multiPassAlphaSpan(c, w, list, from, count, ctx);
    else { this.executor.execute(list, count, ctx, from); this.multiPassAlphaDepth(c, w, list, from, count, ctx); }
  }

  /**
   * Multiple Pass Alpha's depth pass in the LEGACY order (`FrameInput.multiPassAlphaDepthFirst` false, the order #871 shipped; the default is `multiPassAlphaSpan`): the clip records of `list[from, count)` again, depth only (`makeMultiPassAlphaDepthPipelines`), right after the blended draw that wrote no depth. The records
   * are the runs `ListFill` noted while it emitted the list (`World.clipRanges`), so nothing but a clip record is drawn and no list is scanned or copied. `ctx.pipelines` is swapped for the span
   * and put back, so the frame allocates nothing (the table was built with the blended one).
   *
   * What it does NOT reproduce, knowingly (no fix): the list is drawn segment by segment (a retail flush each: that segment's immediates, then its clip records), and this pass runs once over the
   * whole span, AFTER every segment. So a clip record of an early segment is redrawn against a depth buffer that already holds the later segments' immediates: where a later immediate is
   * FARTHER than the canopy card, the colour pass (which wrote no canopy depth, as retail's) let that immediate overdraw the card's colour, while this pass now writes the card's depth in front of
   * it. The colour is retail's and the depth is the canopy's; the two disagree at those pixels, and a post stage that reads the depth there (god rays, glare, soft glow) sees the canopy over
   * a surface that is drawn over it. The mismatch is confined to pixels where a nearer-segment canopy and a later, farther immediate overlap. In the indoor split the same holds per span (the
   * landscape's before the depth clear, the cells' after it). Doing it per segment would put the depth write back between the segments, which is what the option off does, but costs one
   * state change per segment: not done.
   */
  private multiPassAlphaDepth(c: { depth: ExecPipeline[] }, w: World, list: Int32Array, from: number, count: number, ctx: ExecContext): void {
    const r = w.clipRanges, n = w.clipRangeCount;
    const keepPl = ctx.pipelines;
    ctx.pipelines = c.depth;
    let drew = false;
    try {
      for (let i = 0; i < n; i++) {
        const a = Math.max(r[2 * i], from), b = Math.min(r[2 * i + 1], count); // a run can straddle the indoor split (ListFill does not cut it there): each span redraws its own part of it
        if (a >= b) continue; // none of this span's
        this.executor.execute(list, b, ctx, a);
        drew = true;
      }
    } finally { ctx.pipelines = keepPl; this.cache.colorMask(true, true, true, true); }
    if (drew) this.multiPassAlphaStats.depthPasses++;
  }

  private bindTarget(t: DrawTarget): void {
    // The frame's particle records, before its target is bound: the viewport below is then certainly this target's. Timed into `particlePrepMs` with their layout,
    // and taken out of the pass bracket that is open here, so the recorder has it once.
    const ps = this.particles;
    if (ps !== null && ps.flushDue) {
      const pc = this.particleClock;
      if (pc === null) ps.flushRecords();
      else { const t0 = pc(); ps.flushRecords(); const ms = pc() - t0; this.particlePrepMs += ms; this.gpuTimer.cpuExclude(ms); }
    }
    this.cache.bindDrawFramebuffer(t.framebuffer);
    this.cache.viewport(0, 0, t.width, t.height);
  }

  private readonly envBox = new Int32Array(4);
  private readonly envRect = new Float64Array(4);
  /** The box env-cell particles draw in under the world's cell clip: the bounding rectangle of the flooded cells' clip rectangles (none: nothing). */
  private envParticleClip(w: World, cc: PartClip): Int32Array {
    const r = cc.rects, n = w.cellClipGroups, e = this.envRect;
    e[0] = 1; e[1] = 1; e[2] = -1; e[3] = -1; // empty until a rectangle joins
    for (let g = 1; g < n; g++) {
      const o = g * 4;
      if (e[2] < e[0]) { e[0] = r[o]; e[1] = r[o + 1]; e[2] = r[o + 2]; e[3] = r[o + 3]; continue; }
      e[0] = Math.min(e[0], r[o]); e[1] = Math.min(e[1], r[o + 1]); e[2] = Math.max(e[2], r[o + 2]); e[3] = Math.max(e[3], r[o + 3]);
    }
    clipBox(e, 0, cc.width, cc.height, this.envBox);
    return this.envBox;
  }

  /** `splitAt` >= 0: run records [0, splitAt), clear the depth buffer (retail's `Clear(4)` between the indoor view's landscape and its cells), then [splitAt, count). */
  private runWorldList(list: Int32Array, count: number, t: DrawTarget, splitAt = -1, mixParticles = false, from = 0): void {
    const w = this.world;
    const pl = this.standardPipelines();
    if (!this.healthState.ok || !w || !pl || !this.arena || !this.textures || !this.parts || !this.surfaces || !this.ubos || !this.frameBegun) {
      throw new Error(NOT_READY);
    }
    const prof = w.profile;
    const t0 = prof ? (typeof performance !== 'undefined' ? performance.now() : Date.now()) : 0;
    this.bindTarget(t);
    const plWorld = this.mpaWanted ? this.multiPassAlphaPipelines(pl) : this.foliageWanted ? this.worldPipelines(pl, t) : pl;
    this.arena.upload(this.cache);
    this.textures.flush();
    this.parts.flush();
    this.surfaces.flush();
    this.detail?.flush();
    if (w.cellTex && this.terrainArrays) {
      this.terrainArrays.terr.flush();
      this.terrainArrays.alpha.flush();
      w.cellTex.flush();
      this.cache.bindTextureArray(TEX_UNIT_TERRAIN, this.terrainArrays.terr.texture(0));
      this.cache.bindTextureArray(TEX_UNIT_ALPHA, this.terrainArrays.alpha.texture(0));
      this.cache.bindTexture2D(TEX_UNIT_CELLS, w.cellTex.texture);
    }
    this.cache.bindTexture2D(TEX_UNIT_PARTS, this.parts.tex.texture);
    this.cache.bindTexture2D(TEX_UNIT_PART_UV, this.parts.uv.texture);
    this.cache.bindTexture2D(TEX_UNIT_SURFACES, this.surfaces.tex.texture);
    if (this.hazeCube !== null) this.cache.bindTextureCube(TEX_UNIT_HAZE, this.hazeCube); // only while the haze tint is on: the land, mesh and cell programs read it from the fog mix
    this.ubos.bind();
    this.lights?.bind();
    this.highlight?.bind(); // through the state cache: a call only after `invalidateGlState`, like Frame and Lights (foreign GL may run between frames)
    this.refreshHighlight(); // the held handles' rows may have moved or died since `setHighlight`: re-resolve (4 rowsOf at most) and upload only on a change
    const ctx = this.execCtx;
    ctx.vao = this.arena.vertexArray; ctx.pipelines = plWorld;
    this.shadowPass?.enterWorld();
    // The indoor view's cell clip (World.cellClip): a camera outside the viewer's cells draws each cell inside its flood rectangle. Parts the cull did not stamp draw unclipped.
    const cc = w.cellClipOn ? w.cellClip : null;
    if (cc !== null) { cc.width = t.width; cc.height = t.height; }
    this.executor.partClip = cc;
    const ps0 = this.particles;
    if (ps0 !== null) ps0.envClip = cc === null ? null : this.envParticleClip(w, cc);
    this.waterSwapIn(plWorld); // the table the list draws with: the A2C copy (a separate array) when the foliage effect is on and the target is multisampled, else the standard one
    const depthPass = this.mpaWanted && list === w.opaqueList && this.mpaTable !== null ? this.mpaTable : null; // Multiple Pass Alpha, the opaque list: each span draws the clip rows depth only first, then blended (multiPassAlphaSpan), or in the legacy order (drawOpaqueSpan)
    try {
    if (mixParticles) this.executeWithParticles(list, from, count, ctx, w, this.landAlphaDrawn ? 0 : -1);
    else if (splitAt < 0) this.drawOpaqueSpan(depthPass, w, list, from, count, ctx);
    else {
      this.maskOutsideOpenings(t); // the landscape side draws inside the openings only (BackdropClip.openingPixels); the depth clear below ends it
      this.drawOpaqueSpan(depthPass, w, list, 0, splitAt, ctx);
      this.farDraw(t); // the far trees belong to the landscape too
      this.horizon?.draw(this.frameCamera); // the horizon ring belongs to the landscape: before the depth clear, or through a door it would overdraw the nearer hills and trees
      // The particles of a land-cell emitter belong to the landscape pass (a retail particle is drawn with the cell its object is in), so they go in before the
      // depth clear and an outdoor emitter behind a hill in the backdrop stays hidden; env-cell emitters follow the cells.
      // And the alpha list: retail's `PView::DrawCells @ 005a4840` runs `LScape::draw`, flushes the alpha list (`FlushAlphaList(0.0)`), and only then clears the depth.
      // So the landscape's own alpha entries (`World.alphaSplit`: water, glass roofs) draw here, before the clear and against the landscape's depth, with the land-cell
      // emitters' alpha records (fire, smoke, sparks) merged into them by distance; `drawAlpha` then runs only the cells' alpha entries and the env-cell records.
      const ps = this.particles;
      const backdrop = ps !== null && ps.recordCount(0) > 0 && ps.prepareDraw(0);
      if (backdrop) ps!.drawRecords(0, 0, ps!.recordCount(0), 1);
      const aSplit = w.alphaSplit < w.alphaCount ? w.alphaSplit : w.alphaCount;
      this.landAlphaDrawn = true;
      this.alphaFrom = aSplit;
      if (ps !== null && ps.recordCount(1) > 0) this.executeWithParticles(w.alphaList, 0, aSplit, ctx, w, 1);
      else this.executor.execute(w.alphaList, aSplit, ctx);
      this.cache.depthMask(true);
      this.gl.clear(this.gl.DEPTH_BUFFER_BIT);
      this.cache.note();
      this.drawOpaqueSpan(depthPass, w, list, splitAt, count, ctx);
      if (backdrop) ps!.drawRecords(0, 0, ps!.recordCount(0), 0);
    }
    } finally { this.executor.partClip = null; if (this.particles !== null) this.particles.envClip = null; if (cc !== null) this.cache.setScissorTest(false); this.shadowPass?.leave(); this.waterSwapOut(plWorld); }
    if (prof) this.submitMs += (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
  }

  /** Soft glow edges: this frame's fade distance (0 = off) and projection, and the snapshot owner. */
  private softProj: ArrayLike<number> = ZERO_PROJ;
  private readonly softDepth: SoftDepth;
  /** The soft-glow books (snapshots taken, refused, the size of the last); null before the GL core is built. */
  get softGlowStats(): Readonly<SoftDepth['stats']> { return this.softDepth.stats; }

  /** True once this frame's `drawOpaque` drew the land-cell emitters' alpha records before the indoor view's depth clear (so `drawAlpha` skips them). */
  private landAlphaDrawn = false;
  /** With `landAlphaDrawn`: the first alpha record `drawAlpha` still has to run (`World.alphaSplit`; the records before it went in before the depth clear). */
  private alphaFrom = 0;
  private readonly splitter = new ParticleSplitter();

  /**
   * The world's alpha list with the particle alpha records merged in. Retail files a particle's parts in the same alpha list as everything else
   * (`AddMeshToAlphaList @ 0059c230`), so a particle farther than a translucent surface is blended BEFORE it. Each particle record (far to near, by its emitter's
   * CYpt) goes at the split of the world list that has the fewest inversions against `World.alphaKey` (`particleSplit`), never before the previous record's split.
   * The planner's order is cell-major (cells far to near, CYpt-descending inside a cell), not monotone in CYpt, so this is an approximation of retail's order, but one
   * outlier record cannot drag a particle in front of the farther records behind it. Records of the world list are never reordered among themselves, and several
   * particle records at one split are drawn in one call.
   * Runs the world records `[lo, count)`. `land` filters the particle records: -1 = all, 1 / 0 = only those of land-cell / env-cell emitters (the indoor view's two
   * flushes: the landscape's before the depth clear takes `land` 1 over `[0, alphaSplit)`, the cells' after it `land` 0 over `[alphaSplit, count)`).
   */
  private executeWithParticles(list: Int32Array, lo: number, count: number, ctx: ExecContext, w: World, land: number): void {
    const ps = this.particles;
    if (!ps || !ps.prepareDraw(1)) { this.executor.execute(list, count, ctx, lo); return; }
    const n = ps.recordCount(1), keys = ps.alphaKeys, wk = w.alphaKey, lands = ps.alphaLand;
    const sp = this.splitter;
    sp.prepare(wk, count);
    let from = lo;
    let r = 0;
    for (;;) {
      while (r < n && land >= 0 && lands[r] !== land) r++; // a record the filter drops takes no part in the split
      if (r >= n) break;
      const at = sp.split(r, from, count, keys, wk);
      if (at > from) this.executor.execute(list, at, ctx, from);
      from = at;
      let e = r + 1;
      while (e < n) {
        if (land >= 0 && lands[e] !== land) { e++; continue; }
        if (sp.split(e, from, count, keys, wk) !== at) break;
        e++;
      }
      ps.drawRecords(1, r, e, land);
      r = e;
    }
    if (from < count) this.executor.execute(list, count, ctx, from);
  }

  /**
   * The sky (A4.5): pass 0 before the world (call it before `drawOpaque`, on a cleared target), pass 1 after the opaque world and the host's own opaque draws, before `drawAlpha`. Both after `beginFrame`
   * with a `FrameInput.sky`; a pass with nothing to draw costs nothing. Depth test and write are off: the sky never reads or writes depth.
   */
  drawSky(t: DrawTarget, pass: 0 | 1): number {
    const gt = this.gpuTimer;
    gt.begin(pass === 0 ? GPU_PASS.sky0 : GPU_PASS.sky1);
    try { return this.drawSkyBody(t, pass); } finally { gt.end(); }
  }

  /** The end of a span that left the alpha alone (`DrawTarget.coverage`): the mask is put back before anything draws a target of its own. */
  private releaseAlpha(): void { this.executor.holdAlpha = false; this.cache.colorMask(true, true, true, true); }

  private drawSkyBody(t: DrawTarget, pass: 0 | 1): number {
    const sky = this.sky;
    if (!this.frameBegun) return 0;
    // Retail draws the sky only from the landscape draw: `GameSky::Draw @ 00506ff0` has one caller, `LScape::draw @ 00506330` (pass 0 before the blocks, pass 1 after them),
    // and an indoor view runs LScape::draw only for an outside view through a portal (`PView::DrawCells @ 005a4840`, `outside_view.view_count != 0`). A sealed frame
    // (cell mode 2, `landscapeDraws` false) therefore has no sky at all: the backdrop stays the clear colour (2026-12-13: the dusk-and-rain sky showed above a sealed hub's walls).
    if (!skyDrawnThisFrame(this.world)) return 0;
    let drawn = 0;
    // An indoor view's sky before the world is landscape: it draws inside the openings only. The sky pipelines do not depth test, so the hold is a scissor round all of the
    // openings. Pass 1 follows the cells' depth clear and is left alone.
    const masked = pass === 0 && this.scissorToOpenings(t);
    const held = this.executor.holdAlpha = t.coverage === true;
    try {
      // The gradient sphere (M6) is the layer under every sky object: first in pass 0, when the host adopted it for this frame (it draws nothing otherwise).
      const grad = pass === 0 ? this.skyGradient : null;
      if (grad) { if (grad.active && grad.hasGeometry) this.bindTarget(t); if (grad.draw(this.frameCamera) > 0) { drawn++; if (this.world) this.world.stats.skyGradientDrawn = 1; } } // an inactive gradient only runs its idle bookkeeping
      if (sky && sky.hasDraws(pass)) { this.bindTarget(t); drawn += sky.draw(pass); }
      if (pass === 1 && this.rain !== null) drawn += this.rainDraw(t); // where retail draws its front sheet
      // The weather carriers' emitters of this pass, after the pass's sky objects (opaque batches, then alpha ones, all blended with depth off: see Particles.createSkyLayer).
      // Pass 1 only while GameSky::Draw @ 00506ff0 draws it (the player outside AND weather enabled), pass 0 with a sky state; the emitters keep running either way.
      const layer = (pass === 0 ? this.skyBeforeOn : this.skyAfterOn) ? this.skyParticles?.[pass] : undefined;
      if (layer) { this.bindTarget(t); drawn += layer.draw(0) + layer.draw(1); }
    } finally { if (masked) this.cache.setScissorTest(false); if (held) this.releaseAlpha(); }
    if (pass === 0 && this.skyProbes.length > 0) this.stepSkyProbes(t); // the probe draws its own cube faces, whole
    return drawn;
  }

  /** The openings of this frame's indoor view in `t`'s pixels (`openingPx`), -1 for no mask. Only a frame whose cells draw after a depth clear has a landscape side to hold. */
  private openingRects(t: DrawTarget): number {
    const w = this.world;
    if (!w || this.indoorSplit(w) < 0) return -1;
    return w.backdrop.openingPixels(t.width, t.height, this.openingPx);
  }
  private readonly openingPx = new Int32Array(64);

  /** Scissor to the one rectangle round every opening (nothing with no opening). True when the scissor test was turned on. */
  private scissorToOpenings(t: DrawTarget): boolean {
    const n = this.openingRects(t);
    if (n < 0) return false;
    const r = this.openingPx;
    let x0 = 0, y0 = 0, x1 = 0, y1 = 0;
    for (let i = 0; i < n * 4; i += 4) {
      if (i === 0 || r[i] < x0) x0 = r[i];
      if (i === 0 || r[i + 1] < y0) y0 = r[i + 1];
      if (i === 0 || r[i] + r[i + 2] > x1) x1 = r[i] + r[i + 2];
      if (i === 0 || r[i + 1] + r[i + 3] > y1) y1 = r[i + 1] + r[i + 3];
    }
    this.cache.scissorBox(x0, y0, x1 - x0, y1 - y0);
    this.cache.setScissorTest(true);
    return true;
  }

  /**
   * Hold the indoor view's landscape to its openings. Everywhere OUTSIDE the openings' rectangles (walked in bands, so overlapping ones cost nothing extra) the depth is
   * cleared to 0 (nearest), so every depth-tested landscape draw fails there at no cost per draw, and the colour to `OPENING_MASK_FILL`. The cells then cover all of it
   * but the pinholes of the room's own geometry, which show that dim colour. The depth clear before the cells ends the mask. Leaves the scissor test off, the clear depth
   * at 1 and the clear colour at GL's initial one (every pass that clears colour sets its own). Allocation free.
   */
  private maskOutsideOpenings(t: DrawTarget): void {
    const n = this.openingRects(t);
    if (n < 0) return;
    const gl = this.gl, c = this.cache, r = this.openingPx, ys = this.bandY, width = t.width;
    // The band edges: the target's bottom and top and every rectangle's, sorted (insertion sort, in place).
    let m = 0;
    ys[m++] = 0; ys[m++] = t.height;
    for (let i = 0; i < n * 4; i += 4) { ys[m++] = r[i + 1]; ys[m++] = r[i + 1] + r[i + 3]; }
    for (let i = 1; i < m; i++) {
      const v = ys[i];
      let j = i - 1;
      while (j >= 0 && ys[j] > v) { ys[j + 1] = ys[j]; j--; }
      ys[j + 1] = v;
    }
    c.depthMask(true);
    c.colorMask(true, true, true, true);
    gl.clearDepth(0);
    gl.clearColor(MASK_R, MASK_G, MASK_B, 1);
    c.setScissorTest(true);
    for (let b = 0; b + 1 < m; b++) {
      const y0 = ys[b], y1 = ys[b + 1];
      if (y1 <= y0) continue;
      // Left to right along the band: what lies before the next rectangle spanning it is outside every opening.
      for (let x = 0; x < width;) {
        let start = width, end = width;
        for (let i = 0; i < n * 4; i += 4) {
          if (r[i + 1] <= y0 && r[i + 1] + r[i + 3] >= y1 && r[i] + r[i + 2] > x && r[i] < start) { start = r[i]; end = r[i] + r[i + 2]; }
        }
        if (start > x) { c.scissorBox(x, y0, start - x, y1 - y0); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT); }
        if (end > x) x = end;
      }
    }
    c.setScissorTest(false);
    gl.clearDepth(1);
    gl.clearColor(0, 0, 0, 0);
  }
  /** The y edges `maskOutsideOpenings` sorts: two per rectangle `openingPx` can hold, and the target's two. */
  private readonly bandY = new Int32Array(34);

  /**
   * A sky probe (F2, `sky/SkyProbe.ts`): acgl2's own sky rendered into a small cube texture from the camera, one face per frame, on a cadence (`SKY_PROBE_HAZE`, `SKY_PROBE_WATER`). `drawSky(t, 0)` steps it
   * after its own draws. The caller reads `probe.texture` / `probe.ready` / `probe.state` and `dispose()`s it. Null while the GL core is unhealthy.
   */
  createSkyProbe(opts: SkyProbeOptions): SkyProbe | null {
    if (!this.healthState.ok) return null;
    const p = new SkyProbe(this, opts);
    this.skyProbes.push(p);
    return p;
  }

  /** A disposed probe leaves the list at once (`SkyProbe.dispose` calls this). */
  releaseSkyProbe(p: SkyProbe): void {
    const i = this.skyProbes.indexOf(p);
    if (i >= 0) this.skyProbes.splice(i, 1);
  }

  /**
   * Step the sky probes (pass 0 of `drawSky`, after its own draws): ONE face per frame across all of them, however many probes exist (a haze probe and a water probe never double the
   * frame's cost). The probes take turns, starting after the one that drew last; a probe with no face due costs one schedule check. Then the host's target and the world's Frame block are bound again.
   */
  private stepSkyProbes(t: DrawTarget): void {
    const f = this.lastFrame, w = this.world, ps = this.skyProbes;
    if (!f || !w) return;
    const n = ps.length;
    let drew = false;
    for (let k = 0, i = this.skyProbeNext % (n || 1); k < n && !drew; k++, i = i + 1 >= n ? 0 : i + 1) {
      const p = ps[i];
      if (p.isDisposed) continue;
      if (p.step(f, w.frameUboInput, t.height)) { drew = true; this.skyProbeNext = i + 1; }
    }
    if (drew) { this.bindTarget(t); this.ubos?.bind(); }
  }

  /**
   * Start a weather-carrier emitter (A4.5b): the sky Setup object's `CreateParticle` hook. `afterWorld` = the carrier is an after_sky_cell object (props & 1), drawn by
   * `drawSky(t, 1)`, else by `drawSky(t, 0)`; `matrix` is the carrier's column-major world matrix, which the host keeps current every frame; `offset` is the hook's
   * offset in AC axes. Returns the emitter handle (`particles.stop(h)` / `particles.destroy(h)`), or 0 when the emitter cannot be built (no HW GfxObj, no dats).
   */
  startSkyParticle(afterWorld: boolean, emitterInfo: number | ParticleEmitterInfo, matrix: ArrayLike<number>, offset: { x: number; y: number; z: number } | null): number {
    const layer = this.skyParticles?.[afterWorld ? 1 : 0];
    if (!layer) return 0;
    return layer.start(emitterInfo, { matrix }, -1, offset, { inLandCell: false });
  }

  // ---------------------------------------------------------------------------------------------------- the hidden-doorway rule
  /** The rule's GPU half (`draw/DoorwayQueries.ts`); null until the host builds it with `enableDoorwayQueries`. */
  doorwayQueries: DoorwayQueries | null = null;
  private doorProbe: { mark: ExecPipeline; probe: ExecPipeline } | null = null;
  private readonly probeCtx: ExecContext = { vao: null, pipelines: [], bucketTexture: () => null };

  /**
   * Build the rule's query manager for this context (call once, after construction): `forced` = a page that forces the rule on whatever the read-cost probe says. Where reading a query is dear (Firefox)
   * the manager is built without the context and nothing is ever hidden. Returns whether the manager issues queries.
   */
  enableDoorwayQueries(forced = false): boolean {
    this.doorwayQueries?.dispose();
    this.doorwayQueries = chooseDoorwayQueries(this.gl as unknown as QueryGL & object, forced);
    return this.doorwayQueries.usesGl;
  }

  /** Switch the rule on or off (off drops every verdict at once, and the world files no probes). */
  setDoorwayQueriesOn(on: boolean): void {
    const dq = this.doorwayQueries;
    if (!dq) return;
    dq.setEnabled(on);
    if (!on && this.world) this.world.doorwayProbes = null;
  }

  /**
   * The host calls this once per frame BEFORE its gate rule (applySurfaceCellVisibility), with the camera pose (position, unit view direction): it reads the answers that finished and
   * advances the verdicts. The world then judges and files this frame's doorway probes against them.
   */
  beginDoorwayQueries(cam: ArrayLike<number>): void {
    const dq = this.doorwayQueries;
    if (!dq) return;
    dq.beginFrame(cam);
    if (this.world) this.world.doorwayProbes = dq.active ? dq : null;
  }

  /** The camera view changed shape (a canvas size or pixel-ratio change): every verdict is forgotten and the answers in flight are dropped. */
  resetDoorwayQueries(): void { this.doorwayQueries?.book.reset(); }

  /** DRY mode (`DoorwayQueries.dry`): the queries run and the verdicts are kept, but nothing is closed or skipped. */
  setDoorwayQueriesDry(on: boolean): void { if (this.doorwayQueries) this.doorwayQueries.dry = on; }

  /** The verdict the gate rule reads: the doorway `key` drew no samples last frame. */
  doorwayHidden(key: number): boolean { return this.doorwayQueries?.hidden(key) === true; }

  /** The degrade level the building shell filed under doorway key base `base` (the key of its portal 0) last settled on, 255 when it has none: the host's far-interior rule takes its level from it (`World.shellLevelOf`). */
  shellLevelOf(base: number): number { return this.world ? this.world.shellLevelOf(base) : 255; }

  /**
   * After the opaque world: each doorway the cull filed a probe for is redrawn in an occlusion query of its own (the DOOR_PROBE pipeline). Outdoors only (a split frame returns before it).
   * The state the probe leaves (colour mask, depth mask and func) is put back to the opaque list's defaults.
   */
  private runDoorwayProbes(w: World): void {
    const dq = this.doorwayQueries;
    if (dq === null || w.doorwayProbes === null || !dq.active || w.probeCount === 0 || !this.arena) return;
    if (linkInFlight(this.gl) || this.gl.isEnabled(0x8c89)) return; // asked of the context, so not behind a link; RASTERIZER_DISCARD (the host's gpuProbe 'discard' arm): a probe would count zero samples and hide every doorway
    const std = this.standardPipelines();
    if (!std) return;
    const mark = std[PIPE_PUNCH_MARK];
    if (this.doorProbe === null || this.doorProbe.mark !== mark) { this.doorProbe = { mark, probe: doorProbeFrom(mark) }; this.probeCtx.pipelines = [this.doorProbe.probe]; }
    const ctx = this.probeCtx;
    ctx.vao = this.arena.vertexArray;
    this.executor.partClip = null;
    w.sortProbes();
    const keys = w.probeKeys, n = w.probeCount;
    try {
      let i = 0;
      while (i < n) {
        let j = i + 1;
        while (j < n && keys[j] === keys[i]) j++;
        const opened = dq.begin(keys[i]);
        try { this.executor.execute(w.probeRecs, j, ctx, i); } finally { if (opened) dq.end(); }
        i = j;
      }
    } finally {
      const c = this.cache;
      c.colorMask(true, true, true, true); c.depthMask(true); c.depthFunc(this.gl.LESS);
    }
  }

  /** Terrain, the portal punch, then opaque and clip (alpha-tested) surfaces. The host clears the target first. */
  drawOpaque(t: DrawTarget): void {
    const gt = this.gpuTimer;
    gt.begin(GPU_PASS.opaque);
    try { this.drawOpaqueBody(t); } finally { gt.end(); }
  }

  /**
   * Where the indoor view with a landscape backdrop splits its opaque list: the landscape, a depth-only clear, then the cells (PView::DrawCells). Only with records on both
   * sides; -1 for every other frame. The one rule for the depth clear and for the opening mask. (Mode 1 is set only while a cell frame is.)
   */
  private indoorSplit(w: World): number {
    return w.cellFrameMode === 1 && w.landscapeDraws && w.opaqueSplit > 0 && w.opaqueSplit < w.opaqueCount ? w.opaqueSplit : -1;
  }

  private drawOpaqueBody(t: DrawTarget): void {
    const w = this.world;
    if (!w) throw new Error(NOT_READY);
    const split = this.indoorSplit(w);
    this.runWorldList(w.opaqueList, w.opaqueCount, t, split);
    if (split < 0) this.runDoorwayProbes(w);
    if (split < 0) { // with a split, runWorldList drew the particles (land-cell emitters before the depth clear, env-cell ones after the cells) and the ring (before the clear, with the landscape)
      this.farDraw(t);
      this.particles?.draw(0);
      this.horizon?.draw(this.frameCamera); // the horizon ring (M6): after the terrain, with a polygon offset, so the terrain wins where they meet; draws nothing unless the host set `active`
    }
    // Enhanced passive grass: one instanced draw over the opaque world, under the contact shadows; returns before any GL call unless this frame staged a lattice. Not in the indoor split (the landscape was
    // drawn before the depth clear, and a lattice drawn now would sit on the cells' depth, not the terrain's).
    const gp = this.grassPass;
    if (gp !== null) {
      if (split < 0) {
        // A grass set compiled with the receiver samples the shadow map in its vertex stage: the draw runs inside the shadow pass's receiver span (map and compare sampler bound), and the program is armed with
        // the frame's receiver state when the executor binds it (Executor.programHook -> ShadowPass.armProgram: any program with a `u_shA`), then the span is left.
        const sp = this.grassRecv && gp.stats.instances > 0 ? this.shadowPass : null;
        if (sp !== null) sp.enterWorld();
        try { gp.draw(gp.wantsSamples ? this.targetSamples(t) : 0); }
        catch (e) { this.grassFail(`grass draw threw: ${e instanceof Error ? e.message : String(e)}`); } // like a throw in `grassFrame`: the grass is off, the frame goes on
        finally { if (sp !== null) sp.leave(); }
      } else gp.idle();
    }
    this.contactShadows?.draw(); // Enhanced V3: the blob shadows, over everything opaque, under the alpha list; returns before any GL call when the frame carries none
  }

  /** The alpha list, back to front. Call after everything opaque (including the host's own passes). */
  drawAlpha(t: DrawTarget, deferMarkers = false): void {
    const gt = this.gpuTimer;
    gt.begin(GPU_PASS.alpha);
    try { this.drawAlphaBody(t, deferMarkers); } finally { gt.end(); }
  }

  private drawAlphaBody(t: DrawTarget, deferMarkers: boolean): void {
    const w = this.world;
    if (!w) throw new Error(NOT_READY);
    // The particle alpha records go INTO the world's list by distance (executeWithParticles); with none, the plain list.
    const mixP = this.particles !== null && this.particles.recordCount(1) > 0;
    // Soft glow edges: the snapshot of the opaque depth the alpha list's glows fade against, only when the frame asked and something in the list can fade (a list with no entries and no particle records draws nothing).
    const softMarkers = this.softDepth.fade[0] > 0 && !deferMarkers && this.markers !== null && this.markers.active && this.markers.softItems() > 0;
    if (this.softDepth.fade[0] > 0 && (mixP || w.alphaCount > 0 || softMarkers)) this.softDepth.capture(t.framebuffer, t.width, t.height, this.softProj);
    const held = this.executor.holdAlpha = t.coverage === true;
    try {
      this.runWorldList(w.alphaList, w.alphaCount, t, -1, mixP, this.landAlphaDrawn ? this.alphaFrom : 0);
      if (!deferMarkers) this.markers?.draw(this.frameCamera); // M6: the host's world markers, after the alpha list (the target is still bound); draws nothing unless the host set `active`
    } finally { this.softDepth.end(); if (held) this.releaseAlpha(); }
  }

  /**
   * The world markers, on their own (F1): the host calls this INSTEAD of the marker draw inside `drawAlpha(t, true)` when the world went through the post chain, after the chain's composite,
   * on the default framebuffer, so a marker is never post-processed. It must run every frame the markers were deferred (the pass frees its retired GPU objects in `draw`).
   */
  drawMarkers(t: DrawTarget): void {
    const m = this.markers;
    if (!m) return;
    const gt = this.gpuTimer;
    gt.begin(GPU_PASS.markers);
    try {
      if (m.active) this.bindTarget(t);
      // Soft glow edges: the deferred markers draw on the canvas, whose depth the chain's composite wrote (or the world's own, with no chain); snapshot it for the items that fade.
      if (this.softDepth.fade[0] > 0 && m.active && m.softItems() > 0) this.softDepth.capture(t.framebuffer, t.width, t.height, this.softProj);
      m.draw(this.frameCamera);
    } finally { this.softDepth.end(); gt.end(); }
  }

  /** The host's frame start, before its clear (U0b): opens the per-pass GPU timer's frame, so a whole-frame reference query can span the clear too. A no-op while the timer is off. Pair with `gpuFrameEnd`. */
  gpuFrameBegin(): void { this.gpuTimer.frameBegin(); }
  /** The host's frame end (in a finally): ends the whole-frame query, closes the frame. A no-op while the timer is off. */
  gpuFrameEnd(): void { this.gpuTimer.frameEnd(); }
  /** The newest completed per-pass GPU record (ms per pass, read a few frames late), or null while the timer is off or nothing has landed. */
  gpuPassMs(): GpuPassRecord | null { return this.gpuTimer.latest(); }

  /** Whether the marker pass will draw this frame (the host asks before it decides to keep the scene depth for the post composite). */
  markersActive(): boolean { return this.markers?.active === true; }

  /**
   * `webglcontextrestored`: every GL object is gone. Rebuild what is GPU-side from the CPU-side records: recompile the programs, new
   * arena (every model, terrain and punch mesh re-added from its kept geometry; batch rows rewritten in place so draw lists built
   * afterwards address the new ranges), texture arrays and data textures re-created and re-uploaded from their CPU copies, new
   * uniform buffers. Part, surface and texture handles stay valid. Call `finishPrograms()` (or poll `programsReady()`) afterwards.
   */
  restoreContext(init: Pick<Acgl2Init, 'arena'> = {}): void {
    if (!this.world || !this.textures || !this.parts || !this.surfaces) throw new Error(`acgl2: unusable (${this.healthState.reason ?? 'unhealthy'})`);
    const gl = this.gl;
    const mutable = this as { -readonly [K in 'programs' | 'arena' | 'ubos' | 'lights' | 'highlight']: Acgl2[K] };
    this.programsDone = false; this.pipelines = null; this.a2cTable = null; this.mpaTable = null; this.sampleProbe = null; this.programFailure = null;
    flatFromFirstCorner(gl); // context state: the new context starts with GL's rule
    this.softDepth.contextLost();
    if (this.doorwayQueries) { this.doorwayQueries.contextLost(); this.doorwayQueries.contextRestored(); } this.doorProbe = null; // every query object died with the context
    this.gradeFailure = null; this.gradeUsing = false; this.gradeEpoch++;
    this.vividFailure = null; this.vividLinkMs = 0;
    // The new context tries every look again, and builds one copy of the highest one asked for so far.
    this.lookCap = LOOK_VIVID; this.lookDrawn = LOOK_PLAIN;
    this.lookTarget = this.lookShown = this.oneCopy ? this.lookAsked : LOOK_PLAIN;
    this.waterProgs = null; this.waterProgState = 'none'; this.waterFailure = null; this.waterSwapped = null; this.waterSys?.contextLost(); // the water programs are recompiled by the next frame that asks for water
    this.water2Progs = null; this.water2State = 'none'; this.water2Failure = null; // the level 2 program is recompiled by the next level 2 frame (the probe rebuilds itself on its next step)
    this.tunnelPipelines = null; this.tunnelPacer.reset(); clearReadyMarks(gl);
    if (this.links !== null) { this.links.reset(); this.shadowPass?.dispose(); this.shadowPass = null; primeOffscreenLimits(gl); }
    mutable.programs = this.buildBase(this.wantsMulti(this.executor.options));
    this.multiBuilt = this.wantsMulti(this.executor.options);
    this.fadeSet = null; this.fadeSingleBuilt = false; this.fadeMultiBuilt = false; this.fadePending = false; this.fadeResolved = false; this.fadeFailure = null; // the new context has no fade variants: the next fade frame builds them again
    this.softSet = null; this.softKey = -1; this.softPending = false; this.softBound = false; this.softFailure = null; // the new context has no soft variants: the next frame with the effect on builds them again
    this.swaySet = null; this.swayBuilt.single = this.swayBuilt.multi = this.swayBuilt.fadeSingle = this.swayBuilt.fadeMulti = false; this.swayPending = false; this.swayResolved = false; this.swayFadeLinked = false; this.swayKey = 0; this.swayFailure = null; // the new context has no sway variants: the next frame with the switch on builds them again
    mutable.arena = new MeshArena(gl, init.arena);
    mutable.ubos = new FrameUbos(gl, this.cache);
    mutable.lights = new LightUbo(gl, this.cache);
    const heldHighlight = this.highlight;
    mutable.highlight = new HighlightUbo(gl, this.cache); // a new zero-filled buffer (off) ...
    if (heldHighlight) mutable.highlight.adoptRequest(heldHighlight); // ... refilled from the request the old one held at the first draw: the host sends only on a change and keeps its state across a restore, so it will not send it again
    this.lights!.update(this.lightTable); // the CPU table survives the loss: put the last frame's lights back (an empty table uploads count 0)
    this.textures.contextLost();
    this.parts.tex.contextLost();
    this.parts.uv.contextLost();
    this.surfaces.tex.contextLost();
    this.terrainArrays?.terr.contextLost(); this.terrainArrays?.alpha.contextLost();
    this.detail?.contextLost();
    this.particles?.contextLost();
    if (this.particles === null) this.particleStore?.contextLost(); // with no manager yet, nothing else tells it
    this.horizon?.contextLost();
    this.far?.contextLost(); this.far = null; this.farProgs = null; if (this.farState !== 'failed') this.farState = 'none';
    this.rain?.contextLost(); this.rain = null; this.cover = null; this.rainProgs = null; this.rainReplacing = false; if (this.rainState !== 'failed') this.rainState = 'none'; if (this.sky) this.sky.hideRainSheets = false; // no later frame clears it when the switch goes off before the first one
    this.markers?.contextLost();
    this.contactShadows?.contextLost();
    this.grassProgs = null; this.grassNext = null; this.grassNextMask = 0; this.grassNextRecv = false; this.grassRecv = false; this.grassRecvBroken = false; this.grassProgState = 'none'; this.grassFailure = null; this.grassPass?.contextLost(); // the grass program is recompiled by the next frame that asks; the field is CPU data and survives
    this.post.contextLost();
    this.gpuTimer.contextLost(); // every query object died with the context; the timer comes back when it was on (the extension is asked again)
    this.gpuTimer.restore();
    this.skyGradient?.contextLost();
    this.sky?.contextLost();
    for (const p of this.skyProbes) p.contextLost();
    this.world.rebuildUbos(this.ubos!);
    this.world.rebuildArena(this.arena!);
    this.loader?.rebuild(this.arena!);
    this.cellLib?.rebuild(); // after `loader.rebuild(arena)` (ModelLib.rebuildArena): re-adds the punch meshes and re-points the World's punch ids
    this.frameBegun = false;
    this.viewports?.contextLost();
    this.cache.invalidate();
    this.executor.reset();
  }

  /** Forget our GL state shadow: call after anything else (three.js) touched the context. */
  invalidateGlState(): void {
    this.cache.invalidate();
    this.executor.reset();
  }

  /** What the particle/world alpha merge did in its last run (A4.4c diagnostics for the A/B tools): scans taken, elements read, answers from the memo. Not part of `FrameStats`. */
  get splitStats(): { scans: number; scanned: number; memoHits: number } {
    const sp = this.splitter;
    return { scans: sp.scans, scanned: sp.scanned, memoHits: sp.memoHits };
  }

  /** What the retail list fill counted in the last `beginFrame` (list entries, flushes by reason, drops, segments). Not part of `FrameStats`, whose host keys are pinned. */
  get listStats(): Readonly<import('./world/ListFill.js').ListStats> | null { return this.world?.listStats ?? null; }

  get stats(): FrameStats {
    const s = this.cache.stats;
    return {
      draws: s.draws,
      glCalls: s.glCalls,
      programSwitches: s.programSwitches,
      textureBinds: s.textureBinds,
      triangles: s.triangles,
      partsTested: this.world?.stats.partsTested ?? 0,
      partsDrawn: this.world?.stats.partsDrawn ?? 0,
      cullMs: this.world?.stats.cullMs ?? 0,
      submitMs: this.submitMs,
      blocksLoaded: this.world?.liveBlocks ?? 0,
      blocksCapacity: MAX_BLOCKS,
      blocksRefused: this.loader?.refused ?? 0,
      blocksEvicted: this.loader?.evicted ?? 0,
      cellsDrawn: this.cellsDrawnN,
      cellLights: this.staticLights.count,
      cellSetsDropped: this.lightTable.stats.droppedSets,
    };
  }

  /**
   * What the part-matrix texture uploaded since `beginFrame`: bytes, `texSubImage2D` calls (contiguous runs of dirty rows; a whole-texture re-upload after
   * growth or a context loss counts as one run) and how many were whole-texture re-uploads. Read it after `drawOpaque` / `drawAlpha` (the uploads
   * happen there). Allocates one small object per read.
   */
  get uploadStats(): { partBytes: number; partRuns: number; partFullUploads: number } {
    const t = this.parts?.tex;
    return { partBytes: t?.frameBytes ?? 0, partRuns: t?.frameRuns ?? 0, partFullUploads: t?.frameFullUploads ?? 0 };
  }

  dispose(): void {
    this.offArrival?.();
    this.offArrival = null;
    this.stopPoll?.();
    this.coreListener = null;
    this.tunnelPacer.reset();
    this.tunnelPipelines = null;
    if (this.links !== null) { this.fadeSet?.dispose(); this.swaySet?.dispose(); this.softSet?.dispose(); this.fadeSet = this.swaySet = this.softSet = null; } // their links may still be waiting: take them back
    this.viewports?.dispose();
    try { this.waterProgs?.dispose(); this.waterProgs = null; this.waterRelease(); } catch { /* the water objects are gone either way (as in waterFail) */ } // both water programs, the field texture and the Water buffer, and the probe
    for (const p of this.skyProbes) p.dispose();
    this.skyProbes.length = 0;
    this.particles?.dispose();
    this.particleStore?.dispose();
    this.sky?.dispose();
    this.horizon?.dispose();
    this.markers?.dispose();
    this.contactShadows?.dispose();
    try { this.grassRelease(); } catch { /* the grass objects are gone either way */ }
    try { this.farRelease(); } catch { /* likewise */ }
    try { this.rainRelease(); } catch { /* likewise */ }
    this.post.dispose();
    this.softDepth.release();
    this.gpuTimer.dispose();
    this.skyGradient?.dispose();
    this.arena?.dispose();
    this.textures?.dispose();
    this.parts?.dispose();
    this.surfaces?.dispose();
    this.ubos?.dispose();
    this.lights?.dispose();
    this.highlight?.dispose();
    this.programs?.dispose();
    this.terrainArrays?.terr.dispose(); this.terrainArrays?.alpha.dispose();
    this.world?.cellTex?.dispose();
  }
}

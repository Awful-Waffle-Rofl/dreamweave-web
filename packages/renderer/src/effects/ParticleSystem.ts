import * as THREE from 'three';
import type { ParticleEmitterInfo } from '@ac/dat-parser/file-types/ParticleEmitterInfo.js';
import { ParticleEmitterSim } from '@ac/world-geom/particleKinematics.js';
import {
  billboardRotation,
  isBillboardMode,
  landCellViewerDistance,
  selectDegradeLevel,
  DegradeMode,
  MAX_CELL_2D_DEGRADE_DISTANCE,
  RETAIL_DEGRADE_PREFS,
  STARTUP_PARTICLE_DISTANCE_2DSQ,
} from '../models/DegradeLod.js';
import { fallbackParticleGfx, particleMaxDegradeDistance, type ParticleGfx, type ParticleSurface } from './ParticleGfx.js';
import { applyRetailLighting, CULL_NONE_DEFINE, type RetailLightingKind } from '../models/RetailLighting.js';
import { applySurfaceMaterialState, surfaceMaterialState } from '../models/MaterialFactory.js';
import { SurfaceType } from '@ac/dat-parser/file-types/Surface.js';
import {
  BLOCK_M, BoundsAccumulator, geometryReach, landCellInView, particleCullStats, particleDrawCullOn, particleViewFreezeOn,
} from '../dreamweave/perf/particleCull.js';

/** Sprite rendering options for a particle system (resolveEmitterSprite). */
export interface ParticleSpriteOptions {
  /**
   * The emitter's HW GfxObj as drawable geometry + its degrade chain — what
   * every particle draws (VISUAL.particles-oriented-quads). Absent: a
   * billboarded `sizeScale` square textured with `map`.
   */
  gfx?: ParticleGfx | null;
  /** Level-0 surface texture (also the fallback square's texture). */
  map?: THREE.Texture | null;
  /** Level-0 surface Additive bit (0x10000) — additive blending. */
  additive?: boolean;
  /** The HW GfxObj's largest axis extent (m) — the fallback square's size. */
  sizeScale?: number;
}

/**
 * What the particles are drawn against this frame — Render::viewer_pos and
 * the degrade preferences GfxObjDegradeInfo::get_degrade reads.
 */
export interface ParticleView {
  /** Render::viewer_pos (the camera), three.js world space. */
  viewer: THREE.Vector3;
  /** Render::s_rDegradeDistance (Config "Degrade Distance", default 50). */
  degradeDistance?: number;
  /** deg_mul / s_rUserSuppliedDegradeBias (default 0). */
  bias?: number;
  /** Render::particle_distance_2dsq (startup 16). */
  particleDistance2dSq?: number;
  /** Render::force_level (−1 = off). */
  forceLevel?: number;
  /** degrades_disabled. */
  disabled?: boolean;
  /**
   * The world camera's frustum for this frame (three.js world space), refreshed by the owner before update(). Read by the in-view half
   * of ShouldDrawParticles (dreamweave/perf/particleCull.ts); absent, every emitter counts as in view.
   */
  frustum?: THREE.Frustum;
  /**
   * One landblock's terrain z range (m), or null while that block is not known (not loaded): the cell box the in-view test clips over
   * (retail clips the cell prism over its block's [min_zval, max_zval]). Absent, every cell gets the loose fallback box. Block (bx, by) is
   * three.js world (floor(x / 192), floor(z / 192)).
   */
  blockZRange?(blockX: number, blockY: number): { min: number; max: number } | null;
}

/**
 * The frame a DAT emitter rides — retail's ParticleEmitter::SetParenting
 * @ 0051c190: the emitter object is parented to its owner (or to the owner's
 * part `part_index`) at the hook's offset, so it follows the hand / the
 * creature as they animate. Particles are then simulated in WORLD space
 * (Particle::Init @ 0051c930 / Particle::Update @ 0051c290).
 */
export interface ParticleFrameSource {
  /**
   * Write the parent frame's CURRENT world position + orientation (THREE
   * axes); return false once the parent is gone (the emitter then stops).
   */
  getFrame(outPos: THREE.Vector3, outQuat: THREE.Quaternion): boolean;
  /** The hook's offset origin (ParentOffset), AC axes, in the parent's local frame. */
  offset: { x: number; y: number; z: number };
  /**
   * Whether the parent sits in an outdoor LAND cell — RenderDeviceD3D::
   * UpdateObjCell hands such a cell's 2-D viewer distance to every object
   * in it beyond MAX_CELL_2D_DEGRADE_DISTANCE (the particle object too).
   */
  inLandCell?(): boolean;
  /**
   * Whether the parent is drawn in an env cell's pass (PView::DrawCells,
   * useSunlightSet(0): no sun, the pool lights) — the particle object is in
   * its parent's cell, so its parts are lit the same way.
   */
  inCell?(): boolean;
  /**
   * The full cell id (landblock << 16 | cell index) the parent object's emitters are judged by this frame, 0 when unknown or never judged (a projectile) (an object the page does not
   * track a cell for, a bare frame). The particle object is in its parent's cell (CPhysicsObj::set_parent @ 00515b50), so PView::DrawCells
   * draws its parts only when it draws that cell (DrawObjCell @ 005a1a40); dreamweave/perf/unreachedEmitters.ts reads this for that rule.
   */
  ownerCell?(): number;
  /**
   * The world origin (three.js) of the landblock the frame is expressed in;
   * when present, getFrame returns the frame LOCAL to that landblock.
   * VISUAL.night-sky-vs-retail.a — a particle part keeps the cell its object
   * was in when it was emitted: CPhysicsObj::AddPartToShadowCells @ 00510e00
   * stamps `part->pos.objcell_id = cell->id`, Particle::Update @ 0051c290
   * rewrites only the frame origin, and calc_draw_frame @ 0050dfa0 draws the
   * part at that stamped cell. The particle object itself (its distance and
   * heading) is in the parent's CURRENT cell. Absent: frames are world
   * frames and nothing is stamped.
   */
  cellOrigin?(out: THREE.Vector3): void;
  /**
   * The parent object's mesh was rebuilt (an ObjDesc change, or a streamed
   * GfxObj arriving after the first build): follow the matching node under
   * `to` instead of the one under `from`. Retail swaps only the part array's
   * parts (CPhysicsObj::DoObjDescChanges @ 0050fa30); the emitter keeps its
   * parent object and part index.
   */
  rebind?(from: THREE.Object3D, to: THREE.Object3D): void;
}

/**
 * GameSky::Draw @ 00506ff0 for a sky object's emitter: the particles are
 * drawn in the sky pass with DEPTHTEST_ALWAYS under `Render::zfar × 4`.
 * `viewScale` maps that frustum onto ours the way the sky domes do
 * (SkyboxRenderer SKY_OBJ_SCALE): the draw is scaled about the viewer, which
 * leaves the projection unchanged. `afterWorld` = after_sky_cell (props&1),
 * drawn over the world; otherwise before it, in sky object order.
 */
export interface ParticleSkyPass {
  renderOrder: number;
  afterWorld: boolean;
  viewScale: number;
}

/**
 * VISUAL.particle-surfaces-unlit — a particle is drawn through the ordinary
 * lit part path: CPhysicsParticle's parts go CPhysicsPart::Draw @ 0050d7a0 →
 * RenderDeviceD3D::DrawMesh → D3DPolyRender::RenderMeshSubset @ 0059ca10,
 * which keeps D3DRS_LIGHTING on and adds the surface's `luminosity` as the
 * material emissive (lum 1 saturates to full-bright; lum 0 is lit by the sun
 * outdoors, the pool lights in a cell), and SetSurface @ 0059c4d0 enables
 * fog for every surface except Additive (0x10000). So the draw is the retail
 * object equation (models/RetailLighting, MeshLambertMaterial) with the
 * per-particle translucency (Particle::Update → CPhysicsPart::
 * SetTranslucency, the D3D material alpha) as an instance attribute folded
 * into the fragment alpha before the alpha test, as D3D's alpha test sees it.
 *
 * FX.additive-particle-faded-discarded — nothing is discarded for being
 * nearly transparent: a ONE/ONE (Additive without the Alpha bit) surface
 * ignores alpha in the blend, so retail adds a fully faded particle's (and an
 * alpha-0 texel's) colour all the same. Only translucency 1 removes a
 * particle — CPhysicsPart::SetTranslucency @ 0050e670 sets the no-draw bit,
 * which the instance writer honours by skipping it (`alpha <= 0`).
 */
const PARTICLE_ALPHA_CACHE_KEY = 'acParticleAlphaNoCut';

function injectOnce(src: string, anchor: string, replacement: string, what: string): string {
  if (!src.includes(anchor)) throw new Error(`ParticleSystem: ${what} anchor ${anchor} missing`);
  return src.replace(anchor, replacement);
}

/**
 * RENDER.cell-particles-delayed-light-set — true when retail hands this
 * particle draw to the alpha list instead of drawing it in its cell.
 * `D3DPolyRender::ConstructMesh` @ 0059dfa0 tags each batch by its surface
 * type (Alpha / InvAlpha / Additive → 2, Base1ClipMap → 8, Translucent → 4,
 * else 0) and `DrawMesh` @ 0059d4a0 delays a batch whose tag is in
 * `s_AlphaDelayMask` (14: all three), or any batch while the current
 * CMaterial `has_alpha` (a fading emitter's particles: Particle::Update →
 * SetTranslucency copies the material with alpha < 1). `FlushAlphaList`
 * @ 0059d2e0 then draws it after `PView::DrawCells` @ 005a4840 has restored
 * `useSunlightSet(1)`: sun + ambient, never the cell's pool lights. The
 * synthetic fallback square is Base1Image | Alpha, so it is always delayed.
 */
export function particleDrawsFromDelayedList(surf: ParticleSurface, fades: boolean): boolean {
  const type = surf.type ?? (SurfaceType.Base1Image | SurfaceType.Alpha | (surf.additive ? SurfaceType.Additive : 0));
  const delayedTypes = SurfaceType.Alpha | SurfaceType.InvAlpha | SurfaceType.Additive
    | SurfaceType.Base1ClipMap | SurfaceType.Translucent;
  return (type & delayedTypes) !== 0 || fades;
}

/** Build one particle submesh's material for a draw pass (`object` = the landscape pass, `cellobject` = an env cell's). */
export function makeParticleMaterial(surf: ParticleSurface, tint: THREE.Color, kind: RetailLightingKind, fog = true, fades = true): THREE.MeshLambertMaterial {
  const mat = new THREE.MeshLambertMaterial({
    color: new THREE.Color(surf.map ? 0xffffff : surf.color).multiply(tint),
    map: surf.map,
    side: THREE.DoubleSide,
    // SetSurface @ 0059c4d0: SetFFFogAlphaDisabled(additive) — additive
    // surfaces are never fogged; everything else takes the world fog.
    fog: fog && !surf.additive,
  });
  // RENDER.particle-surface-state — SetSurface's blend / alpha test / depth
  // write for the surface. A particle's translucency is its part's CMaterial
  // alpha (Particle::Update → CPhysicsPart::SetTranslucency): any value but
  // 0 copies the material with alpha < 1 (has_alpha), which turns depth
  // writes and the alpha test off; an emitter whose particles never fade
  // (start = final = 0, no transRand) draws with the surface's own state.
  // The synthetic fallback square has no DAT surface: an alpha-blended image
  // (SRCALPHA/INVSRCALPHA), SRCALPHA/ONE when additive.
  const type = surf.type ?? (SurfaceType.Base1Image | SurfaceType.Alpha | (surf.additive ? SurfaceType.Additive : 0));
  const st = surfaceMaterialState(type, 1 - surf.opacity, surf.map, fades);
  // Particles never cast (AC_CULL_NONE); drop the Translucent-only caster tag too.
  applySurfaceMaterialState(mat, { ...st, opacity: surf.opacity, translucentOnly: false });
  // Instance alpha needs the blended list even for an opaque surface state.
  mat.transparent = true;
  mat.emissive.setScalar(surf.luminosity);
  // DoubleSide here is not the GfxObj's SidesType (RENDER.particle-polygon-sides):
  // both faces keep the front normal's light, as before the SidesType 1 back light.
  mat.defines = { ...mat.defines, [CULL_NONE_DEFINE]: '' };
  applyRetailLighting(mat, kind);
  const retailCompile = mat.onBeforeCompile;
  const retailKey = mat.customProgramCacheKey; // read per lookup: RetailLighting's key follows its shader extension
  mat.onBeforeCompile = (shader, renderer) => {
    retailCompile.call(mat, shader, renderer);
    shader.vertexShader = injectOnce(shader.vertexShader, '#include <common>',
      '#include <common>\nattribute float instanceAlpha;\nvarying float vAcInstanceAlpha;', 'vertex');
    shader.vertexShader = injectOnce(shader.vertexShader, '#include <begin_vertex>',
      '#include <begin_vertex>\n\tvAcInstanceAlpha = instanceAlpha;', 'vertex');
    shader.fragmentShader = injectOnce(shader.fragmentShader, '#include <common>',
      '#include <common>\nvarying float vAcInstanceAlpha;', 'fragment');
    shader.fragmentShader = injectOnce(shader.fragmentShader, '#include <alphatest_fragment>',
      '\tdiffuseColor.a *= vAcInstanceAlpha;\n#include <alphatest_fragment>', 'fragment');
  };
  mat.customProgramCacheKey = () => `${retailKey.call(mat)}|${PARTICLE_ALPHA_CACHE_KEY}`;
  mat.needsUpdate = true;
  mat.userData.particleSurface = surf;
  return mat;
}

/**
 * GameSky::Draw @ 00506ff0 material state for a sky emitter's particles:
 * DEPTHTEST_ALWAYS with no depth writes. A before-sky draw goes in the
 * opaque list (drawn before the world, in renderOrder) keeping the
 * surface's blend (SetSurface: Additive → SRCALPHA/ONE, else
 * SRCALPHA/INVSRCALPHA); an after-sky draw stays in the transparent list.
 */
function applySkyPass(mat: THREE.MeshLambertMaterial, surf: ParticleSurface, pass: ParticleSkyPass): void {
  mat.depthTest = false;
  mat.depthWrite = false;
  mat.transparent = pass.afterWorld;
  mat.blending = THREE.CustomBlending;
  mat.blendEquation = THREE.AddEquation;
  mat.blendSrc = THREE.SrcAlphaFactor;
  mat.blendDst = surf.additive ? THREE.OneFactor : THREE.OneMinusSrcAlphaFactor;
  mat.needsUpdate = true;
}

/** One instanced draw: a (GfxObj, surface) submesh of the emitter's chain. */
interface ParticleDraw {
  mesh: THREE.InstancedMesh;
  alpha: THREE.InstancedBufferAttribute;
  surface: ParticleSurface;
  /** The landscape-pass material (built at construction). */
  landscape: THREE.MeshLambertMaterial;
  /** The env-cell-pass material (built on first use; never for a delayed draw). */
  cell: THREE.MeshLambertMaterial | null;
  /** Retail draws it from the alpha list (particleDrawsFromDelayedList): the landscape light set even inside a cell. */
  delayed: boolean;
  /** The geometry's reach from its origin (centre offset + radius): what one instance of scale s adds around its centre is s * reach. */
  reach: number;
  /** The bounds of the instances written this pass (dreamweave/perf/particleCull.ts). */
  bounds: BoundsAccumulator;
  /** The sphere (mesh-local) that bounds this pass's instances; read by the mesh's intersectsFrustum while `bounded`. */
  sphere: THREE.Sphere;
  /** The mesh is frustum-culled against `sphere` (frustumCulled is on): cleared when the cull is switched off or the draw has no instance. */
  bounded: boolean;
}

const cullSphere = new THREE.Sphere();

/**
 * ParticleSystem — runtime particle emitter driven by ParticleEmitterInfo data.
 *
 * ACE-exact (FAITHFUL.604), anchored against
 * reference/ACE/Source/ACE.Server/Physics/Particles/:
 *
 * - `birthrate` is the INTERVAL between emissions in seconds, not a rate:
 *   ParticleEmitterInfo.ShouldEmitParticle emits when
 *   `CurrentTime - lastEmitTime > Birthrate`. (The previous implementation
 *   computed `interval = 1/birthrate`, so a fast 0.05s emitter emitted once
 *   every 20s and vice versa.)
 * - Spawn offsets are random directions PERPENDICULAR to `offsetDir`
 *   (GetRandomOffset: rng - offsetDir·dot), scaled by `maxOffset * rand`.
 * - A/B/C are randomized once per particle (GetRandomA/B/C) and masked by
 *   particleType (Particle.Init): e.g. the GR parabolic types (4/9/11) keep
 *   C as the part-frame rotation rate.
 * - Positions are CLOSED-FORM by lifetime (Particle.Update), not Euler
 *   integration — exact at any frame rate (the old integrator drifted at
 *   the capture tab's ~12fps).
 * - `startTrans/finalTrans` are TRANSLUCENCY (1 = invisible), matching
 *   PhysicsPart.SetTranslucency and Surface.translucency semantics; opacity
 *   is `1 - trans`. (Previously read as opacity, inverting every fade.)
 * - Scale/translucency interpolate linearly by `min(lifetime/lifespan, 1)`.
 *
 * Rendering (VISUAL.particles-oriented-quads) follows CPhysicsPart::Draw:
 * each particle is the emitter's HW GfxObj mesh (ParticleGfx), one
 * InstancedMesh per (GfxObj, surface) so an emitter costs one draw call,
 * with a per-instance matrix = the particle's position, its part-frame
 * orientation (identity, or the parent frame spun by C·t for the GR types)
 * re-oriented by the degrade level's mode (billboard / about Z), and its
 * uniform gfxobj_scale; per-instance alpha = 1 − translucency. The degrade
 * chain also culls: a particle whose level is INVALID, or an emitter
 * beyond its max degrade distance, draws nothing. Additive surfaces blend
 * additively — the retail luminous-glow path portal space (VISUAL.1) and
 * the casting glows depend on. Every surface is LIT like an object part and
 * fogged unless Additive (makeParticleMaterial, VISUAL.particle-surfaces-unlit).
 */
/**
 * Systems drawn with an untextured white surface (no sprite, or a texture that
 * was not resident): the streaming A/B gate compares this against whole DATs
 * (tools/streaming-ab.ts noWhiteParticles). On globalThis for the harness.
 */
export const particleStats = { whiteFallback: 0 };
(globalThis as { __acParticleStats?: typeof particleStats }).__acParticleStats = particleStats;

export class ParticleSystem {
  /**
   * The emitter's simulation (@ac/world-geom particleKinematics - shared with the acgl2 renderer): the counters, the live
   * particles and the per-particle outputs. This class owns the parent frame read, the viewer-dependent cull and the drawing.
   */
  private readonly sim: ParticleEmitterSim;
  private disposed = false;
  /** The emitter's DAT info (what acgl2 builds its draw model from, `adoptionSource`). */
  private readonly info: ParticleEmitterInfo;
  /**
   * acgl2 draws this system's particles (A4.4c, `setExternalDraw`): three's meshes are hidden and `update` keeps the simulation going (frame, clock, emission, caps,
   * the degraded-out rule, `sim.updateOutputs`) without laying instances out.
   */
  private externalDraw = false;
  /** The system's root (hidden by owners); holds `drawRoot`. */
  private readonly root = new THREE.Group();
  /** Hidden while the emitter is beyond its degrade distance (ShouldDrawParticles). */
  private readonly drawRoot = new THREE.Group();
  private readonly gfx: ParticleGfx;
  private readonly draws: ParticleDraw[] = [];
  /** Draw indices per ParticleGfx.gfxObjs entry. */
  private readonly drawsByGfx: number[][];
  /** Instances written per draw this frame (scratch). */
  private readonly drawCounts: number[];
  private readonly maxDegradeDistance: number;
  private view: ParticleView | null = null;
  private frameSource: ParticleFrameSource | null;
  /** The frame source's getFrame target; copied into the simulation's parent frame (AC-axes origin there, THREE quaternion). */
  private readonly frameQuat = new THREE.Quaternion();
  /** GameSky::Draw's sky pass for a sky object's emitter (null = the world pass). */
  private skyPass: ParticleSkyPass | null = null;
  /** The pass the draws are in: false = landscape (the sun), true = an env cell (the pool lights). */
  private inCellPass = false;
  /** Fog on the non-additive surfaces (off for GameSky's sky objects). */
  private fogEnabled = true;
  private readonly tint: THREE.Color;
  /** The emitter's particles carry a translucency (start/final/rand) — their part material has alpha. */
  private readonly fades: boolean;

  constructor(info: ParticleEmitterInfo, color = 0xffffff, sprite?: ParticleSpriteOptions, frameSource?: ParticleFrameSource) {
    this.info = info;
    this.frameSource = frameSource ?? null;
    this.sim = new ParticleEmitterSim(info, () => Math.random(), this.frameSource ? this.frameSource.offset : null);
    if (this.frameSource) this.readFrame();

    const maxPts = Math.max(info.maxParticles, 1);
    // RENDER.particle-surface-state — any particle translucency other than 0
    // gives the part a material alpha (makeParticleMaterial `fades`).
    this.fades = info.startTrans !== 0 || info.finalTrans !== 0 || info.transRand !== 0;

    this.gfx = sprite?.gfx ?? fallbackParticleGfx(sprite?.sizeScale ?? 1, sprite?.map ?? null, sprite?.additive ?? false);
    if (this.gfx.gfxObjs.some((subs) => subs.some((sub) => !sub.surface.map && sub.surface.color === 0xffffff))) particleStats.whiteFallback++;
    this.maxDegradeDistance = particleMaxDegradeDistance(this.gfx.degrades);
    this.drawsByGfx = this.gfx.gfxObjs.map(() => []);
    const tint = this.tint = new THREE.Color(color);
    this.gfx.gfxObjs.forEach((submeshes, gfxIndex) => {
      for (const sub of submeshes) {
        // Per-system copy of the (cached, a few vertices) GfxObj geometry plus
        // this system's per-instance alpha — its own GPU buffers, so disposing
        // one system never frees another's (shared BufferAttributes would
        // leave the other geometries' bindings on deleted buffers).
        const geometry = sub.geometry.clone();
        const alpha = new THREE.InstancedBufferAttribute(new Float32Array(maxPts), 1);
        alpha.setUsage(THREE.DynamicDrawUsage);
        geometry.setAttribute('instanceAlpha', alpha);
        const surf = sub.surface;
        const material = makeParticleMaterial(surf, tint, 'object', true, this.fades);
        const mesh = new THREE.InstancedMesh(geometry, material, maxPts);
        mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
        mesh.count = 0;
        mesh.frustumCulled = false;
        mesh.name = `particle_gfx${gfxIndex}`;
        this.drawsByGfx[gfxIndex].push(this.draws.length);
        const draw: ParticleDraw = { mesh, alpha, surface: surf, landscape: material, cell: null,
          delayed: particleDrawsFromDelayedList(surf, this.fades), reach: geometryReach(geometry), bounds: new BoundsAccumulator(), sphere: new THREE.Sphere(), bounded: false };
        // The draw-time cull (dreamweave/perf/particleCull.ts) tests `draw.sphere`, NOT mesh.boundingSphere: three.js also reads boundingSphere.center as the
        // transparent sort key, so leaving it null keeps the draw order exactly as it was.
        mesh.intersectsFrustum = (frustum: THREE.Frustum): boolean => frustum.intersectsSphere(cullSphere.copy(draw.sphere).applyMatrix4(mesh.matrixWorld));
        this.draws.push(draw);
        this.drawRoot.add(mesh);
      }
    });
    this.drawCounts = this.draws.map(() => 0);
    this.root.add(this.drawRoot);

    // Initial burst — ParticleEmitter::InitEnd @ 0051d400 emits
    // initial_particles (ACE's port emits TotalParticles instead). A world-
    // frame emitter whose parent is already gone emits nothing.
    this.syncLightingPass();
    this.sim.burst();
    this.updateBuffers();
  }

  /** The system's scene node (a Group of instanced meshes). */
  get object3D(): THREE.Object3D {
    return this.root;
  }

  /**
   * VISUAL.particle-surfaces-unlit — draw in the parent's pass: the landscape
   * pass (sun + ambient) or, for a parent in an env cell, the cell pass (the
   * pool lights, no sun). Retail's particle object lives in its parent's
   * cell, and PView::DrawCells / DrawBlock pick the light set per cell.
   * A delayed draw (particleDrawsFromDelayedList) keeps the landscape
   * material in a cell: retail flushes it under the sun set.
   */
  private syncLightingPass(): void {
    const inCell = this.frameSource?.inCell?.() ?? false;
    if (inCell === this.inCellPass) return;
    this.inCellPass = inCell;
    for (const d of this.draws) {
      if (d.delayed) continue;
      if (inCell && !d.cell) {
        d.cell = makeParticleMaterial(d.surface, this.tint, 'cellobject', this.fogEnabled, this.fades);
        if (this.skyPass) applySkyPass(d.cell, d.surface, this.skyPass);
      }
      d.mesh.material = inCell ? d.cell! : d.landscape;
    }
  }

  /**
   * GameSky::Draw @ 00506ff0 draws the sky objects (and their emitters) with
   * D3D fog off unless an Environs fog override is up — a sky emitter's
   * particles are not fogged.
   */
  setFogEnabled(enabled: boolean): void {
    if (enabled === this.fogEnabled) return;
    this.fogEnabled = enabled;
    for (const d of this.draws) {
      for (const m of [d.landscape, d.cell]) {
        if (!m) continue;
        m.fog = enabled && !d.surface.additive;
        m.needsUpdate = true;
      }
    }
  }

  /**
   * Draw this emitter in GameSky's sky pass (ParticleSkyPass) — set once,
   * right after construction, for a sky object's emitter.
   */
  setSkyPass(pass: ParticleSkyPass): void {
    this.skyPass = { ...pass };
    for (const d of this.draws) {
      d.mesh.renderOrder = pass.renderOrder;
      for (const m of [d.landscape, d.cell]) if (m) applySkyPass(m, d.surface, pass);
    }
    this.writeInstances();
  }

  /** The sky pass this emitter draws in (null = the world pass). */
  get skyPassState(): Readonly<ParticleSkyPass> | null {
    return this.skyPass;
  }

  /** The full cell id of the cell the emitter's parent object stands in (ParticleFrameSource.ownerCell); 0 when unknown or this is no attached emitter. */
  get ownerCellId(): number {
    return this.frameSource?.ownerCell?.() ?? 0;
  }

  /** The draw node's transform (the sky pass's view scale about the viewer). */
  get drawNode(): THREE.Object3D {
    return this.drawRoot;
  }

  /** The draws' current material pass: 'object' (landscape) or 'cellobject' (env cell). */
  get lightingPass(): 'object' | 'cellobject' {
    return this.inCellPass ? 'cellobject' : 'object';
  }

  /** The instanced draws (one per GfxObj surface) — probes / tests. */
  get meshes(): readonly THREE.InstancedMesh[] {
    return this.draws.map(d => d.mesh);
  }

  /** Instances drawn this frame across all draws (culled particles excluded). */
  get drawnCount(): number {
    if (!this.drawRoot.visible) return 0;
    let n = 0;
    for (const d of this.draws) n += d.mesh.count;
    return n;
  }

  /** Live particle `i`'s position (three.js axes; world for a parented emitter, else system-local). */
  positionAt(i: number, out = new THREE.Vector3()): THREE.Vector3 {
    return out.fromArray(this.sim.positions, i * 3);
  }

  /** Live particle `i`'s gfxobj_scale (Particle::Update's lerped scale). */
  scaleAt(i: number): number {
    return this.sim.scales[i];
  }

  /** Live particle `i`'s opacity (1 − translucency). */
  alphaAt(i: number): number {
    return this.sim.alphas[i];
  }

  /** Live particle `i`'s part-frame orientation before calc_draw_frame (three.js). */
  orientationAt(i: number, out = new THREE.Quaternion()): THREE.Quaternion {
    return out.fromArray(this.sim.quats, i * 4);
  }

  get activeCount(): number {
    return this.sim.particles.length;
  }

  get totalEmittedCount(): number {
    return this.sim.totalEmitted;
  }

  /** True once the emitter no longer emits (StopEmitter / StopParticleEmitter). */
  get isStopped(): boolean {
    return this.sim.stopped;
  }

  /**
   * Stopped and every particle dead — ParticleEmitter::UpdateParticles
   * returns 0 and the manager deletes the emitter.
   */
  get isDone(): boolean {
    // DECOMP.degraded-emitters-simulate — num_particles counts the emissions
    // recorded while degraded out; an emitter whose parent is gone has no
    // object left to hold it, so only its real particles keep it.
    return this.sim.isDone;
  }

  /** Disposed (removed from its manager) — no longer a live emitter. */
  get isDisposed(): boolean {
    return this.disposed;
  }

  /** The parent object's mesh `from` was rebuilt as `to` (ParticleFrameSource.rebind). */
  rebindParent(from: THREE.Object3D, to: THREE.Object3D): void {
    this.frameSource?.rebind?.(from, to);
  }

  /**
   * What acgl2 needs to draw this system instead (A4.4c): its DAT info and its simulation (the shared `ParticleEmitterSim`, which this class keeps stepping). Null for a
   * system acgl2 does not take: one with no parent frame (a bare emitter local to its node) and a sky-pass one (the sky objects' own layers draw those).
   */
  get adoptionSource(): { readonly info: ParticleEmitterInfo; readonly sim: ParticleEmitterSim } | null {
    return this.frameSource !== null && this.skyPass === null ? { info: this.info, sim: this.sim } : null;
  }

  /** Whether the owner of the draw is acgl2 right now (`setExternalDraw`). */
  get isExternalDraw(): boolean {
    return this.externalDraw;
  }

  /** The parent object's cell is an outdoor land cell (ParticleFrameSource.inLandCell): acgl2's draw takes it per frame. */
  get inLandCell(): boolean {
    return this.frameSource?.inLandCell?.() === true;
  }

  /**
   * Hand the DRAW to acgl2 (`on`) or take it back. While on, three's meshes are hidden and `update` still runs the whole simulation but writes no instances (the
   * layout is acgl2's, from the same `sim` arrays); going off re-lays the instances out at once, so a frame three draws is never stale.
   */
  setExternalDraw(on: boolean): void {
    if (on === this.externalDraw) return;
    this.externalDraw = on;
    for (const d of this.draws) d.mesh.visible = !on;
    if (!on) this.writeInstances();
  }

  /** True when particles are simulated in world space against a parent frame. */
  get isWorldSpace(): boolean {
    return this.frameSource !== null;
  }

  /**
   * ParticleManager::StopParticleEmitter @ 0051b7b0 (the StopParticle hook):
   * set the emitter's stopped flag — no new particles; the live ones play out.
   */
  stop(): void {
    this.sim.stop();
  }

  /**
   * The viewer + degrade preferences the particles are drawn against
   * (CPhysicsPart::UpdateViewerDistance / calc_draw_frame). Re-lays the
   * instances immediately; update() keeps using the latest view.
   */
  setView(view: ParticleView | null): void {
    this.view = view;
    this.writeInstances();
  }

  /**
   * BUG.bunker-terrain-over-stairs — a world-space system's parent frame origin in world
   * coordinates (three.js axes), or null before its first frame: the node itself stays at the
   * scene origin, so the indoor view sorts the system by where its parent is (scene/IndoorView.ts).
   */
  anchorWorldPosition(out: THREE.Vector3): THREE.Vector3 | null {
    if (!this.frameSource || !this.sim.frameValid) return null;
    const x = this.sim.frameOrigin.x + this.sim.frameCell.x, y = this.sim.frameOrigin.y + this.sim.frameCell.y, z = this.sim.frameOrigin.z + this.sim.frameCell.z;
    return out.set(x, z, y); // AC (z-up) → three (y-up)
  }

  /** Emitter origin (AC axes) = parent frame ∘ hook offset, in the parent's current cell. */
  private emitterOrigin(out: THREE.Vector3): THREE.Vector3 {
    const o = this.sim.emitterOriginInto(ParticleSystem.tmpEmitAc);
    return out.set(o.x, o.y, o.z);
  }

  /** Refresh the parent frame; a vanished parent stops the emitter. */
  private readFrame(): void {
    const src = this.frameSource;
    if (!src) return;
    const pos = ParticleSystem.tmpFramePos;
    const ok = src.getFrame(pos, this.frameQuat);
    this.sim.setFrameQuat(this.frameQuat.x, this.frameQuat.y, this.frameQuat.z, this.frameQuat.w);
    if (ok) {
      // THREE (y-up) → AC (z-up): the simulation swaps y/z.
      this.sim.setFrameOrigin(pos.x, pos.y, pos.z);
      if (src.cellOrigin) {
        src.cellOrigin(pos);
        this.sim.setFrameCell(pos.x, pos.y, pos.z);
      }
    } else {
      this.sim.loseParent();
    }
  }

  /**
   * ParticleEmitter::UpdateParticles @ 0051d180 — advance the emitter by
   * deltaTime seconds. Drawn (ShouldDrawParticles): every live particle
   * updates and dies at the end of its lifespan (Particle::Update /
   * KillParticle), then AT MOST ONE particle is emitted
   * (ShouldEmitParticle → EmitParticle) and the caps are checked
   * (StopEmitter). Degraded out (beyond the emitter's degrade distance) it
   * takes the else-branch: see updateDegradedOut.
   */
  update(deltaTime: number): void {
    this.sim.advance(deltaTime);
    if (this.frameSource) {
      this.readFrame();
      this.syncLightingPass();
    }

    const frozen = this.freezeReason();
    particleCullStats.updates++;
    this.tagFrozen(frozen);
    if (frozen !== null) {
      if (frozen === 'view') particleCullStats.frozenView++; else particleCullStats.frozenDistance++;
      this.updateDegradedOut(deltaTime);
      return;
    }

    this.sim.stepActive();
    this.updateBuffers();
  }

  /**
   * UpdateParticles' degraded-out branch (:276390-400): the particles are not
   * drawn (SetNoDraw) and
   *  - a persistent emitter (no time or count bound) freezes: every
   *    particle's birthtime is reset to now, so its lifetime stops advancing
   *    (Particle::Update accumulates lifetime for persistent emitters);
   *  - a bounded one keeps ageing its particles and killing the expired, and
   *    counts the emissions it would have made without making them
   *    (RecordParticleEmission @ 0051c870 — num_particles and total_emitted
   *    grow, last emit time/offset move), then StopEmitter.
   */
  private updateDegradedOut(deltaTime: number): void {
    this.drawRoot.visible = false;
    // FX.relog-leak — the parent is gone: retail destroyed this emitter with
    // its object (~CPhysicsObj → ParticleManager), and the live particles we
    // let play out are not drawn out here. A persistent emitter's freeze kept
    // them forever (birth reset every tick, so isDone never came): the
    // simulation drops them (ParticleEmitterSim.stepDegradedOut).
    this.sim.stepDegradedOut(deltaTime);
  }

  /**
   * ParticleEmitter::num_particles — the live particles plus the emissions
   * recorded while degraded out (RecordParticleEmission counts a particle it
   * never creates, and nothing ever un-counts it).
   */
  get numParticles(): number {
    return this.sim.numParticles;
  }

  /** True while the emitter is beyond its degrade distance (UpdateParticles' degraded_out). */
  get isDegradedOut(): boolean {
    return !this.drawRoot.visible;
  }

  private static readonly tmpSwap = new THREE.Vector3();
  private static readonly tmpEmitAc = { x: 0, y: 0, z: 0 };
  private static readonly tmpFramePos = new THREE.Vector3();
  private static readonly tmpQuat = new THREE.Quaternion();
  private static readonly tmpDrawQuat = new THREE.Quaternion();
  private static readonly tmpPos = new THREE.Vector3();
  private static readonly tmpScale = new THREE.Vector3();
  private static readonly tmpMatrix = new THREE.Matrix4();
  private static readonly tmpInverse = new THREE.Matrix4();
  private static readonly tmpViewer = new THREE.Vector3();
  private static readonly tmpEmitter = new THREE.Vector3();
  private static readonly tmpAnchor = new THREE.Vector3();
  private static readonly tmpHeadingSrc = new THREE.Vector3();
  private static readonly tmpSort = new THREE.Vector3();

  /** Particle::Update for every live particle: position, orientation, scale, translucency (ParticleEmitterSim.updateOutputs). */
  private updateBuffers(): void {
    this.sim.updateOutputs();
    // An update that was not frozen is within the degrade distance: writeInstances' own gate would say the same (freezeReason / the distance rule above).
    if (this.externalDraw) this.drawRoot.visible = true;
    this.writeInstances();
  }

  /** The viewer in system space (a bare/anchored system is local to its node); null without a view. */
  private viewerInSystem(): THREE.Vector3 | null {
    if (!this.view) return null;
    const viewer = ParticleSystem.tmpViewer.copy(this.view.viewer);
    if (!this.frameSource) {
      this.root.updateWorldMatrix(true, false);
      viewer.applyMatrix4(ParticleSystem.tmpInverse.copy(this.root.matrixWorld).invert());
    }
    return viewer;
  }

  /** The particle object's position (three.js): the emitter origin (parent ∘ offset). */
  private emitterPosition(): THREE.Vector3 {
    const emitter = ParticleSystem.tmpEmitter;
    if (this.frameSource) {
      this.emitterOrigin(emitter);
      emitter.set(emitter.x, emitter.z, emitter.y);
    } else {
      emitter.set(0, 0, 0);
    }
    return emitter;
  }

  /**
   * CPhysicsObj::ShouldDrawParticles @ 0050fe60, as the reason it says no (null = draw): the particle object's viewer distance (its land
   * cell's 2-D distance beyond MAX_CELL_2D_DEGRADE_DISTANCE outdoors) must be within the emitter's degrade distance ('distance'), AND its
   * cell must be in view ('view': CLandCell::IsInView @ 00532cb0, dreamweave/perf/particleCull.ts; persistent emitters only). Always null without a view.
   */
  private freezeReason(): 'distance' | 'view' | null {
    const viewer = this.viewerInSystem();
    if (!viewer) return null;
    const emitter = this.emitterPosition();
    const landCell = this.frameSource?.inLandCell?.() === true;
    const cellDist = landCell ? landCellViewerDistance(emitter, viewer, ParticleSystem.tmpHeadingSrc) : 0;
    const cyPt = cellDist > MAX_CELL_2D_DEGRADE_DISTANCE ? cellDist : emitter.distanceTo(viewer);
    if (cyPt > this.maxDegradeDistance) return 'distance';
    // Only a persistent emitter freezes for the view: a bounded one (spell hit, sparkle) keeps being created, so turning around within its
    // lifespan still shows it (particleCull.ts, the retail deviation). The distance half above is retail's, for both kinds.
    return landCell && this.sim.isPersistent && !this.parentCellInView() ? 'view' : null;
  }

  /**
   * The second half of ShouldDrawParticles for an outdoor emitter: is its parent's 24 m land cell in view (CLandCell::IsInView)? An attached
   * emitter's cell is its parent's (CPhysicsObj::set_parent @ 00515b50: change_cell(this, parent->cell)). Env cells always answer yes (their
   * vtable slot 0x68 is a stub returning 1), and so does an emitter with no frustum to test against, no parent frame or the switch off.
   */
  private parentCellInView(): boolean {
    const frustum = this.view?.frustum;
    if (!frustum || !this.sim.frameValid || !particleViewFreezeOn()) return true;
    const o = this.sim.frameOrigin, c = this.sim.frameCell;
    // AC axes (x, y, z up) -> three.js world (x, up, z).
    const x = o.x + c.x, y = o.z + c.z, z = o.y + c.y;
    return landCellInView(frustum, x, y, z, this.view?.blockZRange?.(Math.floor(x / BLOCK_M), Math.floor(z / BLOCK_M)) ?? null);
  }

  /** What froze this emitter on its last update (the scene census reads it: PARTICLE_CENSUS_JS). */
  private frozenBy: 'distance' | 'view' | null = null;
  private tagFrozen(reason: 'distance' | 'view' | null): void {
    if (reason === this.frozenBy) return;
    this.frozenBy = reason;
    if (reason === null) delete this.root.userData.frozenBy; else this.root.userData.frozenBy = reason;
  }

  /**
   * Lay the live particles out as instances — CPhysicsObj::
   * UpdateViewerDistance @ 00510b30 → CPhysicsPart::UpdateViewerDistance
   * @ 0050e030 / @ 0050e1a0 → calc_draw_frame @ 0050dfa0, then Draw:
   *
   * - The emitter draws nothing beyond its degrade distance
   *   (ShouldDrawParticles @ 0050fe60, ParticleEmitter::UpdateParticles).
   * - The viewer distance + heading: per particle (its sort centre) while the
   *   emitter is within Render::particle_distance_2dsq (2-D); beyond it every
   *   particle takes the emitter's; an outdoor emitter beyond 50 m takes its
   *   land cell's 2-D distance (RenderDeviceD3D::UpdateObjCell).
   * - get_degrade(distance / scale): an INVALID level draws nothing; the
   *   level's mode re-orients the particle (billboard / about an axis).
   * - SetTranslucency(1) sets the part's no-draw bit.
   */
  private writeInstances(): void {
    if (this.externalDraw) return; // acgl2 lays the particles out (setExternalDraw); `updateBuffers` keeps the degraded-out gate
    const view = this.view;
    const gfx = this.gfx;
    const degrades = gfx.degrades;
    const counts = this.drawCounts;
    counts.fill(0);
    // Draw-time frustum cull (dreamweave/perf/particleCull.ts): every mesh gets the sphere of the instances written below. A sky-pass emitter keeps frustumCulled off.
    const cull = this.skyPass === null && particleDrawCullOn();
    if (cull) for (const d of this.draws) d.bounds.reset();

    const viewer = this.viewerInSystem();
    const emitter = this.emitterPosition();
    // Sky pass: scale the draw about the viewer (retail's zfar × 4 frustum
    // onto ours). Simulation, distances and billboards stay in world units.
    if (this.skyPass && this.view) {
      const s = this.skyPass.viewScale;
      this.drawRoot.position.copy(this.view.viewer).multiplyScalar(1 - s);
      this.drawRoot.scale.setScalar(s);
    }
    // VISUAL.glow-vs-cutout-draw-order — a world-frame emitter's draws sit at
    // the scene origin with world-space instances, and three.js sorts the
    // transparent list by the object's own position, so a glow sorted as if
    // it stood at the origin and drew before the cut-outs behind it. Retail
    // delays every translucent / additive / clip-map part into the alpha
    // list (s_AlphaDelayMask = 14) and sorts it by the part's viewer
    // distance (D3DPolyRender::DrawMesh → AddMeshToAlphaList), so anchor the
    // draw at the emitter and write the instances relative to it.
    const anchor = this.frameSource && !this.skyPass ? ParticleSystem.tmpAnchor.copy(emitter) : null;
    if (anchor) this.drawRoot.position.copy(anchor);

    let shared: 'none' | 'emitter' | 'cell' = 'none';
    let sharedDist = 0;
    const headingSrc = ParticleSystem.tmpHeadingSrc;
    if (viewer) {
      const dx = emitter.x - viewer.x, dz = emitter.z - viewer.z;
      const emitterDist = emitter.distanceTo(viewer);
      const cellDist = this.frameSource?.inLandCell?.() ? landCellViewerDistance(emitter, viewer, headingSrc) : 0;
      let cyPt = emitterDist;
      if (cellDist > MAX_CELL_2D_DEGRADE_DISTANCE) {
        shared = 'cell'; sharedDist = cellDist; cyPt = cellDist;
      } else if (dx * dx + dz * dz >= (view!.particleDistance2dSq ?? STARTUP_PARTICLE_DISTANCE_2DSQ)) {
        shared = 'emitter'; sharedDist = emitterDist; headingSrc.copy(emitter);
      }
      // ShouldDrawParticles: CYpt <= degrade_distance.
      this.drawRoot.visible = cyPt <= this.maxDegradeDistance;
    } else {
      this.drawRoot.visible = true;
    }

    if (this.drawRoot.visible) {
      const pos = ParticleSystem.tmpPos;
      const base = ParticleSystem.tmpQuat;
      const drawQ = ParticleSystem.tmpDrawQuat;
      const scl = ParticleSystem.tmpScale;
      const m = ParticleSystem.tmpMatrix;
      const sortCenter = gfx.sortCenter;
      const hasSort = sortCenter.x !== 0 || sortCenter.y !== 0 || sortCenter.z !== 0;
      const degradeDistance = view?.degradeDistance ?? RETAIL_DEGRADE_PREFS.degradeDistance;
      const bias = view?.bias ?? RETAIL_DEGRADE_PREFS.adaptiveDegradeBias;
      for (let i = 0; i < this.sim.particles.length; i++) {
        const alpha = this.sim.alphas[i];
        if (alpha <= 0) continue;
        const s = this.sim.scales[i];
        pos.fromArray(this.sim.positions, i * 3);
        base.fromArray(this.sim.quats, i * 4);
        let level = 0;
        let mode: number = DegradeMode.Normal;
        if (degrades.length > 0) {
          let src = headingSrc;
          let dist = sharedDist;
          if (viewer && shared === 'none') {
            src = ParticleSystem.tmpSort.copy(pos);
            if (hasSort) {
              src.add(ParticleSystem.tmpSwap.set(sortCenter.x, sortCenter.z, sortCenter.y).multiplyScalar(s).applyQuaternion(base));
            }
            dist = src.distanceTo(viewer);
          }
          if (viewer) {
            level = selectDegradeLevel(degrades, s > 0 ? dist / s : dist, degradeDistance, bias, view!.forceLevel ?? -1, view!.disabled ?? false);
          }
          mode = degrades[level].degradeMode;
          if (viewer && isBillboardMode(mode)) billboardRotation(mode, base, src, viewer, drawQ);
          else drawQ.copy(base);
        } else {
          drawQ.copy(base);
        }
        const g = gfx.levelGfx[level] ?? -1;
        if (g < 0) continue; // INVALID_DID: nothing drawn at this distance
        if (anchor) pos.sub(anchor);
        m.compose(pos, drawQ, scl.set(s, s, s));
        for (const di of this.drawsByGfx[g]) {
          const d = this.draws[di];
          const n = counts[di]++;
          d.mesh.setMatrixAt(n, m);
          d.alpha.setX(n, alpha);
          if (cull) d.bounds.add(pos.x, pos.y, pos.z, s * d.reach);
        }
      }
    }

    for (let di = 0; di < this.draws.length; di++) {
      const d = this.draws[di];
      d.mesh.count = counts[di];
      d.mesh.instanceMatrix.needsUpdate = true;
      d.alpha.needsUpdate = true;
      if (cull && counts[di] > 0 && d.bounds.fill(d.sphere)) {
        if (!d.bounded) { d.bounded = true; d.mesh.frustumCulled = true; }
        particleCullStats.bounded++;
      } else if (d.bounded) {
        d.bounded = false;
        d.mesh.frustumCulled = false;
      }
    }
  }

  dispose(): void {
    this.disposed = true;
    // This system's geometry copies, instance buffers and materials (the
    // resolved textures and the cached source geometry stay).
    for (const d of this.draws) {
      d.mesh.dispose();
      d.mesh.geometry.dispose();
      d.landscape.dispose();
      d.cell?.dispose();
    }
  }
}

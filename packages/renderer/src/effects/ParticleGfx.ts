import type { GfxObj } from '@ac/dat-parser/file-types/GfxObj.js';
import type { GfxObjLOD } from '@ac/dat-parser/file-types/GfxObjDegradeInfo.js';

/**
 * VISUAL.particles-oriented-quads — what one particle draws.
 *
 * Retail draws every particle as a CPhysicsPart of the emitter's own
 * particle object (ParticleEmitter::SetInfo @ 0051ce90:
 * `CPhysicsPart::makePhysicsPart(info->hw_gfxobj_id)` × max_particles), so a
 * particle is the HW GfxObj's real mesh — usually one textured quad in the
 * GfxObj's local XZ plane, sometimes a non-square or off-centre quad, a flat
 * (XY) ground quad, or a small multi-polygon mesh — drawn through
 * CPhysicsPart::Draw @ 0050d7a0 at `gfxobj_scale` (Particle::Update's
 * lerped scale) in the part's frame:
 *
 * - Particle::Update @ 0051c290 writes only the part ORIGIN for every type
 *   except the GR ones (4 / 9 / 11), which copy the parent (or start) frame
 *   and then `Frame::rotate(C·t)` — so a non-GR particle keeps the identity
 *   (world-axis) orientation and a GR particle spins by C·t about an axis in
 *   the parent's frame.
 * - CPhysicsPart::UpdateViewerDistance @ 0050e030 picks the degrade level
 *   of the GfxObj's DIDDegrade chain (GfxObjDegradeInfo::get_degrade @
 *   0051e4b0, from |viewer − part| / scale): a level's GfxObj INVALID draws
 *   nothing (the particle LOD cut), and its degrade_mode re-orients the draw
 *   frame (CPhysicsPart::calc_draw_frame @ 0050dfa0): 2 = billboard
 *   (Frame::set_vector_heading), 5 = cylindrical about the part's local Z.
 *   A GfxObj without a chain stays mode 1 — drawn in its own frame.
 *
 * EoL census (every 0x32 emitter's HW GfxObj): 1,583 emitters use chain
 * modes "2 then INVALID" (billboard quads, e.g. the casting glows), 207
 * have no chain (drawn in-frame, e.g. the portal swirl 0x010016C8),
 * 159 "1 then INVALID", 54 "5 then INVALID", a handful multi-level.
 */

/** The surface a particle submesh draws with (the GfxObj's level-0 surface). */
export interface ParticleSurface {
  /** Surface texture (null: a solid-colour surface). Opaque here: this module only asks whether there is one (the white-fallback census); acgl2 resolves the real texture from the DAT. */
  map: object | null;
  /** Surface Additive bit (0x10000). */
  additive: boolean;
  /** Surface colorValue (RGB) for an untextured surface; white otherwise. */
  color: number;
  /** 1 − Surface.translucency when the Translucent bit is set, else 1. */
  opacity: number;
  /** SetSurface's alpha-test ref for the surface (MaterialFactory.alphaTestRefFor), 0 = none. */
  alphaTest: number;
  /**
   * RENDER.particle-surface-state — the DAT Surface.type: blend, alpha test and
   * depth write follow MaterialFactory.surfaceMaterialState like every other
   * mesh (particles draw their HW GfxObj through DrawMesh → RenderMeshSubset
   * → SetSurface). Absent on the synthetic fallback square: Base1Image |
   * Alpha (| Additive when `additive`).
   */
  type?: number;
  /**
   * VISUAL.particle-surfaces-unlit — Surface.luminosity: the D3D material
   * emissive `D3DPolyRender::RenderMeshSubset` @ 0059ca10 adds to the lit
   * vertex colour (1 on most particle surfaces — saturated, full-bright;
   * 0 on smoke / debris — lit by the sun or the cell's lights like any part).
   */
  luminosity: number;
}

/**
 * The drawable polygons of one GfxObj that share one surface. C5c: the three geometry this used to carry is gone (acgl2 builds its own draw model from the DAT, `adoptionSource`);
 * what is left is what the simulation reads: the surface (the white-fallback census) and how many triangles it has (a degrade level with none is the INVALID level).
 */
export interface ParticleSubmesh {
  surface: ParticleSurface;
  /** Triangles in the fan-triangulation of the polygons that drew into this surface. */
  triangles: number;
}

/** Everything a ParticleSystem needs to draw its particles the retail way. */
export interface ParticleGfx {
  /** One entry per distinct drawable GfxObj of the chain; each is its per-surface submeshes. */
  gfxObjs: ParticleSubmesh[][];
  /**
   * The HW GfxObj's degrade chain (0x11 GfxObjDegradeInfo). Empty: one
   * level drawing gfxObjs[0] in mode 1, never degraded (no DIDDegrade).
   */
  degrades: GfxObjLOD[];
  /** Per degrade level: index into gfxObjs, −1 = INVALID_DID (draw nothing). */
  levelGfx: number[];
  /** Level-0 GfxObj sort centre (AC axes) — the viewer-distance point. */
  sortCenter: { x: number; y: number; z: number };
}

/**
 * GfxObjDegradeInfo::get_max_degrade_distance @ 0051e2d0 (via
 * CPhysicsPart::GetMaxDegradeDistance @ 0050d510, 100 m without a chain):
 * the emitter's degrade_distance — CPhysicsObj::ShouldDrawParticles @
 * 0050fe60 draws nothing while the emitter is farther than this.
 */
export function particleMaxDegradeDistance(degrades: readonly GfxObjLOD[]): number {
  const n = degrades.length;
  if (n === 0) return 100;
  const d = n > 2 ? degrades[n - 2].maxDist : degrades[0].maxDist;
  return d >= FLT_MAX ? Infinity : d;
}

/**
 * The drawable surfaces of a GfxObj, in surface-slot order: a polygon draws when it has at least three vertices, its surface slot resolved (`surfaces[slot]`) and every one of its
 * vertices exists (the rule the three geometry builder followed). `surfaces[i]` is the surface for GfxObj surface slot i: retail draws every degrade level through the level-0
 * surface array (CPhysicsPart::SetGfxObjArray @ 0050e2e0). An empty result is a level that draws nothing.
 */
export function buildParticleSubmeshes(gfxObj: GfxObj, surfaces: readonly ParticleSurface[]): ParticleSubmesh[] {
  const va = gfxObj.vertexArray;
  if (!va) return [];
  const triangles = new Map<number, number>();
  for (const poly of gfxObj.polygons) {
    const n = poly.vertexIndices.length;
    if (n < 3) continue;
    const slot = poly.posSurface;
    if (!surfaces[slot]) continue;
    let ok = true;
    for (let i = 0; i < n; i++) if (!va.vertices.get(poly.vertexIndices[i] & 0xffff)) { ok = false; break; }
    if (!ok) continue;
    triangles.set(slot, (triangles.get(slot) ?? 0) + (n - 2));
  }
  const out: ParticleSubmesh[] = [];
  for (const [slot, count] of [...triangles.entries()].sort((x, y) => x[0] - y[0])) {
    if (count === 0) continue;
    out.push({ surface: surfaces[slot], triangles: count });
  }
  return out;
}

/** FLT_MAX — the DAT's "never" distance (the INVALID level's thresholds). */
const FLT_MAX = 3.4028234663852886e38;

/**
 * A particle without DAT sprite data (a synthetic burst, or a sprite that
 * failed to resolve): one billboarded (mode 2) square with the given texture,
 * never degraded. C5c: the geometry is gone with three's draw; this is the
 * simulation's view of it (its one surface and its degrade level).
 */
export function fallbackParticleGfx(
  extent: number,
  map: object | null = null,
  additive = false,
): ParticleGfx {
  void extent; // the square's size: acgl2 sizes its own billboard from the DAT
  return {
    // Luminosity 1: saturated full-bright, as the DAT's glow surfaces are.
    gfxObjs: [[{ surface: { map, additive, color: 0xffffff, opacity: 1, alphaTest: 0, luminosity: 1 }, triangles: 2 }]],
    degrades: [{ gfxObjId: 1, degradeMode: 2, minDist: FLT_MAX, idealDist: FLT_MAX, maxDist: FLT_MAX }],
    levelGfx: [0],
    sortCenter: { x: 0, y: 0, z: 0 },
  };
}

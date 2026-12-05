/**
 * Object batch (spike, `?objbatch=1`): which server-object parts a BatchedMesh may draw in place of their own Mesh, and which
 * batch (class) each falls in. Pure: it reads three.js objects handed to it, never the world.
 *
 * The predicate is the offline probe's (tools/probe-object-batch.ts on perf/object-batch-probe, 88df5526: opaque, alphaTest 0,
 * renderOrder 0, a factory-shared material, not a doorway clip root), tightened wherever a batched draw could differ from the
 * part's own draw. Anything the batch cannot reproduce is refused here, never approximated:
 *  - the material must be a shared MeshLambertMaterial of the `object` retail kind or a MeshBasicMaterial, whose only texture
 *    slot is a plain RGBA8 DataTexture `map` with an identity UV transform (a texture scroll owns its map and a copy);
 *  - `cellobject` is refused: its part-sphere light gate reads `instanceMatrix`, which a BatchedMesh does not set (the batched
 *    draw would gate on the wrong centre);
 *  - the geometry must be exactly position/normal/uv with an index and no groups (one draw per sub-mesh, as today).
 * A refusal is a reason string; the registry counts them and the part simply keeps drawing itself.
 */
import * as THREE from 'three';
import {
  CLIP_LIST_KEY, SCRIPT_MATERIAL_KEY, SURFACE_LUMINOSITY_KEY, drawsFromDelayedList, retailLightingKindOf,
} from '../../../models/RetailLighting.js';
import { maxLayersFor } from './textureArrayGroup.js';
import { isSharedMaterial } from '../../../models/MaterialOwnership.js';
import { furnitureHooked } from '../../world/furnitureClip.js';

export type IneligibleReason =
  | 'not-mesh' | 'instanced' | 'material-array' | 'material-type' | 'transparent' | 'blending' | 'alpha-test' | 'depth-state'
  | 'stencil' | 'unshared-material' | 'cell-lighting' | 'lighting-kind' | 'script-material' | 'clip-list' | 'no-map' | 'extra-maps'
  | 'vertex-colors' | 'texture-unpackable' | 'uv-transform' | 'geometry-attributes' | 'geometry-groups' | 'geometry-draw-range'
  | 'render-order' | 'ancestor-render-order' | 'frustum-flag' | 'own-hook' | 'clip-root' | 'array-full' | 'texture-too-large' | 'array-budget' | 'program-mismatch'
  | 'inactive';

/** The texture slots a Lambert / Basic material may carry besides `map`: all must be empty. */
const OTHER_MAPS = [
  'alphaMap', 'aoMap', 'bumpMap', 'displacementMap', 'emissiveMap', 'envMap', 'lightMap', 'normalMap', 'specularMap', 'gradientMap',
] as const;

export interface MaterialVerdict {
  reason: IneligibleReason | null;
  /** Everything about the material except its map that selects a program or a uniform value: same sig => one batch material. */
  sig: string;
  map: THREE.Texture | null;
}

const materialVerdicts = new WeakMap<THREE.Material, MaterialVerdict>();
const REFUSED = (reason: IneligibleReason): MaterialVerdict => ({ reason, sig: '', map: null });

/**
 * One material's verdict, computed once (a shared material is never written; an owned copy is refused by `unshared-material`
 * whatever it holds). The cell lighting swap (setCellLighting) changes `mesh.material`, so the next frame asks again.
 */
export function materialVerdict(material: THREE.Material | THREE.Material[] | null | undefined): MaterialVerdict {
  if (!material) return REFUSED('material-type');
  if (Array.isArray(material)) return REFUSED('material-array');
  const hit = materialVerdicts.get(material);
  if (hit) return hit;
  const v = computeMaterialVerdict(material);
  // An owned material may be rewritten in place (opacity, emissive, scripts): never cache its verdict.
  if (isSharedMaterial(material)) materialVerdicts.set(material, v);
  return v;
}

function computeMaterialVerdict(m: THREE.Material): MaterialVerdict {
  const mm = m as THREE.MeshLambertMaterial & THREE.MeshBasicMaterial & { fog: boolean; flatShading: boolean };
  if (!mm.isMeshLambertMaterial && !mm.isMeshBasicMaterial) return REFUSED('material-type');
  if (!isSharedMaterial(m)) return REFUSED('unshared-material');
  if (m.transparent) return REFUSED('transparent');
  if (m.blending !== THREE.NormalBlending) return REFUSED('blending');
  if (m.alphaTest > 0) return REFUSED('alpha-test');
  if (!m.depthWrite || !m.depthTest || !m.colorWrite || !m.visible) return REFUSED('depth-state');
  if (m.stencilWrite) return REFUSED('stencil');
  if (drawsFromDelayedList(m) || m.userData?.[CLIP_LIST_KEY] === true) return REFUSED('clip-list');
  if (m.userData?.[SCRIPT_MATERIAL_KEY]) return REFUSED('script-material');
  const kind = retailLightingKindOf(m);
  if (mm.isMeshLambertMaterial && kind !== 'object') return REFUSED(kind === 'cellobject' ? 'cell-lighting' : 'lighting-kind');
  if (mm.isMeshBasicMaterial && kind !== undefined) return REFUSED('lighting-kind');
  if (mm.vertexColors) return REFUSED('vertex-colors');
  const map = mm.map;
  if (!map) return REFUSED('no-map');
  for (const k of OTHER_MAPS) if ((mm as unknown as Record<string, unknown>)[k]) return REFUSED('extra-maps');
  const sig = [
    m.type, kind ?? 'basic', m.side, mm.color.getHex(), mm.emissive ? mm.emissive.getHex() : 0, mm.emissive ? mm.emissiveIntensity : 0,
    m.opacity, mm.fog ? 1 : 0, m.toneMapped ? 1 : 0, m.dithering ? 1 : 0, m.premultipliedAlpha ? 1 : 0, mm.flatShading ? 1 : 0,
    m.polygonOffset ? `${m.polygonOffsetFactor},${m.polygonOffsetUnits}` : '-', m.forceSinglePass ? 1 : 0, m.shadowSide ?? 'n',
    JSON.stringify(m.defines ?? null), (m.userData?.[SURFACE_LUMINOSITY_KEY] as number | undefined) ?? 0,
  ].join('|');
  return { reason: null, sig, map };
}

export interface TextureVerdict {
  reason: IneligibleReason | null;
  /** Textures with equal keys can share one texture array (every layer one image of exactly this size, format and sampler). */
  groupKey: string;
  width: number;
  height: number;
  data: Uint8Array | null;
}

const TEX_REFUSED = (reason: IneligibleReason): TextureVerdict => ({ reason, groupKey: '', width: 0, height: 0, data: null });

/** Whether `tex` is a plain RGBA8 data texture a texture array layer can hold byte for byte, and its group. */
export function textureVerdict(tex: THREE.Texture): TextureVerdict {
  const img = tex.image as { width?: number; height?: number; data?: unknown } | null;
  const data = img?.data;
  const w = img?.width ?? 0, h = img?.height ?? 0;
  if (!(tex as THREE.Texture & { isDataTexture?: boolean }).isDataTexture || !w || !h || !ArrayBuffer.isView(data) || (data as ArrayBufferView).constructor !== Uint8Array) return TEX_REFUSED('texture-unpackable');
  if ((data as Uint8Array).length !== w * h * 4 || tex.format !== THREE.RGBAFormat || tex.type !== THREE.UnsignedByteType) return TEX_REFUSED('texture-unpackable');
  if (tex.flipY || tex.premultiplyAlpha || tex.mipmaps.length > 0 || tex.internalFormat !== null) return TEX_REFUSED('texture-unpackable');
  if (tex.channel !== 0 || tex.offset.x !== 0 || tex.offset.y !== 0 || tex.repeat.x !== 1 || tex.repeat.y !== 1 || tex.rotation !== 0
    || tex.center.x !== 0 || tex.center.y !== 0) return TEX_REFUSED('uv-transform');
  if (maxLayersFor(w, h) < 1) return TEX_REFUSED('texture-too-large');
  const groupKey = `${w}x${h}|wrap${tex.wrapS},${tex.wrapT}|${tex.colorSpace}|min${tex.minFilter}|mag${tex.magFilter}|an${tex.anisotropy}|mips${tex.generateMipmaps ? 1 : 0}`;
  return { reason: null, groupKey, width: w, height: h, data: data as Uint8Array };
}

export interface GeometryVerdict {
  reason: IneligibleReason | null;
  /** Geometries with equal sigs have the attribute layout one BatchedMesh holds. */
  sig: string;
}

/** position(3) / normal(3) / uv(2) Float32, indexed, no groups, no draw range, no morph targets. */
export function geometryVerdict(g: THREE.BufferGeometry): GeometryVerdict {
  const names = Object.keys(g.attributes);
  type Attr = THREE.BufferAttribute & { isInterleavedBufferAttribute?: boolean };
  const p = g.attributes.position as Attr | undefined;
  const n = g.attributes.normal as Attr | undefined;
  const u = g.attributes.uv as Attr | undefined;
  const idx = g.index;
  if (names.length !== 3 || !p || !n || !u || !idx || p.isInterleavedBufferAttribute || n.isInterleavedBufferAttribute || u.isInterleavedBufferAttribute
    || p.itemSize !== 3 || n.itemSize !== 3 || u.itemSize !== 2 || p.normalized || n.normalized || u.normalized
    || !(p.array instanceof Float32Array) || !(n.array instanceof Float32Array) || !(u.array instanceof Float32Array)
    || !(idx.array instanceof Uint16Array || idx.array instanceof Uint32Array)
    || Object.keys(g.morphAttributes).length > 0) return { reason: 'geometry-attributes', sig: '' };
  if (g.groups.length > 0) return { reason: 'geometry-groups', sig: '' };
  if (g.drawRange.start !== 0 || g.drawRange.count !== Infinity) return { reason: 'geometry-draw-range', sig: '' };
  return { reason: null, sig: `p3n3u2|${idx.array instanceof Uint16Array ? 'i16' : 'i32'}` };
}

/** What the walk knows about the mesh's place in its tree. */
export interface MeshContext {
  /** The server object's root stands in a cell held to the doorway punch this frame (objectClip.ts). */
  clipped: boolean;
  /** Every Group above the mesh (up to the root) has renderOrder 0 (three sorts a mesh under a Group by the Group's order first). */
  groupOrderOk: boolean;
}

/** The mesh-level refusals (everything but material, texture and geometry), or null. */
export function meshReason(mesh: THREE.Mesh, ctx: MeshContext): IneligibleReason | null {
  const m = mesh as THREE.Mesh & { isInstancedMesh?: boolean; isSkinnedMesh?: boolean; isBatchedMesh?: boolean };
  if (!m.isMesh) return 'not-mesh';
  if (m.isInstancedMesh || m.isSkinnedMesh || m.isBatchedMesh) return 'instanced';
  if (mesh.renderOrder !== 0) return 'render-order';
  if (!ctx.groupOrderOk) return 'ancestor-render-order';
  if (!mesh.frustumCulled) return 'frustum-flag';
  if (ctx.clipped) return 'clip-root';
  // A per-draw hook (the doorway clip's stencil swap, a clip-map shadow hook) cannot run for a batched instance. The clip's own
  // hook is inert for a root that is not clipped this frame (it reads the cell at draw time), so only that one is tolerated.
  const own = Object.prototype.hasOwnProperty;
  if ((own.call(mesh, 'onBeforeRender') || own.call(mesh, 'onAfterRender')) && !furnitureHooked(mesh)) return 'own-hook';
  return null;
}

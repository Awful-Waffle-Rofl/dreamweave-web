/**
 * Fixtures for the @ac/world-geom resolveSetupParts golden test (tests/verify-world-geom-setup-parts.ts) and its generator
 * (tools/wg-setupparts-golden-gen.ts).
 *
 * The question the carved function answers: for a Setup, a placement, an ObjDesc's overrides and the degrade system, what
 * does SetupModelRenderer.buildSetupMesh do with each part - which GfxObj, which per-part texture overrides, built or elided,
 * where it is posed. The old answer is read off the renderer's own output: a SetupModelRenderer over a spy ModelRenderer
 * (it records createMesh's arguments and returns an empty group), then every `part_N` node (or dormant record) it left on
 * the built group, written as one text line per part. The same line writer runs over resolveSetupParts' result, so one
 * golden covers the renderer and the carved function.
 *
 * This file imports nothing from the carve: it must run at the pre-carve commit.
 */
import { createHash } from 'node:crypto';
import * as THREE from 'three';
import type { DatDatabase } from '../../packages/dat-parser/src/DatDatabase.js';
import { DatReader } from '../../packages/dat-parser/src/DatReader.js';
import { ClothingTable } from '../../packages/dat-parser/src/file-types/ClothingTable.js';
import { SetupModelRenderer } from '../../packages/renderer/src/models/SetupModelRenderer.js';
import { elidedPartOf } from '../../packages/renderer/src/models/ElidedParts.js';
import { getPartPlacements } from '../../packages/renderer/src/models/SetupModelGroup.js';
import { canon } from './worldGeomGolden.js';

export const PLACEHOLDER = 0x010001ec;
export const BODY_PART = 0x0100004e;
export const PALETTE_COLORS = [0xff0a0b0c, 0xff102030, 0xff808080];

const hex = (n: number): string => (n >>> 0).toString(16);

/** What a built setup is asked for. */
export interface Variant {
  name: string;
  placementKey: number;
  partChanges?: Map<number, number>;
  perPartTextureOverrides?: Map<number, Map<number, number>>;
  paletteColors?: number[];
  buildingPass: boolean;
  oneProgram: boolean;
  elideNeverDrawn: boolean;
  /** false: no DegradeLod is wired (SetupModelRenderer.setDegradeLod(null)). */
  withLod: boolean;
}

/** The degrade surface SetupModelRenderer uses: the real DegradeLod, or a hand-written one. */
export interface LodLike {
  neverDrawn(gfxObjId: number): boolean;
  chainFor(gfxObjId: number): { infoId: number; levelIds: number[] } | null;
  attachPart(part: THREE.Object3D, gfxObjId: number, build: (levelId: number, level: number) => THREE.Object3D | null): boolean;
  readonly partCount: number;
}

export function chainText(c: { infoId: number; levelIds: number[] } | null | undefined): string {
  return c ? `${hex(c.infoId)}:${c.levelIds.map(hex).join('.')}` : '-';
}

/** Texture overrides as text: `-` when none, else the entries in insertion order. */
export function texText(m: Map<number, number> | undefined): string {
  return m ? `${[...m].map(([k, v]) => `${hex(k)}>${hex(v)}`).join(',')}` : '-';
}

/** The pose retail's AC Z-up to three Y-up swap gives a placement frame and default scale (SetupModelRenderer.poseSetupPart). */
export interface Posed { pos: number[]; quat: number[]; scale: number[] }

/** One part's line. `built` parts carry their texture overrides; a dormant one never sees them. */
export function partLine(
  index: number, gfxObjId: number, built: boolean, tex: Map<number, number> | undefined, posed: Posed,
  chain: { infoId: number; levelIds: number[] } | null | undefined, flags: string,
): string {
  return [index, hex(gfxObjId), built ? 'B' : 'E', built ? texText(tex) : '-', canon(posed.pos), canon(posed.quat), canon(posed.scale), chainText(chain), built ? flags : '-'].join('|');
}

export function flagsText(buildingPass: boolean, oneProgram: boolean, hasPalette: boolean): string {
  return `${buildingPass ? 1 : 0}${oneProgram ? 1 : 0}${hasPalette ? 'p' : '-'}`;
}

/** The pose a result's frame and scale give, by the same maths as poseSetupPart (three.js `set` keeps the sign of zero). */
export function poseOf(frame: { origin: { x: number; y: number; z: number }; orientation: { w: number; x: number; y: number; z: number } }, scale: { x: number; y: number; z: number } | undefined): Posed {
  return {
    pos: [frame.origin.x, frame.origin.z, frame.origin.y],
    quat: [-frame.orientation.x, -frame.orientation.z, -frame.orientation.y, frame.orientation.w],
    scale: scale ? [scale.x, scale.z, scale.y] : [1, 1, 1],
  };
}

/** Lines written from a resolveSetupParts-shaped result (plain data, so this file does not import the carve). */
export function linesFromResolved(
  parts: ReadonlyArray<{ partIndex: number; gfxObjId: number; texOverrides: Map<number, number> | undefined; elided: boolean; chain: { infoId: number; levelIds: number[] } | null; frame: Parameters<typeof poseOf>[0]; scale: Parameters<typeof poseOf>[1] }>,
  v: Pick<Variant, 'buildingPass' | 'oneProgram' | 'paletteColors'>,
): string[] {
  return parts.map((p) => partLine(p.partIndex, p.gfxObjId, !p.elided, p.texOverrides, poseOf(p.frame, p.scale), p.chain, flagsText(v.buildingPass, v.oneProgram, v.paletteColors !== undefined)));
}

/** A ModelRenderer stand-in: every createMesh returns an empty group stamped with the arguments it got. */
class SpyModel {
  createMesh(gfxObjId: number, tex?: Map<number, number>, pal?: number[], buildingPass = false, oneProgram = false): THREE.Group {
    const g = new THREE.Group();
    g.userData.spy = { gfxObjId, tex, pal, buildingPass, oneProgram };
    return g;
  }
}

/** Build `setupId` through the OLD-or-NEW SetupModelRenderer and write one line per part (ascending part index), plus the lod's part count. */
export function linesViaRenderer(portal: DatDatabase | null, setupId: number, setup: unknown | null, lod: LodLike | null, v: Variant): string[] {
  const smr = new SetupModelRenderer((portal ?? { getFileData: () => null }) as DatDatabase, new SpyModel() as never);
  if (setup) (smr as unknown as { setupCache: Map<number, unknown> }).setupCache.set(setupId, setup);
  smr.setDegradeLod(v.withLod ? (lod as never) : null);
  const before = lod?.partCount ?? 0;
  const group = smr.createSetupMeshWithOverrides(setupId, v.placementKey, v.partChanges, v.perPartTextureOverrides, v.paletteColors, v.buildingPass, v.oneProgram, v.elideNeverDrawn);
  if (!group) return ['null'];
  const rows: Array<[number, string]> = [];
  const chainOf = (gfx: number): { infoId: number; levelIds: number[] } | null => (v.withLod && lod ? lod.chainFor(gfx) : null);
  for (const child of group.children) {
    const index = Number(/^part_(\d+)$/.exec(child.name)![1]);
    const spy = child.userData.spy as { gfxObjId: number; tex?: Map<number, number>; pal?: number[]; buildingPass: boolean; oneProgram: boolean };
    const gfx = child.userData.gfxObjId as number;
    rows.push([index, partLine(index, gfx, true, spy.tex,
      { pos: [child.position.x, child.position.y, child.position.z], quat: [child.quaternion.x, child.quaternion.y, child.quaternion.z, child.quaternion.w], scale: [child.scale.x, child.scale.y, child.scale.z] },
      chainOf(gfx), flagsText(spy.buildingPass, spy.oneProgram, spy.pal !== undefined))]);
  }
  // A dormant part keeps only its index and GfxObj now (C1b-3c: no node, no pose of its own): the row's pose is the Setup's placement for it, which is what the old record held.
  const loaded = (smr as unknown as { loadSetupModel(id: number): Parameters<typeof getPartPlacements>[0] | null }).loadSetupModel(setupId)!;
  const placements = new Map(getPartPlacements(loaded, v.placementKey).map((pl) => [pl.partIndex, pl]));
  for (let i = 0; i < loaded.parts.length; i++) {
    const rec = elidedPartOf(group, i);
    if (!rec) continue;
    const pl = placements.get(i)!;
    rows.push([i, partLine(i, rec.gfxObjId, false, undefined, poseOf(pl.frame, pl.scale), chainOf(rec.gfxObjId), '-')]);
  }
  rows.sort((a, b) => a[0] - b[0]);
  const lines = rows.map((r) => r[1]);
  lines.push(`lod-attached=${(lod?.partCount ?? 0) - before}`);
  return lines;
}

export function digestLines(lines: readonly string[]): string {
  return createHash('sha256').update(lines.join('\n')).digest('hex').slice(0, 32);
}

/** `n parts, B built, E elided [indices]` - a readable pin beside each digest. */
export function summaryOf(lines: readonly string[]): string {
  const parts = lines.filter((l) => !l.startsWith('lod-attached') && l !== 'null');
  const elided = parts.filter((l) => l.split('|')[2] === 'E').map((l) => l.split('|')[0]);
  return `${parts.length} parts, ${parts.length - elided.length} built, ${elided.length} elided [${elided.join(',')}]; ${lines[lines.length - 1]}`;
}

/** The variants every real Setup is built with. Overrides come from `clothing` (real ClothingTable effects) when it has any. */
export function realVariants(partCount: number, clothing: Array<{ partChanges: Map<number, number>; perPartTex: Map<number, Map<number, number>> }>): Variant[] {
  const base = { buildingPass: false, oneProgram: true, elideNeverDrawn: true, withLod: true } as const;
  const out: Variant[] = [
    { name: 'resting', placementKey: 0x65, ...base },
    { name: 'resting-no-elide', placementKey: 0x65, ...base, elideNeverDrawn: false },
    { name: 'resting-no-lod', placementKey: 0x65, ...base, withLod: false },
    { name: 'default-placement', placementKey: 0, ...base },
    { name: 'building-pass', placementKey: 0x65, ...base, buildingPass: true, oneProgram: false },
    // An appearance swap: part 0 becomes the never-drawn placeholder, the last part a real body part.
    { name: 'swap', placementKey: 0x65, ...base, partChanges: new Map([[0, PLACEHOLDER], [partCount - 1, BODY_PART]]) },
  ];
  clothing.forEach((c, i) => {
    out.push({ name: `clothing${i + 1}`, placementKey: 0x65, ...base, partChanges: c.partChanges, perPartTextureOverrides: c.perPartTex, paletteColors: PALETTE_COLORS });
    out.push({ name: `clothing${i + 1}-no-elide`, placementKey: 0x65, ...base, elideNeverDrawn: false, partChanges: c.partChanges, perPartTextureOverrides: c.perPartTex, paletteColors: PALETTE_COLORS });
  });
  return out;
}

/** An ObjDesc the way ACE builds a worn one: the ClothingTable's base effect for this Setup (part model swaps and per-part texture swaps). */
export function objDescFromClothing(portal: DatDatabase, tableId: number, setupId: number): { partChanges: Map<number, number>; perPartTex: Map<number, Map<number, number>> } | null {
  const data = portal.getFileData(tableId);
  if (!data) return null;
  const effect = new ClothingTable(new DatReader(data)).clothingBaseEffects.get(setupId);
  if (!effect) return null;
  const partChanges = new Map<number, number>();
  const perPartTex = new Map<number, Map<number, number>>();
  for (const o of effect.cloObjectEffects) {
    partChanges.set(o.index, o.modelId);
    if (o.cloTextureEffects.length > 0) perPartTex.set(o.index, new Map(o.cloTextureEffects.map((t) => [t.oldTexture, t.newTexture])));
  }
  return { partChanges, perPartTex };
}

// ---------------------------------------------------------------- synthetic (dat-free) Setups

type V3 = { x: number; y: number; z: number };
type Q4 = { w: number; x: number; y: number; z: number };
const fr = (o: V3, q: Q4 = { w: 1, x: 0, y: 0, z: 0 }) => ({ origin: o, orientation: q });
const S = Math.SQRT1_2;

export interface FakeSetup {
  parts: number[];
  parentIndex: number[];
  defaultScale: V3[];
  placementFrames: Map<number, { frames: unknown[]; hooks: unknown[] }>;
  holdingLocations: Map<number, { partId: number; frame: unknown }>;
  connectionPoints: Map<number, { partId: number; frame: unknown }>;
}

/** Real GfxObj ids stand in as plain numbers: the fake lod below decides which never draw. */
export const SYNTH_NEVER = new Set([0x01000011, 0x01000012, 0x01000013, 0x01000014]);

export interface SynthCase { name: string; id: number; setup: FakeSetup; variants: Variant[] }

function fakeSetup(partIds: number[], resting: unknown[], opts: { scale?: boolean; parents?: boolean; hold?: number[]; conn?: number[]; defaultFrames?: unknown[] } = {}): FakeSetup {
  const placementFrames = new Map<number, { frames: unknown[]; hooks: unknown[] }>([[0x65, { frames: resting, hooks: [] }]]);
  if (opts.defaultFrames) placementFrames.set(0, { frames: opts.defaultFrames, hooks: [] });
  return {
    parts: partIds,
    parentIndex: opts.parents ? partIds.map((_, i) => (i === 0 ? 0xffffffff : 0)) : [],
    defaultScale: opts.scale ? partIds.map((_, i) => ({ x: 1 + i * 0.125, y: 2 - i * 0.0625, z: i === 2 ? 0.5 : 1 })) : [],
    placementFrames,
    holdingLocations: new Map((opts.hold ?? []).map((p, i) => [i + 1, { partId: p, frame: fr({ x: 0, y: 0, z: 0 }) }])),
    connectionPoints: new Map((opts.conn ?? []).map((p, i) => [i + 1, { partId: p, frame: fr({ x: 0, y: 0, z: 0 }) }])),
  };
}

const NEVER = [0x01000011, 0x01000012, 0x01000013, 0x01000014];
const REAL = [0x01000001, 0x01000002, 0x01000003];

/** Placement frames with non-trivial poses, a -0 origin and non-unit quaternions (the maths must reproduce bit for bit). */
function frames(n: number, salt: number): unknown[] {
  return Array.from({ length: n }, (_, i) => fr(
    { x: i === 1 ? -0 : (i + salt) * 0.37 - 1.1, y: (i * 1.3) / 7 + salt, z: i === 3 ? 0 : 0.1 * i * i - 0.2 * salt },
    i % 2 === 0 ? { w: S, x: S, y: 0, z: 0 } : { w: 0.5, x: 0.5, y: -0.5, z: 0.5 + i * 1e-3 },
  ));
}

function synthVariants(partCount: number, swapTo: number, swapFrom: number): Variant[] {
  const base = { buildingPass: false, oneProgram: true, withLod: true } as const;
  // Per-part texture changes on parts 0 and 2 (real parts in every case below, so they reach createMesh) and on the last part.
  const tex = new Map<number, Map<number, number>>([[0, new Map([[0x05000001, 0x05000002]])], [2, new Map([[0x05000003, 0x05000004], [0x05000005, 0x05000006]])], [partCount - 1, new Map([[0x05000007, 0x05000008]])]]);
  return [
    { name: 'elide', placementKey: 0x65, ...base, elideNeverDrawn: true },
    { name: 'no-elide', placementKey: 0x65, ...base, elideNeverDrawn: false },
    { name: 'no-lod', placementKey: 0x65, ...base, elideNeverDrawn: true, withLod: false },
    { name: 'missing-key-falls-back', placementKey: 0x99, ...base, elideNeverDrawn: true },
    { name: 'building-pass', placementKey: 0x65, ...base, buildingPass: true, oneProgram: false, elideNeverDrawn: true },
    { name: 'swap', placementKey: 0x65, ...base, elideNeverDrawn: true, partChanges: new Map([[0, swapFrom], [1, swapTo]]) },
    { name: 'tex+palette', placementKey: 0x65, ...base, elideNeverDrawn: true, perPartTextureOverrides: tex, paletteColors: PALETTE_COLORS },
    { name: 'tex+palette+swap', placementKey: 0x65, ...base, elideNeverDrawn: true, partChanges: new Map([[1, swapTo]]), perPartTextureOverrides: tex, paletteColors: PALETTE_COLORS },
  ];
}

export function syntheticCases(): SynthCase[] {
  const out: SynthCase[] = [];
  // Parts: 0 real, 1 never-drawn, 2 real, 3 never-drawn, 4 real, 5 never-drawn.
  const mixed = [REAL[0], NEVER[0], REAL[1], NEVER[1], REAL[2], NEVER[2]];
  out.push({ name: 'synth-mixed', id: 0x02ff0001, setup: fakeSetup(mixed, frames(6, 1), { scale: true, parents: true, defaultFrames: frames(6, 2) }), variants: synthVariants(6, REAL[0], NEVER[3]) });
  // Anchors: a holding location on part 1 and a connection point on part 5 keep those never-drawn parts; part 3 is elided.
  out.push({ name: 'synth-anchored', id: 0x02ff0002, setup: fakeSetup(mixed, frames(6, 3), { hold: [1], conn: [5] }), variants: synthVariants(6, REAL[0], NEVER[3]) });
  // Every part never drawn, one anchored: the lone survivor is the anchored part.
  out.push({ name: 'synth-all-never', id: 0x02ff0003, setup: fakeSetup([NEVER[0], NEVER[1], NEVER[2], NEVER[3]], frames(4, 4), { hold: [2] }), variants: synthVariants(4, REAL[0], NEVER[3]) });
  // No placement frames at all: identity poses.
  out.push({ name: 'synth-no-frames', id: 0x02ff0004, setup: { ...fakeSetup([REAL[0], NEVER[0], REAL[1]], []), placementFrames: new Map() }, variants: synthVariants(3, REAL[2], NEVER[1]) });
  // Resting frames shorter than the part list (the missing tail falls back to identity), scale on a subset.
  out.push({ name: 'synth-short-frames', id: 0x02ff0005, setup: fakeSetup([REAL[0], REAL[1], NEVER[0], REAL[2], NEVER[1]], frames(3, 5), { scale: true }), variants: synthVariants(5, REAL[0], NEVER[3]) });
  return out;
}

/** A hand-written lod: neverDrawn from SYNTH_NEVER, a deterministic chain for the GfxObjs that have one, a part counter. */
export class FakeLod implements LodLike {
  private n = 0;
  neverDrawn(gfxObjId: number): boolean { return SYNTH_NEVER.has(gfxObjId); }
  chainFor(gfxObjId: number): { infoId: number; levelIds: number[] } | null {
    return gfxObjId === REAL[0] || SYNTH_NEVER.has(gfxObjId) ? { infoId: 0x11000000 + (gfxObjId & 0xffff), levelIds: [gfxObjId, 0xffffffff, gfxObjId + 0x100] } : null;
  }
  attachPart(): boolean { this.n++; return true; }
  get partCount(): number { return this.n; }
}

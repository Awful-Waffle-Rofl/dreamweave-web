/**
 * PERF candidate 3 (`?oneprog=`) - real Setups: the one-program build must draw each part's base triangles in the
 * order the old build did, on BOTH material paths.
 *
 * three sorts opaque draws by renderOrder, then material id. On the override path (a texture or palette override)
 * every getMaterial call makes a fresh material, so ids follow the build's group order. With no override, materials
 * come from MaterialFactory's shared cache and their ids follow creation history across every object built so far,
 * so a converted sub-mesh's new material id and a merge reorder coplanar layers (code review of 6c847360: 17 of 160
 * real Setups from a cold factory, 32 warm, e.g. Setup 0x02000614 / GfxObj 0x01001895). The build therefore leaves an
 * un-overridden part alone.
 *
 * Each arm gets its own factory, warmed with the same other Setups first (the same switch value), then builds the
 * target Setups through the real SetupModelRenderer.createSetupMeshWithOverrides, and its per-part base-triangle
 * sequences (reversed copies left out, sub-meshes sorted as three sorts them) are compared with the switch off.
 * Skipped without the dats (ACJS_DAT_DIR).
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import * as THREE from 'three';
import type { DatDatabase } from '../packages/dat-parser/src/DatDatabase.js';
import { MaterialFactory } from '../packages/renderer/src/models/MaterialFactory.js';
import { ModelRenderer } from '../packages/renderer/src/models/ModelRenderer.js';
import { SetupModelRenderer } from '../packages/renderer/src/models/SetupModelRenderer.js';
import { TextureManager } from '../packages/renderer/src/models/TextureManager.js';
import { PLACEMENT_RESTING } from '../packages/renderer/src/models/SetupModelGroup.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';

const REPO = resolve(__dirname, '..');
type M = THREE.Mesh<THREE.BufferGeometry, THREE.Material>;
const matId = (m: THREE.Material): number => (m as unknown as { id: number }).id;
const palette = Array.from({ length: 2048 }, (_, i) => (i * 2654435761 + 7) >>> 0);

/** Setups to build: the town fixture's, the code review's repro, and an even spread of the dat's own. */
function pickSetups(portal: DatDatabase): { targets: number[]; warm: number[] } {
  const fx = JSON.parse(gunzipSync(readFileSync(resolve(REPO, 'tests/fixtures/draw-census/a9b4-objects.json.gz'))).toString('utf8')) as { objects: Array<{ setupId: number }> };
  const fromTown = [...new Set(fx.objects.map((o) => o.setupId))];
  const all = portal.listFileIds(0x02).sort((a, b) => a - b);
  const spread = all.filter((_, i) => i % Math.max(1, Math.floor(all.length / 36)) === 0);
  const targets = [...new Set([0x02000614, 0x02000001, ...fromTown, ...spread])].filter((id) => all.includes(id)).slice(0, 56);
  const warm = all.filter((_, i) => i % 29 === 7).filter((id) => !targets.includes(id)).slice(0, 24);
  return { targets, warm };
}

interface Arm { seqs: Map<number, string[][]>; converted: number; meshes: number }

/** `cold`: every target Setup gets a factory of its own (nothing built before it); otherwise one factory, warmed first. */
function runArm(portal: DatDatabase, oneProgram: boolean, override: boolean, setups: { targets: number[]; warm: number[] }, cold: boolean): Arm {
  const fresh = (): { model: ModelRenderer; build: (id: number) => THREE.Group | null } => {
    const mf = new MaterialFactory(portal, new TextureManager(portal));
    const model = new ModelRenderer(portal, mf);
    const smr = new SetupModelRenderer(portal, model);
    return { model, build: (id) => smr.createSetupMeshWithOverrides(id, PLACEMENT_RESTING, undefined, undefined, override ? palette : undefined, false, oneProgram) };
  };
  let rig = fresh();
  // warm: other Setups, then the targets themselves in reverse, so the cache holds every material in another creation order
  if (!cold) for (const id of [...setups.warm, ...[...setups.targets].reverse()]) rig.build(id);
  const seqs = new Map<number, string[][]>();
  let converted = 0, meshes = 0;
  for (const id of setups.targets) {
    if (cold) rig = fresh();
    const { model } = rig;
    const root = rig.build(id);
    if (!root) continue;
    const parts: string[][] = [];
    for (const part of root.children as THREE.Group[]) {
      const baseVertices = (model.getGeometry(part.userData.gfxObjId as number)?.positions.length ?? 0) / 3;
      const subs = (part.children as M[]).map((m, i) => ({ m, i }));
      subs.sort((a, b) => a.m.renderOrder - b.m.renderOrder || matId(a.m.material) - matId(b.m.material) || a.i - b.i);
      const seq: string[] = [];
      for (const { m } of subs) {
        meshes++;
        if (m.userData.oneProgramConverted) converted++;
        const idx = m.geometry.index!.array;
        for (let i = 0; i < idx.length; i += 3) {
          if (idx[i] < baseVertices && idx[i + 1] < baseVertices && idx[i + 2] < baseVertices) seq.push(`${m.userData.surfaceId}:${idx[i]},${idx[i + 1]},${idx[i + 2]}`);
        }
      }
      parts.push(seq);
    }
    seqs.set(id, parts);
  }
  return { seqs, converted, meshes };
}

/** One GfxObj's drawn base triangles, as drawnBaseTriangles in the synthetic tests. */
function gfxSequence(model: ModelRenderer, gfxObjId: number, oneProgram: boolean, override: boolean): { seq: string[]; converted: number } {
  const g = model.createMesh(gfxObjId, undefined, override ? palette : undefined, false, oneProgram)!;
  const base = (model.getGeometry(gfxObjId)?.positions.length ?? 0) / 3;
  const subs = (g.children as M[]).map((m, i) => ({ m, i }));
  subs.sort((a, b) => a.m.renderOrder - b.m.renderOrder || matId(a.m.material) - matId(b.m.material) || a.i - b.i);
  const seq = subs.flatMap(({ m }) => {
    const idx = m.geometry.index!.array;
    const out: string[] = [];
    for (let i = 0; i < idx.length; i += 3) if (idx[i] < base && idx[i + 1] < base && idx[i + 2] < base) out.push(`${m.userData.surfaceId.toString(16)}:${idx[i]},${idx[i + 1]},${idx[i + 2]}`);
    return out;
  });
  return { seq, converted: g.children.filter((c) => c.userData.oneProgramConverted).length };
}

describe.skipIf(!existsSync(DAT_PATHS.portal))('one-program build draws real Setups in the old order', () => {
  let portal: DatDatabase;
  let setups: { targets: number[]; warm: number[] };
  beforeAll(() => { portal = openDat(DAT_PATHS.portal); setups = pickSetups(portal); });

  const compare = (override: boolean, cold = false): { off: Arm; on: Arm; reordered: number[] } => {
    const off = runArm(portal, false, override, setups, cold);
    const on = runArm(portal, true, override, setups, cold);
    const reordered = setups.targets.filter((id) => JSON.stringify(on.seqs.get(id)) !== JSON.stringify(off.seqs.get(id)));
    return { off, on, reordered };
  };

  it('GfxObj 0x01001895 (Setup 0x02000614: surface 0x08000208 one-sided and double-sided) keeps its order when another object cached the surface first', () => {
    const arm = (oneProgram: boolean, override: boolean) => {
      const mf = new MaterialFactory(portal, new TextureManager(portal));
      const model = new ModelRenderer(portal, mf);
      // another object already made the surface's one-sided materials (cached): the history that moves a merged sub-mesh's id
      for (const clamp of [false, true]) mf.getMaterial(0x08000208, undefined, undefined, undefined, true, clamp);
      return gfxSequence(model, 0x01001895, oneProgram, override);
    };
    // override path: fresh materials, the order is the group order whatever the cache holds, and the double-sided group converts
    const offO = arm(false, true), onO = arm(true, true);
    expect(onO.seq).toEqual(offO.seq);
    expect(onO.converted).toBeGreaterThan(0);
    // cached path: the same history; nothing converts, so the old order stands (and it is not the group order)
    const off = arm(false, false), on = arm(true, false);
    expect(on.seq).toEqual(off.seq);
    expect(on.converted).toBe(0);
    expect(off.seq[0].startsWith('8000208:')).toBe(true);
  });

  it('the override path: no Setup reorders, and the switch really converts parts', () => {
    expect(setups.targets.length).toBeGreaterThanOrEqual(30);
    const { off, on, reordered } = compare(true);
    expect(off.seqs.size).toBe(on.seqs.size);
    expect(reordered.map((id) => id.toString(16))).toEqual([]);
    expect(on.converted).toBeGreaterThan(0);
  }, 240_000);

  it('the cached path, a cold factory per Setup: no Setup reorders, because nothing converts', () => {
    const { off, on, reordered } = compare(false, true);
    expect(reordered.map((id) => id.toString(16))).toEqual([]);
    expect(on.converted).toBe(0);
    expect(on.meshes).toBe(off.meshes);
  }, 240_000);

  it('the override path, a cold factory per Setup: no Setup reorders', () => {
    const { reordered } = compare(true, true);
    expect(reordered.map((id) => id.toString(16))).toEqual([]);
  }, 240_000);

  it('the cached path (no override, factory warmed): no Setup reorders, because nothing converts', () => {
    const { off, on, reordered } = compare(false);
    expect(off.seqs.size).toBe(on.seqs.size);
    expect(reordered.map((id) => id.toString(16))).toEqual([]);
    expect(on.converted).toBe(0);
    expect(on.meshes).toBe(off.meshes);
  }, 240_000);
});

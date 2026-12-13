/**
 * H13 (acgl2 M5): the object batch hides a class's BatchedMesh while none of its instances is shown (`hideEmpty`, `?acgl2batchempty`, default ON, `=0` turns it off). Pinned against the real
 * registry on a real scene: every root of a class skipped -> its BatchedMesh is not visible (three draws nothing for it); one root shown -> visible; a reveal puts it
 * back the SAME frame even when the gate has turned off since the sweep; the gate off leaves today's behaviour (a class with parts stays visible); the knob parses.
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { applyRetailLighting } from '../packages/renderer/src/models/RetailLighting.ts';
import { markSharedMaterial } from '../packages/renderer/src/models/MaterialOwnership.ts';
import { ObjectBatchRegistry } from '../packages/renderer/src/dreamweave/perf/objectBatch/ObjectBatchRegistry.ts';
import { objectKnobsFromSearch } from '../packages/renderer/src/dreamweave/acgl2/switch.ts';
import { ARM_SPECS, EMPTY_PROOF_JS, EMPTY_PROOF_SETTLE_CAP, armSpec, chunkTaskJs, emptyProofFailures, emptyProofNotJudged } from '../tools/lib/acgl2-ab-lib.ts';

const made: ObjectBatchRegistry[] = [];
afterEach(() => { while (made.length) made.pop()!.dispose(); });

function material(): THREE.MeshLambertMaterial {
  const tex = new THREE.DataTexture(new Uint8Array(16 * 16 * 4).fill(200), 16, 16, THREE.RGBAFormat);
  tex.colorSpace = THREE.SRGBColorSpace; tex.needsUpdate = true;
  const m = new THREE.MeshLambertMaterial({ map: tex });
  applyRetailLighting(m, 'object');
  return markSharedMaterial(m);
}

function rig(skip: (root: THREE.Object3D) => boolean, hideEmpty: (() => boolean) | undefined) {
  const scene = new THREE.Scene();
  const roots: Array<{ mesh: THREE.Object3D }> = [];
  const registry = new ObjectBatchRegistry({ scene, roots: () => roots, isActive: () => true, skipRoot: skip, hideEmpty });
  made.push(registry);
  const mat = material();
  const add = (): { root: THREE.Group; mesh: THREE.Mesh } => {
    const g = new THREE.BoxGeometry(1, 1, 1); g.clearGroups();
    const mesh = new THREE.Mesh(g, mat);
    const root = new THREE.Group(); const part = new THREE.Group(); part.add(mesh); root.add(part); scene.add(root);
    roots.push({ mesh: root }); root.updateMatrixWorld(true);
    return { root, mesh };
  };
  const batchOf = (m: THREE.Mesh): THREE.BatchedMesh => registry.instanceOf(m)!.batch;
  return { registry, add, batchOf };
}

describe('object batch: hideEmpty', () => {
  it('a class whose roots are all skipped is hidden; one shown root keeps it visible; a reveal brings it back the same frame', () => {
    const skipSet = new Set<THREE.Object3D>();
    const r = rig((root) => skipSet.has(root), () => true);
    const a = r.add(), b = r.add();
    r.registry.beginFrame();
    const batch = r.batchOf(a.mesh);
    expect(batch.visible).toBe(true); // both shown
    skipSet.add(a.root);
    r.registry.beginFrame();
    expect(batch.visible).toBe(true); // b is still shown
    skipSet.add(b.root);
    r.registry.beginFrame();
    expect(batch.visible).toBe(false); // nothing shown: no empty draw
    r.registry.revealSkipped((root) => root === a.root); // acgl2 kept a, did not draw b
    expect(batch.visible).toBe(true);
    r.registry.revealSkipped(() => false);
    expect(batch.visible).toBe(true);
  });

  it('with the gate off, or absent, a class with parts stays visible while empty (today\'s behaviour)', () => {
    for (const gate of [() => false, undefined]) {
      const skipSet = new Set<THREE.Object3D>();
      const r = rig((root) => skipSet.has(root), gate);
      const a = r.add();
      r.registry.beginFrame();
      const batch = r.batchOf(a.mesh);
      skipSet.add(a.root);
      r.registry.beginFrame();
      expect(batch.visible).toBe(true);
    }
  });

  it('the gate turning off between the sweep and the reveal still shows a revealed class', () => {
    let on = true;
    const skipSet = new Set<THREE.Object3D>();
    const r = rig((root) => skipSet.has(root), () => on);
    const a = r.add();
    r.registry.beginFrame();
    const batch = r.batchOf(a.mesh);
    skipSet.add(a.root);
    r.registry.beginFrame();
    expect(batch.visible).toBe(false);
    on = false; // the host fell back to a three-only frame after the sweep
    r.registry.revealSkipped(() => false);
    expect(batch.visible).toBe(true);
    const i = r.registry.instanceOf(a.mesh)!;
    expect(i.batch.getVisibleAt(i.id)).toBe(true);
  });

  it('a throwing gate counts as off', () => {
    const skipSet = new Set<THREE.Object3D>();
    const r = rig((root) => skipSet.has(root), () => { throw new Error('gate'); });
    const a = r.add();
    r.registry.beginFrame();
    const batch = r.batchOf(a.mesh);
    skipSet.add(a.root);
    r.registry.beginFrame();
    expect(batch.visible).toBe(true);
  });
});

describe('acgl2batchempty knob and A/B arms', () => {
  it('is on unless turned off, and parses the usual spellings', () => {
    expect(objectKnobsFromSearch('').batchEmpty).toBe(true);
    expect(objectKnobsFromSearch('?acgl2batchempty=1').batchEmpty).toBe(true);
    for (const v of ['0', 'off', 'false', 'no']) expect(objectKnobsFromSearch(`?acgl2batchempty=${v}`).batchEmpty).toBe(false);
  });
  it('the two arms differ only in the knob, and the chunk task sets and restores it', () => {
    expect(ARM_SPECS.filter((a) => a.batchEmpty !== undefined).map((a) => `${a.name}:${a.batchEmpty}`)).toEqual(['acgl2-batchempty:true', 'acgl2-nobatchempty:false']);
    expect(armSpec('acgl2-batchempty')).toMatchObject({ on: true, stopAfter: 'none', noPorted: false, legacy: false, exec: 'default' });
    const js = chunkTaskJs('acgl2-batchempty', 2, 3);
    expect(js).toContain('batchEmpty = true');
    expect(js).toContain('__acgl2BatchEmptyDefault');
    expect(chunkTaskJs('acgl2', 2, 3)).toContain('batchEmpty = null');
    expect(js.includes('`')).toBe(false);
    expect(() => new Function(`return ${js}`)).not.toThrow(); // the whole task, hash block included, still parses
    // the neutrality proof runs before the skip/detach shots, through the settled core inlined from EMPTY_PROOF_JS
    expect(js).toContain(EMPTY_PROOF_JS);
    expect(js).toContain(`runEmptyProof(shot, (v) => { ko.batchEmpty = v; }, mk, w, h, ${EMPTY_PROOF_SETTLE_CAP})`);
    expect(js.indexOf('runEmptyProof(shot')).toBeGreaterThan(0);
    expect(js.indexOf('runEmptyProof(shot')).toBeLessThan(js.indexOf('hs.skipOn = shot(bOn)'));
  });
});

describe('the empty-batch pixel proof verdict', () => {
  it('passes while emptyDiff stays at or under emptyCtl, fails above it, and does not check chunks that did not run the proof', () => {
    const ok = emptyProofFailures([
      { rep: 0, arm: 'acgl2', emptyDiff: 0, emptyCtl: 0 },
      { rep: 1, arm: 'acgl2', emptyDiff: 3, emptyCtl: 3 },
      { rep: 2, arm: 'acgl2', emptyDiff: 2, emptyCtl: 9 },
      { rep: 0, arm: 'three', emptyDiff: null, emptyCtl: null },
      { rep: 1, arm: 'three', emptyDiff: undefined, emptyCtl: undefined },
    ]);
    expect(ok).toEqual({ checked: 3, failures: [], unsettled: 0 });
    const bad = emptyProofFailures([{ rep: 0, arm: 'acgl2', emptyDiff: 0, emptyCtl: 0 }, { rep: 5, arm: 'acgl2-batchempty', emptyDiff: 4, emptyCtl: 3 }]);
    expect(bad.checked).toBe(2);
    expect(bad.failures).toEqual([{ rep: 5, arm: 'acgl2-batchempty', emptyDiff: 4, emptyCtl: 3 }]);
    // noise alone must not fail the proof: single exact-pixel samples against the worst of three off/off pairs, plus an absolute floor of 0.001% of the frame
    const px = 1568 * 775;
    expect(emptyProofFailures([{ rep: 0, arm: 'acgl2', emptyDiff: 3, emptyCtl: 2, pixels: px }])).toEqual({ checked: 1, failures: [], unsettled: 0 });
    expect(emptyProofFailures([{ rep: 0, arm: 'acgl2', emptyDiff: Math.ceil(px * 1e-5), emptyCtl: 0, pixels: px }]).failures).toEqual([]);
    const real = { rep: 0, arm: 'acgl2', emptyDiff: 4000, emptyCtl: 2, pixels: px };
    expect(emptyProofFailures([real]).failures).toEqual([real]);
    // a proof that ran on one side only is not a verdict either way
    expect(emptyProofFailures([{ rep: 0, arm: 'acgl2', emptyDiff: 9, emptyCtl: null }])).toEqual({ checked: 0, failures: [], unsettled: 0 });
  });
});

describe('the empty-batch proof settles before it measures', () => {
  const W = 100, H = 100;
  const run = (script: (ctx: { on: boolean; call: number; since: number }) => number) => {
    const runEmptyProof = new Function(`${EMPTY_PROOF_JS}; return runEmptyProof;`)() as (shot: (b: Uint8Array) => string, set: (v: boolean) => void, mk: () => Uint8Array, w: number, h: number, cap: number) => { emptyOn: string; emptyOff: string; emptyDiff: number | null; emptyCtl: number | null; emptyPixels: number; unsettled: number; shots: number };
    const ctx = { on: false, call: 0, since: 0 };
    // `script` returns the number of leading pixels that differ from the clean frame for this render (0 = the clean frame)
    const shot = (buf: Uint8Array): string => { const n = script(ctx); ctx.call++; ctx.since++; buf.fill(0); for (let i = 0; i < n; i++) buf[i * 4] = 255; return `h${n}`; };
    const res = runEmptyProof(shot, (v) => { ctx.on = v; ctx.since = 0; }, () => new Uint8Array(W * H * 4), W, H, EMPTY_PROOF_SETTLE_CAP);
    const rec = { rep: 0, arm: 'acgl2', emptyDiff: res.emptyDiff, emptyCtl: res.emptyCtl, pixels: res.emptyPixels, unsettled: res.unsettled };
    return { res, verdict: emptyProofFailures([rec]) };
  };

  it('a one-frame glitch, even on a measured shot, does not fail the proof', () => {
    // the first render after the hide flips on is a glitch frame of 1300 stray pixels; every other render is the clean frame
    const { res, verdict } = run((c) => (c.on && c.since === 0 ? 1300 : 0));
    expect(res.emptyDiff).toBe(0);
    expect(res.emptyCtl).toBe(0);
    expect(res.unsettled).toBe(0);
    expect(verdict).toEqual({ checked: 1, failures: [], unsettled: 0 });
  });

  it('a hide that changes a settled frame fails the proof', () => {
    // with the hide on the settled frame loses 50 pixels' worth of drawing: that is a real difference, whatever the glitches around it
    const { res, verdict } = run((c) => (c.on ? 50 : 0));
    expect(res.emptyDiff).toBe(50);
    expect(res.emptyCtl).toBe(0);
    expect(verdict.checked).toBe(1);
    expect(verdict.failures).toHaveLength(1);
    // a difference that is already there on the second frame after the flip is seen too
    expect(run((c) => (c.on && c.since >= 1 ? 50 : 0)).verdict.failures).toHaveLength(1);
    // a glitch frame on top of the real difference changes nothing
    expect(run((c) => (c.on ? 50 : 0) + (c.since === 0 ? 900 : 0)).verdict.failures).toHaveLength(1);
  });

  it('a frame that never settles is reported unsettled and not judged', () => {
    const { res, verdict } = run((c) => 100 + (c.call % 2) * 400); // every render differs from the last
    expect(res.unsettled).toBe(3);
    expect(res.emptyDiff).toBeNull();
    expect(res.shots).toBe(3 * EMPTY_PROOF_SETTLE_CAP);
    expect(verdict).toEqual({ checked: 0, failures: [], unsettled: 1 });
  });

  it('a run where every chunk was unsettled has no verdict (fail-open guard)', () => {
    expect(emptyProofNotJudged({ checked: 0, unsettled: 4 })).toBe(true);
    expect(emptyProofNotJudged({ checked: 1, unsettled: 4 })).toBe(false); // some chunks judged
    expect(emptyProofNotJudged({ checked: 0, unsettled: 0 })).toBe(false); // the proof never ran (the three arm only)
    const never = run((c) => 100 + (c.call % 2) * 400).verdict;
    expect(emptyProofNotJudged(never)).toBe(true);
  });
});

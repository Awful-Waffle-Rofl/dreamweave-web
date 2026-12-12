/**
 * The option rows allocate nothing per frame on acgl2's side: `beginFrame` + `flush` with EVERY acgl2 option field flipping each frame.
 *
 * Its own file on purpose. Measured: the same loop allocated about 2.5 KB over 20000 frames in a fresh worker and about 640 KB (32 bytes a frame, two
 * non-integer doubles) inside verify-acgl2-options.ts, which feeds `beginFrame` frames of several shapes. Hypothesis, not verified: V8 boxes a double read
 * through a megamorphic property access, and the shape mix of that file causes it. The host always passes the builder's one reused frame object, the
 * monomorphic case a fresh worker sees here. The host builder is left out (its source callbacks return plain numbers).
 */
import { getHeapSpaceStatistics } from 'node:v8';
import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { Acgl2, type FrameInput } from '../packages/acgl2/src/index.js';
import { FrameInputBuilder } from '../packages/renderer/src/dreamweave/acgl2/frameInput.js';
import { acgl2FrameSources } from '../packages/renderer/src/dreamweave/acgl2/optionSources.js';
import { DegradeLod } from '../packages/renderer/src/models/DegradeLod.js';
import { DetailTexturing } from '../packages/renderer/src/models/DetailTexturing.js';
import { TextureSamplerPrefs } from '../packages/renderer/src/models/TextureSamplerPrefs.js';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';

describe('changing options every frame allocates nothing in acgl2\'s frame path', () => {
  it('beginFrame + flush, with every acgl2 option field flipping each frame, stays flat in the young generation (positive control: one object per frame is seen)', () => {
    const fake = createFakeGl({ extensions: ['EXT_texture_filter_anisotropic'], maxAnisotropy: 16 });
    const a = new Acgl2({ gl: fake.gl });
    expect(a.finishPrograms()).toBeNull();
    const prefs = new TextureSamplerPrefs({ value: 0 });
    prefs.setMaxAnisotropy(16);
    const camera = new THREE.PerspectiveCamera(60, 1.5, 0.5, 2000);
    camera.updateMatrixWorld();
    const builder = new FrameInputBuilder({
      scene: new THREE.Scene(), camera,
      ...acgl2FrameSources({
        sun: new THREE.DirectionalLight(), ambient: new THREE.AmbientLight(), objectAmbientScale: () => 1, degrade: new DegradeLod(null), textures: prefs, detail: new DetailTexturing(),
        farLodScheme: () => 'retail', multiPassAlpha: () => false,
      }),
    });
    a.textures!.acquire('t', { width: 64, height: 64 }, new Uint8Array(64 * 64 * 4).fill(100));
    const base = builder.build(true);
    // Two frames of the acgl2-side option fields, alternated: every field differs except the far-LOD scheme, whose CHANGE re-plans the landscape
    // (about 400 bytes with an empty world; measured) - a slider move, never a per-frame event - while a held scheme costs nothing.
    const A: FrameInput = { ...base, mipFilter: 'nearest', mipBias: -1.4, environmentTextureShift: 2, farLodScheme: 'medium', buildingDetailTextures: true, landscapeDetailTextures: true, multiPassAlpha: true, anisotropy: 16, landscapeTexScale: 2 };
    const B: FrameInput = { ...base, mipFilter: 'none', mipBias: 0, environmentTextureShift: 0, farLodScheme: 'medium', buildingDetailTextures: false, landscapeDetailTextures: false, multiPassAlpha: false, anisotropy: 1, landscapeTexScale: 0.5 };
    fake.setQuiet(true);
    try {
      const young = (): number => getHeapSpaceStatistics().find((x) => x.space_name === 'new_space')!.space_used_size;
      // A scavenge inside the loop makes the delta negative: measure again, up to 6 times.
      const measure = (fn: () => void): number => { let d = -1; for (let k = 0; k < 6 && d < 0; k++) { const before = young(); fn(); d = young() - before; } return d; };
      let n = 0;
      const once = (): void => {
        a.beginFrame(++n & 1 ? A : B);
        a.textures!.flush();
      };
      for (let i = 0; i < 20_000; i++) once(); // JIT warm-up (tier-up compiles allocate too)
      expect(a.world!.farLodScheme).toBe('medium');
      expect(a.textures!.mipFilter).toBeDefined();
      const delta = measure(() => { for (let i = 0; i < 20_000; i++) once(); });
      let keep: unknown = null;
      const control = measure(() => { for (let i = 0; i < 20_000; i++) { once(); keep = { n: i }; } });
      void keep;
      expect(delta).toBeGreaterThanOrEqual(0);
      expect(delta).toBeLessThan(100_000); // 20000 frames: one 16-byte allocation per frame would be 320 KB
      expect(control).toBeGreaterThan(delta + 400_000); // ~1 MB of {n} objects: the probe sees allocation
    } finally {
      fake.setQuiet(false);
    }
  });
});

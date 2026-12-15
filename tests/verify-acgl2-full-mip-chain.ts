/**
 * Full mip chains on the Enhanced tiers (V1): the object, building and env-cell texture arrays sample their whole stored chain while the `aniso` effect is in force (Low and up),
 * and retail's 4 levels (ImgTex::CreateD3DTexture @ 0053edb0) in Classic. Pinned link by link, down to what the GL texture holds:
 *   1. the host hook writes the record from `effects.aniso` through the REAL GfxPipeline, and clears it after the frame;
 *   2. the frame input carries the record as `FrameInput.fullMipChain`;
 *   3. `Acgl2.beginFrame` turns it into the arrays' TEXTURE_MAX_LEVEL (last stored level on, level 3 off), live, with no upload;
 *   4. off = today: a frame that never mentions the field and a frame that says false leave exactly the same GL calls and the same cap;
 *   5. the chain is stored and uploaded in full either way (no level past 4 is built or uploaded because of this switch).
 */
import { describe, expect, it } from 'vitest';
import { Acgl2 } from '../packages/acgl2/src/index.js';
import { mipLevelCount } from '../packages/acgl2/src/gl/TextureArrays.js';
import { createMipChainRecord } from '../packages/world-geom/src/records/mipChain.js';
import { FrameInputBuilder } from '../packages/renderer/src/dreamweave/acgl2/frameInput.js';
import { MipChainHost } from '../packages/renderer/src/dreamweave/acgl2/mipChainHost.js';
import { GFX_FEATURES } from '../packages/renderer/src/dreamweave/gfx/install.js';
import { installMipChain } from '../packages/renderer/src/dreamweave/acgl2/mipChainHost.js';
import { GfxPipeline } from '../packages/renderer/src/dreamweave/gfx/GfxPipeline.js';
import { NO_EFFECTS } from '../packages/renderer/src/dreamweave/gfx/contract.js';
import { presetEffects } from '../packages/renderer/src/dreamweave/gfx/GfxSettings.js';
import { TestCamera } from './_harness/testNode.js';
import { recordOfCamera } from './_harness/cameraRecordOf.js';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';

const img = (w: number, h: number): Uint8Array => new Uint8Array(w * h * 4).fill(100);

function rig() {
  const fake = createFakeGl({ extensions: ['EXT_texture_filter_anisotropic'], maxAnisotropy: 16 });
  const a = new Acgl2({ gl: fake.gl });
  expect(a.finishPrograms()).toBeNull();
  const camera = new TestCamera(60, 1.5, 0.5, 2000);
  camera.updateMatrixWorld();
  const record = createMipChainRecord();
  const builder = new FrameInputBuilder({
    camera: recordOfCamera(camera), mipChain: record, degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 2, anisotropy: () => 1,
  });
  const maxLevels = (): number[] => fake.textures.map((t) => t.params[String(fake.gl.TEXTURE_MAX_LEVEL)]).filter((v) => v !== undefined);
  return { fake, a, record, builder, maxLevels };
}

const uploads = (fake: ReturnType<typeof createFakeGl>): number => fake.log.filter((c) => c.name === 'texSubImage3D').length;
const sig = (fake: ReturnType<typeof createFakeGl>): string[] => fake.log.map((c) => `${c.name}(${c.args.filter((x) => typeof x !== 'object' || x === null).join(',')})`);

const ctx = (effects: Record<string, boolean>) => ({ effects, env: { sealedInterior: () => false } }) as never;

describe('the host hook: `aniso` in force writes the record, through the real frame pipeline', () => {
  it('the hook is installed with the Enhanced features', () => {
    expect(GFX_FEATURES).toContain(installMipChain);
  });

  it('Low and up (aniso on) write true during the draw and clear it after; Classic (NO_EFFECTS) writes false', () => {
    const record = createMipChainRecord();
    const host = new MipChainHost({ record });
    for (const [name, effects, want] of [['classic', NO_EFFECTS, false], ['low', presetEffects('low'), true], ['medium', presetEffects('medium'), true], ['high', presetEffects('high'), true]] as const) {
      const pipeline = new GfxPipeline({ state: () => ({ effects }) as never, env: () => ({ sealedInterior: () => false }) as never });
      pipeline.addFrameHook({ id: 'mipChain', before: (c) => host.frame(c), after: () => host.endFrame() });
      let seen: boolean | null = null;
      pipeline.renderFrame({} as never, () => { seen = record.full; });
      expect(seen, name).toBe(want);
      expect(record.full, `${name} after the frame`).toBe(false);
    }
  });

  it('the key is `aniso` alone: another effect on with aniso off does not turn the chain on', () => {
    const record = createMipChainRecord();
    new MipChainHost({ record }).frame(ctx({ ...NO_EFFECTS, shadows: true, lights: true, aniso: false }));
    expect(record.full).toBe(false);
  });
});

describe('the frame input and acgl2 carry the switch down to the sampler', () => {
  it('FrameInputBuilder: the record\'s value is FrameInput.fullMipChain', () => {
    const r = rig();
    r.record.full = true;
    expect(r.builder.build(true).fullMipChain).toBe(true);
    r.record.full = false;
    expect(r.builder.build(true).fullMipChain).toBe(false);
  });

  it('on: TEXTURE_MAX_LEVEL is the last stored level (64 px: 6); off: retail\'s level 3; live, and the chain was stored in full all along', () => {
    const r = rig();
    r.a.textures!.acquire('big', { width: 64, height: 64 }, img(64, 64));
    r.a.beginFrame(r.builder.build(true)); r.a.textures!.flush();
    expect(r.maxLevels()).toEqual([3]);
    expect(r.a.textures!.info(0).mipLevels).toBe(mipLevelCount(64, 64)); // 7 levels stored whatever the cap
    r.record.full = true;
    r.a.beginFrame(r.builder.build(true)); r.a.textures!.flush();
    expect(r.a.textures!.maxMipLevels).toBe(0);
    expect(r.maxLevels()).toEqual([6]); // the one array texture holds its latest cap
    r.record.full = false;
    r.a.beginFrame(r.builder.build(true)); r.a.textures!.flush();
    expect(r.a.textures!.maxMipLevels).toBe(4);
    expect(r.maxLevels()).toEqual([3]);
  });

  it('every level of the chain is uploaded whether the switch is on or off (nothing is built or uploaded for the switch)', () => {
    const r = rig();
    r.a.textures!.acquire('big', { width: 64, height: 64 }, img(64, 64));
    r.a.beginFrame(r.builder.build(true)); r.a.textures!.flush();
    const sizes = uploads(r.fake);
    r.record.full = true;
    r.a.beginFrame(r.builder.build(true)); r.a.textures!.flush();
    expect(uploads(r.fake)).toBe(sizes); // no upload on the switch
    expect(sizes).toBeGreaterThanOrEqual(mipLevelCount(64, 64)); // level 0..6 all went up with the layer
  });

  it('off = today: a frame without the field and a frame saying false run the same GL calls and leave the same cap', () => {
    const run = (omit: boolean) => {
      const r = rig();
      r.a.textures!.acquire('big', { width: 64, height: 64 }, img(64, 64));
      for (let i = 0; i < 3; i++) {
        const f = r.builder.build(true);
        if (omit) delete (f as { fullMipChain?: boolean }).fullMipChain;
        r.a.beginFrame(f); r.a.textures!.flush();
      }
      return { log: sig(r.fake), cap: r.maxLevels() };
    };
    const a = run(true), b = run(false);
    expect(b.cap).toEqual([3]);
    expect(b).toEqual(a);
  });
});

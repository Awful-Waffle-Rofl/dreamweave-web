/**
 * Distance rule (fog): the HOST half, the switch that keeps Classic on retail's per-vertex fog. The core only fogs per pixel when the frame input says `fogFromCharacter`; this file pins who says it:
 *   1. `FogOriginHost` writes the record: off for Classic (`NO_EFFECTS`), on while any Graphics effect key is in force, off again after the frame (`endFrame`);
 *   2. `FrameInputBuilder` carries the record's `on` into `FrameInput.fogFromCharacter`, both ways;
 *   3. the real install (`installEnhancedGraphics` with `installFogOrigin`): an Enhanced state turns it on inside the draw and off after it; a Classic state attaches no hook and the frame input says off.
 * Without these the World-side tests (which set `fogFromCharacter` by hand) cannot see a Classic frame that the host turned on.
 */
import { describe, expect, it } from 'vitest';
import { createFogOriginRecord, fogOriginRecord } from '../packages/world-geom/src/records/fogOrigin.js';
import { GFX_DEBUG_TOOLS, installEnhancedGraphics, type GfxDebugTools, type GfxSceneHost } from '../packages/renderer/src/dreamweave/gfx/install.js';
import { NO_EFFECTS, type GfxController, type GfxState } from '../packages/renderer/src/dreamweave/gfx/contract.js';
import { NULL_ENV } from '../packages/renderer/src/dreamweave/gfx/env.js';
import type { WorldCanvas } from '../packages/renderer/src/scene/WorldCanvas.ts';
import { FrameInputBuilder } from '../packages/renderer/src/dreamweave/acgl2/frameInput.ts';
import { FogOriginHost, installFogOrigin } from '../packages/renderer/src/dreamweave/acgl2/fogOriginHost.ts';
import { cameraRecordOf } from './_harness/cameraRecordOf.ts';

const ctx = (effects: Partial<typeof NO_EFFECTS>) => ({ effects: { ...NO_EFFECTS, ...effects } }) as never;
const builderOf = (record: ReturnType<typeof createFogOriginRecord>) => new FrameInputBuilder({ camera: cameraRecordOf(), fogOrigin: record, degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 2, anisotropy: () => 1 });

describe('distance rule fog: the host', () => {
  it('Classic (NO_EFFECTS) writes off; any Graphics effect key in force writes on; the end of the frame writes off', () => {
    const record = createFogOriginRecord();
    const h = new FogOriginHost({ record });
    h.frame(ctx({}));
    expect(record.on, 'Classic: every effect key off').toBe(false);
    h.frame(ctx({ aniso: true })); // Low: any key
    expect(record.on, 'one effect key in force').toBe(true);
    h.frame(ctx({ shadows: true }));
    expect(record.on).toBe(true);
    h.frame(ctx({}));
    expect(record.on, 'back to Classic in the next frame: the record does not stick on').toBe(false);
    h.frame(ctx({ hemi: true }));
    expect(record.on).toBe(true);
    h.endFrame();
    expect(record.on, 'endFrame clears it').toBe(false);
  });

  it('the frame input carries the record as FrameInput.fogFromCharacter, both ways', () => {
    const record = createFogOriginRecord();
    const b = builderOf(record);
    record.on = true;
    expect(b.build(true).fogFromCharacter).toBe(true);
    record.on = false;
    expect(b.build(true).fogFromCharacter).toBe(false);
  });

  /** Install the real feature on a stub controller, run ONE frame through the scene host's frame hook, and read the shared record inside the draw, in the frame input and after it. */
  const frameWith = (active: 'classic' | 'low', effects: typeof NO_EFFECTS): { attached: boolean; during: boolean | null; input: boolean | undefined; after: boolean; info: unknown } => {
    const host = { frameHook: null, frameShed: null } as GfxSceneHost;
    const state: GfxState = { chosen: active, active, effects, chosenEffects: effects };
    const controller: GfxController = { get: () => state, subscribe: () => () => {}, setPreset: () => {}, setEffects: () => {}, shed: () => false, restore: () => false };
    const bag: Record<string, unknown> = {};
    const inst = installEnhancedGraphics({ sceneManager: host, controller, env: { ...NULL_ENV, sealedInterior: () => false }, features: [installFogOrigin], debugBag: bag });
    try {
      const builder = new FrameInputBuilder({ camera: cameraRecordOf(), degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 2, anisotropy: () => 1 }); // the SHARED record
      let during: boolean | null = null, input: boolean | undefined;
      const attached = host.frameHook !== null;
      if (attached) host.frameHook!({} as WorldCanvas, () => { during = fogOriginRecord.on; input = builder.build(true).fogFromCharacter; });
      else input = builder.build(true).fogFromCharacter;
      return { attached, during, input, after: fogOriginRecord.on, info: (bag[GFX_DEBUG_TOOLS] as GfxDebugTools).info().fogOrigin };
    } finally { inst.uninstall(); fogOriginRecord.on = false; }
  };

  it('the real install: an Enhanced state fogs per pixel inside the draw and not after; a Classic state attaches no hook and the frame input says off', () => {
    const enhanced = frameWith('low', { ...NO_EFFECTS, aniso: true });
    expect(enhanced.attached, 'a non-classic state attaches the frame hook').toBe(true);
    expect(enhanced.during, 'on inside the draw').toBe(true);
    expect(enhanced.input, 'the frame input of that draw carries it').toBe(true);
    expect(enhanced.after, 'cleared after the frame').toBe(false);
    const classic = frameWith('classic', NO_EFFECTS);
    expect(classic.input, 'Classic: the frame input says off').toBe(false);
    expect(classic.after, 'Classic: the shared record stays off').toBe(false);
  });
});

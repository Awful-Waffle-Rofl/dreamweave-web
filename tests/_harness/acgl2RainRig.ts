/**
 * A real Acgl2 on the fake GL with a hand-built rainy day group (the two rain sheets by their real GfxObj ids, and one other weather object on each side of the world), for the rain drops' tests.
 * `run` draws a frame in the host's order and says which sky objects each pass drew.
 */
import { SkyPass, particleHostOf, ModelLib, type FrameInput, type SkyFrameInput } from '../../packages/acgl2/src/index.js';
import { PIPE_MESH_ALPHA, PIPE_MESH_OPAQUE } from '../../packages/acgl2/src/index.js';
import type { DayGroup } from '../../packages/dat-parser/src/file-types/RegionDesc.js';
import { addChain, addMesh, frame, makeRec, rig, type Rig } from './acgl2WorldRig.ts';

/** In object order. */
export const SKY_NAMES = ['base', 'backSheet', 'frontSheet', 'frontOther', 'backOther'] as const;
export type SkyName = typeof SKY_NAMES[number];
const GFX = [0x01000a00, 0x01004c42, 0x01004c44, 0x01000a07, 0x01000a08];
const PROPS = [0, 0x4, 0x5, 0x5, 0x4];

/** A day group: `sheets` = the two rain sheets' `transparent` column (0 = opaque, 100 = gone), or null for a group without them. */
function group(sheets: [number, number] | null): DayGroup {
  const o = (k: number): DayGroup['skyObjects'][number] => ({
    beginTime: 0, endTime: 0, beginAngle: 0, endAngle: 0, texVelocityX: 0, texVelocityY: k === 0 ? 0 : -2, defaultGFXObjectId: sheets || (k !== 1 && k !== 2) ? GFX[k]! : 0, defaultPESObjectId: 0, properties: PROPS[k]!,
  });
  const key = (begin: number): DayGroup['skyTime'][number] => ({
    begin, dirBright: 1, dirHeading: 0, dirPitch: 0, dirColor: 0, ambBright: 1, ambColor: 0, minWorldFog: 0, maxWorldFog: 0, worldFogColor: 0, worldFog: 0,
    skyObjReplace: [
      { objectIndex: 0, gfxObjId: 0, rotate: 0, transparent: -1, luminosity: 0, maxBright: 0 },
      ...(sheets ? [1, 2].map((i) => ({ objectIndex: i, gfxObjId: 0, rotate: 0, transparent: sheets[i - 1]!, luminosity: 0, maxBright: 0 })) : []),
    ],
  });
  return { chanceOfOccur: 1, dayName: sheets ? 'Rainy' : 'Dry', skyObjects: GFX.map((_, k) => o(k)), skyTime: [key(0), key(0.5)] };
}

/** Day groups: 0 rains at full opacity, 1 does not rain, 2 rains at half, 3 has the sheets fully translucent, 4 has the back sheet at 0.3 and the front at 0.7. */
const GROUPS: Array<[number, number] | null> = [[0, 0], null, [50, 50], [100, 100], [70, 30]];

export interface RainRig {
  r: Rig;
  sky: SkyPass;
  target: { framebuffer: null; width: number; height: number };
  input: SkyFrameInput;
  /** A frame with the rig's sky and `extra` over it. */
  frameWith(extra?: Partial<FrameInput>): FrameInput;
  /** One frame in the host's order. `drops` are the instanced draws of the after-world sky pass, `stray` those of any other step. */
  run(extra?: Partial<FrameInput>): { pass0: SkyName[]; pass1: SkyName[]; drops: number[]; stray: number[]; names: string[] };
}

export function rainRig(fakeOpts: Parameters<typeof rig>[1] = {}): RainRig {
  const r = rig({}, fakeOpts);
  const meshes = GFX.map((_, k) => addMesh(r, [k === 0 ? PIPE_MESH_OPAQUE : PIPE_MESH_ALPHA], { slotBase: k * 10 }));
  const recs = meshes.map((m, k) => makeRec(GFX[k]!, [addChain(r, [m])]));
  const firstToName = new Map(meshes.map((m, k) => [r.batches.first[r.meshes[m]!.batchStart]! * 4, SKY_NAMES[k]!]));
  const lib = {
    batches: r.batches, meshes: r.meshes, chains: r.chains,
    objectFor: (id: number) => recs[GFX.indexOf(id)] ?? null,
    arcEdgeFadeSurfaces: () => [], slotSurface: () => null,
    retainObject() {}, releaseObject() {},
  } as unknown as ModelLib;
  const sky = new SkyPass(particleHostOf(r.a, lib), GROUPS.map(group));
  (r.a as unknown as { sky: SkyPass }).sky = sky;
  const input: SkyFrameInput = { dayGroup: 0, timeOfDay: 0.25, weatherEnabled: true, playerOutside: true, fogOverrideActive: false, cloudUvTime: 3.5, follow: false };
  const target = { framebuffer: null, width: 800, height: 600 };
  const base = frame([100, 50, 100]);
  const frameWith = (extra: Partial<FrameInput> = {}): FrameInput => ({ ...base, timeSec: 12.5, sky: input, ...extra });
  const run = (extra: Partial<FrameInput> = {}) => {
    const log = r.fake.log;
    const start = log.length;
    r.a.beginFrame(frameWith(extra));
    const stray: number[] = [];
    const step = (draw: () => void): { sheets: SkyName[]; drops: number[] } => {
      const from = log.length;
      draw();
      const calls = log.slice(from);
      return {
        sheets: calls.filter((c) => c.name === 'drawElements').map((c) => firstToName.get(c.args[3] as number)!),
        drops: calls.filter((c) => c.name === 'drawArraysInstanced').map((c) => c.args[3] as number),
      };
    };
    const sky0 = step(() => r.a.drawSky(target, 0));
    stray.push(...sky0.drops, ...step(() => r.a.drawOpaque(target)).drops);
    const sky1 = step(() => r.a.drawSky(target, 1));
    stray.push(...step(() => r.a.drawAlpha(target)).drops);
    return { pass0: sky0.sheets, pass1: sky1.sheets, drops: sky1.drops, stray, names: log.slice(start).map((c) => c.name) };
  };
  return { r, sky, target, input, frameWith, run };
}

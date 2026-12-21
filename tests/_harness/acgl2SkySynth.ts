/**
 * A synthetic sky for the fake GL (no dats): an `Acgl2` whose `sky` is a `SkyPass` over a day group of quad objects, an optional Veil with stars, and a scripted no-probe frame run
 * (`offPathScript`) whose GL call stream tests/verify-acgl2-sky-probe.ts pins against the parent branch's. Imports only what origin/acgl2 already had, so the same script runs on a
 * checkout without the sky probe.
 */
import { expect } from 'vitest';
import { Acgl2, ModelLib, RECOMMENDED_DYNAMIC_PARTS, SkyPass, particleHostOf, type SkyFrameInput } from '../../packages/acgl2/src/index.js';
import * as K from '../../packages/renderer/src/dreamweave/gfx/sky/constants.js';
import { createSkyVeilRecord, setSkyVeilData, veilSphere } from '@ac/world-geom/records/skyVeil.js';
import type { DayGroup } from '../../packages/dat-parser/src/file-types/RegionDesc.js';
import type { DatFileSource } from '../../packages/dat-parser/src/RangedDat.js';
import { createFakeGl } from './acgl2FakeGl.ts';
import { frame } from './acgl2WorldRig.ts';

export const S_DOME = 0x08000001;
export const TEX_DOME = 0x06000001;
export const DOME = K.REPLACED_GFX_IDS[0];

export function surfaceBytes(type: number, tex: number): Uint8Array {
  const d = new DataView(new ArrayBuffer(24));
  d.setUint32(0, type, true); d.setUint32(4, tex, true); d.setUint32(8, 0, true);
  d.setFloat32(12, 0, true); d.setFloat32(16, 0, true); d.setFloat32(20, 1, true);
  return new Uint8Array(d.buffer);
}

/** An Acgl2 whose `sky` is a SkyPass over a day group of `objects` (each: gfx and the DAT properties word), every one a quad. */
export function skyRig(objects: Array<{ gfx: number; properties: number }>) {
  const fake = createFakeGl();
  const a = new Acgl2({ gl: fake.gl, dynamicParts: RECOMMENDED_DYNAMIC_PARTS });
  expect(a.finishPrograms()).toBeNull();
  const files = new Map<number, Uint8Array>([[S_DOME, surfaceBytes(0x2, TEX_DOME)]]);
  const portal: DatFileSource = { getFileData: (id: number) => (files.get(id)?.buffer as ArrayBuffer | undefined) ?? null, hasFile: (id: number) => files.has(id) };
  const lib = new ModelLib({ portal }, a.arena!, a.textures!, a.surfaces!);
  a.world!.store = lib;
  (lib.decoder as unknown as Record<string, unknown>).getRGBA = () => ({ data: new Uint8Array(4 * 4 * 4).fill(9), width: 4, height: 4 });
  const quadMesh = [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0];
  const recs = new Map<number, unknown>();
  for (const o of objects) {
    const mesh = lib.addCellObject({
      positions: new Float32Array(quadMesh), normals: new Float32Array(12).map((_, i) => (i % 3 === 2 ? 1 : 0)), uvs: new Float32Array(8),
      indices: new Uint16Array([0, 1, 2, 0, 2, 3]), surfaceIndices: [0, 0],
    }, [S_DOME]);
    recs.set(o.gfx, { objId: o.gfx, parts: [{ gfxId: o.gfx, chain: mesh.chain, local: new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]), index: 0, scale: null }], key: 0, refs: 0 });
  }
  const host = lib as unknown as Record<string, unknown>;
  host.objectFor = (id: number) => recs.get(id) ?? null;
  host.retainObject = () => undefined; host.releaseObject = () => undefined; host.arcEdgeFadeSurfaces = () => [];
  const key = (begin: number) => ({ begin, dirBright: 1, dirHeading: 0, dirPitch: 0, dirColor: 0, ambBright: 1, ambColor: 0, minWorldFog: 0, maxWorldFog: 0, worldFogColor: 0, worldFog: 0, skyObjReplace: [] });
  const group = { chanceOfOccur: 1, dayName: 'Synth', skyObjects: objects.map((o) => ({ beginTime: 0, endTime: 1, beginAngle: 0, endAngle: 0, texVelocityX: 0, texVelocityY: 0, defaultGFXObjectId: o.gfx, defaultPESObjectId: 0, properties: o.properties })), skyTime: [key(0), key(1)] } as unknown as DayGroup;
  const sky = new SkyPass(particleHostOf(a, lib), [group]);
  (a as unknown as { sky: SkyPass }).sky = sky; // the core's own sky is attached by attachDats; this rig has no dats
  return { a, fake, sky };
}

export function withVeil(sky: SkyPass): void {
  const size = 2, n = 5;
  const dir = new Float32Array(n * 3), color = new Float32Array(n * 3).fill(0.5), sigma = new Float32Array(n).fill(1), halo = new Float32Array(n);
  for (let i = 0; i < n; i++) dir[i * 3 + 2] = 1;
  const rec = createSkyVeilRecord();
  expect(setSkyVeilData(rec, [0, 1, 2, 3, 4, 5].map((f) => new Uint8Array(size * size * 4).fill(10 + f)), size, { count: n, dir, color, sigma, halo })).toBe(true);
  const sp = veilSphere(), st = rec.stars!;
  sky.veil.setCube(rec.faces!, rec.cubeSize); sky.veil.setSphere(sp.positions, sp.indices); sky.veil.setStars(st.dir, st.color, st.sigma, st.halo, st.count);
  sky.veil.domeGfx.push(DOME);
  sky.veil.setState(new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1]), 0.75, 2, 64);
  sky.veil.active = true;
}

/** One GL call as a short token: its name, and the count a draw or the face a frontFace call carries (handles and uniform values are not part of the pin). */
function token(c: { name: string; args: unknown[] }): string {
  if (c.name === 'drawElements') return `drawElements(${String(c.args[1])})`;
  if (c.name === 'drawArrays') return `drawArrays(${String(c.args[2])})`;
  if (c.name === 'frontFace') return `frontFace(${String(c.args[0])})`;
  return c.name;
}

/** Run-length form of a token list: `a*3,b,c*2`. */
function rle(tokens: string[]): string {
  const out: string[] = [];
  for (let i = 0; i < tokens.length;) {
    let j = i; while (j < tokens.length && tokens[j] === tokens[i]) j++;
    out.push(j - i > 1 ? `${tokens[i]}*${j - i}` : tokens[i]);
    i = j;
  }
  return out.join(',');
}

const SCRIPT_TARGET = { framebuffer: null, width: 64, height: 48 };
const QUAD = { p: [-1, -1, 1, 1, -1, 1, 0, 1, 1], i: [0, 1, 2] };

/**
 * The scripted run with NO probe: four sky configurations (gradient on / off, Veil with stars on / off, the server fog override), one warm-up frame and two recorded frames each at different cloud clocks, through the real
 * `beginFrame` / `drawSky(t, 0)` / `drawSky(t, 1)` path over a day group of a dome, two plain objects and a weather object. Returns, per configuration, one run-length string of the GL call
 * tokens per frame and the `drawSky` return values.
 */
export function offPathScript(): Record<string, { frames: string[]; drawn: number[] }> {
  const configs: Array<{ name: string; grad: boolean; veil: boolean; fog: boolean }> = [
    { name: 'gradient+veil', grad: true, veil: true, fog: false },
    { name: 'gradient only', grad: true, veil: false, fog: false },
    { name: 'veil, gradient inactive', grad: false, veil: true, fog: false },
    { name: 'gradient+veil, fog override', grad: true, veil: true, fog: true },
  ];
  const out: Record<string, { frames: string[]; drawn: number[] }> = {};
  for (const cfg of configs) {
    const r = skyRig([{ gfx: DOME, properties: 0 }, { gfx: 0x01000a00, properties: 0 }, { gfx: 0x01000a01, properties: 0 }, { gfx: 0x01000a02, properties: 0x4 }]);
    const g = r.a.skyGradient!;
    g.setGeometry(QUAD.p, QUAD.i);
    g.active = cfg.grad;
    g.setState(5, 50, 5, 0.5, 0.6, 0.9, 10, 0.2, 0.3, 0.4, 2.5);
    if (cfg.veil) withVeil(r.sky);
    const res = { frames: [] as string[], drawn: [] as number[] };
    for (let k = 0; k < 3; k++) { // frame 0 only warms the uploads (arena, textures, Veil data): it is run but not recorded, so unrelated upload changes do not move the pin
      const f = frame([5, 50, 5]);
      f.sky = { dayGroup: 0, timeOfDay: 0.5, weatherEnabled: true, playerOutside: true, fogOverrideActive: cfg.fog, cloudUvTime: k * 0.4, follow: false } as SkyFrameInput;
      r.a.beginFrame(f);
      const from = r.fake.log.length;
      const d0 = r.a.drawSky(SCRIPT_TARGET, 0), d1 = r.a.drawSky(SCRIPT_TARGET, 1);
      if (k === 0) continue;
      // The one intentional addition since the golden (PR #861, the moon box): SkyPass writes u_skyBlendAdd per draw (the coverage rule follows the blend). Those writes are left out here so the
      // rest of the stream is still compared call for call with the parent's; verify-acgl2-sky-pass.ts pins the writes themselves.
      res.frames.push(rle(r.fake.since(from).filter((c) => !(c.name === 'uniform1f' && (c.args[0] as { name?: string } | null)?.name === 'u_skyBlendAdd')).map(token)));
      res.drawn.push(d0, d1);
    }
    out[cfg.name] = res;
  }
  return out;
}

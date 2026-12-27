/**
 * Offline bench: ms per frame of the four per-emitter passes (SpellEffects.update, WorldParticleAdopter.frame, UnreachedEmitters.beforeDraw/afterDraw,
 * Particles.beginFrame) with `?effectsfrozen=` off ("old") and on ("new"), over drawn, view-frozen, distance-frozen, moving-owner and stuck emitters riding
 * object records. No dats, no GPU (the acgl2 test rig's fake GL). The four arms (old, old again, new, new again: the repeats are the A/A noise floor) run
 * interleaved in one process, one frame each, in a rotating order.
 *
 *   npx tsx tools/bench-effects-frozen.ts [emitters...]        (default 3000 6000; FRAMES=600)
 */
import * as os from 'node:os';
import { ObjectRecord } from '../packages/world-geom/src/records/objectRecord.js';
import type { ParticleEmitterInfo } from '../packages/dat-parser/src/file-types/ParticleEmitterInfo.js';
import { fallbackParticleGfx } from '../packages/renderer/src/effects/ParticleGfx.js';
import { SpellEffects } from '../packages/renderer/src/effects/SpellEffects.js';
import { makeRecordEmitterFrameSource } from '../packages/renderer/src/effects/RecordEmitterFrame.js';
import { WorldParticleAdopter } from '../packages/renderer/src/dreamweave/acgl2/worldParticles.js';
import { UnreachedEmitters } from '../packages/renderer/src/dreamweave/perf/unreachedEmitters.js';
import { setEffectsFrozenCheapOverride } from '../packages/renderer/src/dreamweave/perf/frozenEmitters.js';
import { setParticleViewFreezeOverride } from '../packages/renderer/src/dreamweave/perf/particleCull.js';
import { Particles, particleHostOf, PIPE_MESH_OPAQUE, type ModelLib } from '../packages/acgl2/src/index.js';
import { addChain, addMesh, makeRec, rig } from '../tests/_harness/acgl2WorldRig.ts';

const HW = 0x01000777;
/** Shares of the population. Stuck, distance-frozen and view-frozen together are the 70 % "not drawn". */
type Kind = 'drawn' | 'view' | 'far' | 'stuck';
/** MIX=drawn,view,far,stuck overrides the shares. */
const SHARES = (process.env.MIX ?? '0.3,0.4,0.2,0.1').split(',').map(Number);
const MIX: Record<Kind, number> = { drawn: SHARES[0], view: SHARES[1], far: SHARES[2], stuck: SHARES[3] };
const DRAW_MAX_M = 80;

function info(over: Record<string, unknown>): ParticleEmitterInfo {
  return {
    id: 0x32000001, emitterType: 1, particleType: 4, birthrate: 0.3, maxParticles: 8, initialParticles: 3, totalParticles: 0, totalSeconds: 0, lifespan: 1, lifespanRand: 0.2,
    offsetDir: { x: 0.3, y: 0.2, z: 0.9 }, minOffset: 0.1, maxOffset: 0.6, a: { x: 1, y: 0.5, z: 2 }, minA: 0.5, maxA: 1.5, b: { x: 0.2, y: -1, z: 0.3 }, minB: 0.4, maxB: 1.1,
    c: { x: 0.7, y: 0.4, z: -0.9 }, minC: 0.3, maxC: 1.6, startScale: 0.5, finalScale: 2, scaleRand: 0.3, startTrans: 0.1, finalTrans: 0.5, transRand: 0, isParentLocal: 1,
    hwGfxObjId: HW, gfxObjId: 0, ...over,
  } as unknown as ParticleEmitterInfo;
}
const AMBIENT = info({});
const BOUNDED = info({ totalParticles: 12, birthrate: 0.1, maxParticles: 12 });
const gfx = { ...fallbackParticleGfx(1), degrades: [
  { gfxObjId: 1, degradeMode: 1, minDist: 0, idealDist: DRAW_MAX_M, maxDist: DRAW_MAX_M },
  { gfxObjId: 0, degradeMode: 1, minDist: DRAW_MAX_M, idealDist: DRAW_MAX_M, maxDist: DRAW_MAX_M },
] };

/** The camera: at `eye`, looking along +x turned by `yaw`, 45 degrees either side and up and down. Six inward planes, THREE.Frustum's layout. */
function planesInto(out: Float64Array, ex: number, ey: number, ez: number, yaw: number): void {
  const s = Math.SQRT1_2;
  const fx = Math.cos(yaw), fz = Math.sin(yaw);
  const put = (i: number, nx: number, ny: number, nz: number, d0: number): void => { out[i] = nx; out[i + 1] = ny; out[i + 2] = nz; out[i + 3] = -(nx * ex + ny * ey + nz * ez) + d0; };
  put(0, (fx - fz) * s, 0, (fz + fx) * s, 0);
  put(4, (fx + fz) * s, 0, (fz - fx) * s, 0);
  put(8, fx * s, s, fz * s, 0);
  put(12, fx * s, -s, fz * s, 0);
  put(16, -fx, 0, -fz, 2000);
  put(20, fx, 0, fz, -0.1);
}

const CX = 9600, CY = 10, CZ = 9600;

function makeWorld(n: number) {
  let seed = 7;
  const rnd = (): number => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;
  Object.assign(Math, { random: rnd }); // seeded, so a run repeats
  const r = rig();
  const mesh = addMesh(r, [PIPE_MESH_OPAQUE]);
  const rec = makeRec(HW, [addChain(r, [mesh], null)]);
  const lib = { batches: r.batches, meshes: r.meshes, chains: r.chains, objectFor: (id: number) => (id === HW ? rec : null), retainObject() {}, releaseObject() {} } as unknown as ModelLib;
  const particles = new Particles(particleHostOf(r.a, lib), { getFileData: () => null } as never);
  const fx = new SpellEffects();
  const frustum = new Float64Array(24), anchor = new Float64Array([CX, CY, CZ]);
  const view = { viewer: { x: CX - 6, y: CY + 3, z: CZ }, anchor, frustum, blockZRange: (): { min: number; max: number } => range };
  const range = { min: 0, max: 60 };
  planesInto(frustum, view.viewer.x, view.viewer.y, view.viewer.z, 0);
  fx.setParticleView(view);
  const adopter = new WorldParticleAdopter(fx);
  const unreached = new UnreachedEmitters({ emitters: () => fx, floodCells: () => null, cellDrawn: () => undefined, playerCell: () => 0 });
  const owners: Array<{ rec: ObjectRecord; x: number; z: number; moving: boolean }> = [];
  const PER_OWNER = 3;
  for (const kind of Object.keys(MIX) as Kind[]) {
    const count = Math.round(n * MIX[kind]);
    let owner = owners[0];
    for (let i = 0; i < count; i++) {
      if (i % PER_OWNER === 0) {
        const o = new ObjectRecord();
        // in front and near; behind the camera and near; far in front; far (stuck)
        const d = kind === 'drawn' ? 5 + rnd() * 45 : kind === 'view' ? -(30 + rnd() * 40) : 130 + rnd() * 150;
        const side = (rnd() - 0.5) * (kind === 'drawn' ? d * 0.8 : 40);
        o.pos[0] = CX + d; o.pos[1] = CY; o.pos[2] = CZ + side; o.quat[3] = 1;
        o.setPartFrame(1, 0, 1.2, 0, 0, 0, 0, 1);
        owner = { rec: o, x: o.pos[0], z: o.pos[2], moving: rnd() < 0.15 };
        owners.push(owner);
      }
      const part = i % PER_OWNER === 2 ? 1 : -1;
      fx.spawnParticleEffect(kind === 'stuck' ? BOUNDED : AMBIENT, { x: 0, y: 0, z: 0 }, undefined, { gfx },
        { frameSource: makeRecordEmitterFrameSource(owner.rec, { x: 0, y: 0, z: 0.5 }, part) });
    }
  }
  const cam = new Float64Array([view.viewer.x, view.viewer.y, view.viewer.z]);
  const frameInput = { cameraPos: cam, degMul: 0, particleDistance2dSq: 16, anchorChar: anchor };
  let t = 0;
  const move = (dt: number): void => {
    t += dt;
    for (const o of owners) if (o.moving) {
      o.rec.pos[0] = o.x + Math.sin(t + o.z) * 2; o.rec.pos[2] = o.z + Math.cos(t + o.x) * 2;
      o.rec.setPartFrame(1, 0, 1.2 + Math.sin(t * 3) * 0.1, 0, 0, 0, 0, 1);
    }
    planesInto(frustum, view.viewer.x, view.viewer.y, view.viewer.z, Math.sin(t * 0.7) * 0.25);
  };
  return { fx, particles, adopter, unreached, frameInput, move };
}

const PASSES = ['update', 'adopt', 'unreached', 'layout', 'total'] as const;
/** ARMS=old,new limits the arms (a profile wants one). */
const ARMS = [{ name: 'old', on: false }, { name: 'old (A/A)', on: false }, { name: 'new', on: true }, { name: 'new (A/A)', on: true }]
  .filter((a) => !process.env.ARMS || process.env.ARMS.split(',').includes(a.name));
const FRAMES = Number(process.env.FRAMES ?? 600), WARM = 150, DT = 1 / 60;
const sizes = process.argv.slice(2).map(Number).filter((x) => x > 0);

setParticleViewFreezeOverride(true);
console.log(`bench-effects-frozen: ${os.hostname()} ${os.cpus()[0]?.model} node ${process.version}; mix ${JSON.stringify(MIX)}; ${FRAMES} frames per arm after ${WARM}`);
for (const n of sizes.length ? sizes : [3000, 6000]) {
  const worlds = ARMS.map(() => makeWorld(n));
  const times = ARMS.map(() => PASSES.map(() => [] as number[]));
  // 3 s of play first, so the bounded emitters out of range have recorded their emissions and stopped.
  for (let f = 0; f < WARM + FRAMES; f++) {
    for (let k = 0; k < ARMS.length; k++) {
      const a = (k + f) % ARMS.length, w = worlds[a];
      setEffectsFrozenCheapOverride(ARMS[a].on);
      const dt = f < WARM ? 0.05 : DT;
      w.move(dt);
      const t0 = performance.now();
      w.fx.update(dt);
      const t1 = performance.now();
      w.unreached.beforeDraw(null as never, false);
      const t2 = performance.now();
      w.adopter.frame(w.particles);
      const t3 = performance.now();
      w.particles.beginFrame(w.frameInput);
      const t4 = performance.now();
      w.unreached.afterDraw();
      const t5 = performance.now();
      if (f < WARM) continue;
      const s = times[a];
      s[0].push(t1 - t0); s[1].push(t3 - t2); s[2].push(t2 - t1 + (t5 - t4)); s[3].push(t4 - t3); s[4].push(t5 - t0);
    }
  }
  console.log(`\n${n} emitters`);
  console.log(['arm'.padEnd(10), ...PASSES.map((p) => `${p} med/mean`.padStart(18))].join(''));
  for (let a = 0; a < ARMS.length; a++) {
    const cells = times[a].map((v) => {
      const s = [...v].sort((x, y) => x - y);
      return `${s[s.length >> 1].toFixed(3)} / ${(v.reduce((x, y) => x + y, 0) / v.length).toFixed(3)}`.padStart(18);
    });
    console.log([ARMS[a].name.padEnd(10), ...cells].join(''));
  }
  for (let a = 0; a < ARMS.length; a++) {
    const st = worlds[a].particles.stats;
    let frozen = 0;
    worlds[a].fx.forEachSystem((s) => { if (s.isDegradedOut) frozen++; });
    console.log(`  ${ARMS[a].name.padEnd(10)} walked ${worlds[a].fx.activeCount}, degraded out ${frozen}, acgl2 slots ${st.emitters}, not laid out ${st.degradedOut}, particles ${st.particles}, instances ${st.instances}`);
  }
}

/**
 * `World.cellBounds` over the REAL Holtburg scene (needs the client dats): the draw lists with the landscape walk skipping cells by their parts' real bounds are the
 * lists without it, record for record. Two worlds take the same operations (blocks, server objects walking, teleporting, flying, scaled tall, hidden, removed,
 * a block unloaded and loaded again), one with the bounds on throughout, so what is compared includes keeping the bounds, not only building them.
 */
import { existsSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { Acgl2, RECOMMENDED_DYNAMIC_PARTS, REC_INTS, type FrameInput, type ObjectRec, type World } from '../packages/acgl2/src/index.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';

const HAS_DATS = existsSync(DAT_PATHS.portal) && existsSync(DAT_PATHS.cell);
/** Holtburg: block 0xA9B4, cell (3, 0). */
const PARK = { x: 32532, z: 34567 };
const BLOCKS: number[] = [];
for (let bx = 0xa8; bx <= 0xaa; bx++) for (let by = 0xb3; by <= 0xb5; by++) BLOCKS.push(((bx << 24) | (by << 16) | 0xffff) >>> 0);
const SETUPS = [0x02000001, 0x020011c3];
const VFOV = (60 * Math.PI) / 180, ASPECT = 1.5;
/** Half the horizontal and vertical view angles: a camera turned by these has a frustum plane lying exactly on a world axis. */
const HALF_H = Math.atan(Math.tan(VFOV / 2) * ASPECT), HALF_V = VFOV / 2;

function frame(cam: [number, number, number], yaw: number, pitch: number, degMul = 0): FrameInput {
  const f = [Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), Math.cos(yaw) * Math.cos(pitch)];
  const rl = Math.hypot(f[2], f[0]);
  const r = [-f[2] / rl, 0, f[0] / rl];
  const u = [r[1] * f[2] - r[2] * f[1], r[2] * f[0] - r[0] * f[2], r[0] * f[1] - r[1] * f[0]];
  const dot = (a: number[]): number => a[0] * cam[0] + a[1] * cam[1] + a[2] * cam[2];
  const view = new Float64Array([r[0], u[0], -f[0], 0, r[1], u[1], -f[1], 0, r[2], u[2], -f[2], 0, -dot(r), -dot(u), dot(f), 1]);
  const k = 1 / Math.tan(VFOV / 2), near = 0.5, far = 2000;
  const proj = new Float32Array([k / ASPECT, 0, 0, 0, 0, k, 0, 0, 0, 0, (far + near) / (near - far), -1, 0, 0, (2 * far * near) / (near - far), 0]);
  return {
    view, proj, cameraPos: new Float64Array(cam),
    env: { sunDir: new Float32Array([0, 1, 0]), sunColor: new Float32Array([1, 1, 1]), ambient: new Float32Array([0.3, 0.3, 0.3]), objectAmbientScale: 1, fog: null },
    degMul, outputSrgb: true, frameNo: 1,
  };
}

/** A fixed pseudo-random sequence, so a failure names a camera that can be drawn again. */
function seeded(seed: number): () => number {
  let s = seed >>> 0;
  return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };
}

const sameInts = (a: Int32Array, b: Int32Array, n: number): number => { for (let k = 0; k < n; k++) if (a[k] !== b[k]) return k; return -1; };

/** The first difference between what the two worlds' last culls filled, or '' when they are identical. */
function difference(x: World, y: World): string {
  if (x.opaqueCount !== y.opaqueCount) return `opaque records ${x.opaqueCount} vs ${y.opaqueCount}`;
  if (x.alphaCount !== y.alphaCount) return `alpha records ${x.alphaCount} vs ${y.alphaCount}`;
  if (x.opaqueSplit !== y.opaqueSplit || x.alphaSplit !== y.alphaSplit || x.clipRangeCount !== y.clipRangeCount) return 'splits';
  let at = sameInts(x.opaqueList, y.opaqueList, x.opaqueCount * REC_INTS);
  if (at >= 0) return `opaque word ${at}`;
  at = sameInts(x.alphaList, y.alphaList, x.alphaCount * REC_INTS);
  if (at >= 0) return `alpha word ${at}`;
  at = sameInts(x.clipRanges, y.clipRanges, x.clipRangeCount * 2);
  if (at >= 0) return `clip range ${at}`;
  for (let k = 0; k < x.alphaCount; k++) if (x.alphaKey[k] !== y.alphaKey[k]) return `alpha key ${k}`;
  if (x.fadingParts !== y.fadingParts) return `fading parts ${x.fadingParts} vs ${y.fadingParts}`;
  const dx = x.dyn!.drawnLastFrame, dy = y.dyn!.drawnLastFrame; // what the host gates animation on
  for (let k = 0; k < dx.length; k++) if (dx[k] !== dy[k]) return `drawnLastFrame word ${k}`;
  if (x.stats.partsDrawn !== y.stats.partsDrawn || x.stats.blocksDrawn !== y.stats.blocksDrawn || x.stats.waterCellsDrawn !== y.stats.waterCellsDrawn) return 'stats';
  return '';
}

/** Every part filed in a grid list lies inside that list's box, and the box inside its block's. Returns how many sphere-in-box checks ran. */
function checkContained(w: World): number {
  const box = new Float64Array(6), blockBox = new Float64Array(6), list: number[] = [];
  let n = 0;
  for (let slot = 0; slot < w.blockCount; slot++) {
    if (w.blockKey[slot] < 0) continue;
    for (let c = 0; c < 64; c++) {
      list.length = 0;
      w.cellParts(slot, c, list);
      if (list.length === 0) continue;
      expect(w.cellBoundsOf(slot * 64 + c, box)).toBe(true);
      w.blockBoundsOf(slot, blockBox);
      for (let k = 0; k < 3; k++) { expect(blockBox[k]).toBeLessThanOrEqual(box[k]); expect(blockBox[k + 3]).toBeGreaterThanOrEqual(box[k + 3]); }
      for (const i of list) {
        const p = [w.cx[i], w.cy[i], w.cz[i]], r = w.rad[i];
        for (let k = 0; k < 3; k++) {
          if (p[k] - r < box[k] || p[k] + r > box[k + 3]) throw new Error(`part ${i} of slot ${slot} cell ${c} is outside its box on axis ${k}: ${p[k]} +- ${r} vs ${box[k]}..${box[k + 3]}`);
        }
        n++;
      }
    }
  }
  return n;
}

describe.skipIf(!HAS_DATS)('acgl2 cell bounds over the real Holtburg scene (needs DAT files)', () => {
  const made: Acgl2[] = [];
  let off: World, on: World;
  let groundY = 0;

  beforeAll(async () => {
    const { RegionDesc } = await import('../packages/dat-parser/src/file-types/RegionDesc.js');
    const { DatReader } = await import('../packages/dat-parser/src/DatReader.js');
    const portalDb = openDat(DAT_PATHS.portal);
    const cellDb = openDat(DAT_PATHS.cell);
    const regionDesc = new RegionDesc(new DatReader(portalDb.getFileData(0x13000000)!));
    for (let n = 0; n < 2; n++) {
      const a = new Acgl2({ gl: createFakeGl().gl, dynamicParts: RECOMMENDED_DYNAMIC_PARTS });
      expect(a.finishPrograms()).toBeNull();
      a.attachDats({ cell: cellDb, portal: portalDb as never, region: regionDesc });
      for (const id of BLOCKS) a.loadBlock(id, true);
      a.world!.reuseStatic = true; // as the host runs it
      made.push(a);
    }
    off = made[0].world!;
    on = made[1].world!;
    on.cellBounds = true;
    // The ground near the park: the mean height of the parts filed around it.
    const list: number[] = [];
    const slot = on.slotOf(0xa9b4ffff);
    for (let c = 0; c < 64; c++) on.cellParts(slot, c, list);
    let sum = 0;
    for (const i of list) sum += on.cy[i];
    groundY = sum / list.length;
    expect(list.length).toBeGreaterThan(50);
  }, 300_000);

  it('gives the same draw lists for 200+ cameras while server objects walk, teleport, fly, grow tall, hide and go, and a block reloads', () => {
    const rnd = seeded(20261228);
    const recs: ObjectRec[][] = made.map((a) => SETUPS.map((id) => a.lib!.objectFor(id, false)!));
    const worlds = [off, on];
    interface Obj { h: number[]; x: number; y: number; z: number; s: number; live: boolean }
    const objs: Obj[] = [];
    const pose = (o: Obj): void => {
      const m = new Float64Array([o.s, 0, 0, 0, 0, o.s, 0, 0, 0, 0, o.s, 0, o.x, o.y, o.z, 1]);
      worlds.forEach((w, k) => w.dyn!.setObjectPose(o.h[k], m));
    };
    const spawn = (): void => {
      const which = rnd() < 0.7 ? 0 : 1;
      const o: Obj = { h: worlds.map((w, k) => w.dyn!.addObject(recs[k][which])), x: PARK.x + (rnd() - 0.5) * 200, y: groundY, z: PARK.z + (rnd() - 0.5) * 200, s: 1, live: true };
      expect(o.h[0]).toBeGreaterThanOrEqual(0);
      pose(o);
      objs.push(o);
    };
    for (let n = 0; n < 60; n++) spawn();

    off.cellBounds = false;
    let timeSec = 10, fading = 0, drawnBits = 0, anchored = 0;
    let cameras = 0, records = 0, testedOff = 0, testedOn = 0, walkedOff = 0, walkedOn = 0, contained = 0;
    const compare = (f: FrameInput, what: string): void => {
      // Detail fade on every camera (a clock that runs), and on every third one the detail levels measured from a character near the camera, not from the camera.
      f.detailFade = true;
      f.timeSec = (timeSec += 0.05);
      if (cameras % 3 === 0) { f.anchorChar = new Float64Array([f.cameraPos[0] + 3, groundY + 1, f.cameraPos[2] + 7]); anchored++; }
      off.cull(f); on.cull(f);
      const d = difference(off, on);
      if (d !== '') throw new Error(`${what} (camera ${cameras}): ${d}`);
      cameras++;
      records += off.opaqueCount;
      testedOff += off.stats.partsTested; testedOn += on.stats.partsTested;
      walkedOff += off.stats.cellsWalked; walkedOn += on.stats.cellsWalked;
      fading += off.fadingParts;
      for (const word of off.dyn!.drawnLastFrame) if (word !== 0) drawnBits++;
    };
    for (let round = 0; round < 40; round++) {
      if (round === 12) for (const w of worlds) w.dyn!.skipUnchanged = true;
      if (round === 17) on.cellBounds = false; // the switch turned off and back on in the middle of the walk: the bounds are fitted again from the lists
      if (round === 19) on.cellBounds = true;
      if (round === 20) for (const w of worlds) w.dyn!.paddedFiling = true;
      if (round === 25) { for (const a of made) a.unloadBlock(BLOCKS[1]); }
      if (round === 28) { for (const a of made) a.loadBlock(BLOCKS[1], true); }
      for (const o of objs) {
        if (!o.live) continue;
        const what = rnd();
        if (what < 0.5) { o.x += (rnd() - 0.5) * 3; o.z += (rnd() - 0.5) * 3; } // walking: mostly inside a cell, sometimes across
        else if (what < 0.62) { o.x = PARK.x + (rnd() - 0.5) * 400; o.z = PARK.z + (rnd() - 0.5) * 400; } // teleport, across blocks
        else if (what < 0.74) o.y = groundY + rnd() * 110; // flying, inside and near the top of today's padded sphere
        else if (what < 0.78) o.y = groundY + 300 + rnd() * 500; // far above it
        else if (what < 0.84) o.s = rnd() < 0.5 ? 1 : 3 + rnd() * 25; // tall and wide
        else if (what < 0.87) { worlds.forEach((w, k) => w.dyn!.hideObject(o.h[k])); continue; }
        else if (what < 0.9) { worlds.forEach((w, k) => w.dyn!.removeObject(o.h[k])); o.live = false; continue; }
        else continue; // stands still: its pose is not sent
        pose(o);
      }
      if (round % 3 === 0) for (let n = 0; n < 4; n++) spawn();
      for (let k = 0; k < 7; k++) {
        const high = rnd() < 0.2;
        const cam: [number, number, number] = [PARK.x + (rnd() - 0.5) * 420, groundY + (high ? 20 + rnd() * 200 : 1 + rnd() * 6), PARK.z + (rnd() - 0.5) * 420];
        const f = frame(cam, rnd() * Math.PI * 2, high ? -rnd() * 1.2 : (rnd() - 0.5) * 0.9, rnd() < 0.2 ? -1 : 0);
        compare(f, `round ${round}`);
        if (k === 0) compare(f, `round ${round}, the same camera again (the reuse path)`);
      }
      // Map view: straight down from high above, then from very high.
      compare(frame([PARK.x + (rnd() - 0.5) * 200, groundY + 250, PARK.z + (rnd() - 0.5) * 200], rnd() * 6, -1.55), `map view, round ${round}`);
      if (round % 4 === 0) compare(frame([PARK.x, groundY + 900, PARK.z], 0, -1.55), `map view from very high, round ${round}`);
      // Looking up at the flyers.
      compare(frame([PARK.x + (rnd() - 0.5) * 100, groundY + 2, PARK.z + (rnd() - 0.5) * 100], rnd() * 6, 0.9), `looking up, round ${round}`);
      if (on.cellBounds) contained += checkContained(on);
    }
    expect(cameras).toBeGreaterThanOrEqual(200);
    expect(records).toBeGreaterThan(cameras * 50); // the cameras see a scene
    expect(contained).toBeGreaterThan(10_000);
    expect(testedOn).toBeLessThan(testedOff * 0.9); // and the bounds skip work
    expect(walkedOn).toBeLessThan(walkedOff);
    expect(off.cellBounds).toBe(false);
    expect(fading).toBeGreaterThan(0); // the fade, the anchor character and the drawn bits were all exercised
    expect(anchored).toBeGreaterThan(50);
    expect(drawnBits).toBeGreaterThan(100);
    console.log(`cell bounds: ${cameras} cameras identical; parts tested ${testedOn} vs ${testedOff}, cells walked ${walkedOn} vs ${walkedOff}, ${contained} containment checks`);
  }, 300_000);

  // A frustum plane laid exactly along a world axis, half a metre inside the outermost part of a cell: the part is drawn by that half metre only, so a box a metre
  // short on that face skips it. Random cameras rarely cut that close.
  const faces: Array<{ name: string; axis: 0 | 1 | 2; sign: 1 | -1; yaw: number; pitch: number }> = [
    { name: '+x', axis: 0, sign: 1, yaw: HALF_H, pitch: 0 },
    { name: '-x', axis: 0, sign: -1, yaw: -HALF_H, pitch: 0 },
    { name: '+z', axis: 2, sign: 1, yaw: HALF_H - Math.PI / 2, pitch: 0 },
    { name: '-z', axis: 2, sign: -1, yaw: HALF_H + Math.PI / 2, pitch: 0 },
    { name: '+y', axis: 1, sign: 1, yaw: 0, pitch: HALF_V },
  ];
  it.each(faces)('gives the same lists with a frustum plane on the $name face of a cell', ({ axis, sign, yaw, pitch }) => {
    const list: number[] = [];
    let drawn = 0, tried = 0;
    for (let slot = 0; slot < on.blockCount && tried < 400; slot++) {
      if (on.blockKey[slot] < 0) continue;
      for (let c = 0; c < 64 && tried < 400; c++) {
        list.length = 0;
        on.cellParts(slot, c, list);
        const at = (i: number): number => (axis === 0 ? on.cx[i] : axis === 1 ? on.cy[i] : on.cz[i]);
        let best = -1;
        for (const i of list) if (i >= on.dynCap && on.rad[i] > 0.6 && (best < 0 || sign * at(i) + on.rad[i] > sign * at(best) + on.rad[best])) best = i;
        if (best < 0) continue;
        const edge = at(best) + sign * (on.rad[best] - 0.5);
        const p: [number, number, number] = [on.cx[best], on.cy[best], on.cz[best]];
        const cam: [number, number, number] = axis === 0 ? [edge, p[1], p[2] - 40] : axis === 2 ? [p[0] + (yaw < 0 ? 40 : -40), p[1], edge] : [p[0], edge, p[2] - 40];
        tried++;
        const f = frame(cam, yaw, pitch);
        off.cull(f); on.cull(f);
        expect(difference(off, on), `slot ${slot} cell ${c} part ${best}`).toBe('');
        for (let k = 0; k < on.opaqueCount; k++) if (on.opaqueList[k * REC_INTS + 2] === best) { drawn++; break; }
      }
    }
    expect(tried).toBeGreaterThan(100);
    expect(drawn).toBeGreaterThan(20); // the targeted part itself is in the list on many of these cameras, so the face is really being cut
  }, 120_000);
});

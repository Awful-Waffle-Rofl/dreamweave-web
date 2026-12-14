/**
 * @ac/world-geom records/objectRecord.ts: the store's contract (keyed by guid plus one self record, in-place records, pooled reuse, part arrays that resize
 * without losing or leaking values) and that it allocates nothing once warm.
 */
import { describe, it, expect } from 'vitest';
import { ObjectRecord, ObjectRecordStore, RECORD_NONE, RECORD_Q_ONE } from '@ac/world-geom/records/objectRecord.js';
import { allocPerFrame, describeAlloc, positiveControl } from './_harness/allocProbe.ts';
import { fileHeldCopy, dropHeldCopy, dropHeldRecordsOf, findHeldCopy, heldCopyInfo, heldRecordPoolSize, setHeldCopyScale } from '../packages/renderer/src/models/HeldRecords.ts';
import { linkPartRecord, linkedRecord } from '../packages/renderer/src/models/PartRecordLink.ts';

describe('ObjectRecord defaults', () => {
  it('a new record is at the origin, unrotated, scale 1, outdoors, undrawn, with no part state', () => {
    const r = new ObjectRecord();
    expect(Array.from(r.pos)).toEqual([0, 0, 0]);
    expect(Array.from(r.quat)).toEqual([0, 0, 0, 1]);
    expect(r.objScale).toBe(1);
    expect(r.cellId).toBe(0);
    expect(r.drawn).toBe(false);
    expect(r.hidden).toBe(false);
    expect(r.noDegrade).toBe(false);
    expect(r.viewerFadeQ).toBe(0);
    expect(r.liveTranslucency).toBeNaN();
    expect(r.partCount).toBe(0);
    expect(RECORD_NONE).toBeNaN();
    expect(RECORD_Q_ONE).toBe(1000000);
  });
  it('cellId holds int32 bits: an env cell id above 2^31 round-trips as its signed value', () => {
    const r = new ObjectRecord();
    r.cellId = 0xa9b40155 | 0;
    expect(r.cellId).toBeLessThan(0);
    expect(r.cellId >>> 0).toBe(0xa9b40155);
  });
});

describe('ObjectRecord part slots written whole (C1a-2)', () => {
  it('setPart makes the slot live, grows the arrays to hold it, and bumps version only when a value changed', () => {
    const r = new ObjectRecord();
    const v0 = r.version;
    r.setPart(3, 250000, false, false, NaN, NaN);
    expect(r.partCount).toBe(4);
    expect(Array.from(r.partLive.subarray(0, 4))).toEqual([0, 0, 0, 1]); // slots 0-2 exist as slots but have no part node
    expect(r.translucencyQ[3]).toBe(250000);
    const v1 = r.version;
    expect(v1).toBeGreaterThan(v0);
    r.setPart(3, 250000, false, false, NaN, NaN); // the same values again (NaN is "none", equal to NaN)
    expect(r.version).toBe(v1);
    r.setPart(3, 250000, false, false, 0.7, NaN); // a luminosity arrives: Float32 storage must not read as a change on the NEXT identical write
    const v2 = r.version;
    expect(v2).toBeGreaterThan(v1);
    r.setPart(3, 250000, false, false, 0.7, NaN);
    expect(r.version).toBe(v2);
    expect(r.luminous[3]).toBeCloseTo(0.7, 6);
    r.setPart(3, 250000, true, false, 0.7, NaN);
    expect(r.partHidden[3]).toBe(1);
    expect(r.version).toBeGreaterThan(v2);
    r.setPart(3, 250000, true, true, 0.7, 0.5);
    expect(r.undrawnKids[3]).toBe(1); expect(r.diffuse[3]).toBeCloseTo(0.5, 6);
  });
  it('ensurePart marks a slot live without touching its values; clearParts drops every slot and a regrown slot starts at the defaults', () => {
    const r = new ObjectRecord();
    r.ensurePart(1);
    expect(r.partLive[1]).toBe(1);
    expect(r.translucencyQ[1]).toBe(0);
    const v = r.version;
    r.ensurePart(1);
    expect(r.version).toBe(v);
    r.setPart(1, 900000, true, true, 1, 1);
    r.clearParts();
    expect(r.partCount).toBe(0);
    r.ensurePart(1);
    expect(r.partLive[1]).toBe(1); expect(r.translucencyQ[1]).toBe(0); expect(r.partHidden[1]).toBe(0); expect(r.undrawnKids[1]).toBe(0);
    expect(r.luminous[1]).toBeNaN(); expect(r.diffuse[1]).toBeNaN();
  });
  it('part slots are not live after reset, and a pooled record\'s next object never sees the last one\'s parts', () => {
    const st = new ObjectRecordStore();
    const a = st.acquire(1); a.setPart(2, 1000000, true, false, 0.5, 0.5);
    st.remove(1);
    const b = st.acquire(2);
    expect(b).toBe(a);
    expect(b.partCount).toBe(0);
    b.ensurePart(2);
    expect(b.translucencyQ[2]).toBe(0); expect(b.partHidden[2]).toBe(0); expect(b.luminous[2]).toBeNaN();
  });
  it('setPart allocates nothing once the arrays hold the slot', () => {
    const r = new ObjectRecord();
    r.setPartCount(8);
    let n = 0;
    const once = (): void => { n++; r.setPart(n & 7, (n % 90) * 10000, (n & 1) === 0, false, (n % 10) / 10, NaN); };
    const res = allocPerFrame(once, {});
    expect(res.bytesPerFrame, describeAlloc(res)).toBeLessThan(8);
  });
});

describe('ObjectRecord parts', () => {
  it('growing makes every new slot default: translucency 0, drawn, luminous and diffuse none', () => {
    const r = new ObjectRecord();
    r.setPartCount(5);
    expect(r.partCount).toBe(5);
    for (let i = 0; i < 5; i++) {
      expect(r.translucencyQ[i]).toBe(0);
      expect(r.partHidden[i]).toBe(0);
      expect(r.undrawnKids[i]).toBe(0);
      expect(r.luminous[i]).toBeNaN();
      expect(r.diffuse[i]).toBeNaN();
    }
  });
  it('growing past the capacity keeps the live values', () => {
    const r = new ObjectRecord();
    r.setPartCount(3);
    r.translucencyQ[1] = 500000; r.partHidden[2] = 1; r.undrawnKids[0] = 1; r.luminous[1] = 0.5; r.diffuse[2] = 0.25;
    r.setPartCount(40);
    expect(r.translucencyQ.length).toBeGreaterThanOrEqual(40);
    expect(r.translucencyQ[1]).toBe(500000);
    expect(r.partHidden[2]).toBe(1);
    expect(r.undrawnKids[0]).toBe(1);
    expect(r.luminous[1]).toBeCloseTo(0.5, 6);
    expect(r.diffuse[2]).toBeCloseTo(0.25, 6);
    expect(r.luminous[3]).toBeNaN();
    expect(r.translucencyQ[39]).toBe(0);
  });
  it('shrinking then growing again within the capacity gives defaults, not the old values, and keeps the same arrays', () => {
    const r = new ObjectRecord();
    r.setPartCount(10);
    const tq = r.translucencyQ;
    r.translucencyQ[7] = 123; r.partHidden[8] = 1; r.luminous[9] = 1;
    r.setPartCount(4);
    expect(r.partCount).toBe(4);
    r.setPartCount(10);
    expect(r.translucencyQ).toBe(tq); // no reallocation
    expect(r.translucencyQ[7]).toBe(0);
    expect(r.partHidden[8]).toBe(0);
    expect(r.luminous[9]).toBeNaN();
  });
  it('version moves when the part count changes and when a writer touches the parts, and not on a no-op resize', () => {
    const r = new ObjectRecord();
    const v0 = r.version;
    r.setPartCount(2);
    const v1 = r.version;
    expect(v1).toBeGreaterThan(v0);
    r.setPartCount(2);
    expect(r.version).toBe(v1);
    r.touchParts();
    expect(r.version).toBeGreaterThan(v1);
  });
  it('a bad part count throws', () => {
    const r = new ObjectRecord();
    expect(() => r.setPartCount(-1)).toThrow(RangeError);
    expect(() => r.setPartCount(1.5)).toThrow(RangeError);
  });
});

describe('ObjectRecordStore', () => {
  it('acquire answers the same record for a guid until it is removed; get and has agree', () => {
    const s = new ObjectRecordStore();
    expect(s.get(0x80000001)).toBeUndefined();
    const a = s.acquire(0x80000001);
    expect(a.guid).toBe(0x80000001);
    expect(s.acquire(0x80000001)).toBe(a);
    expect(s.get(0x80000001)).toBe(a);
    expect(s.has(0x80000001)).toBe(true);
    expect(s.size).toBe(1);
  });
  it('records are independent', () => {
    const s = new ObjectRecordStore();
    const a = s.acquire(1), b = s.acquire(2);
    a.pos[0] = 5; a.drawn = true;
    expect(b.pos[0]).toBe(0);
    expect(b.drawn).toBe(false);
  });
  it('remove hands the record back reset, and the next acquire reuses that very object', () => {
    const s = new ObjectRecordStore();
    const a = s.acquire(1);
    a.pos[1] = 9; a.quat[0] = 0.5; a.objScale = 3; a.cellId = 77; a.drawn = true; a.hidden = true; a.noDegrade = true; a.viewerFadeQ = 400000; a.liveTranslucency = 0.3;
    a.setPartCount(6); a.translucencyQ[2] = 9; a.partHidden[3] = 1; a.luminous[1] = 2;
    expect(s.remove(1)).toBe(true);
    expect(s.has(1)).toBe(false);
    expect(s.size).toBe(0);
    expect(s.remove(1)).toBe(false);
    const b = s.acquire(2);
    expect(b).toBe(a);
    expect(b.guid).toBe(2);
    expect(Array.from(b.pos)).toEqual([0, 0, 0]);
    expect(Array.from(b.quat)).toEqual([0, 0, 0, 1]);
    expect(b.objScale).toBe(1); expect(b.cellId).toBe(0);
    expect(b.drawn).toBe(false); expect(b.hidden).toBe(false); expect(b.noDegrade).toBe(false);
    expect(b.viewerFadeQ).toBe(0); expect(b.liveTranslucency).toBeNaN();
    expect(b.partCount).toBe(0);
    b.setPartCount(6);
    expect(b.translucencyQ[2]).toBe(0); expect(b.partHidden[3]).toBe(0); expect(b.luminous[1]).toBeNaN();
  });
  it('the self record is separate, flagged, and never a guid key', () => {
    const s = new ObjectRecordStore();
    expect(s.self.self).toBe(true);
    expect(s.size).toBe(0);
    s.self.pos[0] = 4;
    const a = s.acquire(0);
    expect(a).not.toBe(s.self);
    expect(a.self).toBe(false);
    s.clear();
    expect(s.self.self).toBe(true);
    expect(s.self.pos[0]).toBe(0);
    expect(s.size).toBe(0);
  });
  it('forEach walks every guid record once and clear empties them', () => {
    const s = new ObjectRecordStore();
    for (let g = 10; g < 15; g++) s.acquire(g);
    const seen: number[] = [];
    s.forEach((r, g) => { expect(r.guid).toBe(g); seen.push(g); });
    expect(seen).toEqual([10, 11, 12, 13, 14]);
    s.clear();
    expect(s.size).toBe(0);
  });
});

describe('ObjectRecordStore allocation', () => {
  const opts = { frames: 1000, windows: 8, warmup: 20000 };
  // The churn uses guids below 2^31: a guid above it is a heap number in V8, so passing it to `remove` / `acquire` boxes it (16 B each), which is the caller's cost
  // (the object feed's own books note the same), not the store's. The per-frame path (`forEach` and the field writes) takes no guid argument.
  it('writing every field of 64 warm records, and a remove-then-acquire churn through the pool, allocate nothing', () => {
    const s = new ObjectRecordStore();
    const guids: number[] = [];
    for (let i = 0; i < 64; i++) { const g = 0x40000000 + i; guids.push(g); s.acquire(g).setPartCount(12); }
    let n = 0;
    const touch = (r: ObjectRecord): void => {
      r.pos[0] = n; r.pos[1] = n * 2; r.pos[2] = n * 3;
      r.quat[0] = 0; r.quat[3] = 1;
      r.cellId = n | 0; r.drawn = (n & 1) === 0; r.viewerFadeQ = n & 1023; r.liveTranslucency = 0.5;
      for (let p = 0; p < r.partCount; p++) { r.translucencyQ[p] = n; r.partHidden[p] = n & 1; r.luminous[p] = 0.5; r.diffuse[p] = 1; }
      r.touchParts();
    };
    const step = (): void => {
      n++;
      s.forEach(touch);
      // Churn: one object leaves and one arrives, through the pool, with the same part count (no growth).
      const k = n & 63;
      const old = guids[k];
      s.remove(old);
      const g = 0x40000100 + (n & 0xffff);
      guids[k] = g;
      s.acquire(g).setPartCount(12);
    };
    for (let i = 0; i < 200; i++) step();
    const res = allocPerFrame(step, opts);
    console.log(`RECORD_ALLOC ${res.bytesPerFrame.toFixed(2)} B/frame, floor ${res.noiseFloor.toFixed(2)}`);
    expect(res.bytesPerFrame, describeAlloc(res)).toBeLessThan(8);
  });
  it('positive control: the probe reads a per-frame allocation', () => {
    const control = positiveControl({ frames: 1000, windows: 8, warmup: 2000 });
    expect(control.bytesPerFrame, describeAlloc(control)).toBeGreaterThan(100);
  });
});

describe('held copy records (C1b-1; no scene root needed: a root is any object)', () => {
  it('a new record has no held fields; reset clears them and empties the list', () => {
    const r = new ObjectRecord();
    expect([r.heldGuid, r.heldLoc, r.held.length]).toEqual([0, -1, 0]);
    expect(r.heldPlacement).toBeNaN();
    r.heldGuid = 5; r.heldLoc = 3; r.heldPlacement = 7; r.held.push(new ObjectRecord());
    r.reset();
    expect([r.heldGuid, r.heldLoc, r.held.length]).toEqual([0, -1, 0]);
    expect(r.heldPlacement).toBeNaN();
  });

  it('fileHeldCopy lists a record of its own on the holder with the item guid, location and placement (NaN means none) and its Setup and scale', () => {
    const holder = new ObjectRecord();
    const a = fileHeldCopy(holder, 0x80000001, 3, NaN, { setupId: 0x02000005, objScale: 1.5 });
    expect(holder.held).toEqual([a]);
    expect([a.heldGuid, a.heldLoc, a.objScale]).toEqual([0x80000001, 3, 1.5]);
    expect(a.heldPlacement).toBeNaN();
    expect(heldCopyInfo(a)).toEqual({ setupId: 0x02000005, objScale: 1.5, translucency: 0 }); // C5c: the item's own translucency (0 when the caller gives none)
    expect(findHeldCopy(holder, 0x80000001)).toBe(a);
    // The same item again replaces its copy: a NEW record, so the feed sees a new copy; the old one is released first and its record is pooled.
    const seen: number[] = [];
    const b = fileHeldCopy(holder, 0x80000001, 4, 9, { setupId: 0x02000005, objScale: 1 }, (r) => seen.push(r.heldLoc));
    expect(seen).toEqual([3]);
    expect(holder.held).toEqual([b]);
    expect([b.heldLoc, b.heldPlacement]).toEqual([4, 9]);
    dropHeldRecordsOf(holder);
  });

  it('dropHeldCopy resets the record, takes it off the list and pools it; the next copy gets it back with a newer epoch', () => {
    const holder = new ObjectRecord();
    const a = fileHeldCopy(holder, 1, 1, 0, undefined);
    const e = a.epoch;
    dropHeldCopy(a);
    expect(holder.held).toHaveLength(0);
    expect(a.heldGuid).toBe(0);
    expect(heldCopyInfo(a)).toBeUndefined();
    const pooled = heldRecordPoolSize();
    const b = fileHeldCopy(holder, 2, 1, 0, undefined);
    expect(b).toBe(a); // pooled and reused
    expect(b.epoch).toBeGreaterThan(e);
    expect(heldRecordPoolSize()).toBe(pooled - 1);
    dropHeldCopy(b);
    dropHeldCopy(b); // idempotent
  });

  it('an object\'s or the player\'s own record is never pooled by dropHeldCopy (it is no copy)', () => {
    const self = new ObjectRecord();
    self.pos[0] = 3;
    const pooled = heldRecordPoolSize();
    dropHeldCopy(self);
    expect(self.pos[0]).toBe(3);
    expect(heldRecordPoolSize()).toBe(pooled);
  });

  it('two copies at one location are siblings on the holder; dropHeldCopy hands back one and leaves the others; dropHeldRecordsOf hands back all', () => {
    const holder = new ObjectRecord();
    const r1 = fileHeldCopy(holder, 1, 1, 0, undefined);
    const r2 = fileHeldCopy(holder, 2, 1, 0, undefined); // the atlatl and its dart: the same location, no nesting
    const r3 = fileHeldCopy(holder, 3, 3, 0, undefined);
    expect(holder.held).toEqual([r1, r2, r3]);
    dropHeldCopy(r2);
    expect(holder.held).toEqual([r1, r3]);
    const seen: number[] = [];
    dropHeldRecordsOf(holder, (r) => seen.push(r.heldGuid));
    expect(seen.sort()).toEqual([1, 3]);
    expect(holder.held).toHaveLength(0);
  });

  it('a ScaleHook ramp rewrites the copy\'s scale (what its pose is composed from); a record that is no copy refuses', () => {
    const holder = new ObjectRecord();
    const c = fileHeldCopy(holder, 5, 1, 0, { setupId: 1, objScale: 1 });
    expect(setHeldCopyScale(c, 2.5)).toBe(true);
    expect([c.objScale, heldCopyInfo(c)!.objScale]).toEqual([2.5, 2.5]);
    expect(setHeldCopyScale(holder, 2)).toBe(false);
    expect(holder.objScale).toBe(1);
    dropHeldRecordsOf(holder);
  });
});

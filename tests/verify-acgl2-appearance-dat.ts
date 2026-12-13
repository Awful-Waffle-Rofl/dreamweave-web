/**
 * @ac/acgl2 appearance (A3.1) against the three.js path, on real data: the CreateObject messages of the committed packet corpus
 * (tests/fixtures/ac-session-001.bin, a real ACE session: the player and the town's NPCs, each with its real ObjDesc: base palette, sub-palettes, texture
 * changes, part changes) go through the same conversion the three.js path uses (`buildAppearanceOverrides`), the Setup's parts are resolved with the part
 * changes (`resolveSetupParts`), and for every (part, surface slot) the part's chain draws, the REAL `MaterialFactory.getMaterial` (a spy TextureManager
 * records what it asks for) is the oracle for which texture and palette the surface shows. acgl2's resolved image must name the same texture and the same
 * palette, and the three.js override key (`overrideCacheKey`) must partition the (part, surface) pairs consistently with acgl2's image ids.
 *
 * Needs the dats (the real surfaces and textures): skipped without them, with a positive control that the corpus holds enough creatures when they run.
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { ClientConnection, decodeCaptureFrames, type ConnectionEvent } from '@ac/network';
import { Acgl2, AppearanceLib, ModelLib, RECOMMENDED_DYNAMIC_PARTS, REC_INTS, ServerObjects, type ObjectRec } from '../packages/acgl2/src/index.js';
import { hashPaletteColors, resolveSetupParts } from '../packages/world-geom/src/index.js';
import type { DatFileSource } from '../packages/dat-parser/src/RangedDat.js';
import { MaterialFactory, overrideCacheKey } from '../packages/renderer/src/models/MaterialFactory.js';
import { buildAppearanceOverrides, type AppearanceData } from '../packages/renderer/src/models/AppearanceOverrides.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';
import { blockId, frame, matrix } from './_harness/acgl2WorldRig.ts';
import * as G from './_harness/worldGeomSurfaceSrcGrids.js';

const HAS_DATS = existsSync(DAT_PATHS.portal);

interface CreateObj extends AppearanceData { guid: number; name: string; setupId: number; motionTableId: number; itemType: number }

/** The corpus's CreateObject events (the replay of tests/verify-session-replay-corpus.ts). */
function corpusObjects(): CreateObj[] {
  const g = globalThis as { WebSocket?: unknown };
  if (typeof g.WebSocket === 'undefined') g.WebSocket = class { static readonly OPEN = 1; };
  const frames = decodeCaptureFrames(new Uint8Array(readFileSync(resolve(__dirname, 'fixtures', 'ac-session-001.bin'))));
  const events: ConnectionEvent[] = [];
  const conn = new ClientConnection('ws://replay-not-connected');
  (conn as unknown as { lastAccount: string }).lastAccount = 'replay';
  (conn as unknown as { lastPassword: string }).lastPassword = 'replay'; // placeholder, not a credential. privacy-scan: allow lastPassword=replay
  conn.on((e) => events.push(e));
  (conn as unknown as { ws: unknown }).ws = { readyState: 1, send: () => {}, close: () => {} };
  for (const f of frames) { try { (conn as unknown as { handlePacket(p: Uint8Array): void }).handlePacket(f); } catch { /* a throwing frame is the replay test's business */ } }
  return events.filter((e) => e.type === 'objectCreate').map((e) => e.data as unknown as CreateObj);
}

/** Creatures (itemType 16, a motion table) whose ObjDesc changes something, one per distinct (Setup, appearance), by guid. */
function creatures(): CreateObj[] {
  const seen = new Set<string>();
  const out: CreateObj[] = [];
  for (const d of corpusObjects().filter((o) => o.itemType === 16 && o.motionTableId !== 0 && (o.subPalettes.length > 0 || o.textureChanges.length > 0)).sort((a, b) => a.guid - b.guid)) {
    const key = JSON.stringify([d.setupId, d.basePalette, d.subPalettes, d.textureChanges, d.animPartChanges]);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(d);
  }
  return out;
}

const IDENTITY = matrix(0, 0, 0);
const ownImage = (surface: { origTextureId: number; origPaletteId: number }, isClip: boolean, clamp: boolean): string => `t:${surface.origTextureId}:${surface.origPaletteId}:${isClip ? 1 : 0}:${clamp ? 1 : 0}`;

describe.skipIf(!HAS_DATS)('appearance vs the three.js path - real CreateObject / ObjDesc from the packet corpus, real dats', () => {
  let portal: ReturnType<typeof openDat>;
  let lib: ModelLib;
  let a: Acgl2;
  let app: AppearanceLib;
  let factory: MaterialFactory;
  const spy = G.spyTextures();

  beforeAll(() => {
    portal = openDat(DAT_PATHS.portal);
    const fake = createFakeGl();
    a = new Acgl2({ gl: fake.gl, dynamicParts: RECOMMENDED_DYNAMIC_PARTS });
    expect(a.finishPrograms()).toBeNull();
    lib = new ModelLib({ portal: portal as unknown as DatFileSource }, a.arena!, a.textures!, a.surfaces!);
    a.world!.store = lib;
    app = new AppearanceLib(a.world!.dyn!, lib);
    factory = new MaterialFactory(portal as never, spy.tm as never);
  });

  /** An object record for the creature as the object build will make it: the Setup's parts with the ObjDesc's part changes, Resting placement, each part's chain. */
  function recFor(d: CreateObj, partChanges: Map<number, number> | undefined): ObjectRec {
    const setup = lib.setupOf(d.setupId)!;
    expect(setup, `setup ${d.setupId.toString(16)}`).toBeTruthy();
    const parts = [];
    for (const p of resolveSetupParts(setup, undefined, { partChanges })) {
      const chain = lib.chainFor(p.gfxObjId, false);
      if (chain < 0) continue;
      lib.chains[chain].refs++;
      parts.push({ gfxId: p.gfxObjId, chain, local: IDENTITY, index: p.partIndex, scale: null });
    }
    return { objId: d.setupId, parts, key: d.guid, refs: 0 };
  }

  it('the corpus holds enough creatures with a real ObjDesc (positive control: this is not an idle loop)', () => {
    const cs = creatures();
    expect(cs.length).toBeGreaterThanOrEqual(10);
    expect(cs.some((c) => c.name === '+TestChar')).toBe(true);                       // a player
    expect(new Set(cs.map((c) => c.setupId)).size).toBeGreaterThanOrEqual(2);        // more than one body
    expect(cs.every((c) => c.animPartChanges.length > 0)).toBe(true);
  });

  it('per (part, surface): acgl2 resolves the texture and the palette that MaterialFactory asks the TextureManager for, and the same override key means the same image', () => {
    const cs = creatures();
    const dec = lib.decoder;
    let bodies = 0, pairs = 0, withPalette = 0, withTexChange = 0, changed = 0, sameAsOwn = 0, untextured = 0;
    const imageOfKey = new Map<string, string>();
    const hashOfP = new Map<string, string>(), pOfHash = new Map<string, string>();
    for (const d of cs) {
      const ov = buildAppearanceOverrides(d, (id) => dec.getPaletteColors(id));
      const rec = recFor(d, ov.partChanges);
      expect(rec.parts.length, d.name).toBeGreaterThan(0);
      if (rec.parts.length > 10) bodies++;
      const h = a.world!.dyn!.addObject(rec);
      expect(h, d.name).toBeGreaterThanOrEqual(0);
      expect(app.set(h, { perPartTextureOverrides: ov.perPartTextureOverrides, paletteColors: ov.paletteColors })).toBe(true);
      expect(app.complete(h), `${d.name}: every pair got its texture`).toBe(true);
      const resolved = app.resolvedOf(h);
      const seen = new Set<string>();
      for (let k = 0; k < rec.parts.length; k++) {
        const part = rec.parts[k];
        const texOv = ov.perPartTextureOverrides?.get(part.index);
        for (const from of lib.chainSlots(part.chain)) {
          const s = lib.slotSurface(from)!;
          if (!s.surface) continue;
          pairs++;
          if (ov.paletteColors) withPalette++;
          if (texOv) withTexChange++;
          // three.js: the real getMaterial, what it asks the TextureManager for, and its override key
          spy.reset();
          factory.getMaterial(s.surfaceId, undefined, texOv, ov.paletteColors, false, s.clamp);
          const req = spy.last();
          const hit = resolved.find((r) => r.part === k && r.from === from);
          const key = overrideCacheKey(s.surfaceId, undefined, texOv, ov.paletteColors, false, s.clamp);
          let want: string | null;
          if (req.kind === 'none') want = null;
          else if (req.kind === 'palette') want = `t:${req.textureId}:${hashPaletteColors(req.paletteColors)}:${req.isClip ? 1 : 0}:${s.clamp ? 1 : 0}`;
          else want = `t:${req.textureId}:${req.paletteId ?? 0}:${req.isClip ? 1 : 0}:${s.clamp ? 1 : 0}`;
          const label = `${d.name} part ${k} (setup part ${part.index}) surface ${s.surfaceId.toString(16)}${s.clamp ? ' clamp' : ''}`;
          if (want === null) { untextured++; expect(hit, label).toBeUndefined(); continue; }
          if (want === s.imageId || want === ownImage(s.surface, req.kind === 'palette' || req.kind === 'plain' ? req.isClip : false, s.clamp)) { sameAsOwn++; expect(hit, `${label}: the same image as the model's own`).toBeUndefined(); continue; }
          expect(hit, label).toBeDefined();
          expect(hit!.image, label).toBe(want);
          changed++;
          seen.add(`${k}|${from}`);
          // the same three.js key always means the same image; and its palette segment pairs one-to-one with acgl2's palette hash
          const prior = imageOfKey.get(key);
          if (prior !== undefined) expect(prior, `${label}: key ${key}`).toBe(want); else imageOfKey.set(key, want);
          if (req.kind === 'palette') {
            const p = key.slice(key.indexOf('|p:') + 3), hs = hashPaletteColors(req.paletteColors);
            expect(hashOfP.get(p) ?? hs, label).toBe(hs);
            expect(pOfHash.get(hs) ?? p, label).toBe(p);
            hashOfP.set(p, hs); pOfHash.set(hs, p);
          }
        }
      }
      expect(resolved.map((r) => `${r.part}|${r.from}`).sort(), `${d.name}: acgl2 resolves exactly the pairs three.js changes, no more`).toEqual([...seen].sort());
    }
    expect(cs.length).toBeGreaterThanOrEqual(10);
    expect(bodies).toBeGreaterThanOrEqual(10);                                       // ten or more full bodies (players and humanoid NPCs), not only small things
    expect(pairs).toBeGreaterThan(300);
    expect(withPalette).toBeGreaterThan(300);
    expect(withTexChange).toBeGreaterThan(50);
    expect(changed).toBeGreaterThan(300);
    expect(hashOfP.size).toBeGreaterThanOrEqual(5);                                  // several distinct palettes, so the bijection above is not trivial
    expect(untextured + sameAsOwn).toBeGreaterThanOrEqual(0);
    const stats = app.stats;
    expect(stats.refused).toBe(0);
    expect(lib.overrideStats.bindings).toBeLessThanOrEqual(stats.held);              // shared: fewer bindings than references
  }, 300_000);

  it('the draw records of a recoloured part carry acgl2\'s slot and bucket, and no record names a slot the part was remapped away from', () => {
    const cs = creatures();
    const d = cs.find((c) => c.name === '+TestChar')!;
    const ov = buildAppearanceOverrides(d, (id) => lib.decoder.getPaletteColors(id));
    const rec = recFor(d, ov.partChanges);
    const w = a.world!;
    w.addBlock(blockId(0, 0));
    const h = w.dyn!.addObject(rec);
    w.dyn!.setObjectPose(h, matrix(60, 0, 40));
    app.set(h, { perPartTextureOverrides: ov.perPartTextureOverrides, paletteColors: ov.paletteColors });
    w.cull(frame([60, 6, -10], { degMul: 0 }));
    const o = { first: 0, count: 0 }; w.dyn!.rowsOf(h, o);
    const resolved = app.resolvedOf(h);
    let overrideRecords = 0;
    for (let k = 0; k < o.count; k++) {
      const row = o.first + k;
      const mine = resolved.filter((r) => r.part === k);
      const recs: Array<{ slot: number; bucket: number }> = [];
      for (let n = 0; n < w.opaqueCount; n++) { const x = n * REC_INTS; if (w.opaqueList[x + 2] === row) recs.push({ bucket: w.opaqueList[x + 1], slot: w.opaqueList[x + 3] }); }
      for (const r of mine) {
        expect(recs.some((x) => x.slot === r.from), `part ${k}: slot ${r.from} was remapped away`).toBe(false);
        for (const x of recs) if (x.slot === r.slot) { expect(x.bucket).toBe(r.bucket); overrideRecords++; }
      }
    }
    expect(overrideRecords).toBeGreaterThan(5);
    expect(w.opaqueCount).toBeGreaterThan(5);
  });
  it('wired through the A3.2 seam (ServerObjects.onObjDesc): created with the corpus ObjDesc the player is recoloured in the draw records, and removing it gives every reference back', () => {
    const d = creatures().find((c) => c.name === '+TestChar')!;
    const w = a.world!;
    w.addBlock(blockId(0, 0));
    const so = new ServerObjects(w.dyn!, lib);
    so.onObjDesc = (h, desc) => {
      const ov = buildAppearanceOverrides(desc as AppearanceData, (id) => lib.decoder.getPaletteColors(id));
      app.set(h, { perPartTextureOverrides: ov.perPartTextureOverrides, paletteColors: ov.paletteColors });
    };
    const before = app.stats;
    const h = so.create({ setupId: d.setupId, desc: d });
    expect(h).toBeGreaterThanOrEqual(0);
    const resolved = app.resolvedOf(h);
    expect(resolved.length).toBeGreaterThan(20);
    expect(app.stats.objects).toBe(before.objects + 1);
    expect(so.setPose(h, matrix(60, 0, 40))).toBe(true);
    w.cull(frame([60, 6, -10], { degMul: 0 }));
    const o = { first: 0, count: 0 }; w.dyn!.rowsOf(h, o);
    let overrideRecords = 0, changedParts = 0;
    for (let k = 0; k < o.count; k++) {
      const mine = resolved.filter((r) => r.part === k);
      if (mine.length > 0) changedParts++;
      for (let n = 0; n < w.opaqueCount; n++) {
        const x = n * REC_INTS;
        if (w.opaqueList[x + 2] !== o.first + k) continue;
        for (const r of mine) {
          expect(w.opaqueList[x + 3], `part ${k}: slot ${r.from} was remapped away`).not.toBe(r.from);
          if (w.opaqueList[x + 3] === r.slot) { expect(w.opaqueList[x + 1]).toBe(r.bucket); overrideRecords++; }
        }
      }
    }
    expect(changedParts).toBeGreaterThan(10);
    expect(overrideRecords).toBeGreaterThan(5);
    expect(so.remove(h)).toBe(true);
    expect(app.resolvedOf(h)).toHaveLength(0);
    expect(app.stats).toEqual(before);
  });
});

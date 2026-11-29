/**
 * DreamWeave chargen preview set: coverage on the real portal.dat (LOCAL ONLY:
 * skips when the dats are absent, like the other dat-dependent tests; point
 * ACJS_DAT_DIR at a directory holding client_portal.dat).
 *
 * For every heritage + sex and every option value (each hair / eye / nose /
 * mouth / clothing choice, each hair / skin / clothing shade and colour), the
 * character model is built over a STRICT resident DAT fed only from the
 * generated set, the way the browser will: the pack (inflated, hashes
 * verified), plus the big files the pack's index names for the ids the build
 * is about to read (bigFilesNeeded), fetched from the object store. A read of
 * a file that exists in the DAT but is not resident is a miss, and a miss
 * fails the test. A mutation check drops one dep from one index and expects
 * the same check to fail.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { DatDatabase, type DatResidentSource } from '../packages/dat-parser/src/DatDatabase.js';
import { chargenAppearanceIds, chargenBaseIds } from '../packages/renderer/src/models/ChargenPrefetch.js';
import { bigFilesNeeded, openObject, openPack, packFor, type ChargenPack } from '../packages/renderer/src/dreamweave/chargenSet/format.js';
import { buildChargenSet, chargenCoverageVariants, defaultAppearance, type BuiltSet } from '../tools/lib/chargen-set-build.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';

const present = existsSync(DAT_PATHS.portal);

interface Strict { db: DatDatabase; misses: Set<number>; resident: Map<number, Uint8Array> }

/** A DatDatabase whose resident files are exactly `resident`; a read of an existing, non-resident file is recorded in `misses`. */
function strictDat(real: DatDatabase, resident: Map<number, Uint8Array>): Strict {
  const misses = new Set<number>();
  const src: DatResidentSource = {
    kind: 'resident',
    header: { blockSize: real.blockSize, dataSet: real.dataSet, dataSubset: real.dataSubset, masterMapId: real.masterMapId },
    get: (id) => {
      const f = resident.get(id >>> 0);
      if (f) return f.slice().buffer as ArrayBuffer;
      if (real.hasFile(id)) misses.add(id >>> 0);
      return null;
    },
    has: (id) => real.hasFile(id),
    listIds: (t) => real.listFileIds(t),
    count: real.fileCount,
    sizeOf: () => -1,
  };
  return { db: new DatDatabase(src), misses, resident };
}

async function makeBuilder(db: DatDatabase) {
  const { TextureManager } = await import('../packages/renderer/src/models/TextureManager.js');
  const { MaterialFactory } = await import('../packages/renderer/src/models/MaterialFactory.js');
  const { ModelRenderer } = await import('../packages/renderer/src/models/ModelRenderer.js');
  const { SetupModelRenderer } = await import('../packages/renderer/src/models/SetupModelRenderer.js');
  const { ClothingRenderer } = await import('../packages/renderer/src/models/ClothingRenderer.js');
  const { AppearanceManager } = await import('../packages/renderer/src/models/AppearanceManager.js');
  const { CharacterModelBuilder } = await import('../packages/renderer/src/models/CharacterModelBuilder.js');
  const tm = new TextureManager(db); const mf = new MaterialFactory(db, tm); const mr = new ModelRenderer(db, mf);
  const smr = new SetupModelRenderer(db, mr); const cr = new ClothingRenderer(db, smr, mr, mf); const am = new AppearanceManager(db);
  return new CharacterModelBuilder(db, smr, cr, am);
}

describe.skipIf(!present)('chargen set covers every build of every option (real portal.dat)', () => {
  let real: DatDatabase;
  let built: BuiltSet;
  const objectCache = new Map<string, Uint8Array>();

  /** The client's fetch of one big file: inflate o/<hash> and verify it. */
  async function fetchBig(pack: ChargenPack, id: number): Promise<Uint8Array> {
    const e = pack.index.files[String(id)];
    let b = objectCache.get(e.hash);
    if (!b) {
      const stored = built.objects.get(e.hash);
      if (!stored) throw new Error(`object ${e.hash} (0x${id.toString(16)}) is not in the set`);
      b = await openObject(stored, e.hash, e.size, `object 0x${id.toString(16)}`);
      objectCache.set(e.hash, b);
    }
    return b;
  }

  /** Walk one heritage + sex; returns every (variant, missed id) and how many big files the clicks fetched. */
  async function walk(pairIdx: number, pack: ChargenPack): Promise<{ misses: string[]; builds: number; bigFetched: number }> {
    const entry = built.packs[pairIdx];
    const resident = new Map(pack.files);
    const s = strictDat(real, resident);
    const builder = await makeBuilder(s.db);
    const { sex } = builder.sexes().find((x) => x.heritage === entry.heritage && x.gender === entry.gender)!;
    const src = builder.prefetchSources;
    const misses: string[] = [];
    let bigFetched = 0, builds = 0;
    // First figure: the pack plus the big files the figure's roots name.
    const figureRoots = [...chargenAppearanceIds(sex, defaultAppearance(sex), src), ...chargenBaseIds(sex, src, entry.heritage)];
    const have = new Set<number>();
    for (const id of bigFilesNeeded(pack.index, figureRoots)) { resident.set(id, await fetchBig(pack, id)); have.add(id); }
    for (const [name, a] of [['default', defaultAppearance(sex)] as [string, unknown], ...chargenCoverageVariants(sex)]) {
      s.misses.clear();
      const roots = chargenAppearanceIds(sex, a as never, src);
      const added: number[] = [];
      for (const id of bigFilesNeeded(pack.index, roots, new Set([...have, ...resident.keys()]))) { resident.set(id, await fetchBig(pack, id)); added.push(id); bigFetched++; }
      builder.buildCharacterModel(entry.heritage, entry.gender, a as never);
      builds++;
      for (const m of s.misses) misses.push(`${entry.name} ${name}: 0x${m.toString(16)}`);
      for (const id of added) resident.delete(id); // the next click starts from the first figure
    }
    return { misses, builds, bigFetched };
  }

  async function openPackOf(i: number): Promise<ChargenPack> {
    const p = built.packs[i];
    const e = packFor(built.pointer, p.heritage, p.gender)!;
    return openPack(p.stored, e);
  }

  beforeAll(async () => {
    real = openDat(DAT_PATHS.portal);
    built = await buildChargenSet(real, 'f'.repeat(64));
  }, 300_000);
  afterAll(() => objectCache.clear());

  it('builds every heritage + sex the CharGen offers', () => {
    expect(built.packs.length).toBeGreaterThanOrEqual(24);
    expect(built.report.totals.bigObjects).toBeGreaterThan(100);
  });

  it('never reads a file outside the pack + the deps its index names, for every option value of every heritage + sex', async () => {
    const failures: string[] = [];
    let builds = 0, big = 0;
    for (let i = 0; i < built.packs.length; i++) {
      const r = await walk(i, await openPackOf(i));
      failures.push(...r.misses);
      builds += r.builds; big += r.bigFetched;
    }
    console.info(`chargen set coverage: ${builds} builds over ${built.packs.length} packs, ${big} big-file fetches, ${failures.length} misses`);
    expect(failures).toEqual([]);
    // Positive control: the walk really exercised big-file fetches through the index.
    expect(builds).toBeGreaterThan(1000);
    expect(big).toBeGreaterThan(500);
  }, 900_000);

  it('MUTATION: dropping one dep from one index makes the same check fail', async () => {
    // Pick, on the first pair, an in-pack root whose deps are exercised by a click: drop its first dep.
    const idx = 0;
    const clean = await walk(idx, await openPackOf(idx));
    expect(clean.misses).toEqual([]);
    const pack = await openPackOf(idx);
    const victims = Object.entries(pack.index.files).filter(([, e]) => !e.big && e.deps && e.deps.length > 0);
    expect(victims.length).toBeGreaterThan(0);
    let failed = false, tried = 0;
    for (const [id, e] of victims) {
      tried++;
      const dropped = e.deps![0];
      const mutated: ChargenPack = { ...pack, index: { ...pack.index, files: { ...pack.index.files, [id]: { ...e, deps: e.deps!.slice(1) } } } };
      // Another file may also name `dropped`; the mutation only has teeth where it was the sole path.
      const r = await walk(idx, mutated);
      if (r.misses.length > 0) { failed = true; console.info(`mutation: dropping dep 0x${dropped.toString(16)} from 0x${Number(id).toString(16)} (victim ${tried}/${victims.length}) -> ${r.misses.length} misses, e.g. ${r.misses[0]}`); expect(r.misses.some((m) => m.endsWith(`0x${dropped.toString(16)}`))).toBe(true); break; }
    }
    expect(failed).toBe(true);
  }, 900_000);
});

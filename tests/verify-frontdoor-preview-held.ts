/**
 * DreamWeave front door preview: held items (look.held) on the select doll, with no dats.
 *
 * The figure path is the real one (PreviewFigures.prepareLook / heldFigures over a real ChargenSetFetcher, a synthetic
 * hosted set served by a fake fetch, and the real PreviewController). Only the body build (buildLook) is stubbed (a
 * figure with the setup id), and the item's palette read goes through the figure's layered DAT (absent = a recorded
 * miss, a throwing id = a damaged file). The local source is a fake LocalPortalLike. The real-dat counterpart is
 * verify-frontdoor-preview-held-real.ts (local only). Where an item hangs (the holding part and frame) is acgl2's:
 * the view's attach reads the figure Setup's HoldingLocations (verify-acgl2-host-views-chargen.ts and the kit test
 * pin what the view is handed).
 *
 * Rules: held pieces come only from the player's own files (never a hosted request), an item that does not resolve
 * or does not read is skipped alone, and none of it changes the look's status.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { gzipSync } from 'node:zlib';
import { hashBytes, objectPath, packPath, pointerPath, writePack, writePointer, type ChargenPackIndex } from '../packages/renderer/src/dreamweave/chargenSet/format.js';
import { ChargenSetFetcher, type FetchFn } from '../packages/renderer/src/dreamweave/frontdoor/preview/fetcher.js';
import { PreviewController, type ControllerEnv, type PreviewStatus, type ShowResult, type ShownFigure } from '../packages/renderer/src/dreamweave/frontdoor/preview/controller.js';
import { PreviewFigures, type BuiltFigure, type CharacterLook, type PreviewFiguresOptions } from '../packages/renderer/src/dreamweave/frontdoor/preview/figure.js';
import { heldFigureOf, heldRoots, type HeldItemLook } from '../packages/renderer/src/dreamweave/frontdoor/preview/held.js';
import type { LocalPortalLike } from '../packages/renderer/src/dreamweave/frontdoor/preview/localPortal.js';

afterEach(() => { vi.restoreAllMocks(); });

const bytes = (n: number, seed: number): Uint8Array => Uint8Array.from({ length: n }, (_, i) => (i * 31 + seed) & 0xff);

// -- the hosted set: the body piece A (with its big dep X) and the base palette P ----------------------------------
const A = 0x01000001, X = 0x06000001, P = 0x0400007e;
function hostedSet() {
  const payload = new Map<number, Uint8Array>([[A, bytes(100, 1)], [X, bytes(9000, 3)], [P, bytes(64, 4)]]);
  const e = (id: number) => ({ hash: hashBytes(payload.get(id)!), size: payload.get(id)!.byteLength });
  const index: ChargenPackIndex = { v: 1, heritage: 1, gender: 1, files: { [A]: { ...e(A), deps: [X] }, [X]: { ...e(X), big: true }, [P]: e(P) } };
  const raw = writePack(index, [{ id: A, data: payload.get(A)! }, { id: P, data: payload.get(P)! }]);
  const packHash = hashBytes(raw);
  const packStored = new Uint8Array(gzipSync(raw));
  const { bytes: pointerBytes } = writePointer({ portal: 'a'.repeat(64), chargen: 'b'.repeat(64), packs: [{ heritage: 1, gender: 1, hash: packHash, size: raw.byteLength, stored: packStored.byteLength }] });
  const tree = new Map<string, Uint8Array>([[pointerPath(), pointerBytes], [packPath(packHash), packStored], [objectPath(e(X).hash), new Uint8Array(gzipSync(payload.get(X)!))]]);
  const paths: string[] = [];
  const fetch: FetchFn = async (url) => {
    const path = url.replace(/^\//, '');
    paths.push(path);
    const b = tree.get(path);
    return b ? new Response(b.slice() as BlobPart) : new Response('', { status: 404 });
  };
  return { fetch, paths };
}

// -- the held items: a sword in the right hand (loc 1), a shield on its Shield location (loc 3, Placement Shield 6) ----------------------------
const SWORD_SETUP = 0x02000201, SWORD_PAL = 0x04000202, SHIELD_SETUP = 0x02000203;
const SWORD: HeldItemLook = { loc: 1, placement: 1, setup: SWORD_SETUP, scale: 1.5, palette: SWORD_PAL, sub_palettes: [{ id: P, offset: 0, length: 3 }], texture_changes: [], anim_parts: [] };
const SHIELD: HeldItemLook = { loc: 3, placement: 6, setup: SHIELD_SETUP, scale: 1, palette: 0, sub_palettes: [], texture_changes: [], anim_parts: [] };
/** A worn piece only the player's files have (the body's local armor). */
const BODY_LOCAL = 0x01000301;
const LOCAL_FILES = new Map<number, Uint8Array>([[SWORD_SETUP, bytes(40, 21)], [SWORD_PAL, bytes(40, 22)], [SHIELD_SETUP, bytes(40, 23)], [P, bytes(64, 4)], [BODY_LOCAL, bytes(50, 24)]]);
const HELD_IDS = new Set([SWORD_SETUP, SWORD_PAL, SHIELD_SETUP]);

/** A body the set carries whole (status ready), holding both items. */
const BODY: CharacterLook = { setup: 0, motion: 0, palette: P, sub_palettes: [], texture_changes: [], anim_parts: [{ part: 1, model: A }] };
const LOOK: CharacterLook = { ...BODY, held: [SWORD, SHIELD] };
const OWNER = { heritage: 1, gender: 1 };

/** The real figure path with the body build stubbed and the held palette read made observable. */
class StubHeldFigures extends PreviewFigures {
  /** Palette ids whose read throws (a damaged item file). */
  throwOnPalette: ReadonlySet<number> = new Set();
  /** Palette ids the held builds asked for, in order. */
  heldReads: number[] = [];
  /** Body piece ids whose build throws (a local body file that decodes but does not build). */
  bodyThrowOn: ReadonlySet<number> = new Set();
  bodies: CharacterLook[] = [];
  constructor(fetcher: ChargenSetFetcher, opts: PreviewFiguresOptions) {
    super(fetcher, opts);
    // The item's palette through the figure's DAT, as the real read does: absent = a recorded miss.
    (this.appearance as unknown as { loadPaletteColors: (id: number) => number[] | null }).loadPaletteColors = (id) => {
      this.heldReads.push(id);
      if (this.throwOnPalette.has(id)) throw new Error('a damaged item file');
      return this.db.getFileData(id) ? [1, 2, 3, 4] : null;
    };
  }
  override buildLook(look: CharacterLook, opts: { local?: boolean } = {}): BuiltFigure {
    return this.withLocalReads(opts.local === true, () => {
      this.fetcher.resident.takeMisses();
      if (look.anim_parts.some((a) => this.bodyThrowOn.has(a.model))) throw new Error('a damaged body file');
      this.bodies.push(look);
      return { figure: { setupId: 0x02000001 }, misses: [], unknownReads: [] };
    });
  }
  override sex(): null { return null; }
}

function fakeLocal(files: ReadonlyMap<number, Uint8Array> = LOCAL_FILES) {
  const asked: number[][] = [];
  const local: LocalPortalLike = {
    ensureRoots: async (ids) => { asked.push([...ids]); return new Set(ids.filter((id) => files.has(id))); },
    peek: (id) => files.get(id) ?? null, has: (id) => files.has(id), ids: () => files.keys(), clear: () => undefined,
  };
  return { local, asked };
}

function rig(local: LocalPortalLike | null, figOpts: Omit<PreviewFiguresOptions, 'local'> = {}, showFn?: (f: ShownFigure) => ShowResult | void) {
  const set = hostedSet();
  const fetcher = new ChargenSetFetcher({ fetch: set.fetch, sleep: async () => undefined });
  const figures = new StubHeldFigures(fetcher, { local, ...figOpts });
  const env: ControllerEnv = { setTimer: (fn, ms) => setTimeout(fn, ms), clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>), intentAllowed: () => false };
  const shown: ShownFigure[] = [];
  const c = new PreviewController(figures, (f) => { shown.push(f); return showFn?.(f); }, env);
  const statuses: PreviewStatus[] = [];
  c.onStatus((s) => statuses.push(s));
  const globalFetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => { throw new Error('no request outside chargen/v1/'); });
  const final = (): PreviewStatus | undefined => statuses.filter((s) => s.state !== 'loading').at(-1);
  const held = () => shown.at(-1)?.held ?? [];
  return { set, fetcher, figures, c, statuses, shown, final, held, globalFetch };
}

// -------------------------------------------------------------------------
describe('held items on the select doll', () => {
  it('with the player\'s files: each item is a figure at its holding location, placement and scale; status unchanged', async () => {
    const lf = fakeLocal();
    const r = rig(lf.local);
    await r.c.setLook(LOOK, OWNER, { useLocal: true });
    expect(r.final()).toEqual({ state: 'ready' });
    const held = r.held();
    // Each item is its own figure at its own setup, scale and holding location + placement (acgl2's attach hangs it on the holder's part).
    expect(held.map((h) => [h.figure.setupId, h.location, h.placement, h.figure.objScale])).toEqual([[SWORD_SETUP, 1, 1, 1.5], [SHIELD_SETUP, 3, 6, 1]]);
    // Every held root was asked of the player's own files (P too, though the set carries it).
    expect(new Set(lf.asked.flat())).toEqual(new Set([...heldRoots(SWORD), ...heldRoots(SHIELD)]));
    // Nothing beyond the hosted set, and the hosted store never takes a held file.
    for (const p of r.set.paths) expect(p.startsWith('chargen/v1/'), p).toBe(true);
    expect(r.globalFetch).not.toHaveBeenCalled();
    for (const id of [SWORD_SETUP, SWORD_PAL, SHIELD_SETUP]) expect(r.fetcher.resident.has(id)).toBe(false);
    // The shown figure took local pieces: its later reads may use the overlay.
    expect(r.figures.readsLocal).toBe(true);
  });

  it('without the player\'s files: no held item, the same status and the same hosted requests as the look without held', async () => {
    for (const opts of [{ local: null, useLocal: true }, { local: fakeLocal().local, useLocal: false }]) {
      const withHeld = rig(opts.local);
      await withHeld.c.setLook(LOOK, OWNER, { useLocal: opts.useLocal });
      const without = rig(opts.local);
      await without.c.setLook(BODY, OWNER, { useLocal: opts.useLocal });
      expect(withHeld.held()).toEqual([]);
      expect(withHeld.figures.heldReads).toEqual([]);
      expect(withHeld.final()).toEqual(without.final());
      expect(withHeld.set.paths).toEqual(without.set.paths);
      for (const p of withHeld.set.paths) expect(p.startsWith('chargen/v1/'), p).toBe(true);
      expect(withHeld.globalFetch).not.toHaveBeenCalled();
    }
  });

  it('a hosted-partial body stays partial with the same count whether or not it holds items', async () => {
    const MISSING = 0x01000999; // a body piece neither source has
    const body: CharacterLook = { ...BODY, anim_parts: [...BODY.anim_parts, { part: 2, model: MISSING }] };
    const a = rig(fakeLocal().local);
    await a.c.setLook({ ...body, held: [SWORD, SHIELD, { ...SHIELD, loc: 9, setup: 0x02000999 }] }, OWNER, { useLocal: true });
    const b = rig(fakeLocal().local);
    await b.c.setLook(body, OWNER, { useLocal: true });
    expect(a.final()).toEqual({ state: 'partial', dropped: 1 });
    expect(a.final()).toEqual(b.final());
    expect(a.held().map((h) => h.location)).toEqual([1, 3]);
  });

  it('an item the player\'s files do not fully resolve is skipped alone, silently', async () => {
    const files = new Map(LOCAL_FILES);
    files.delete(SWORD_PAL); // the sword's palette is not in the files
    const r = rig(fakeLocal(files).local);
    await r.c.setLook(LOOK, OWNER, { useLocal: true });
    expect(r.final()).toEqual({ state: 'ready' });
    expect(r.held().map((h) => h.location)).toEqual([3]);
    expect(r.figures.heldReads).not.toContain(SWORD_PAL); // never even read
  });

  it('a held read that throws drops that item only: the body draws, never unavailable, no hosted-only retry', async () => {
    const r = rig(fakeLocal().local);
    const prepare = vi.spyOn(r.figures, 'prepareLook');
    r.figures.throwOnPalette = new Set([SWORD_PAL]);
    await r.c.setLook(LOOK, OWNER, { useLocal: true });
    expect(r.statuses.some((s) => s.state === 'unavailable')).toBe(false);
    expect(r.final()).toEqual({ state: 'ready' });
    expect(r.shown).toHaveLength(1);
    expect(r.held().map((h) => h.location)).toEqual([3]);
    expect(prepare).toHaveBeenCalledTimes(1);
    // Every item throwing: the body alone.
    const r2 = rig(fakeLocal().local);
    r2.figures.throwOnPalette = new Set([SWORD_PAL]);
    await r2.c.setLook({ ...LOOK, held: [SWORD, { ...SHIELD, palette: SWORD_PAL, sub_palettes: SWORD.sub_palettes }] }, OWNER, { useLocal: true });
    expect(r2.final()).toEqual({ state: 'ready' });
    expect(r2.shown).toHaveLength(1);
    expect(r2.held()).toEqual([]);
  });

  it('the next look\'s figure carries no stale item', async () => {
    const r = rig(fakeLocal().local);
    await r.c.setLook({ ...BODY, held: [SWORD, SHIELD] }, OWNER, { useLocal: true });
    expect(r.held().map((h) => h.location)).toEqual([1, 3]);
    await r.c.setLook(BODY, OWNER, { useLocal: true });
    expect(r.shown).toHaveLength(2);
    expect(r.held()).toEqual([]);
  });
});

describe('the held read never costs the body', () => {
  const ARMORED: CharacterLook = { ...BODY, anim_parts: [...BODY.anim_parts, { part: 2, model: BODY_LOCAL }] };

  /** A local source that hangs (or answers nothing) on any call naming a held id; the body's pieces resolve. */
  function heldHostile(mode: 'hang' | 'empty') {
    const calls: number[][] = [];
    const local: LocalPortalLike = {
      ensureRoots: (ids) => {
        calls.push([...ids]);
        if (ids.some((id) => HELD_IDS.has(id))) return mode === 'hang' ? new Promise(() => undefined) : Promise.resolve(new Set<number>());
        return Promise.resolve(new Set(ids.filter((id) => LOCAL_FILES.has(id))));
      },
      peek: (id) => LOCAL_FILES.get(id) ?? null, has: (id) => LOCAL_FILES.has(id), ids: () => LOCAL_FILES.keys(), clear: () => undefined,
    };
    return { local, calls };
  }

  for (const mode of ['hang', 'empty'] as const) {
    it(`held roots that ${mode === 'hang' ? 'never answer' : 'answer nothing'}: the body keeps its local pieces, dropped identical to the no-held run`, async () => {
      const h = heldHostile(mode);
      const a = rig(h.local, { heldWaitMs: 20 });
      const pa = await a.figures.prepareLook({ ...ARMORED, held: [SWORD, SHIELD] }, OWNER, true);
      await a.c.setLook({ ...ARMORED, held: [SWORD, SHIELD] }, OWNER, { useLocal: true });
      const b = rig(heldHostile(mode).local, { heldWaitMs: 20 });
      const pb = await b.figures.prepareLook(ARMORED, OWNER, true);
      await b.c.setLook(ARMORED, OWNER, { useLocal: true });
      expect(pa.local).toEqual([BODY_LOCAL]);
      expect(pa.local).toEqual(pb.local);
      expect(pa.dropped).toBe(0);
      expect(pa.look).toEqual(pb.look);
      expect(pa.held).toEqual([]);
      expect(a.final()).toEqual({ state: 'ready' });
      expect(a.final()).toEqual(b.final());
      expect(a.held()).toEqual([]);
      // The body's own call names only body ids.
      expect(h.calls[0]).toEqual([BODY_LOCAL]);
    });
  }

  it('a local body build failure draws the hosted figure with no held item, though the items resolved locally', async () => {
    const r = rig(fakeLocal().local);
    r.figures.bodyThrowOn = new Set([BODY_LOCAL]);
    await r.c.setLook({ ...ARMORED, held: [SWORD, SHIELD] }, OWNER, { useLocal: true });
    expect(r.statuses.some((s) => s.state === 'unavailable')).toBe(false);
    expect(r.final()).toEqual({ state: 'partial', dropped: 1 }); // the hosted figure: the local armor dropped
    expect(r.held()).toEqual([]);
    expect(r.figures.heldReads).toEqual([]);
    // Control: the same look with a body that builds hangs both items.
    const ok = rig(fakeLocal().local);
    await ok.c.setLook({ ...ARMORED, held: [SWORD, SHIELD] }, OWNER, { useLocal: true });
    expect(ok.final()).toEqual({ state: 'ready' });
    expect(ok.held()).toHaveLength(2);
  });
});

describe('heldFigureOf', () => {
  it('the item as the figure acgl2 takes: its setup at its scale, the part changes, the texture changes and the palette (sub-palette bytes in wire units)', () => {
    const asked: number[] = [];
    const f = heldFigureOf({
      loc: 1, placement: 1, setup: 0x02000201, scale: 1.5, palette: 0x04000202,
      sub_palettes: [{ id: 0x0400007e, offset: 2, length: 3 }],
      texture_changes: [{ part: 0, old: 0x05000001, new: 0x05000002 }],
      anim_parts: [{ part: 1, model: 0x01000009 }],
    }, (id) => { asked.push(id); return [10, 20, 30, 40]; });
    expect(f).toMatchObject({ setupId: 0x02000201, objScale: 1.5, desc: { animPartChanges: [{ partIndex: 1, partId: 0x01000009 }] } });
    expect(asked).toContain(0x04000202);
    expect(f!.appearance!.perPartTextureOverrides!.get(0)?.get(0x05000001)).toBe(0x05000002);
    expect(f!.appearance!.paletteColors).toBeDefined();
  });

  it('no setup is no figure; an unusable scale is 1', () => {
    const base: HeldItemLook = { loc: 1, placement: 1, setup: 0, scale: 1, palette: 0, sub_palettes: [], texture_changes: [], anim_parts: [] };
    expect(heldFigureOf(base, () => null)).toBeNull();
    for (const scale of [0, -2, Number.NaN]) expect(heldFigureOf({ ...base, setup: 5, scale }, () => null)!.objScale).toBe(1);
  });
});

describe('the controller\'s repair of a coverage hole the view reports', () => {
  const MISS = 0x01000777;
  const ASKED = (ensure: { mock: { calls: unknown[][] } }): number[][] => ensure.mock.calls.map((c) => c[2] as number[]);

  it('a miss of a file the set names is fetched and the figure is shown once more; the second show decides', async () => {
    let n = 0;
    const r = rig(null, {}, () => (++n === 1 ? { ok: false, misses: [{ id: MISS, known: true }] } : { ok: true, misses: [] }));
    const ensure = vi.spyOn(r.fetcher, 'ensure');
    await r.c.setLook(BODY, OWNER, {});
    expect(n).toBe(2); // shown, repaired, shown again
    expect(ASKED(ensure as never).some((ids) => ids.includes(MISS))).toBe(true);
    expect(r.final()).toEqual({ state: 'ready' });
    expect(r.c.stats.rebuilds).toBe(1);
    expect(r.c.stats.shown).toBe(1);
  });

  it('a second miss is the end of it: unavailable, once, no third show', async () => {
    let n = 0;
    const r = rig(null, {}, () => { n++; return { ok: false, misses: [{ id: MISS, known: true }] }; });
    await r.c.setLook(BODY, OWNER, {});
    expect(n).toBe(2);
    expect(r.final()).toEqual({ state: 'unavailable', reason: 'missing 1 file(s)' });
    expect(r.c.stats.shown).toBe(0);
  });

  it('a read of a file the set does not name is no coverage hole: no fetch, no second show', async () => {
    let n = 0;
    const r = rig(null, {}, () => { n++; return { ok: false, misses: [{ id: MISS, known: false }] }; });
    const ensure = vi.spyOn(r.fetcher, 'ensure');
    await r.c.setLook(BODY, OWNER, {});
    const before = ASKED(ensure as never).filter((ids) => ids.includes(MISS));
    expect(n).toBe(1);
    expect(before).toEqual([]);
    expect(r.c.stats.rebuilds).toBe(0);
  });
});

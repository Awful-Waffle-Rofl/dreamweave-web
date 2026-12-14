/**
 * Enhanced Graphics: sky detail (effect `skydetail`, on from Low). Registers through the GfxRuntime only: one frame hook and one debug report (`skydetail`). Three-free since C4-sd: it
 * patches no three material and moves no three mesh. It decides and bakes, and writes the three-free record `packages/world-geom/src/records/skyDetail.ts`, which the host adopter
 * (dreamweave/acgl2/skyDetailAdopter.ts) mirrors into acgl2's sky pass; acgl2 does the drawing.
 *
 * The owner-approved look (2026-12-02), nothing more:
 * - Moons (GfxObj 0x01001f67 Moon A, 0x01001f6a Moon B; found in the sky disc record `records/skyDisc.ts`, which SkyboxRenderer writes: no three mesh, C4-sk): 1.5x apparent size (the record's `moonScale`, drawn by acgl2 about the
 *   disc's centroid, Moon B's additive halo too), and the "M2 Clean + detail" disc (moonBake.ts: anti-aliased round rim, a mild local-contrast sharpen, a 2x texture with synthesized fine
 *   grain and, on Moon A, small craters; the retail speckles and crosshatch are kept). The disc is baked once per source image (in a worker, moonBakeRunner.ts), cached, and handed
 *   to acgl2 as a record entry.
 * - Sun (GfxObj 0x01001348, SUN_GFX_ID): the owner-approved "S3 Rebuilt + crisp" sun (sunBake.ts: a radial profile and ray modulation measured from the retail texture, a crisped core
 *   edge, fine streaks) baked and cached exactly like a moon disc. Same additive material, same size (no scale).
 * - Day dome (the base sky box, SkyboxRenderer's `skyBase` pivot tag): cubic B-spline sampling of the same retail textures plus an output dither, which remove the 8-bit banding of the
 *   magnified gradients. No colour change. This is `domeOn` in the record (off in a sealed interior); acgl2's sky shader does the sampling.
 *
 * - before: reads the sky group's dome materials (scanned once per sky build, targets.ts) and the moons and sun of the sky disc record, starts a bake for a disc it has not seen, and writes the record: the
 *   finished bakes only (a pending bake draws retail, as before).
 * - Effects without `skydetail` (NO_EFFECTS on the way back to Classic, an override turning it off): the record is cleared, so acgl2 draws the retail objects. The baked bytes stay cached.
 * Classic never attaches the pipeline, so none of this runs there (install.ts).
 */
import type { GfxEffects } from '../contract.js';
import type { GfxFrameContext } from '../GfxPipeline.js';
import type { GfxFeatureInstaller } from '../runtime.js';
import { skyDetail as sharedRecord, clearSkyDetailRecord, pushSkyDetailDisc, pushSkyDetailMoon, type SkyDetailDisc, type SkyDetailRecord } from '@ac/world-geom/records/skyDetail.js';
import { MOON_BAKE_PARAMS, fnv1a } from './moonBake.js';
import type { SkyBakeSpec } from './skyBake.js';
import { defaultMoonBakeDeps, runMoonBake, type MoonBakeDeps } from './moonBakeRunner.js';
import { findSkyDisc, type SkyDisc } from '@ac/world-geom/records/skyDisc.js';
import { MOON_SCALE, SUN_GFX_ID, skyDetailTargets } from './targets.js';

export { MOON_SCALE, SUN_GFX_ID, skyDetailTargets } from './targets.js';
export type { SkyTargets } from './targets.js';

export const SKYDETAIL_HOOK_ID = 'skydetail';
export const SKYDETAIL_DEBUG_INFO = 'skydetail';

const SUN_SPEC: SkyBakeSpec = Object.freeze({ kind: 'sun' }) as SkyBakeSpec;

/** One source image's bake: pending, ready (bytes and the record entry) or failed. */
interface BakeEntry {
  gfxId: number;
  kind: 'moon' | 'sun';
  state: 'pending' | 'ready' | 'failed';
  width: number;
  height: number;
  bytes: Uint8Array | null;
  /** The record entry, made once when the bake is ready (a reader keys it by `bakeId`). */
  disc: SkyDetailDisc | null;
  ms: number;
  fnv: number;
  error: string | null;
}

export interface SkyDetailFeature {
  /** Whether the effect is wanted (the last effects heard). */
  readonly wanted: boolean;
  /** The record this feature writes. */
  readonly record: SkyDetailRecord;
  /** Settles when every bake started so far has settled (tests). */
  idle(): Promise<void>;
}

export interface SkyDetailOptions {
  onCreated?: (f: SkyDetailFeature) => void;
  bakeDeps?: MoonBakeDeps;
  now?: () => number;
  /** The record to write (tests); the shared one by default. */
  record?: SkyDetailRecord;
}

let bakeCounter = 0;

export function createSkyDetailInstaller(opts: SkyDetailOptions = {}): GfxFeatureInstaller {
  const bakeDeps = opts.bakeDeps ?? defaultMoonBakeDeps;
  const now = opts.now ?? (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()));
  const record = opts.record ?? sharedRecord;
  return (rt) => {
    let wanted = false;
    let lastError: string | null = null;
    let lastReason = 'off';
    const found = { domes: 0, moons: 0, suns: 0 }; // written in place every frame
    /** One bake spec per moon disc (the record's discs are stable until the sky is rebuilt), so a frame builds none. */
    const moonSpecs = new WeakMap<SkyDisc, SkyBakeSpec>();
    /**
     * Bakes by CONTENT (gfxId, size, source-byte hash), so a TextureManager re-decode of the same disc (a new image object with the same bytes) reuses the bake instead of adding another
     * 1 MB; `byImage` is the per-frame fast path from an image (or, for a map without a usable image, the texture) to its entry.
     */
    const bakesByContent = new Map<string, BakeEntry>();
    const byImage = new WeakMap<object, BakeEntry>();
    /** The one report per disc whose record entry has no image (keyed by the record's disc object: the sun's bake spec is one shared constant, a disc is per sky build). */
    const noImage = new WeakMap<object, BakeEntry>();
    const liveBakes = new Set<BakeEntry>();
    const pending = new Set<Promise<void>>();

    const startBake = (key: object, gfxId: number, kind: 'moon' | 'sun', spec: SkyBakeSpec, src: { width: number; height: number; data: Uint8Array }): BakeEntry => {
      const content = `${gfxId}:${src.width}x${src.height}:${fnv1a(src.data)}`;
      const known = bakesByContent.get(content);
      if (known) { byImage.set(key, known); return known; }
      const e: BakeEntry = { gfxId, kind, state: 'pending', width: 0, height: 0, bytes: null, disc: null, ms: 0, fnv: 0, error: null };
      bakesByContent.set(content, e);
      byImage.set(key, e);
      liveBakes.add(e);
      const t0 = now();
      let pr: Promise<void>;
      try {
        pr = runMoonBake(src, spec, bakeDeps).then((r) => {
          e.state = 'ready'; e.width = r.width; e.height = r.height; e.bytes = r.data; e.ms = now() - t0; e.fnv = fnv1a(r.data);
          e.disc = { gfxId, kind, bakeId: `dw-sky-${gfxId.toString(16)}#${++bakeCounter}`, width: r.width, height: r.height, data: r.data };
        }, (err: unknown) => {
          e.state = 'failed'; e.error = err instanceof Error ? err.message : String(err); lastError = e.error;
        });
      } catch (err) {
        e.state = 'failed'; e.error = err instanceof Error ? err.message : String(err); lastError = e.error;
        pr = Promise.resolve();
      }
      const tracked = pr.finally(() => { pending.delete(tracked); });
      pending.add(tracked);
      return e;
    };

    /** A disc's bake (moon or sun), starting it on first sight; the finished entry's record disc, or null until it is ready (the retail map draws meanwhile). */
    const discFor = (disc: SkyDisc, kind: 'moon' | 'sun', what: 'moon disc' | 'sun', spec: SkyBakeSpec, img: { width?: number; height?: number; data?: unknown } | null | undefined): SkyDetailDisc | null => {
      const gfxId = disc.gfxId;
      if (!img) { // the disc's surface has no texture, or it did not decode: reported once per sky build, drawn retail
        const none = noImage.get(disc);
        if (!none) {
          const e: BakeEntry = {
            gfxId, kind, state: 'failed', width: 0, height: 0, bytes: null, disc: null, ms: 0, fnv: 0,
            error: `skydetail: ${what} 0x${gfxId.toString(16).padStart(8, '0')} has no decoded image; drawn retail`,
          };
          noImage.set(disc, e);
          liveBakes.add(e);
          lastError = e.error;
        }
        return null;
      }
      const hit = byImage.get(img);
      if (hit) return hit.state === 'ready' ? hit.disc : null;
      const usable = !!img && (img.data instanceof Uint8Array || img.data instanceof Uint8ClampedArray) && !!img.width && !!img.height
        && (img.data as Uint8Array).length >= img.width * img.height * 4;
      if (!usable) {
        // Not an RGBA8 image (not TextureManager's decode): say so in the report, once, and keep the retail map.
        const e: BakeEntry = {
          gfxId, kind, state: 'failed', width: 0, height: 0, bytes: null, disc: null, ms: 0, fnv: 0,
          error: `skydetail: ${what} 0x${gfxId.toString(16).padStart(8, '0')} map has no RGBA8 image; drawn retail`,
        };
        byImage.set(img, e);
        liveBakes.add(e);
        lastError = e.error;
        return null;
      }
      const e = startBake(img!, gfxId, kind, spec, img as { width: number; height: number; data: Uint8Array });
      return e.state === 'ready' ? e.disc : null;
    };

    const before = (ctx: GfxFrameContext): void => {
      clearSkyDetailRecord(record);
      if (!wanted || !ctx.effects.skydetail) { lastReason = 'off'; return; }
      const group = ctx.env.skyObjects();
      const { domes } = skyDetailTargets(group);
      const discs = ctx.env.skyDiscs().discs;
      let nMoons = 0, nSuns = 0;
      for (let i = 0; i < discs.length; i++) {
        if (discs[i].kind === 'sun') nSuns++;
        else if (MOON_BAKE_PARAMS[discs[i].gfxId]) nMoons++;
      }
      found.domes = domes.length; found.moons = nMoons; found.suns = nSuns;
      if (domes.length + nMoons + nSuns === 0) { lastReason = group || discs.length > 0 ? 'no-targets' : 'no-sky'; return; }
      const sealed = ctx.env.sealedInterior();
      record.on = true;
      record.domeOn = !sealed && domes.length > 0;
      record.moonScale = MOON_SCALE;
      for (let i = 0; i < discs.length; i++) {
        const moon = discs[i];
        if (moon.kind !== 'moon') continue;
        const params = MOON_BAKE_PARAMS[moon.gfxId];
        if (!params) continue;
        pushSkyDetailMoon(record, moon.gfxId);
        let spec = moonSpecs.get(moon);
        if (!spec) { spec = { kind: 'moon', params }; moonSpecs.set(moon, spec); }
        const d = discFor(moon, 'moon', 'moon disc', spec, moon.image);
        if (d) pushSkyDetailDisc(record, d);
      }
      const sun = findSkyDisc(ctx.env.skyDiscs(), 'sun');
      if (sun) {
        const d = discFor(sun, 'sun', 'sun', SUN_SPEC, sun.image);
        if (d) pushSkyDetailDisc(record, d);
      }
      lastReason = sealed ? 'sealed' : 'drawn';
    };

    rt.pipeline.addFrameHook({ id: SKYDETAIL_HOOK_ID, before });
    rt.onEffects((e: Readonly<GfxEffects>) => {
      wanted = e.skydetail;
      if (!e.skydetail) clearSkyDetailRecord(record);
    });
    rt.debugInfo(SKYDETAIL_DEBUG_INFO, () => ({
      wanted, lastReason, error: lastError,
      // gfx-ab's warm step waits while any report says pending (WARM_PENDING_JS): a capture never shows a half-baked moon.
      pending: wanted && [...liveBakes].some((b) => b.state === 'pending'),
      domes: found.domes,
      moons: found.moons,
      suns: found.suns,
      bakes: [...liveBakes].map((b) => ({ gfxId: `0x${b.gfxId.toString(16).padStart(8, '0')}`, state: b.state, ms: Math.round(b.ms), size: b.width, fnv: b.fnv, error: b.error })),
    }));

    opts.onCreated?.({
      get wanted() { return wanted; },
      record,
      idle: async () => { while (pending.size) await Promise.all([...pending]); },
    });
  };
}

export const installSkyDetail: GfxFeatureInstaller = createSkyDetailInstaller();

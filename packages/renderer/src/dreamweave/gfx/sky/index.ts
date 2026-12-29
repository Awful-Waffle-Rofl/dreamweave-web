/**
 * Enhanced Graphics: the Veil night sky (effect `sky`, on from Low). Registers through the GfxRuntime only:
 * one frame hook, one debug switch (`veil`) and one debug report (`sky`). acgl2 draws the Veil; this feature builds its data and decides, per frame, whether it stands in.
 *
 * - Build: the first Enhanced frame with `sky` on and a sky-object group present starts the build (the star catalog and the cloud bake, both in the bake worker). The CPU results
 *   (star arrays and the six baked faces, about 7 MB) are kept for the page's lifetime once made, so a later build (Classic and back, or an override off and on) is made in that same
 *   frame. The built data goes into the three-free record `@ac/world-geom/records/skyVeil.js` (`setSkyVeilData`); acgl2 uploads from there. Until it is ready the retail dome draws.
 * - before: writes the record's per-frame state when the Veil stands in for the retail star dome: built, the viewer not in a sealed interior, the sky group visible, readDome finds
 *   the dome, the dome visible and not fogged (the server fog override keeps retail). Otherwise `record.on` is false and the retail dome draws. Nothing in three is changed.
 * - Effects without `sky` (NO_EFFECTS on the way back to Classic, and any override that turns it off): the record is cleared, its data dropped, and a build still in flight is
 *   discarded when it lands.
 * Classic never attaches the pipeline, so none of this runs there (install.ts); the effects subscription clears the record on the way back.
 */
import { linkInFlight } from '@ac/acgl2/gl/LinkQueue.js';
import type { WorldCanvas } from '../../../scene/WorldCanvas.js';
import type { GfxEffects } from '../contract.js';
import type { GfxFrameContext } from '../GfxPipeline.js';
import type { GfxFeatureInstaller } from '../runtime.js';
import { CUBE_SIZE, POINT_SIZE_FALLBACK_MAX } from './constants.js';
import { dropSkyVeilData, setSkyVeilData, skyVeil, type SkyVeilRecord } from '@ac/world-geom/records/skyVeil.js';
import { readDome } from './dome.js';
import type { VeilStars } from './stars.js';
import { bakeVeil } from './veilBake.js';
import { createVeilData, writeVeilFrame, type VeilData } from './veil.js';

export const SKY_HOOK_ID = 'sky';
export const SKY_DEBUG_SWITCH = 'veil';
export const SKY_DEBUG_INFO = 'sky';

/** Where the build's parts come from; tests replace them. */
export interface SkyInstallerDeps {
  /** The six RGBA8 faces and the star data (default: bakeVeil, both made in the bake worker). */
  bake(size: number): Promise<{ faces: Uint8Array[]; stars: VeilStars }>;
  /** The data from both (default createVeilData). */
  create(stars: VeilStars, faces: readonly Uint8Array[], size: number): VeilData;
  /** Cube edge (default CUBE_SIZE). */
  size: number;
  /** The record this writes (default the shared one acgl2's adopter reads). */
  record: SkyVeilRecord;
}

const DEFAULT_DEPS: SkyInstallerDeps = {
  bake: (size) => bakeVeil(size),
  create: createVeilData,
  size: CUBE_SIZE,
  record: skyVeil,
};

/** ALIASED_POINT_SIZE_RANGE[1] of the renderer's context, or POINT_SIZE_FALLBACK_MAX when it cannot be read. */
export function readMaxPointSize(renderer: Pick<WorldCanvas, 'getContext'>): number {
  try {
    const gl = (renderer as Partial<Pick<WorldCanvas, 'getContext'>>).getContext?.();
    const range = gl?.getParameter(gl.ALIASED_POINT_SIZE_RANGE) as ArrayLike<number> | null | undefined;
    const max = range ? Number(range[1]) : NaN;
    return Number.isFinite(max) && max >= 1 ? max : POINT_SIZE_FALLBACK_MAX;
  } catch { return POINT_SIZE_FALLBACK_MAX; }
}

export type VeilBuildState = 'idle' | 'baking' | 'ready' | 'failed';

/** Why the last frame did or did not draw the Veil (debug report). */
export type VeilFrameReason =
  | 'drawn' | 'off' | 'switch' | 'no-sky' | 'building' | 'failed' | 'sealed' | 'sky-hidden' | 'no-dome' | 'dome-hidden' | 'fogged';

export interface SkyFeature {
  readonly state: VeilBuildState;
  readonly objects: VeilData | null;
  readonly lastReason: VeilFrameReason;
  /** A promise for the build in flight (tests). */
  readonly building: Promise<void> | null;
}

/** The installer, with its build injectable for tests. `onCreated` hands tests the live feature. */
export function createSkyInstaller(partial: Partial<SkyInstallerDeps> = {}, onCreated?: (f: SkyFeature) => void): GfxFeatureInstaller {
  const deps: SkyInstallerDeps = { ...DEFAULT_DEPS, ...partial };
  return (rt) => {
    let wanted = false;
    let switchOn = true;
    let state: VeilBuildState = 'idle';
    let objects: VeilData | null = null;
    let building: Promise<void> | null = null;
    let generation = 0;
    let lastReason: VeilFrameReason = 'off';
    let lastError: string | null = null;
    let bakeMs = 0;
    /** The CPU-side results of the first build (never freed: rebuilding them costs a worker bake). */
    let cache: { stars: VeilStars; faces: Uint8Array[] } | null = null;
    /**
     * The one bake in flight (null once it settled into `cache`, or after it failed so a later build can retry). Sky toggled off and
     * on while it runs reuses it instead of starting a second worker.
     */
    let bakeInFlight: Promise<{ stars: VeilStars; faces: Uint8Array[] }> | null = null;
    /** The GPU's largest point size (ALIASED_POINT_SIZE_RANGE[1]), read once at the first drawn frame. */
    let maxPointSize: number | null = null;

    const teardown = (): void => {
      generation++;
      building = null;
      objects = null;
      dropSkyVeilData(deps.record);
      deps.record.on = false;
      state = 'idle';
    };

    /** The data is made: hold it (CPU) and publish it to the record the host reads. */
    const publish = (obj: VeilData): void => {
      if (!setSkyVeilData(deps.record, obj.faces, obj.size, obj.stars)) throw new Error('veil: the sky record refused the baked data');
    };

    const startBuild = (): void => {
      const gen = ++generation;
      if (cache) {
        try {
          objects = deps.create(cache.stars, cache.faces, deps.size);
          publish(objects);
          state = 'ready';
        } catch (err) {
          lastError = err instanceof Error ? err.message : String(err);
          console.error('[gfx] veil build failed', err);
          state = 'failed';
        }
        return;
      }
      state = 'baking';
      const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
      building = (async () => {
        try {
          // The default bake runs in a worker. Its main-thread fallback (no Worker, or the worker failed) bakes in this thread:
          // about 1.4 s for the 512 cube plus about 130 ms for the catalog, once per page, a visible freeze on that path.
          bakeInFlight ??= deps.bake(deps.size).then(
            (r) => { cache = { stars: r.stars, faces: r.faces }; bakeInFlight = null; return cache; }, // kept even when this build was discarded
            (err: unknown) => { bakeInFlight = null; throw err; },
          );
          const { faces, stars } = await bakeInFlight;
          if (gen !== generation) return;
          bakeMs = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
          const obj = deps.create(stars, faces, deps.size);
          if (gen !== generation) return;
          publish(obj);
          objects = obj;
          if (gen !== generation) return;
          state = 'ready';
        } catch (err) {
          if (gen !== generation) return;
          lastError = err instanceof Error ? err.message : String(err);
          console.error('[gfx] veil build failed', err);
          objects = null;
          dropSkyVeilData(deps.record);
          state = 'failed';
        } finally {
          if (gen === generation) building = null;
        }
      })();
    };

    const before = (ctx: GfxFrameContext): void => {
      const rec = deps.record;
      rec.on = false;
      if (!wanted || !ctx.effects.sky) { lastReason = 'off'; return; }
      if (!switchOn) { lastReason = 'switch'; return; }
      const env = ctx.env;
      const layers = env.skyLayers();
      if (!layers.present) { lastReason = 'no-sky'; return; }
      if (state === 'idle') startBuild();
      if (state === 'failed') { lastReason = 'failed'; return; }
      if (state !== 'ready' || !objects) { lastReason = 'building'; return; }
      if (env.sealedInterior()) { lastReason = 'sealed'; return; }
      if (!layers.visible) { lastReason = 'sky-hidden'; return; }
      const dome = readDome(layers);
      if (!dome) { lastReason = 'no-dome'; return; }
      if (!dome.visible) { lastReason = 'dome-hidden'; return; }
      if (dome.fogged) { lastReason = 'fogged'; return; }
      if (maxPointSize === null) {
        // The limit is asked of the context: not behind a shader link (acgl2 gl/LinkQueue.ts). The stars sit the frame out.
        const gl = (ctx.renderer as Partial<Pick<WorldCanvas, 'getContext'>>).getContext?.();
        if (gl && linkInFlight(gl as WebGL2RenderingContext)) { lastReason = 'building'; return; }
        maxPointSize = readMaxPointSize(ctx.renderer);
      }
      writeVeilFrame(rec, { timeOfDay: env.timeOfDay(), opacity: dome.opacity, pixelRatio: ctx.renderer.getPixelRatio(), maxPointSize });
      rec.on = true;
      lastReason = 'drawn';
    };

    rt.pipeline.addFrameHook({ id: SKY_HOOK_ID, before });
    rt.onEffects((e: Readonly<GfxEffects>) => {
      wanted = e.sky;
      if (!e.sky) teardown();
    });
    rt.debugSwitch(SKY_DEBUG_SWITCH, (on) => { switchOn = on; });
    rt.debugInfo(SKY_DEBUG_INFO, () => ({
      // pending: a build is in flight; gfx-ab waits until no report says so before it captures (WARM_PENDING_JS).
      // built: the baked cube and star catalog are held by the record (the draw census reads this: a Node run has no GL to draw them, so `on` alone cannot say the Veil is ready).
      wanted, switch: switchOn, state, pending: state === 'baking', lastReason, error: lastError, built: deps.record.faces !== null,
      stars: objects?.starCount ?? null, bakeMs: Math.round(bakeMs), maxPointSize, on: deps.record.on, dataVersion: deps.record.dataVersion,
    }));

    onCreated?.({
      get state() { return state; },
      get objects() { return objects; },
      get lastReason() { return lastReason; },
      get building() { return building; },
    });
  };
}

export const installSky: GfxFeatureInstaller = createSkyInstaller();

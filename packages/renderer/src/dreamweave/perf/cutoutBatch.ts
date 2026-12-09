/**
 * DreamWeave perf candidate "cut-out batch" (`?cutoutbatch=`, default on in the DreamWeave edition, rides on the object batch
 * `?objbatch=`): server-object parts the texture-array object batch refuses, because they draw in retail's clip list or carry no map,
 * are drawn by one BatchedMesh per SHARED material instead of one draw each. Mechanism: objectBatch/ObjectBatchRegistry.ts
 * (material-keyed classes), objectBatch/eligibility.ts (materialClassVerdict), objectBatch/batchShader.ts (createMaterialBatchMaterial),
 * objectBatch/clipOrderGuard.ts.
 *
 * Why it is exact. A clip-list surface draws transparent at CLIP_LIST_RENDER_ORDER, alpha-tested and writing depth. Under the
 * Enhanced tiers' antialiased cut-out edges (gfx/foliage/a2c.ts) it draws with alpha-to-coverage and a ONE / ZERO blend into a
 * multisampled canvas: every covered sample takes the nearest fragment's colour whatever the draw order, so the parts of a class can
 * be drawn together, unsorted, at the head of the clip band (CLIP_BATCH_RENDER_ORDER), and every sample ends up as their own draws
 * leave it (exact depth ties excepted). Anything order-dependent in the same band would see the batch move ahead of it, so:
 *   - `cutoutBatchExact` must hold (the foliage effect on, its debug switch on, the retail-blend debug switch off, the canvas
 *     multisampled). Classic (the default tier) never holds it: there the clip list blends ONE / INVSRCALPHA in sorted order;
 *   - the clip classes are suspended for any frame in which an order-dependent clip-band draw is in the frame: a server-object part
 *     the registry walk meets (a faded copy, a Translucent clip-map surface), or one outside the server objects (clipOrderGuard.ts);
 *   - a clip batch draw that went out without alpha-to-coverage and ONE / ZERO latches the clip classes off (registry checkClipDraw).
 * The opaque map-less ("plain") classes draw in the opaque list, where order never changes a pixel: they follow the switch alone.
 */
import { pagePerfSwitch } from './perfSwitch.js';
import { cutoutA2cActive, cutoutA2cState, type CutoutA2cState } from '../gfx/foliage/a2c.js';

/** DreamWeave default: on, so the perf lab measures it with the `cutout.batch.off` ablation (tools/lib/ablations.ts). */
export const CUTOUT_BATCH_DREAMWEAVE_DEFAULT = true;
const cutoutBatchPage: () => boolean = pagePerfSwitch('cutoutbatch', CUTOUT_BATCH_DREAMWEAVE_DEFAULT);
let override: boolean | null = null;

/** acDebug live toggle (acDebug.setCutoutBatch): true / false force the switch, null hands it back to the page switch. */
export function setCutoutBatchOverride(on: boolean | null): void { override = on; }
export function cutoutBatchOverride(): boolean | null { return override; }
/** The switch: the live override, else the page switch. */
export function cutoutBatchOn(): boolean { return override ?? cutoutBatchPage(); }

type ContextOwner = { getContext?: () => { getContextAttributes?: () => { antialias?: boolean } | null } | null };
const canvasMsaa = new WeakMap<object, boolean>();

/** Whether `renderer`'s canvas is multisampled (the context's antialias attribute, read once per renderer). No renderer: true. */
export function canvasMultisampled(renderer: object | null | undefined): boolean {
  if (!renderer) return true;
  let ms = canvasMsaa.get(renderer);
  if (ms === undefined) {
    const attrs = (renderer as ContextOwner).getContext?.()?.getContextAttributes?.();
    ms = attrs ? attrs.antialias === true : false;
    canvasMsaa.set(renderer, ms);
  }
  return ms;
}

/**
 * Whether a clip batch draws exactly this frame (see the header): alpha-to-coverage with ONE / ZERO into a multisampled canvas. The
 * foliage state's `canvasMultisampled` is learnt from the first canvas draw, so the renderer's own context is read too: a canvas with
 * no MSAA (a software context) closes the gate before any batch draws, not after its first draw.
 */
export function cutoutBatchExact(s: Readonly<CutoutA2cState> = cutoutA2cState, renderer?: object | null): boolean {
  return cutoutA2cActive(s) && !s.keepRetailBlend && s.canvasMultisampled && canvasMultisampled(renderer);
}

/**
 * Counters since the last read (acDebug.setCutoutBatch resets them): `clipInstances` sums the clip parts a batch drew over the
 * frames it drew (the perf-lab control quantity is clipInstances / frames), `frames` counts registry frames with the cut-out batch wired.
 */
export const cutoutBatchStats = { clipInstances: 0, frames: 0 };

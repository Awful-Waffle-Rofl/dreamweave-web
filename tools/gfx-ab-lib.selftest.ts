/**
 * Self-test for tools/lib/gfx-ab-lib.ts (pure functions only, no browser).
 * Usage: npx tsx tools/gfx-ab-lib.selftest.ts   (exit 1 on a failed check)
 */
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { assertStaffAccount, claimAccountOrExit, closeOwnPageWithBrowser, exitAfterClosingOwnPages, openOwnAttachedPage, redactSecrets, sessionArgs, reapOrphanPages, startOwnerHeartbeat, chooseReusablePage, clearOwnerTag, REAP_BUDGET_MS, REAP_RECHECK_MS, REAP_PEEK_MS, OWNER_HEARTBEAT_MS, warnIfOtherLivePages, toolNameOf, type SignalHost } from './lib/game-session.ts';
import { EXPECT_TABLES } from './lib/gfx-ab-expect/index.ts';
import { HORIZON_VS_NONE_MIN_PCT } from './lib/gfx-ab-expect/far.ts';
import { TIER_ROWS } from '../packages/renderer/src/dreamweave/gfx/qualityTiers.ts';
import { HOLTBURG_NOON_CLOUDS } from './lib/gfx-ab-expect/clouds.ts';
import type { GfxCapture, GfxExpectTable } from './lib/gfx-ab-expect/types.ts';
import { browserDirFor, browserFilePaths, isWindowsPath, joinBrowserPath, planGameFileImport } from './lib/dw-game-files.ts';
import { NO_EFFECTS } from '../packages/renderer/src/dreamweave/gfx/contract.ts';
import { CameraRecord } from '../packages/world-geom/src/records/camera.ts';
import {
  AIM_CAMERA_JS, APPLY_VARIANT_JS as APPLY_VARIANT_JS_FOR_TEST, DEBUG_DEFAULTS, HARNESS_DEBUG, HIDE_SKY_EMITTERS_JS, assertDayGroupPin, END_OF_RUN_JS, applyTextureTierJs, textureTierSettledJs, pinSceneTier, tierRows, SCENES, WARM_PENDING_JS, warmCaptureTask, warmPendingJs, warmOrder, RESTORE_CLASSIC_JS, UsageError, requireAttachEndpoint, captureFileStem, captureOrder, identicalVerdict, median, overallVerdict, parseArgs, pctOver, percentile, pixelDiffStats, planFor,
  newSceneReport, renderMarkdown, rowVerdict, rowsForScene, runScenes, summarize, variantJs, variantSpec, 
  type PlanRow, type Report, type RowResult, type SceneReport,
} from './lib/gfx-ab-lib.ts';
setTimeout(() => { console.error('selftest watchdog: still running after 60 s (a leaked ref timer or a hang)'); process.exit(1); }, 60_000).unref();

let fail = 0;
const eq = (name: string, got: unknown, want: unknown) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) { fail++; console.error(`FAIL ${name}: got ${JSON.stringify(got)} want ${JSON.stringify(want)}`); } else console.log(`ok   ${name}`);
};
const throws = (name: string, fn: () => unknown, cls: new (...a: never[]) => Error = Error) => {
  try { fn(); fail++; console.error(`FAIL ${name}: did not throw`); } catch (e) { eq(name, e instanceof cls, true); }
};
/** An error thrown inside a vm context is another realm's Error, so `instanceof Error` fails: judge by shape. */
const throwsInPage = (name: string, fn: () => unknown) => {
  try { fn(); fail++; console.error(`FAIL ${name}: did not throw`); } catch (e) { eq(name, typeof (e as Error)?.message === 'string' && (e as Error).message.length > 0, true); }
};

// --- pixelDiffStats ---
const px = (n: number, v: number[]) => { const a = new Uint8Array(n * 4); for (let i = 0; i < n; i++) { a[i * 4] = v[0]; a[i * 4 + 1] = v[1]; a[i * 4 + 2] = v[2]; a[i * 4 + 3] = 255; } return a; };
const same = pixelDiffStats(px(10, [10, 20, 30]), px(10, [10, 20, 30]));
eq('identical buffers: max 0, mean 0, all in bin 0', [same.pixels, same.maxDiff, same.meanAbsDiff, same.hist[0]], [10, 0, 0, 10]);
const a = px(4, [100, 100, 100]); const b = px(4, [100, 100, 100]);
b[0] = 103; // pixel 0: R +3
b[4 + 1] = 98; // pixel 1: G -2
b[8 + 3] = 0; // pixel 2: alpha only, ignored
eq('max channel diff, either sign', pixelDiffStats(a, b).maxDiff, 3);
eq('mean abs diff over RGB values: (3+2)/(4*3)', pixelDiffStats(a, b).meanAbsDiff, 5 / 12);
eq('histogram: bins 0,2,3 = 2,1,1', [0, 2, 3].map((d) => pixelDiffStats(a, b).hist[d]), [2, 1, 1]);
eq('alpha-only change is not a difference', pixelDiffStats(px(3, [1, 2, 3]), (() => { const c = px(3, [1, 2, 3]); c[3] = 0; return c; })()).maxDiff, 0);
throws('length mismatch throws', () => pixelDiffStats(new Uint8Array(8), new Uint8Array(12)));
// The page gets this function as source: it must run with no imports and no outer names.
const shipped = runInNewContext(`(${pixelDiffStats.toString()})`) as typeof pixelDiffStats;
eq('shipped source runs in a bare context and agrees', JSON.stringify(shipped(a, b)), JSON.stringify(pixelDiffStats(a, b)));

// --- pctOver: strictly MORE than tol ---
const st = pixelDiffStats(a, b);
eq('pctOver tol 2: only the 3-diff pixel (1 of 4)', pctOver(st, 2), 25);
eq('pctOver tol 3: none over', pctOver(st, 3), 0);
eq('pctOver tol 0: both nonzero pixels', pctOver(st, 0), 50);

// --- identicalVerdict ---
const big = (over: number, total: number) => { const x = px(total, [0, 0, 0]); const y = px(total, [0, 0, 0]); for (let i = 0; i < over; i++) y[i * 4] = 9; return pixelDiffStats(x, y); };
const crit = { maxDiff: 2, pctWithin: 99.9 };
eq('0 of 10000 over: pass', identicalVerdict(big(0, 10000), crit).pass, true);
eq('10 of 10000 over (exactly 0.1%): pass', identicalVerdict(big(10, 10000), crit).pass, true);
eq('11 of 10000 over: fail', identicalVerdict(big(11, 10000), crit).pass, false);
eq('a diff of exactly the tolerance is within it', identicalVerdict(((): ReturnType<typeof pixelDiffStats> => { const x = px(5, [0, 0, 0]); const y = px(5, [2, 2, 2]); return pixelDiffStats(x, y); })(), crit).pass, true);
eq('one over the tolerance on every pixel fails', identicalVerdict(((): ReturnType<typeof pixelDiffStats> => { const x = px(5, [0, 0, 0]); const y = px(5, [3, 0, 0]); return pixelDiffStats(x, y); })(), crit).pass, false);
eq('zero pixels never passes', identicalVerdict(pixelDiffStats(new Uint8Array(0), new Uint8Array(0)), crit).pass, false);
eq('stricter criteria: 0.0 pct needs all within', identicalVerdict(big(1, 10000), { maxDiff: 2, pctWithin: 100 }).pass, false);

// --- percentile / median / summarize ---
eq('p95 nearest rank of 1..20 is 19', percentile(Array.from({ length: 20 }, (_, i) => i + 1), 95), 19);
eq('p95 of 21 values with one outlier is not the outlier', percentile([...Array(20).fill(10), 200], 95), 10);
eq('p95 of 22 with two outliers is the outlier', percentile([...Array(20).fill(10), 200, 200], 95), 200);
eq('percentile ignores order', percentile([5, 1, 3], 50), 3);
eq('percentile of nothing', percentile([], 95), null);
eq('percentile skips NaN', percentile([NaN, 4], 50), 4);
eq('median odd', median([3, 1, 2]), 2);
eq('median even averages the pair', median([4, 1, 2, 3]), 2.5);
eq('summarize', summarize([1, 2, 3, 4, 100]), { n: 5, median: 3, p95: 100, mean: 22 });
eq('summarize empty', summarize([]), null);

// --- variantSpec: the preset and the FULL 16-flag vector ---
const on = (e: object): string[] => Object.entries(e).filter(([, v]) => v === true).map(([k]) => k);
eq('classic: preset classic, every effect off', [variantSpec('classic').preset, on(variantSpec('classic').effects)], ['classic', []]);
eq('classic@end is classic', variantSpec('classic@end'), variantSpec('classic'));
eq('low: its ten effects', [variantSpec('low').preset, on(variantSpec('low').effects)], ['low', ['hemi', 'grade', 'aniso', 'sky', 'foliage', 'clouds', 'skydetail', 'water', 'haze', 'farShading']]);
eq('medium: low plus ao, bloom, lights, waterdetail, horizon', on(variantSpec('medium').effects), ['hemi', 'grade', 'aniso', 'ao', 'bloom', 'lights', 'sky', 'foliage', 'clouds', 'skydetail', 'water', 'waterdetail', 'haze', 'farShading', 'horizon']);
eq('high: all eighteen', on(variantSpec('high').effects).length, 18);
eq('fx:ao: preset high, ONLY ao on', [variantSpec('fx:ao').preset, on(variantSpec('fx:ao').effects)], ['high', ['ao']]);
eq('fx:none: preset high, nothing on', [variantSpec('fx:none').preset, on(variantSpec('fx:none').effects)], ['high', []]);
eq('fx:raw and fx:direct are gone with the shader scaffold (a variant naming one is refused); no plain variant sets a debug switch', [['fx:raw', 'fx:direct'].map((c) => { try { variantSpec(c); return 'accepted'; } catch { return 'refused'; } }), ['classic', 'low', 'fx:none', 'fx:lights'].map((c) => variantSpec(c).debug)], [['refused', 'refused'], [{}, {}, {}, {}]]);
eq('fx:pixel is gone (Phase 5 ships per-pixel lighting only: no smoothNormals switch)', (() => { try { variantSpec('fx:pixel'); return 'accepted'; } catch { return 'refused'; } })(), 'refused');
eq('plain fx:shadows / fx:smoothing set no debug switch', [variantSpec('fx:shadows').debug, variantSpec('fx:smoothing').debug], [{}, {}]);
eq('every debug switch any variant sets has a default (what a reset restores)', ['high+clearNights=0', 'fx:high-shed'].every((c) => Object.keys(variantSpec(c).debug).every((k) => k in DEBUG_DEFAULTS)), true);
eq('the defaults are the un-touched values (clear nights on)', DEBUG_DEFAULTS, { clearNights: true });
eq('a +switch modifier keeps the base capture and moves only the named switches', [variantSpec('high+clearNights=0').preset, on(variantSpec('high+clearNights=0').effects).length, variantSpec('high+clearNights=0').debug], ['high', on(variantSpec('high').effects).length, { clearNights: false }]);
eq('a modifier stacks on another capture', variantSpec('fx:none+clearNights=1').debug, { clearNights: true });
throws('a modifier naming an unknown switch', () => variantSpec('high+sparkle=1'));
throws('a modifier with a value other than 0 or 1', () => variantSpec('high+clearNights=2'));
eq('the harness switches are empty (a key there is set on EVERY capture, and none is registered any more)', Object.keys(HARNESS_DEBUG), []);
throws('a boolean switch with a fractional value', () => variantSpec('high+clearNights=0.5'));
throws('a switch the renderer no longer registers is refused as a modifier', () => variantSpec('medium+waterNightBody=0.3'));
throws('a modifier on an unknown capture', () => variantSpec('extreme+clearNights=0'));
eq(`every variant carries all ${Object.keys(NO_EFFECTS).length} flags`, ['classic', 'low', 'high', 'fx:none', 'fx:smoothing', 'fx:sky', 'fx:clouds', 'fx:skydetail', 'fx:foliage', 'fx:water', 'fx:waterdetail', 'fx:watermirror'].map((c) => Object.keys(variantSpec(c).effects).length), Array(12).fill(Object.keys(NO_EFFECTS).length));
eq('the far table judges the ring alone (fx:horizon vs fx:none differs on far-hill, a floor from a live run); dusk and night report the ring alone', EXPECT_TABLES.far[1].rows.filter((r) => r.scene.startsWith('far-hill') && r.b === 'fx:none').map((r) => [r.scene, r.a, r.b, r.expect, r.minPctOver]), [['far-hill', 'fx:horizon', 'fx:none', 'differs', HORIZON_VS_NONE_MIN_PCT], ['far-hill-sunset', 'fx:horizon', 'fx:none', 'any', undefined], ['far-hill-night', 'fx:horizon', 'fx:none', 'any', undefined]]);
eq('the far table exists: base rows plus the far rows, and adds far-hill, far-hill-sunset and far-hill-night', [EXPECT_TABLES.far?.map((t) => t.id), runScenes('far').filter((x) => x.name.startsWith('far-hill')).map((x) => x.name)], [['base', 'far'], ['far-hill', 'far-hill-sunset', 'far-hill-night']]);
eq('far-hill: no haze colour or far shading row is left (the effects were dropped), the ring rows are', EXPECT_TABLES.far[1].rows.filter((r) => /haze-probe|farShading/.test(`${r.a ?? ''} ${r.b}`)).length, 0);
eq('newSceneReport records the day group the pin reported (pin.name), and none when the pin names none', ((s) => [newSceneReport(s, { name: 'Clear' }).dayGroup, JSON.parse(JSON.stringify(newSceneReport(s, { name: 'Clear' }))).dayGroup, 'dayGroup' in newSceneReport(s, { name: null }), 'dayGroup' in newSceneReport(s, null), newSceneReport(s, { name: 'Sunny' }).rows.length])(runScenes('far').find((x) => x.name === 'far-hill-sunset')!), ['Clear', 'Clear', false, false, 0]);
eq('far-hill-sunset pins a non-Sunny day group; far-hill keeps the stock Sunny pin', [runScenes('far').find((x) => x.name === 'far-hill')?.dayGroup, ((g) => typeof g === 'string' && g !== 'Sunny')(runScenes('far').find((x) => x.name === 'far-hill-sunset')?.dayGroup)], [undefined, true]);
eq('the far table carries the classic@end row and the dungeon haze row', ((rows) => [rows.some((r) => r.b === 'classic@end'), rows.some((r) => r.scene === 'dungeon' && r.b === 'fx:haze' && r.expect === 'identical')])(planFor('far', ['classic']).rows), [true, true]);
eq('fx:high-shed: active medium with exactly Medium\'s effects, chosen high with High\'s, no debug switch', [variantSpec('fx:high-shed').preset, on(variantSpec('fx:high-shed').effects), variantSpec('fx:high-shed').chosen, on(variantSpec('fx:high-shed').chosenEffects!), variantSpec('fx:high-shed').debug], ['medium', on(variantSpec('medium').effects), 'high', on(variantSpec('high').effects), {}]);
eq('only fx:high-shed carries a chosen preset', ['classic', 'low', 'medium', 'high', 'fx:water', 'fx:high-shed'].filter((c) => variantSpec(c).chosen !== undefined), ['fx:high-shed']);
eq('a +switch modifier stacks on fx:high-shed and keeps its chosen preset', [variantSpec('fx:high-shed+clearNights=0').chosen, variantSpec('fx:high-shed+clearNights=0').debug], ['high', { clearNights: false }]);
eq('fx:sky: high with only the Veil on, no debug switch', [variantSpec('fx:sky').preset, Object.entries(variantSpec('fx:sky').effects).filter(([, v]) => v).map(([k]) => k), variantSpec('fx:sky').debug], ['high', ['sky'], {}]);
eq('a variant never aliases NO_EFFECTS', (() => { variantSpec('fx:none').effects.ao = true; return NO_EFFECTS.ao; })(), false);
throws('fx: with an unknown effect', () => variantSpec('fx:sparkle'));
throws('an unknown capture', () => variantSpec('extreme'));
eq('every row of every committed table names valid captures', Object.keys(EXPECT_TABLES).map((n) => planFor(n, ['classic', 'low', 'medium', 'high']).rows.every((r) => { variantSpec(r.a); variantSpec(r.b); return true; })), Object.keys(EXPECT_TABLES).map(() => true));

// --- warm-until-ready and the fixed view (page snippets, run in a vm) ---
{
  const page = (info: unknown, withTools = true) => {
    let renders = 0;
    const window = { __ac: { sceneManager: { render: () => { renders++; } }, gfxDebug: withTools ? { info: () => info } : undefined } };
    return { ready: runInNewContext(WARM_PENDING_JS, { window }) as boolean, renders };
  };
  eq('warm: a pending report holds the capture; it renders a frame each poll', page({ sky: { pending: true, state: 'baking' }, shader: {} }), { ready: false, renders: 1 });
  eq('warm: nothing pending (or no reports, or no debug tools) is ready', [page({ sky: { pending: false }, x: null }).ready, page({}).ready, page({}, false).ready], [true, true, true]);
  {
    // The warm frame is aimed along the scene's look through the camera record, as the capture is, and the view is put back in the same task.
    const log: string[] = [];
    const mk = (throwOnRender = false) => {
      const rec = {
        pos: [1, 2, 3], quat: [0, 0, 0, 1], fovDeg: 50, aspect: 2, near: 0.1, far: 4000, aimed: false,
        setLens(fov: number, aspect: number, near: number, far: number) { rec.fovDeg = fov; rec.aspect = aspect; rec.near = near; rec.far = far; rec.aimed = fov !== 50; },
        update() { /* the record's own matrices */ },
      };
      const sm = {
        cameraRecord: rec,
        publishCameraPose(_x: number, _y: number, _z: number, q: { x: number; y: number; z: number; w: number }) { rec.quat = [q.x, q.y, q.z, q.w]; log.push(rec.aimed ? 'published aimed' : 'published saved'); },
        renderer: { getContext: () => ({ drawingBufferWidth: 200, drawingBufferHeight: 100 }) },
        render: () => { log.push(rec.aimed ? `render aimed fov ${rec.fovDeg.toFixed(3)}` : 'render unaimed'); if (throwOnRender) throw new Error('render boom'); },
      };
      return { window: { __ac: { sceneManager: sm, gfxDebug: { info: () => ({}) } } }, rec };
    };
    const look = { az: 90, alt: -5, hfov: 90 };
    const a = mk();
    const ready = runInNewContext(warmPendingJs(look), { window: a.window, Math });
    const vfov = (2 * Math.atan(Math.tan(Math.PI / 4) * 100 / 200) * 180 / Math.PI).toFixed(3);
    eq('warm with a look: the frame renders aimed (the capture\'s fov), then the view is put back', [ready, log, a.rec.fovDeg, a.rec.quat], [true, ['published aimed', `render aimed fov ${vfov}`, 'published saved'], 50, [0, 0, 0, 1]]);
    log.length = 0;
    const b = mk();
    runInNewContext(warmPendingJs(null), { window: b.window, Math });
    eq('warm without a look: renders the live view, touches nothing', log, ['render unaimed']);
    eq('WARM_PENDING_JS is the no-look warm', WARM_PENDING_JS, warmPendingJs(null));
    // The warm step of a capture task (warmCaptureTask, what gfx-ab.ts runs): every polled warm frame is aimed along the scene's look.
    const evaluated: string[] = [], waited: string[] = [];
    await warmCaptureTask({ evaluate: async (js) => { evaluated.push(js); return 'high'; }, waitFor: async (js) => { waited.push(js); return true; } }, ['fx:sky', 'fx:clouds'], look, 'holtburg-noon');
    eq('warmCaptureTask: one switch and one warm wait per capture, in order', [evaluated.length, waited.length, evaluated[0] === variantJs(variantSpec('fx:sky')), evaluated[1] === variantJs(variantSpec('fx:clouds'))], [2, 2, true, true]);
    const aimedRenders = waited.map((js) => { log.length = 0; runInNewContext(js, { window: mk().window, Math }); return log.slice(); });
    eq('warmCaptureTask: every warm frame renders aimed along the scene look, then puts the view back', aimedRenders, waited.map(() => ['published aimed', `render aimed fov ${vfov}`, 'published saved']));
    waited.length = 0;
    await warmCaptureTask({ evaluate: async () => 'high', waitFor: async (js) => { waited.push(js); return true; } }, ['fx:sky'], null, 'holtburg-noon');
    eq('warmCaptureTask: a scene without a look warms the live view', waited, [WARM_PENDING_JS]);
    let err = '';
    try { await warmCaptureTask({ evaluate: async () => 'high', waitFor: async () => false }, ['fx:sky'], look, 'river'); } catch (e) { err = (e as Error).message; }
    eq('warmCaptureTask: a warm that never settles fails, naming the scene and capture', err, 'river: fx:sky still pending after 60 s');
    const runner = readFileSync(new URL('./gfx-ab.ts', import.meta.url), 'utf8');
    eq('gfx-ab.ts warms the capture task through warmCaptureTask with the scene look, and nowhere waits on the unaimed warm inside it',
      [/await warmCaptureTask\([^;]*warmOrder\(order\), sc\.look \?\? null, sc\.name\)/.test(runner), (runner.match(/waitFor\(page, WARM_PENDING_JS/g) ?? []).length], [true, 0]);
    log.length = 0;
    const c = mk(true);
    let threw = false;
    try { runInNewContext(warmPendingJs(look), { window: c.window, Math }); } catch { threw = true; }
    eq('warm with a look: a render that throws still puts the view back', [threw, log.at(-1), c.rec.fovDeg], [true, 'published saved', 50]);
  }
}

// --- captureOrder: classic first, classic@end last, each once ---
const row = (a: string, b: string, expect: PlanRow['expect'] = 'identical', extra: Partial<PlanRow> = {}): PlanRow => ({ table: 't', scene: '*', a: a as PlanRow['a'], b: b as PlanRow['b'], expect, ...extra });
eq('captureOrder', captureOrder([row('classic', 'fx:ao'), row('classic', 'classic'), row('classic', 'classic@end'), row('classic', 'fx:none'), row('fx:ao', 'fx:none')]), ['classic', 'fx:ao', 'fx:none', 'classic@end']);
eq('captureOrder: classic@end listed first still runs last', captureOrder([row('classic', 'classic@end'), row('classic', 'low')]), ['classic', 'low', 'classic@end']);
throws('captureOrder rejects an unknown capture', () => captureOrder([row('classic', 'fx:nope')]));
eq('rowsForScene: * and the named scene only', rowsForScene([row('classic', 'low'), { ...row('classic', 'high'), scene: 'dungeon' }, { ...row('classic', 'medium'), scene: 'other' }], 'dungeon').map((r) => r.b), ['low', 'high']);
eq('captureFileStem', [captureFileStem('fx:ao'), captureFileStem('classic@end')], ['fx-ao', 'classic-end']);

// --- rowVerdict ---
const crit3 = { maxDiff: 2, pctWithin: 99.9 };
eq('identical row: 0 over passes, 50 of 100 over fails', [rowVerdict(row('classic', 'low'), big(0, 100), crit3).pass, rowVerdict(row('classic', 'low'), big(50, 100), crit3).pass], [true, false]);
eq('differs without minPctOver: any pixel over', [rowVerdict(row('classic', 'low', 'differs'), big(0, 100), crit3).pass, rowVerdict(row('classic', 'low', 'differs'), big(1, 100), crit3).pass], [false, true]);
eq('differs with minPctOver 5: 4 of 100 fails, 5 of 100 passes', [4, 5].map((n) => rowVerdict(row('classic', 'low', 'differs', { minPctOver: 5 }), big(n, 100), crit3).pass), [false, true]);
eq('differs: no pixels never passes', rowVerdict(row('classic', 'low', 'differs'), pixelDiffStats(new Uint8Array(0), new Uint8Array(0)), crit3).pass, false);
eq('any row always passes and is labelled informational', [rowVerdict(row('classic', 'low', 'any'), big(100, 100), crit3).pass, /informational/.test(rowVerdict(row('classic', 'low', 'any'), big(100, 100), crit3).reason)], [true, true]);
eq('the diff under the tolerance does not count as over (differs)', rowVerdict(row('classic', 'low', 'differs'), pixelDiffStats(px(5, [0, 0, 0]), px(5, [2, 2, 2])), crit3).pass, false);

// --- planFor / runScenes ---
eq('no --expect: a control row plus one informational row per non-classic preset', planFor(null, ['classic', 'low', 'high']).rows.map((r) => [r.a, r.b, r.expect]), [['classic', 'classic', 'identical'], ['classic', 'low', 'any'], ['classic', 'high', 'any']]);
eq('identical: every preset must match', planFor('identical', ['classic', 'medium']).rows.map((r) => [r.b, r.expect]), [['classic', 'identical'], ['medium', 'identical']]);
eq('base: the three base rows, classic as A, all identical', planFor('base', []).rows.map((r) => [r.a, r.b, r.expect]), [['classic', 'classic', 'identical'], ['classic', 'fx:none', 'identical'], ['classic', 'classic@end', 'identical']]);
eq('runScenes starts with the three stock scenes', runScenes('waveb').slice(0, 3).map((x) => x.name), ['holtburg-noon', 'holtburg-midnight', 'dungeon']);

// --- overallVerdict / report ---
const res = (a: string, b: string, pass: boolean, expect: RowResult['expect'] = 'identical'): RowResult => ({ table: 't', a: a as RowResult['a'], b: b as RowResult['b'], expect, maxDiff: pass ? 0 : 9, meanAbsDiff: 0, pctOver: pass ? 0 : 50, tol: 2, pixels: 100, pass, reason: pass ? 'ok' : 'differs a lot' });
const sc = (rows: RowResult[]): SceneReport => ({ name: 's', teleport: 't', timeOfDay: 0.5, rows });
eq('all rows pass', overallVerdict([sc([res('classic', 'classic', true), res('classic', 'low', true)])], 'base').pass, true);
const v = overallVerdict([sc([res('classic', 'classic', true), res('classic', 'high', false)])], 'base');
eq('one row fails: fail, names it', [v.pass, v.failures.length, /s: classic vs high expected identical/.test(v.failures[0])], [false, 1, true]);
const vc = overallVerdict([sc([res('classic', 'classic', false), res('classic', 'low', true)])], 'base');
eq('a failing control fails the run and says the harness is unstable', [vc.pass, /control/.test(vc.failures[0])], [false, true]);
const report: Report = {
  tool: 'gfx-ab', schema: 3, label: 'x', utc: 'u', origin: 'http://h', renderer: 'GPU', viewport: { width: 1, height: 1 }, devicePixelRatio: 1,
  options: { presets: ['classic', 'low'], expect: 'base', identicalMaxDiff: 2, identicalPct: 99.9, hudHidden: true, png: false },
  scenes: [sc([res('classic', 'low', false), res('classic', 'fx:ao', true, 'any')])],
  verdict: vc,
};
const md = renderMarkdown(report);
eq('markdown carries the FAIL row and the info row', [/\| s \| t \| classic \| low \| identical \| 9 .*FAIL/.test(md), /\| fx:ao \| any .*info/.test(md), /Verdict: FAIL \(--expect base\)/.test(md)], [true, true, true]);

// --- the page-side applyVariant (shipped as source): debug switches through gfxDebug.set, fail loud, reset ---
type Dbg = Record<string, unknown> | undefined;
const fakePage = (mkDbg: Dbg | ((calls: string[]) => Dbg)) => {
  const calls: string[] = [];
  const dbg = typeof mkDbg === 'function' ? mkDbg(calls) : mkDbg;
  const state = { active: 'classic', effects: { ...NO_EFFECTS } as Record<string, boolean> };
  const gfx = {
    setPreset: (p: string) => { calls.push(`preset:${p}`); state.active = p; },
    setEffects: (e: Record<string, boolean>) => { calls.push('effects'); state.effects = { ...e }; },
    get: () => state,
  };
  let renders = 0;
  const win = { __ac: { gfx, gfxDebug: dbg, sceneManager: { render: () => { renders++; calls.push('render'); } } }, __gfxabDebug: undefined };
  const run = (js: string) => runInNewContext(js, { window: win, performance: { now: () => 1 } });
  return { calls, run, renders: () => renders };
};
const setDbg = (calls: string[], refuse: string[] = []): Dbg => ({ set: (n: string, on: boolean) => { calls.push(`set:${n}=${on}`); return refuse.includes(n) ? false : true; } });
// --- the tail of a run: no debug switch is left set on the page ---
{
  const state: Record<string, boolean> = {};
  const p = fakePage((c) => ({ set: (n: string, on: boolean) => { c.push(`set:${n}=${on}`); state[n] = on; return true; } }));
  // A run's page actions in order: the opening Classic (gfx-ab.ts), a capture task's warm, the task's end, a cost warm,
  // the cost phase's closing Classic, then the cleanup's END_OF_RUN_JS.
  p.run(variantJs(variantSpec('classic')));
  p.run(variantJs(variantSpec('fx:none+clearNights=0')));
  p.run(`(() => { ${APPLY_VARIANT_JS_FOR_TEST} const gfx = window.__ac.gfx; const defaults = ${JSON.stringify(DEBUG_DEFAULTS)}; ${RESTORE_CLASSIC_JS} })()`);
  p.run(variantJs(variantSpec('classic')));
  p.run(variantJs(variantSpec('classic')));
  eq('the closing Classic resets the switch the last debug variant set', Object.entries(state).filter(([n, on]) => on !== DEBUG_DEFAULTS[n]).map(([n]) => n), []);
  const left = p.run(END_OF_RUN_JS) as string[];
  eq('END_OF_RUN_JS: every switch the run set is back at its shipped default, none left set', [Object.entries(state).filter(([n, on]) => on !== DEBUG_DEFAULTS[n]).map(([n]) => n), left.length], [[], 0]);
  const runner = readFileSync(new URL('./gfx-ab.ts', import.meta.url), 'utf8');
  const cleanup = runner.slice(runner.indexOf('const cleanup = async'), runner.indexOf('const onSignal'));
  eq('gfx-ab.ts cleanup runs END_OF_RUN_JS before it closes the page', [cleanup.indexOf('page.evaluate(END_OF_RUN_JS)') > 0, cleanup.indexOf('page.evaluate(END_OF_RUN_JS)') < cleanup.indexOf('page.close()')], [true, true]);
}

{
  const p = fakePage(undefined); p.run(variantJs(variantSpec('classic'))); // no gfxDebug at all, no switch needed
  eq('a variant with no debug switch needs no gfxDebug', p.calls, ['preset:classic', 'effects']);
}
{
  const p = fakePage((c) => setDbg(c)); const calls = p.calls;
  p.run(variantJs(variantSpec('fx:none+clearNights=0')));
  p.run(variantJs(variantSpec('fx:none')));
  p.run(variantJs(variantSpec('classic')));
  eq('switches go through gfxDebug.set, BEFORE the preset; the next variant first resets what the last one set; a plain variant sets no harness switch', calls,
    ['set:clearNights=false', 'preset:high', 'effects', 'set:clearNights=true', 'preset:high', 'effects', 'preset:classic', 'effects']);
  calls.length = 0;
  p.run(`(() => { ${APPLY_VARIANT_JS_FOR_TEST} const gfx = window.__ac.gfx; const defaults = ${JSON.stringify(DEBUG_DEFAULTS)}; ${RESTORE_CLASSIC_JS} })()`);
  eq('the end-of-run reset sets nothing when nothing is left set', calls.filter((c) => c.startsWith('set:')), []);
}
{
  const calls: string[] = []; const p = fakePage(setDbg(calls));
  p.run(variantJs(variantSpec('fx:none+clearNights=0'))); p.run(variantJs(variantSpec('fx:none+clearNights=0')));
  eq('a repeated variant re-sets its switch', calls.filter((c) => c.includes('clearNights')), ['set:clearNights=false', 'set:clearNights=false']);
}
{
  const p = fakePage({});
  throwsInPage('without gfxDebug.set a variant that sets a switch throws', () => p.run(variantJs(variantSpec('fx:none+clearNights=0'))));
  eq('...and nothing was changed before it threw (no silent measurement of the wrong thing)', p.calls, []);
  throwsInPage('a switch variant with no gfxDebug at all throws', () => fakePage(undefined).run(variantJs(variantSpec('fx:none+clearNights=0'))));
  const msg = (() => { try { fakePage({}).run(variantJs(variantSpec('fx:none+clearNights=0'))); return ''; } catch (e) { return String((e as Error).message); } })();
  eq('the error names the missing switch', /clearNights/.test(msg) && /gfxDebug\.set is missing/.test(msg), true);
  const q = fakePage(setDbg([], ['clearNights']));
  throwsInPage('a gfxDebug.set that refuses the name (returns false) throws', () => q.run(variantJs(variantSpec('fx:none+clearNights=0'))));
  eq('...and the preset was not touched', q.calls, []);
  const u = fakePage({ set: () => undefined });
  throwsInPage('a gfxDebug.set that answers undefined (not true) counts as a refusal', () => u.run(variantJs(variantSpec('fx:none+clearNights=0'))));
  eq('...and the preset was not touched either', u.calls, []);
}
{
  // The end of a capture task: a switch that fails to reset must not leave the page on High.
  const restore = (set: (n: string, on: boolean) => unknown) => {
    const calls: string[] = []; const state = { active: 'high' };
    const win = { __ac: { gfxDebug: { set } }, __gfxabDebug: { clearNights: true } as Record<string, boolean> };
    const gfx = { setPreset: (p: string) => { calls.push(`preset:${p}`); state.active = p; }, setEffects: () => { calls.push('effects'); } };
    runInNewContext(`${APPLY_VARIANT_JS_FOR_TEST} const defaults = ${JSON.stringify(DEBUG_DEFAULTS)}; try { throw 1; } catch (_) {} finally { ${RESTORE_CLASSIC_JS} }`, { window: win, gfx });
    return { calls, active: state.active, touched: Object.keys(win.__gfxabDebug) };
  };
  const ok = restore(() => true);
  eq('restore: switches reset, then Classic', [ok.active, ok.touched], ['classic', []]);
  const bad = restore((n) => { if (n === 'clearNights') throw new Error('boom'); return true; });
  eq('restore: a throwing switch reset still returns the page to Classic (separate tries)', [bad.active, bad.calls], ['classic', ['preset:classic', 'effects']]);
  eq('restore: the switch that failed to reset stays recorded as touched', bad.touched, ['clearNights']);
}
{
  const p = fakePage(setDbg([]));
  throwsInPage('a switch with no known default is refused', () => p.run(variantJs({ ...variantSpec('classic'), debug: { bogusSwitch: true } })));
}
// --- browser paths: what an ATTACHED browser (not co-located) is handed ---
eq('isWindowsPath', ['C:\\x', 'c:/x', '\\\\wsl.localhost\\Ubuntu\\x', '/mnt/c/x', 'x'].map(isWindowsPath), [true, true, true, false, false]);
eq('joinBrowserPath: Windows keeps backslashes and trims a trailing one', [joinBrowserPath('C:\\dw', 'a.dat'), joinBrowserPath('C:\\dw\\', 'a.dat'), joinBrowserPath('\\\\wsl.localhost\\Ubuntu\\home\\d', 'a.dat')], ['C:\\dw\\a.dat', 'C:\\dw\\a.dat', '\\\\wsl.localhost\\Ubuntu\\home\\d\\a.dat']);
eq('joinBrowserPath: POSIX uses slashes', [joinBrowserPath('/data/dw', 'a.dat'), joinBrowserPath('/data/dw/', 'a.dat')], ['/data/dw/a.dat', '/data/dw/a.dat']);
const plan = planGameFileImport(['client_portal.dat', 'CLIENT_CELL_1.DAT', 'client_local_English.dat', 'README.txt']);
eq('browserFilePaths keeps the on-disk file name spelling, one per chosen file', browserFilePaths(plan.chosen, 'C:\\dw'), plan.chosen.map((c) => `C:\\dw\\${c.fileName}`));
eq('browserDirFor: the explicit override wins', browserDirFor('/home/d/dats', { AC_DW_FILES_DIR_BROWSER: 'D:\\x', WSL_DISTRO_NAME: 'Ubuntu' }, 'linux', () => 'IGNORED'), 'D:\\x');
eq('browserDirFor: Linux maps through wslpath', browserDirFor('/home/d/dats', { WSL_DISTRO_NAME: 'Ubuntu' }, 'linux', (p) => `\\\\wsl.localhost\\Ubuntu${p.replace(/\//g, '\\')}`), '\\\\wsl.localhost\\Ubuntu\\home\\d\\dats');
eq('browserDirFor: off Linux the host path already is the browser path', browserDirFor('C:\\dats', {}, 'win32', () => { throw new Error('must not be called'); }), 'C:\\dats');
throws('browserDirFor: an unmappable path names the override', () => browserDirFor('/home/d/dats', { WSL_DISTRO_NAME: 'Ubuntu' }, 'linux', () => null))
eq('browserDirFor: native Linux (no WSL_DISTRO_NAME) keeps the host path and never calls wslpath', browserDirFor('/home/d/dats', {}, 'linux', () => { throw new Error('must not be called'); }), '/home/d/dats');;

// --- parseArgs ---
const d = parseArgs([], '2026-12-01T10:20:30.456Z');
eq('defaults', [d.presets, d.scenes.length, d.expect, d.png, d.identicalMaxDiff, d.identicalPct, d.gpu], [['classic', 'low', 'medium', 'high'], 3, null, false, 2, 99.9, true]);
eq('--presets ultra names Ultra explicitly (classic stays in), and the default leaves it out', [parseArgs(['--presets', 'ultra']).presets, d.presets.includes('ultra')], [['classic', 'ultra'], false]);
eq('label default has no colon or dot', /^gfx-ab-[0-9TZ-]+$/.test(d.label), true);
const o = parseArgs(['--presets', 'high,low', '--expect-identical', '--viewport', '800x600', '--scenes', 'dungeon', '--attach', '--no-gpu']);
eq('parsed flags', [o.presets, o.expect, o.viewport, o.scenes, o.gpu], [['classic', 'low', 'high'], 'identical', { width: 800, height: 600 }, ['dungeon'], false]);
throws('unknown flag', () => parseArgs(['--bogus']), UsageError);
// --- requireAttachEndpoint (gfx-ab refuses a self-launched software browser) ---
{
  const ok = (f: () => void): boolean => { try { f(); return true; } catch { return false; } };
  const noAttach = (argv: string[], env: NodeJS.ProcessEnv = {}) => requireAttachEndpoint(parseArgs(argv), sessionArgs(argv, env).attach);
  throws('no attach, no AC_ATTACH: refused', () => noAttach([]), UsageError);
  try { noAttach([]); } catch (e) { eq('refusal names --attach, AC_ATTACH, the runbook and software rendering', ['--attach http://127.0.0.1:<port>', 'AC_ATTACH', 'Live gfx-ab against a local stack', 'SOFTWARE', '--own-browser'].every((t) => (e as Error).message.includes(t)), true); }
  eq('--attach endpoint: allowed', ok(() => noAttach(['--attach', 'http://127.0.0.1:9345'])), true);
  eq('bare --attach (default endpoint): allowed', ok(() => noAttach(['--attach'])), true);
  eq('AC_ATTACH env: allowed', ok(() => noAttach([], { AC_ATTACH: 'http://127.0.0.1:9345' })), true);
  eq('--own-browser: allowed', ok(() => noAttach(['--own-browser'])), true);
  eq('--own-browser parses; default off', [parseArgs(['--own-browser']).ownBrowser, parseArgs([]).ownBrowser], [true, false]);
  eq('--help never reaches the check (main returns first); parses without attach', parseArgs(['--help']).help, true);
}
throws('unknown preset', () => parseArgs(['--presets', 'extreme']), UsageError);
for (const gone of ['--frames', '--rounds', '--throttle', '--scale', '--skip-ab', '--skip-cost', '--cost-variants']) throws(`${gone} went with the three-era cost phase`, () => parseArgs([gone, '1']), UsageError);
throws('bad label', () => parseArgs(['--label', '../x']), UsageError);
eq('--expect base --png', ((x) => [x.expect, x.png])(parseArgs(['--expect', 'base', '--png'])), ['base', true]);
eq('--expect waveb: scenes include the stock three', parseArgs(['--expect', 'waveb']).scenes.slice(0, 3), ['holtburg-noon', 'holtburg-midnight', 'dungeon']);
throws('unknown --expect table', () => parseArgs(['--expect', 'nope']), UsageError);
throws('--expect and --expect-identical disagree', () => parseArgs(['--expect', 'base', '--expect-identical']), UsageError);
eq('--help', parseArgs(['--help']).help, true);

// --- redactSecrets: the game URL carries the account password ---
const red = redactSecrets('never entered world (http://h/?ace&account=a&password=SECRET&cb=1) at http://h/?password=S2');
eq('password masked in a URL and an error text', [red.includes('SECRET'), red.includes('S2'), red.includes('account=a'), red.includes('cb=1')], [false, false, true, true]);
eq('no password: unchanged', redactSecrets('plain text'), 'plain text');

// --- attached browser: the page the tool opened is closed with the browser (and on a signal), once ---
{
  const calls: string[] = [];
  const mk = () => {
    let closed = false;
    const page = { async close() { calls.push('page'); closed = true; }, isClosed: () => closed };
    const browser = { async close() { calls.push('browser'); } };
    const handlers: Record<string, Array<() => void>> = { SIGINT: [], SIGTERM: [], uncaughtException: [] };
    const exits: number[] = [];
    const host: SignalHost = {
      prependOnceListener: (sig, fn) => { const w = () => { handlers[sig] = handlers[sig].filter((x) => x !== w); fn(); }; (w as { orig?: () => void }).orig = fn; handlers[sig].unshift(w); },
      once: (sig, fn) => { const w = () => { handlers[sig] = handlers[sig].filter((x) => x !== w); fn(); }; (w as { orig?: () => void }).orig = fn; handlers[sig].push(w); }, removeListener: (sig, fn) => { handlers[sig] = handlers[sig].filter((x) => (x as { orig?: () => void }).orig !== fn); },
      listenerCount: (sig) => handlers[sig].length, exit: (c) => { exits.push(c); },
    };
    return { page, browser, handlers, exits, host };
  };
  const a = mk(); closeOwnPageWithBrowser(a.browser, a.page, a.host);
  void a.browser.close();
  await new Promise((r) => setTimeout(r, 5));
  eq('browser.close closes the opened page first, then the browser', calls.splice(0), ['page', 'browser']);
  eq('close removes the signal handlers', [a.handlers.SIGINT.length, a.handlers.SIGTERM.length], [0, 0]);
  const b = mk(); closeOwnPageWithBrowser(b.browser, b.page, b.host);
  b.handlers.SIGINT.forEach((fn) => fn());
  await new Promise((r) => setTimeout(r, 5));
  eq('SIGINT closes the page and exits 130 when nothing else owns the exit', [calls.splice(0), b.exits], [['page'], [130]]);
  const c = mk(); closeOwnPageWithBrowser(c.browser, c.page, c.host);
  c.handlers.SIGTERM.push(() => {}); // the tool's own handler stays registered: it owns the exit
  c.handlers.SIGTERM[0]();
  await new Promise((r) => setTimeout(r, 5));
  eq('with another handler present the page is closed but the exit is left to it', [calls.splice(0), c.exits], [['page'], []]);
  const d = mk(); closeOwnPageWithBrowser(d.browser, d.page, d.host);
  await d.page.close(); calls.splice(0);
  await d.browser.close();
  eq('an already-closed page is not closed again', calls.splice(0), ['browser']);
}

// --- a dead CDP link: page.close never settles, yet the first signal must still end the process; and a tool's own handler keeps the exit ---
{
  const mk = (closeNeverSettles: boolean) => {
    const handlers: Record<string, Array<() => void>> = { SIGINT: [], SIGTERM: [], uncaughtException: [] };
    const exits: number[] = [];
    const mkW = (sig: string, fn: () => void) => { const w = () => { handlers[sig] = handlers[sig].filter((x) => x !== w); fn(); }; (w as { orig?: () => void }).orig = fn; return w; };
    const host: SignalHost = {
      once: (sig, fn) => { handlers[sig].push(mkW(sig, fn)); }, prependOnceListener: (sig, fn) => { handlers[sig].unshift(mkW(sig, fn)); },
      removeListener: (sig, fn) => { handlers[sig] = handlers[sig].filter((x) => (x as { orig?: () => void }).orig !== fn); },
      listenerCount: (sig) => handlers[sig].length, exit: (c) => { exits.push(c); },
    };
    const emit = (sig: string) => [...handlers[sig]].forEach((w) => w()); // Node copies the listener list, then calls each
    const page = { close: () => (closeNeverSettles ? new Promise<void>(() => {}) : Promise.resolve()), isClosed: () => false };
    return { host, exits, emit, page, browser: { async close() {} } };
  };
  const h = mk(true); closeOwnPageWithBrowser(h.browser, h.page, h.host, 40);
  h.emit('SIGINT');
  await new Promise((r) => setTimeout(r, 20));
  eq('dead CDP link: not exited before the timeout', h.exits, []);
  await new Promise((r) => setTimeout(r, 80));
  eq('dead CDP link: page.close never settles, exit 130 once the timeout passed', h.exits, [130]);
  const t = mk(false); const toolRan: string[] = [];
  t.host.once('SIGINT', () => { toolRan.push('tool-cleanup'); }); // the tool registers first, as gfx-ab does
  closeOwnPageWithBrowser(t.browser, t.page, t.host, 40);
  t.emit('SIGINT');
  await new Promise((r) => setTimeout(r, 60));
  eq('a tool handler registered BEFORE the helper still owns the exit: the helper does not exit', [toolRan, t.exits], [['tool-cleanup'], []]);
}

// --- attach mode: the run closes the page IT opened on every exit path, never a pre-existing page, never the browser's own contexts ---
{
  const mk = () => {
    const calls: string[] = [];
    const mkPage = (name: string) => { let closed = false; return { name, async close() { calls.push(`close:${name}`); closed = true; }, isClosed: () => closed }; };
    const owners = mkPage('owner-tab');
    const created = mkPage('created');
    const ctx = { newPage: async () => created, pages: () => [owners] };
    const browser = { async close() { calls.push('browser-disconnect'); }, contexts: () => [ctx], newContext: async () => ctx };
    const handlers: Record<string, Array<(a?: unknown) => void>> = { SIGINT: [], SIGTERM: [], uncaughtException: [] };
    const exits: number[] = [];
    const mkW = (sig: string, fn: (a?: unknown) => void) => { const w = (a?: unknown) => { handlers[sig] = handlers[sig].filter((x) => x !== w); fn(a); }; (w as { orig?: unknown }).orig = fn; return w; };
    const host: SignalHost = {
      once: (sig, fn) => { handlers[sig].push(mkW(sig, fn)); }, prependOnceListener: (sig, fn) => { handlers[sig].unshift(mkW(sig, fn)); },
      removeListener: (sig, fn) => { handlers[sig] = handlers[sig].filter((x) => (x as { orig?: unknown }).orig !== fn); },
      listenerCount: (sig) => handlers[sig].length, exit: (c) => { exits.push(c); },
    };
    return { calls, browser, host, handlers, exits, created };
  };
  const a = mk();
  const pa = await openOwnAttachedPage(a.browser, a.host);
  eq('attach: the page handed back is the one the tool created', pa === a.created, true);
  await a.browser.close();
  eq('attach, normal exit: the created page is closed, then the CDP link disconnects; the owner tab is untouched', a.calls, ['close:created', 'browser-disconnect']);
  const b = mk();
  await openOwnAttachedPage(b.browser, b.host);
  await exitAfterClosingOwnPages(1, b.host);
  eq('attach, failure exit (exitAfterClosingOwnPages): the created page is closed BEFORE the exit, owner tab untouched', [b.calls, b.exits], [['close:created'], [1]]);
  const c = mk();
  await openOwnAttachedPage(c.browser, c.host);
  const printed: unknown[] = []; const realErr = console.error; console.error = (...a: unknown[]) => { printed.push(...a); };
  const boom = new Error('top-level throw');
  c.handlers.uncaughtException.forEach((w) => w(boom));
  await new Promise((r) => setTimeout(r, 5));
  console.error = realErr;
  eq('attach, uncaught exception: the created page is closed (owner tab untouched), the error is printed, exit 1', [c.calls, c.exits, printed], [['close:created'], [1], [boom]]);
  const o = mk();
  await openOwnAttachedPage(o.browser, o.host);
  o.host.once('uncaughtException', () => {}); // the tool owns uncaught errors: the helper must neither print nor exit
  const printed2: unknown[] = []; console.error = (...a: unknown[]) => { printed2.push(...a); };
  o.handlers.uncaughtException[0](boom);
  await new Promise((r) => setTimeout(r, 5));
  console.error = realErr;
  eq('attach, uncaught exception with a tool handler present: page closed, no print, no exit', [o.calls, o.exits, printed2], [['close:created'], [], []]);
  // a wedged CDP link: page.close never settles, the failure exit must still end (bounded)
  const w = mk();
  (w.created as { close: () => Promise<void> }).close = () => new Promise<void>(() => {});
  const wb = w.browser; closeOwnPageWithBrowser(wb, w.created, w.host, 40);
  const t0 = Date.now(); await exitAfterClosingOwnPages(1, w.host);
  eq('attach, wedged close: the failure exit still exits 1 within the bound', [w.exits, Date.now() - t0 < 1000], [[1], true]);
  // two attached sessions in one process, a REAL emit: Node copies the listener list and calls every handler in order (each once-handler removes itself first)
  const twoSessions = async (toolHandler: boolean, sig: 'uncaughtException' | 'SIGTERM') => {
    const t1 = mk(), t2 = mk();
    for (const t of [t1, t2]) (t.created as { isClosed: () => boolean }).isClosed = () => false; // a page that never reports closed: only the memoised close keeps it to ONE page.close
    const shared: SignalHost = t1.host;
    if (toolHandler) shared.once(sig, () => {}); // the tool's own handler, registered BEFORE the helper as gfx-ab does
    await openOwnAttachedPage(t1.browser, shared);
    await openOwnAttachedPage(t2.browser, shared);
    const printed: unknown[] = []; const re = console.error; console.error = (...a: unknown[]) => { printed.push(...a); };
    const err = new Error('top-level throw');
    [...t1.handlers[sig]].forEach((w) => w(sig === 'uncaughtException' ? err : undefined));
    await new Promise((r) => setTimeout(r, 30));
    console.error = re;
    return { closes: [...t1.calls, ...t2.calls], exits: t1.exits, printed, err };
  };
  for (const sig of ['uncaughtException', 'SIGTERM'] as const) {
    const withTool = await twoSessions(true, sig);
    eq(`two attached sessions + a tool ${sig} handler (real emit): both pages closed once each, no print, no exit`, [withTool.closes, withTool.exits, withTool.printed], [['close:created', 'close:created'], [], []]);
    const noTool = await twoSessions(false, sig);
    eq(`two attached sessions, no tool handler, ${sig} (real emit): one close per page, one exit${sig === 'uncaughtException' ? ', one print' : ''}`, [noTool.closes, noTool.exits, noTool.printed], [['close:created', 'close:created'], [sig === 'uncaughtException' ? 1 : 130], sig === 'uncaughtException' ? [noTool.err] : []]);
  }
  const d = mk();
  await openOwnAttachedPage(d.browser, d.host);
  d.handlers.SIGTERM.forEach((w) => w());
  await new Promise((r) => setTimeout(r, 5));
  eq('attach, SIGTERM: the created page is closed, the browser is not disconnected by the handler, exit 130', [d.calls, d.exits], [['close:created'], [130]]);
}

// --- orphan-page cleanup: a stale heartbeat tag is reaped; fresh, untagged and unreadable pages are never touched ---
{
  type Peek = { owner: { tool: string; beat: number } | null; now: number; game: boolean };
  const fp = (name: string, peek: Peek | 'throw' | 'hang', closed: string[], opts: { closeHangs?: boolean } = {}) => ({
    name,
    evaluate: async (): Promise<unknown> => { if (peek === 'throw') throw new Error('navigating'); if (peek === 'hang') return new Promise(() => {}); return peek; },
    close: async (): Promise<void> => { if (opts.closeHangs) return new Promise<void>(() => {}); closed.push(name); },
  });
  const NOW = 1_000_000;
  const br = (...pages: ReturnType<typeof fp>[]) => ({ contexts: () => [{ pages: () => pages.slice(0, 1) }, { pages: () => pages.slice(1) }] });
  const logs: string[] = [];
  const reap = (b: ReturnType<typeof br>, o: { budgetMs?: number } = {}) => reapOrphanPages(b, { recheckMs: 5, ...o, log: (l) => logs.push(l) });

  const closed1: string[] = [];
  const r1 = await reap(br(fp('stale', { owner: { tool: 'gfx-ab', beat: NOW - 90_000 }, now: NOW, game: true }, closed1)));
  eq('reap: a stale tagged page is closed, one log line names the tool and the staleness', [closed1, r1.reaped, logs], [['stale'], [{ tool: 'gfx-ab', staleMs: 90_000 }], ['[orphan] closed a page left by gfx-ab: no heartbeat for 90 s']]);
  const closed2: string[] = [];
  const r2 = await reap(br(fp('fresh', { owner: { tool: 'measure-perf', beat: NOW - 10_000 }, now: NOW, game: true }, closed2)));
  eq('reap: a fresh tagged page (another live session) is kept and counted live with its tool', [closed2, r2.live.map((l) => l.tool)], [[], ['measure-perf']]);
  const closed3: string[] = [];
  const r3 = await reap(br(fp('owner-tab', { owner: null, now: NOW, game: true }, closed3), fp('docs', { owner: null, now: NOW, game: false }, closed3)));
  eq('reap: an untagged page is never closed (a game tab is counted live, a non-game page is not counted)', [closed3, r3.live.map((l) => l.tool)], [[], [null]]);
  const closed4: string[] = [];
  const r4 = await reap(br(fp('boom', 'throw', closed4), fp('stale2', { owner: { tool: 'x', beat: 0 }, now: NOW, game: true }, closed4)));
  eq('reap: a page that throws on evaluate is skipped, the rest of the pass still runs (pages in every context)', [closed4, r4.reaped.length], [['stale2'], 1]);
  const closed5: string[] = [];
  const t5 = Date.now();
  const r5 = await reap(br(fp('hung', 'hang', closed5), fp('stale3', { owner: { tool: 'x', beat: 0 }, now: NOW, game: true }, closed5)), { budgetMs: 60 });
  eq('reap: the pass is bounded when evaluate hangs, and still reaps the readable stale page', [Date.now() - t5 < 1000, closed5, r5.reaped.length], [true, ['stale3'], 1]);
  const t6 = Date.now();
  await reap(br(fp('hungclose', { owner: { tool: 'x', beat: 0 }, now: NOW, game: true }, [], { closeHangs: true })), { budgetMs: 60 });
  eq('reap: the pass is bounded when close hangs', Date.now() - t6 < 1000, true);
  const closed7: string[] = [];
  const mal = await reap(br(fp('badtag', { owner: { tool: 'x', beat: 'soon' as unknown as number }, now: NOW, game: true }, closed7)));
  eq('reap: a malformed tag (non-numeric beat) is not trusted as stale: kept', [closed7, mal.reaped.length], [[], 0]);
}

// --- a stalled owner is not a dead one: the beat is re-read before a close; a reused tab never keeps a dead run's tag ---
{
  const closed: string[] = [];
  let reads = 0;
  const page = { evaluate: async () => { reads++; return { owner: { tool: 'gfx-ab', beat: reads === 1 ? 0 : 500_000 }, now: 1_000_000, game: true }; }, close: async () => { closed.push('p'); } };
  const r = await reapOrphanPages({ contexts: () => [{ pages: () => [page] }] }, { recheckMs: 5, log: () => {} });
  eq('reap: a stale beat that moved on the re-read (a stalled owner woke up) is NOT closed, and counts live', [closed, reads, r.live.length, r.reaped.length], [[], 2, 1, 0]);
  const t0 = Date.now(); let reads2 = 0;
  const q = { evaluate: async () => { reads2++; return { owner: { tool: 'x', beat: 0 }, now: 1_000_000, game: true }; }, close: async () => {} };
  await reapOrphanPages({ contexts: () => [{ pages: () => [q] }] }, { recheckMs: 80, log: () => {} });
  eq('reap: an unchanged stale beat is re-read only after the recheck delay, then closed', [reads2, Date.now() - t0 >= 70], [2, true]);
  eq('reap: the budget fits the recheck (1.5 beats) with room for reads and the close', [REAP_RECHECK_MS, REAP_RECHECK_MS < REAP_BUDGET_MS - 1000, REAP_RECHECK_MS === OWNER_HEARTBEAT_MS * 1.5], [7500, true, true]);
}
{
  // the real page-side scripts, run in a vm "page": a dead run's tag on a reused tab, then a later session's reap
  let clock = 1_000;
  const mkPage = (name: string, closed: string[]) => {
    const sb: Record<string, unknown> = { document: { getElementById: () => ({}) }, Date: { now: () => clock } };
    sb.window = sb;
    return { sb, name, evaluate: async (js: string) => runInNewContext(js, sb), close: async () => { closed.push(name); }, isClosed: () => false };
  };
  const closed: string[] = [];
  const dead = mkPage('reused', closed);
  const hb = startOwnerHeartbeat(dead, 'measure-perf', 1_000_000); // run A: tags the page once, then dies (the interval never fires)
  hb();
  eq('vm: the real heartbeat script tags the page with tool, startedAt and beat from the page clock', [(dead.sb.__dwRunOwner as { tool: string; beat: number }).tool, (dead.sb.__dwRunOwner as { beat: number }).beat], ['measure-perf', 1_000]);
  clock += 20_000; // run A dead 20 s: still fresh, a reap keeps it live
  const first = await reapOrphanPages({ contexts: () => [{ pages: () => [dead] }] }, { recheckMs: 1, log: () => {} });
  eq('vm: the real peek script reads the tag; a 20 s-old tag is kept and live (tool measure-perf)', [closed, first.live.map((l) => l.tool)], [[], ['measure-perf']]);
  const picked = chooseReusablePage([dead], first.live, () => true);
  eq('reuse: a live tagged page (another session\'s) is not chosen for reuse', picked === undefined, true);
  const fresh = await reapOrphanPages({ contexts: () => [{ pages: () => [dead] }] }, { recheckMs: 1, staleMs: 10_000_000, log: () => {} });
  void fresh;
  // Had it been chosen anyway (the scan missed it), the tag is cleared before the run uses it
  await clearOwnerTag(dead);
  clock += 120_000; // a third session attaches long after run A died
  const later = await reapOrphanPages({ contexts: () => [{ pages: () => [dead] }] }, { recheckMs: 1, log: () => {} });
  eq('reuse: a reused tab whose dead-run tag was cleared is NOT reaped by a later session (it is the owner\'s untagged tab)', [closed, later.live.length], [[], 1]);
  const ctl = mkPage('control', closed);
  startOwnerHeartbeat(ctl, 'x', 1_000_000)();
  clock += 120_000;
  await reapOrphanPages({ contexts: () => [{ pages: () => [ctl] }] }, { recheckMs: 1, log: () => {} });
  eq('control: the same page WITHOUT the clear is reaped (so the clear is what saves it)', closed, ['control']);
  eq('reuse: chooseReusablePage still takes an untagged game page and skips non-game ones', [chooseReusablePage(['a', 'b'], [], (p) => p === 'b'), chooseReusablePage(['a'], [{ page: 'a' as never, tool: null }], () => true)], ['b', 'a']);
}

// --- a hung non-orphan page costs its own short peek bound, not the whole budget ---
{
  const closed: string[] = [];
  const hung = { evaluate: () => new Promise<never>(() => {}), close: async () => { closed.push('hung'); } };
  const t0 = Date.now();
  const r = await reapOrphanPages({ contexts: () => [{ pages: () => [hung] }] }, { peekMs: 60, budgetMs: 5000, log: () => {} });
  const ms = Date.now() - t0;
  eq('reap: one hung non-orphan page ends the pass after its own peek bound (not the overall budget); skipped: not closed, not live', [ms < 1000, closed, r.live.length, r.reaped.length], [true, [], 0, 0]);
  eq('reap: the default peek bound is 2 s, well under the 10 s budget', [REAP_PEEK_MS, REAP_PEEK_MS < REAP_BUDGET_MS], [2000, true]);
}

// --- the heartbeat: tags right away, refreshes, and stops when its page closes ---
{
  const evals: string[] = [];
  let closeCb: (() => void) | undefined; let isClosed = false;
  const page = { evaluate: async (js: string) => { evals.push(js); }, close: async () => {}, isClosed: () => isClosed, on: (_e: 'close', fn: () => void) => { closeCb = fn; } };
  const realSI = globalThis.setInterval; let made: { hasRef(): boolean } | undefined;
  (globalThis as { setInterval: unknown }).setInterval = ((fn: () => void, ms: number) => { const t = realSI(fn, ms); made = t as unknown as { hasRef(): boolean }; return t; }) as unknown as typeof setInterval;
  const stop = startOwnerHeartbeat(page, 'unit-tool', 20);
  (globalThis as { setInterval: unknown }).setInterval = realSI;
  eq('heartbeat: the interval is unref\'d (it must never keep the tool alive)', made?.hasRef(), false);
  eq('heartbeat: the tag is set right after creation (tool name, page clock, no PID)', [evals.length, /__dwRunOwner = \{ runId:/.test(evals[0]), evals[0].includes('"unit-tool"'), evals[0].includes('Date.now()')], [1, true, true, true]);
  await new Promise((r) => setTimeout(r, 130));
  const refreshed = evals.length;
  eq('heartbeat: beat is refreshed on the interval', refreshed >= 3, true);
  closeCb?.(); isClosed = true;
  await new Promise((r) => setTimeout(r, 30));
  const afterClose = evals.length;
  await new Promise((r) => setTimeout(r, 100));
  eq('heartbeat: it stops when the page closes (no evaluate after the close event)', evals.length, afterClose);
  stop();
  // closed without the event (CDP drop): the next tick sees isClosed() and stops
  const evals2: string[] = []; let closed2 = false;
  const p2 = { evaluate: async (js: string) => { evals2.push(js); }, close: async () => {}, isClosed: () => closed2 };
  startOwnerHeartbeat(p2, 't', 20);
  closed2 = true;
  await new Promise((r) => setTimeout(r, 100));
  eq('heartbeat: a page that reports closed without an event also stops it', evals2.length, 1);
  // a page whose evaluate hangs gets ONE pending evaluate, not one per tick
  let pending = 0;
  const p4 = { evaluate: () => { pending++; return new Promise(() => {}); }, close: async () => {} };
  const stop4 = startOwnerHeartbeat(p4, 't', 20);
  await new Promise((r) => setTimeout(r, 120));
  stop4();
  eq('heartbeat: a hung evaluate is not stacked (one in flight)', pending, 1);
  // evaluate that rejects (navigating) never throws out of the interval
  let rej = 0;
  const p3 = { evaluate: async () => { rej++; throw new Error('Execution context was destroyed'); }, close: async () => {} };
  const stop3 = startOwnerHeartbeat(p3, 't', 20);
  await new Promise((r) => setTimeout(r, 80));
  stop3();
  eq('heartbeat: a rejecting evaluate is swallowed and retried', rej >= 2, true);
}

// --- a timing run warns about other live game pages and still proceeds; a quiet browser prints nothing ---
{
  const mkBrowser = (peek: (name: string) => unknown, names: string[]) => {
    const closed: string[] = []; let created = 0;
    const pages = names.map((name) => ({ name, evaluate: async () => peek(name), close: async () => { closed.push(name); }, isClosed: () => false }));
    const ownPage = { evaluate: async () => undefined, close: async () => {}, isClosed: () => false };
    const browser = { close: async () => {}, contexts: () => [{ newPage: async () => { created++; return ownPage; }, pages: () => pages }], newContext: async () => ({ newPage: async () => ownPage }) };
    return { browser, closed, created: () => created };
  };
  const peeks: Record<string, unknown> = {
    live: { owner: { tool: 'gfx-ab', beat: 99_000 }, now: 100_000, game: true },
    tab: { owner: null, now: 100_000, game: true },
    old: { owner: { tool: 'x', beat: 1 }, now: 100_000, game: true },
  };
  const noSig = { once() {}, removeListener() {}, listenerCount: () => 0, exit() {} } as unknown as SignalHost;
  const warns: string[] = []; const logs2: string[] = [];
  const t = mkBrowser((n) => peeks[n], ['live', 'tab', 'old']);
  const page = await openOwnAttachedPage(t.browser, noSig, { tool: 'measure-perf', timing: true, recheckMs: 5, warn: (w) => warns.push(w), log: (l) => logs2.push(l) });
  eq('timing run: other live game pages are counted (fresh tag + untagged game tab, not the reaped orphan), the warning names them', [warns.length, /2 other game page/.test(warns[0] ?? ''), /gfx-ab, untagged tab/.test(warns[0] ?? ''), /skewed/.test(warns[0] ?? '')], [1, true, true, true]);
  eq('timing run: it warns and still proceeds (own page opened), the orphan is reaped, the others untouched', [t.created(), t.closed, page !== undefined], [1, ['old'], true]);
  const pageMark = { close: async () => {} };
  const w2: string[] = [];
  await openOwnAttachedPage(mkBuild(), noSig, { tool: 'capture-ui-screens', recheckMs: 5, warn: (w) => w2.push(w), log: () => {} });
  eq('a non-timing run never warns', w2.length, 0);
  const w3: string[] = [];
  await openOwnAttachedPage(mkBrowser((n) => peeks[n], ['old']).browser, noSig, { tool: 'measure-perf', timing: true, recheckMs: 5, warn: (w) => w3.push(w), log: () => {} });
  eq('a timing run with no other live page prints no warning', w3.length, 0);
  eq('warnIfOtherLivePages excludes the page being measured', warnIfOtherLivePages([{ page: { close: async () => {} }, tool: null }], 'm', [], () => {}) === 1 && warnIfOtherLivePages([{ page: pageMark, tool: null }], 'm', [pageMark], () => {}) === 0, true);
  function mkBuild() { return mkBrowser((n) => peeks[n], ['live', 'tab']).browser; }
}
eq('toolNameOf: the script basename without extension', [toolNameOf(['node', '/a/b/measure-perf.ts']), toolNameOf(['node'])], ['measure-perf', 'node']);

// --- launch mode does nothing; the attach tools and the timing runs are wired ---
{
  const gs = readFileSync(new URL('./lib/game-session.ts', import.meta.url), 'utf8');
  const open = gs.slice(gs.indexOf('export async function openSession'));
  const attachBranch = open.slice(open.indexOf("if (mode === 'attach') {"), open.indexOf("} else if (mode === 'persistent')"));
  const rest = open.replace(attachBranch, '').slice(0, open.indexOf('\n}\n'));
  eq('launch mode: openSession touches the orphan helpers only inside its attach branch', [/openOwnAttachedPage\(browser, undefined, \{ timing: opts\.timing \}\)/.test(attachBranch), /reapOrphanPages|startOwnerHeartbeat|openOwnAttachedPage|warnIfOtherLivePages/.test(rest)], [true, false]);
  const oa = gs.slice(gs.indexOf('export async function openOwnAttachedPage'), gs.indexOf('export async function openOwnAttachedPage') + 900);
  eq('openOwnAttachedPage: reaps BEFORE it creates its own page, and tags the page it creates', [oa.indexOf('reapOrphanPages') < oa.indexOf('newPage()'), oa.indexOf('startOwnerHeartbeat') > oa.indexOf('newPage()')], [true, true]);
  for (const [f, tool, timing] of [['measure-perf.ts', 'measure-perf', true], ['capture-ui-screens.ts', 'capture-ui-screens', false]] as const) {
    const src = readFileSync(new URL(`./${f}`, import.meta.url), 'utf8');
    const att = src.slice(src.indexOf('if (ATTACH) {'), src.indexOf('} else if (GPU)') > 0 ? src.indexOf('} else if (GPU)') : src.indexOf('} else {\n    browser = await chromium.launch'));
    eq(`${f}: the attach branch reaps orphans before choosing a tab, tags the page it opens, ${timing ? 'and warns about other live pages' : 'and never warns (not a timing run)'}`,
      [att.indexOf('reapOrphanPages(browser)') > 0, att.indexOf('reapOrphanPages(browser)') < att.indexOf('const existing'), att.includes(`startOwnerHeartbeat(page, '${tool}')`), att.includes('warnIfOtherLivePages(')], [true, true, true, timing]);
    eq(`${f}: a reused tab skips other sessions' live tagged pages and has any dead run's tag cleared`, [/const existing = chooseReusablePage\(ctx\.pages\(\), otherLive,/.test(att), att.includes('await clearOwnerTag(existing)')], [true, true]);
    const launch = src.slice(src.indexOf(timing ? '} else {\n    browser = await chromium.launch' : '} else if (GPU)'), src.indexOf('page.setDefaultTimeout') > 0 ? src.indexOf('page.setDefaultTimeout') : src.indexOf('attachCrashAlarms(page)'));
    eq(`${f}: the launch branches do nothing for orphans`, /reapOrphanPages|startOwnerHeartbeat|warnIfOtherLivePages/.test(launch), false);
  }
  const hitch = readFileSync(new URL('./perf-login-hitch.ts', import.meta.url), 'utf8');
  eq('perf-login-hitch is a timing run (openSession gets timing: true)', /attach: sess\.attach, timing: true/.test(hitch), true);
  const ab = readFileSync(new URL('./gfx-ab.ts', import.meta.url), 'utf8');
  eq('gfx-ab: the pixel mode (mainAb) is not a timing run; the cost and gpu modes (openSceneOn, shared) are', [/async function mainAb[\s\S]*timing: false, viewport/.test(ab), /async function openSceneOn[\s\S]*timing: true, viewport/.test(ab) && /async function mainCost[\s\S]*openSceneOn\(/.test(ab)], [true, true]);
}

// --- the tools that attach themselves must wire the helper (a reused game tab is left alone, a created one is closed) ---
for (const f of ['measure-perf.ts', 'capture-ui-screens.ts']) {
  const src = readFileSync(new URL(`./${f}`, import.meta.url), 'utf8');
  eq(`${f}: a page it creates in attach mode is tied to closeOwnPageWithBrowser`, /page = await ctx\.newPage\(\);\s*(\/\/[^\n]*\s*)*(startOwnerHeartbeat\(page, '[\w-]+'\);\s*)?closeOwnPageWithBrowser\(browser, page\);/.test(src), true);
  eq(`${f}: the failure exit goes through exitAfterClosingOwnPages, not a bare process.exit(1)`, /\.catch\(async \(\w+\) => \{ console\.error\(\w+\); await exitAfterClosingOwnPages\(1\); \}\);/.test(src), true);
}

// --- failure branches that end the process: the page must be closed (awaited) BEFORE process.exit ---
{
  const order: string[] = [];
  const page = { async close() { await new Promise((r) => setTimeout(r, 10)); order.push('page-closed'); }, isClosed: () => false, evaluate: async () => false };
  const browser = { async close() { order.push('browser-closed'); }, once() {} };
  const noSig: SignalHost = { once() {}, removeListener() {}, listenerCount: () => 0, exit() {} };
  const wire = () => closeOwnPageWithBrowser(browser, page, noSig);
  const realExit = process.exit; const realErr = console.error;
  const trapExit = async (fn: () => Promise<unknown>): Promise<number | null> => {
    let code: number | null = null;
    (process as { exit: unknown }).exit = (c: number) => { order.push('exit'); code = c; throw new Error('exit-trapped'); };
    console.error = () => {};
    try { await fn(); } catch (e) { if ((e as Error).message !== 'exit-trapped') throw e; } finally { process.exit = realExit; console.error = realErr; }
    return code;
  };
  const undo = wire();
  const code78 = await trapExit(() => assertStaffAccount(page as never, 'someacct', browser as never));
  eq('assertStaffAccount (not staff): page closed, then browser, THEN exit 78', [code78, order.splice(0)], [78, ['page-closed', 'browser-closed', 'exit']]);
  undo();
  const undo2 = wire();
  const saved = process.env.AC_ACCOUNT_WAIT; process.env.AC_ACCOUNT_WAIT = 'not-a-number';
  const code64 = await trapExit(() => claimAccountOrExit({ url: 'http://h/?account=a' }, browser as never, true));
  if (saved === undefined) delete process.env.AC_ACCOUNT_WAIT; else process.env.AC_ACCOUNT_WAIT = saved;
  eq('claimAccountOrExit refusing for an ATTACHED browser also closes the page before exit', [code64, order.splice(0)], [64, ['page-closed', 'browser-closed', 'exit']]);
  undo2();
}

// --- the page-side shed variant (fx:high-shed): chosen High with the overrides cleared, shed to Medium, no effect vector applied ---
{
  const mk = (shedWorks = true) => {
    const calls: string[] = [];
    const order = ['classic', 'low', 'medium', 'high'];
    const presets: Record<string, Record<string, boolean>> = { classic: { ...NO_EFFECTS }, low: { ...variantSpec('low').effects }, medium: { ...variantSpec('medium').effects }, high: { ...variantSpec('high').effects } };
    const st = { chosen: 'classic', active: 'classic' };
    const gfx = {
      setPreset: (p: string, o?: { persist?: boolean; clearOverrides?: boolean }) => { calls.push(`preset:${p}:${o?.persist === false ? 'nopersist' : 'persist'}:${o?.clearOverrides ? 'clear' : 'keep'}`); st.chosen = p; st.active = p; },
      setEffects: () => { calls.push('effects'); },
      shed: () => { calls.push('shed'); if (!shedWorks) return false; const i = order.indexOf(st.active); if (i <= 1) return false; st.active = order[i - 1]; return true; },
      get: () => ({ chosen: st.chosen, active: st.active, effects: presets[st.active], chosenEffects: presets[st.chosen] }),
    };
    const win = { __ac: { gfx, gfxDebug: undefined, sceneManager: { render: () => {} } }, __gfxabDebug: undefined };
    return { calls, run: (js: string) => runInNewContext(js, { window: win, performance: { now: () => 1 } }) };
  };
  const p = mk();
  const active = p.run(variantJs(variantSpec('fx:high-shed')));
  eq('fx:high-shed on the page: High chosen with overrides cleared (not persisted), ONE shed, no setEffects, active Medium', [active, p.calls], ['medium', ['preset:high:nopersist:clear', 'shed']]);
  const q = mk();
  q.run(variantJs(variantSpec('medium')));
  eq('a plain variant afterwards sets preset and effects as before', (q.run(variantJs(variantSpec('high'))), q.calls.slice(-2)), ['preset:high:nopersist:keep', 'effects']);
  throwsInPage('a shed that cannot step down (the floor or a pinned page) throws instead of capturing the wrong preset', () => mk(false).run(variantJs(variantSpec('fx:high-shed'))));
}
{
  // a chosenEffects mismatch (a leftover override) is loud, not a silent measurement of the wrong thing
  const spec = { ...variantSpec('fx:high-shed'), chosenEffects: { ...variantSpec('fx:high-shed').chosenEffects!, watermirror: false } };
  const win = { __ac: { gfx: { setPreset() {}, setEffects() {}, shed: () => true, get: () => ({ chosen: 'high', active: 'medium', effects: spec.effects, chosenEffects: variantSpec('high').effects }) }, gfxDebug: undefined }, __gfxabDebug: undefined };
  throwsInPage('a chosen preset whose effects are not the expected ones throws', () => runInNewContext(`${APPLY_VARIANT_JS_FOR_TEST} applyVariant(window.__ac.gfx, ${JSON.stringify(spec)}, ${JSON.stringify(DEBUG_DEFAULTS)});`, { window: win }));
}

{
  // SceneDef.skyEmitters: the capture task hides the live sky emitters and shows exactly those again afterwards.
  const emitters = [{ handle: { visible: true } }, { handle: { visible: false } }, { handle: { visible: true } }];
  const window = { __ac: { physicsScriptPlayer: { skyEmitters: new Set(emitters) } } };
  const hide = runInNewContext(`${HIDE_SKY_EMITTERS_JS} hideSkyEmitters`, { window }) as (h: boolean) => () => void;
  const vis = () => emitters.map((e) => e.handle.visible);
  const noop = hide(false);
  eq('skyEmitters: hide off changes nothing', vis(), [true, false, true]);
  noop();
  const show = hide(true);
  eq('skyEmitters: hide on hides every shown sky emitter', vis(), [false, false, false]);
  show();
  eq('skyEmitters: the restore shows only the ones it hid', vis(), [true, false, true]);
  eq('skyEmitters: the noon cloud scene hides them', HOLTBURG_NOON_CLOUDS.skyEmitters, 'hidden');
  const hideNoPlayer = runInNewContext(`${HIDE_SKY_EMITTERS_JS} hideSkyEmitters`, { window: { __ac: {} } }) as (h: boolean) => () => void;
  const threw = (f: () => unknown): string => { try { f(); return 'no throw'; } catch (e) { return String((e as Error).message); } };
  eq('skyEmitters: hide on with no player in the page throws', /physicsScriptPlayer/.test(threw(() => hideNoPlayer(true))), true);
  eq('skyEmitters: hide off with no player in the page is a no-op', threw(() => hideNoPlayer(false)()), 'no throw');
}
{
  // assertDayGroupPin: a pin that did not take fails the scene, naming it and the group asked for.
  const threw = (f: () => unknown): string => { try { f(); return 'no throw'; } catch (e) { return String((e as Error).message); } };
  eq('dayGroup pin: ok passes', threw(() => assertDayGroupPin({ ok: true, name: 'Sunny', index: 4 }, { name: 'holtburg-noon-clouds-bright', dayGroup: 4 })), 'no throw');
  eq('dayGroup pin: ok false throws naming the scene and group', threw(() => assertDayGroupPin({ ok: false }, { name: 'holtburg-noon-clouds-bright', dayGroup: 4 })), 'scene holtburg-noon-clouds-bright: day group 4 did not pin');
  eq('dayGroup pin: no result throws, default group named', threw(() => assertDayGroupPin(null, { name: 'holtburg-noon' })), 'scene holtburg-noon: day group "Sunny" did not pin');
  // Every scene a sky table declares judges the sky, so each hides the emitters.
  const skyScenes = (['clouds', 'sky', 'skydetail'] as const).flatMap((id) => (EXPECT_TABLES[id] as readonly GfxExpectTable[]).flatMap((t) => t.scenes ?? []));
  eq('skyEmitters: every sky-table scene hides them', skyScenes.filter((sc) => sc.skyEmitters !== 'hidden').map((sc) => sc.name), []);
}

// --- SceneDef.textureTier: a scene's tier option rows, pinned after the teleport and put back at the end of the run ---
{
  const fakeAc = () => {
    const calls: unknown[][] = [];
    const ac = {
      calls,
      textureSamplerPrefs: { values: { textureFiltering: 1, landscapeTextureDetail: 2, environmentTextureDetail: 1, extra: 9 }, highResMounted: false },
      detailTexturing: { isEnabled: false, isLandscapeEnabled: false },
      degradeLod: { prefs: { degradeDistance: 50, adaptiveDegradeBias: 0, adaptiveDegrade: true } },
      landscapeDrawDistance: 8,
      blocks: 40,
      gfxDebug: { info: () => ({ water: { terrainBlocks: ac.blocks } }) },
      setTexturePrefs: (p: unknown) => calls.push(['tex', p]),
      setDetailTexturing: (on: unknown) => calls.push(['building', on]),
      setLandscapeDetailTexturing: (on: unknown) => calls.push(['landscape', on]),
      setDegradePrefs: (p: unknown) => calls.push(['degrade', p]),
      setLandscapeDrawDistance: (n: unknown) => calls.push(['draw', n]),
    };
    return ac;
  };
  const run = (window: Record<string, unknown>, js: string) => JSON.parse(JSON.stringify(runInNewContext(js, { window, Math }) ?? null));
  const ac = fakeAc(); const window: Record<string, unknown> = { __ac: ac };
  const H = TIER_ROWS.high;
  run(window, applyTextureTierJs('high'));
  eq('textureTier: the High rows reach every page setter, in one pass', JSON.parse(JSON.stringify(ac.calls)), [
    ['tex', { textureFiltering: H.textureFiltering, landscapeTextureDetail: H.landscapeTextureDetail, environmentTextureDetail: H.environmentTextureDetail }],
    ['building', H.buildingDetailTextures], ['landscape', H.landscapeDetailTextures],
    ['degrade', { adaptiveDegrade: H.adaptiveDegrade, adaptiveDegradeBias: H.adaptiveDegradeBias, degradeDistance: H.degradeDistance }],
    ['draw', H.landscapeDrawDistance],
  ]);
  eq('textureTier: tierRows is the qualityTiers table itself', tierRows('high'), TIER_ROWS.high);
  const prior = { tex: { textureFiltering: 1, landscapeTextureDetail: 2, environmentTextureDetail: 1 }, building: false, landscape: false, degrade: { degradeDistance: 50, adaptiveDegradeBias: 0, adaptiveDegrade: true }, draw: 8 };
  eq('textureTier: the first pin saves the profile\'s live options', JSON.parse(JSON.stringify(window.__gfxabTierPrior)), prior);
  ac.landscapeDrawDistance = 15; ac.textureSamplerPrefs.values.landscapeTextureDetail = 0;
  run(window, applyTextureTierJs('medium'));
  eq('textureTier: a later scene\'s pin keeps the first save (the profile\'s, not the previous scene\'s)', JSON.parse(JSON.stringify(window.__gfxabTierPrior)), prior);
  // Settled: High wants the HiFi DAT mounted, then the same terrain count on two polls in a row.
  const w2: Record<string, unknown> = { __ac: fakeAc() }; const ac2 = w2.__ac as ReturnType<typeof fakeAc>;
  run(w2, applyTextureTierJs('high'));
  const settled = () => run(w2, textureTierSettledJs('high'));
  eq('textureTier settled: not before the HiFi DAT is mounted', [settled(), settled()], [false, false]);
  ac2.textureSamplerPrefs.highResMounted = true;
  const polls = [settled(), settled()];
  ac2.blocks = 55;
  polls.push(settled(), settled());
  eq('textureTier settled: then two equal terrain counts in a row (a restream resets it)', polls, [false, true, false, true]);
  run(w2, applyTextureTierJs('high'));
  eq('textureTier settled: a new pin forgets the last count', settled(), false);
  const w3: Record<string, unknown> = { __ac: fakeAc() };
  run(w3, applyTextureTierJs('medium'));
  eq('textureTier settled: Medium (environment detail not Very High) needs no HiFi DAT', [run(w3, textureTierSettledJs('medium')), run(w3, textureTierSettledJs('medium'))], [false, true]);
  // End of run: the saved options go back through the same setters, once; no pin, no setter call.
  ac.calls.length = 0;
  run(window, END_OF_RUN_JS);
  eq('END_OF_RUN_JS: puts the profile\'s options back after a pin, and forgets them', [JSON.parse(JSON.stringify(ac.calls)), '__gfxabTierPrior' in window], [[
    ['tex', prior.tex], ['building', false], ['landscape', false], ['degrade', prior.degrade], ['draw', 8],
  ], false]);
  ac.calls.length = 0;
  run(window, END_OF_RUN_JS);
  eq('END_OF_RUN_JS: with no pin it touches no option', ac.calls.length, 0);
  // pinSceneTier: a scene without textureTier does nothing at all; with one, the pin then the settled wait.
  const seen: string[] = [];
  const page = { evaluate: async (js: string) => { seen.push(js === applyTextureTierJs('high') ? 'apply:high' : 'other'); return true; }, waitFor: async (js: string) => { seen.push(js === textureTierSettledJs('high') ? 'wait:high' : 'other'); return true; } };
  const none = await pinSceneTier(page, {});
  eq('pinSceneTier: no textureTier, no pin and no wait (only the restore of an earlier pin, a no-op without one)', [none, seen], [true, ['other']]);
  seen.length = 0;
  const one = await pinSceneTier(page, { textureTier: 'high' });
  eq('pinSceneTier: with one, the pin and then the settled wait', [one, seen], [true, ['apply:high', 'wait:high']]);
  const timedOut = await pinSceneTier({ evaluate: async () => true, waitFor: async () => false }, { textureTier: 'high' });
  eq('pinSceneTier: a wait that times out answers false (the runner throws)', timedOut, false);
  {
    // A pinned scene, then an untiered one: the untiered scene gets the profile's options back, not the pin.
    const ac4 = fakeAc(); const w4: Record<string, unknown> = { __ac: ac4 };
    const page4 = { evaluate: async (js: string) => run(w4, js), waitFor: async () => true };
    await pinSceneTier(page4, { textureTier: 'high' });
    ac4.calls.length = 0;
    await pinSceneTier(page4, {});
    eq('pinSceneTier: an untiered scene after a pinned one restores the profile\'s options and forgets the save', [JSON.parse(JSON.stringify(ac4.calls)), '__gfxabTierPrior' in w4], [[
      ['tex', prior.tex], ['building', false], ['landscape', false], ['degrade', prior.degrade], ['draw', 8],
    ], false]);
    ac4.calls.length = 0;
    await pinSceneTier(page4, {});
    eq('pinSceneTier: a second untiered scene touches no option', ac4.calls.length, 0);
  }
}


if (fail) { console.error(`${fail} check(s) failed`); process.exit(1); }
console.log('all checks passed');

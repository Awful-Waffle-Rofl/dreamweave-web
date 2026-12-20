/**
 * acgl2-milestone-shots: ONE side of the milestone A/B. It logs in to ONE build (the page at AC_BASE), puts the character in each milestone scene (tools/lib/acgl2-milestone-lib.ts
 * MILESTONE_SHOTS: the standard scenes plus one per watch-list item), pins the world look, and writes the frames as PNGs plus manifest.json. Run it once on the pinned three.js
 * reference (fdf0e334, `--driver three`) and once on the acgl2 tip (`--driver acgl2`); tools/acgl2-milestone-gallery.ts pairs the two directories.
 *
 *   bash tools/acgl2-milestone.sh shots-cand --out runs-acgl2/milestone-cand      (the wrapper serves the page and calls this)
 *   AC_BASE=http://localhost:3231/ npx tsx tools/acgl2-milestone-shots.ts --driver three --side ref-fdf0e334 --out runs-acgl2/milestone-ref [--only eastham-night,hand-cast] [--settle-s 20]
 *
 * Every shot is a fresh login in its scenario (teleport, heading, pitch, boom and graphics pins come from perf-lab/scenarios), then: world look pinned (time of day and day group of the scenario,
 * weather off, optionally the absolute day clear nights hash), sky particles hidden for determinism (or, for the sky-particle shot, left showing with Math.random SEEDED), a settle, the yaw views.
 * Stills render one frozen frame per heading (clock and Date pinned inside the capture task, as tools/acgl2-verify-ab.ts --pin-clock does). Strips are live frames at fixed gaps.
 * The viewport, preset and pins are identical on both sides: the scenario decides them, not the build.
 *
 * Exit: 0 every shot taken (or not takeable on this side by design), 4 a shot failed, 2 usage, 3 the page never loaded. Never reads or logs `location.search` (the login rides in it).
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { LIVE_VIEWPORT, ablateGameUrl, defaultDeps } from './perf-ablate.ts';
import { prebuildAcgl2 } from './perf-pixel-twin.ts';
import { FINISH_INSTALL_JS, INSTALL_TWIN_JS, UNINSTALL_TWIN_JS } from './lib/pixel-twin-lib.ts';
import { gotoFailureText, type PerfScenario } from './lib/perf-scenario.ts';
import { NO_EFFECTS } from '../packages/renderer/src/dreamweave/gfx/contract.ts';
import { chunkTaskJs } from './lib/acgl2-ab-lib.ts';
import { MEASURE_ARM, type Capture } from './lib/acgl2-verify-lib.ts';
import { redactAll } from './lib/acgl2-verify-redact.ts';
import { driverReadiness, pngOfRgba, type Driver } from './lib/acgl2-reference-lib.ts';
import { HIDE_SKY_PARTICLES_JS, NOISE_PIN_CLOCK_MS, NOISE_PIN_DATE_MS, SKY_PROBES, captureFrame, pinWorldLook, threeEmittersHidden, threeNoSkyEmitters, type BuildPage, type WorldLook } from './lib/acgl2-verify-run.ts';
import { acHeadingToYaw } from '../packages/renderer/src/scene/AcHeading.ts';
import { ensureCaster, type SetupPage } from './lib/views-setup.ts';
import { MILESTONE_SHOTS, SKY_SEED, seededRandomJs, type PageScripts, type ShotFile, type ShotManifest, type ShotResult, type ShotSpec } from './lib/acgl2-milestone-lib.ts';

export interface ShotsArgs { driver: Driver; side: string; out: string; only: string[]; settleS: number; holdMs: number; warm: number; effects: string[] }

/** `--effects a,b`: effect keys switched ON over the scenario's preset (a look A/B of one effect: run once without, once with). Unknown keys are refused. */
export function effectsArg(list: string): string[] {
  const keys = list.split(',').map((x) => x.trim()).filter(Boolean);
  for (const k of keys) if (!(k in NO_EFFECTS)) throw new Error(`--effects: unknown effect key '${k}' (${Object.keys(NO_EFFECTS).join(', ')})`);
  return keys;
}

/** The page expression that switches `keys` on over the preset in force and reads back what is IN FORCE (a shed or a preset change would show as false) plus the host's report of the per-pixel lighting. */
export const effectsOnJs = (keys: readonly string[]): string => `(() => {
  const g = window.__ac && window.__ac.gfx;
  if (!g) return { ok: false, why: 'window.__ac.gfx is missing' };
  ${keys.length ? `g.setEffects(${JSON.stringify(Object.fromEntries(keys.map((k) => [k, true])))}, { persist: false });` : ''}
  const s = g.get();
  const t = window.__ac && window.__ac.gfxDebug;
  const info = t && typeof t.info === 'function' ? t.info() : null;
  return { ok: true, active: s.active, effects: s.effects, pixelLight: info ? info.pixelLight : null };
})()`;

export function parseShotsArgs(argv: readonly string[]): ShotsArgs {
  const get = (name: string, dflt: string): string => { const i = argv.indexOf(`--${name}`); return i >= 0 && argv[i + 1] !== undefined && !argv[i + 1].startsWith('--') ? argv[i + 1] : dflt; };
  const num = (name: string, dflt: number, min: number): number => { const v = Number(get(name, String(dflt))); if (!Number.isFinite(v) || v < min) throw new Error(`--${name} must be a number >= ${min}`); return v; };
  const driver = get('driver', '');
  if (driver !== 'three' && driver !== 'acgl2') throw new Error('--driver is three (the pre-acgl2 reference build) or acgl2');
  const side = get('side', driver === 'three' ? 'reference' : 'candidate');
  if (!/^[A-Za-z0-9._-]+$/.test(side)) throw new Error('--side may hold letters, digits, dot, underscore and hyphen only');
  const only = get('only', '').split(',').map((s) => s.trim()).filter(Boolean);
  for (const id of only) if (!MILESTONE_SHOTS.some((s) => s.id === id)) throw new Error(`unknown shot ${id} (${MILESTONE_SHOTS.map((s) => s.id).join(', ')})`);
  return { driver, side, out: resolve(get('out', 'runs-acgl2/milestone')), only, settleS: num('settle-s', 20, 0), holdMs: num('hold-ms', 2500, 0), warm: num('warm', 20, 0), effects: effectsArg(get('effects', '')) };
}

/** The page scripts of `s` that apply to `driver`: the shared one first. */
/** The shot's own state setup: the caster it names is the only main-hand item (see `ShotSpec.caster`). Null when done or not asked for; else why it failed (a `SETUP` text). */
export async function prepareCaster(page: SetupPage, spec: ShotSpec, notes: string[]): Promise<string | null> {
  if (!spec.caster) return null;
  try {
    const got = await ensureCaster(page, spec.caster.wcid, spec.caster.name);
    notes.push(`caster: "${spec.caster.name}" held (${got.how})`);
    await page.waitForTimeout(1500);
    return null;
  } catch (e) { return (e as Error).message; }
}

export function scriptsFor(s: PageScripts | undefined, driver: Driver): string[] {
  if (!s) return [];
  return [s.both, driver === 'three' ? s.three : s.acgl2].filter((x): x is string => typeof x === 'string');
}

/** The camera yaw that faces `compassDeg` (compass degrees, 0 north, clockwise): the conversion the scenario's own heading pin uses (tools/lib/perf-scenario.ts). */
export function yawOfCompass(compassDeg: number): number {
  return acHeadingToYaw((-compassDeg * Math.PI) / 180);
}

async function main(): Promise<number> {
  let args: ShotsArgs;
  try { args = parseShotsArgs(process.argv.slice(2)); } catch (e) { console.error(`[milestone] ${redactAll((e as Error).message)}`); return 2; }
  const log = (s: string): void => { console.error(redactAll(s)); };
  const base = process.env.AC_BASE;
  if (!base) { log('[milestone] AC_BASE is not set: run this through tools/acgl2-milestone.sh (it serves the build)'); return 2; }
  if (!process.env.AC_ACCOUNT) { log('[milestone] AC_ACCOUNT is not set (the sim job gives it)'); return 2; }
  const deps = defaultDeps(log, { argv: process.argv.slice(2), attended: false });
  const specs = MILESTONE_SHOTS.filter((s) => args.only.length === 0 || args.only.includes(s.id));
  const scenarios = new Map<string, PerfScenario>();
  try { for (const s of specs) scenarios.set(s.scenario, deps.loadScenario(s.scenario)); } catch (e) { log(`[milestone] ${(e as Error).message}`); return 2; }
  mkdirSync(args.out, { recursive: true });
  const sha = process.env.ACGL2_MILESTONE_SHA ?? 'unknown';
  const manifest: ShotManifest = { side: args.side, driver: args.driver, sha, at: new Date().toISOString(), viewport: { w: LIVE_VIEWPORT.width, h: LIVE_VIEWPORT.height }, shots: [] };
  // A re-run of some shots (`--only`) into the same directory keeps the others' rows: the manifest is merged by shot id, so a shot that failed once can be retaken alone.
  const prior = ((): ShotResult[] => { try { const m = JSON.parse(readFileSync(join(args.out, 'manifest.json'), 'utf8')) as ShotManifest; return m.driver === args.driver ? m.shots : []; } catch { return []; } })();
  const writeManifest = (): void => writeFileSync(join(args.out, 'manifest.json'), JSON.stringify({ ...manifest, shots: [...prior.filter((p) => !manifest.shots.some((m) => m.id === p.id)), ...manifest.shots] }, null, 2) + '\n');

  const open = async (scenario: PerfScenario): Promise<BuildPage> => {
    const env: NodeJS.ProcessEnv = { ...process.env, AC_BASE: base };
    delete env.AC_URL;
    const url = await ablateGameUrl(scenario.pins, env, process.argv.slice(2));
    const { closeOwnPageWithBrowser, enterWorld, sessionArgs } = await import('./lib/game-session.ts');
    const { browser, page } = await enterWorld({ url, role: 'perf', cb: 'milestone', needsStaff: true, timing: true, viewport: LIVE_VIEWPORT, ...sessionArgs() });
    closeOwnPageWithBrowser(browser, page);
    const pp = { evaluate: (js: string) => page.evaluate(js), waitForTimeout: (ms: number) => page.waitForTimeout(ms) };
    const bp: BuildPage = { ...pp, front: async () => { await page.bringToFront().catch(() => undefined); }, close: async () => { await page.evaluate(UNINSTALL_TWIN_JS).catch(() => undefined); await browser.close().catch(() => undefined); } };
    try {
      const went = await deps.goto(pp, scenario);
      if (!went.arrived || !went.report || !went.report.held) {
        // Where the server did put the character (a diagnosis for a teleport that never landed; the page's own read, no URL involved).
        const at = await page.evaluate(`(() => { try { const c = window.acDebug.collisionState(), f = c && c.serverFrame; return f ? { cell: '0x' + (c.cellId >>> 0).toString(16), x: +f.x.toFixed(1), y: +f.y.toFixed(1) } : null; } catch (e) { return String(e); } })()`).catch(() => null);
        throw new Error(`${gotoFailureText(went)}${went.arrived ? ' (pins did not hold)' : ''}; wanted ${scenario.teleport}; the page reads ${JSON.stringify(at)}`);
      }
      await page.waitForTimeout(8000);
      const inst = await page.evaluate(INSTALL_TWIN_JS) as { ok: boolean; why?: string };
      if (!inst.ok) throw new Error(String(inst.why));
      await page.waitForTimeout(1500);
      const fin = await page.evaluate(FINISH_INSTALL_JS) as { found: boolean };
      if (!fin.found) throw new Error('game loop not found');
      const built = await prebuildAcgl2(pp, log);
      driverReadiness(args.driver, built);
    } catch (e) { await bp.close(); throw e; }
    return bp;
  };

  /** A live (not frozen) capture: the page clock runs, so animation steps between frames. */
  const captureLive = async (page: BuildPage): Promise<Capture> => {
    if (page.front) await page.front();
    const r = await page.evaluate(chunkTaskJs(MEASURE_ARM, args.warm, 1, { liveTime: true, capture: true })) as { ok: boolean; why?: string; capture?: Capture };
    if (!r.ok || !r.capture) throw new Error(r.why ?? 'no live capture came back');
    return r.capture;
  };

  const runShot = async (spec: ShotSpec): Promise<ShotResult> => {
    const res: ShotResult = { id: spec.id, scenario: spec.scenario, kind: spec.kind, status: 'ok', why: null, files: [], notes: [] };
    if (args.driver === 'three' && spec.noReference) { res.status = 'failed'; res.why = `not taken on this side: ${spec.noReference}`; return res; }
    const scenario = scenarios.get(spec.scenario)!;
    const page = await open(scenario);
    try {
      const look: WorldLook = { timeOfDay: scenario.pins.timeOfDay, dayGroup: scenario.pins.dayGroup, ...(spec.absoluteDay !== undefined ? { absoluteDay: spec.absoluteDay } : {}) };
      await pinWorldLook(page, args.holdMs, look);
      if (args.effects.length > 0) {
        // The A/B of one effect over the scenario's preset: switched on after the world look is pinned, then read back (a frame-time shed would zero it).
        const got = await page.evaluate(effectsOnJs(args.effects)) as { ok: boolean; why?: string; effects?: Record<string, boolean> };
        if (!got.ok) throw new Error(`effects: ${got.why}`);
        const off = args.effects.filter((k) => got.effects?.[k] !== true);
        if (off.length > 0) throw new Error(`effects ${off.join(',')} are not in force after switching them on (${JSON.stringify(got.effects)})`);
        res.notes.push(`effects on over ${scenario.preset}: ${args.effects.join(',')}`);
      }
      res.notes.push(`look: time ${look.timeOfDay}, day group ${String(look.dayGroup)}${look.absoluteDay === undefined ? '' : `, absolute day ${look.absoluteDay}`}; preset ${scenario.preset}, draw distance ${scenario.tier.landscapeDrawDistance}`);
      const hideSky = spec.skyParticles !== 'seeded';
      const hideEmitters = async (first: boolean): Promise<void> => {
        if (!hideSky) return;
        if (args.driver === 'acgl2') {
          const ok = await page.evaluate(HIDE_SKY_PARTICLES_JS) === true;
          if (first) res.notes.push(ok ? 'sky particles hidden for determinism' : 'sky particles NOT hidden (no acgl2 skyParticles)');
        } else {
          const h = await page.evaluate(SKY_PROBES.skyemitters.three);
          if (first) res.notes.push(threeEmittersHidden(h, true) ? `three sky emitters hidden for determinism (${String(h)})` : threeNoSkyEmitters(h) ? 'no sky emitters present (nothing to hide; the hide hook is in place for later births)' : `three sky emitters NOT hidden (answer ${String(h)})`);
        }
      };
      await hideEmitters(true);
      if (!hideSky) {
        const ok = await page.evaluate(seededRandomJs(SKY_SEED));
        res.notes.push(`Math.random seeded (${SKY_SEED}) on this page after the world look was pinned; sky emitters left showing: ${String(ok)}`);
        await page.waitForTimeout(8000);
      }
      if (args.settleS) await page.waitForTimeout(args.settleS * 1000);
      if (args.driver === 'acgl2') {
        const st = await page.evaluate(effectsOnJs([])) as { effects?: Record<string, boolean>; pixelLight?: { on?: boolean; active?: boolean } | null };
        res.notes.push(`pixelLight: effect ${String(st.effects?.pixelLight)}, host report ${JSON.stringify(st.pixelLight ?? null)}`);
        if (args.effects.includes('pixelLight') && st.pixelLight?.active !== true) { res.status = 'failed'; res.why = `pixelLight was switched on but the per-pixel programs are not the ones drawing (host report ${JSON.stringify(st.pixelLight ?? null)})`; return res; }
        if (!args.effects.includes('pixelLight') && st.pixelLight?.active === true) { res.status = 'failed'; res.why = 'the per-pixel programs are drawing in the arm that must not have them'; return res; }
      }
      const baseHeading = scenario.heading;
      for (const off of spec.headings) { await page.evaluate(`window.acDebug.setPlayerYaw(${yawOfCompass(baseHeading + off)})`); await page.waitForTimeout(2000); }
      const save = (cap: Capture, name: string, headingOffset: number | null, atMs: number | null): void => {
        writeFileSync(join(args.out, name), pngOfRgba(Buffer.from(cap.b64, 'base64'), cap.w, cap.h));
        const f: ShotFile = { name, headingOffset, atMs, w: cap.w, h: cap.h };
        res.files.push(f);
        log(`[milestone] ${args.side} ${spec.id} ${name}: ${cap.w}x${cap.h}`);
      };
      // A cast needs a caster in the hand (a character that wields none cannot enter magic mode and the client sends no cast): the shot sets up its own state, on both builds.
      const casterFailure = await prepareCaster(page, spec, res.notes);
      if (casterFailure !== null) { res.status = 'failed'; res.why = casterFailure; return res; }
      if (spec.kind === 'still') {
        for (const off of spec.headings) {
          await page.evaluate(`window.acDebug.setPlayerYaw(${yawOfCompass(baseHeading + off)})`);
          await page.waitForTimeout(args.holdMs);
          if (spec.action) for (const js of scriptsFor(spec.action, args.driver)) { const a = await page.evaluate(js); if (a !== true) res.notes.push(`action answered ${String(a)}`); await page.waitForTimeout(1500); }
          await hideEmitters(false);
          const cap = await captureFrame(page, args.warm, { clockMs: NOISE_PIN_CLOCK_MS, dateMs: NOISE_PIN_DATE_MS });
          save(cap, `${spec.id}-h${String(off).padStart(3, '0')}.png`, off, null);
        }
      } else {
        const off = spec.headings[0] ?? 0;
        await page.evaluate(`window.acDebug.setPlayerYaw(${yawOfCompass(baseHeading + off)})`);
        await page.waitForTimeout(args.holdMs);
        if (spec.action) for (const js of scriptsFor(spec.action, args.driver)) { const a = await page.evaluate(js); res.notes.push(`action answered ${String(a)}`); if (typeof a === 'string') res.why = `action: ${a}`; }
        let t = 0;
        for (let i = 0; i < (spec.gapsMs ?? []).length; i++) {
          const gap = spec.gapsMs![i];
          await page.waitForTimeout(gap);
          t += gap;
          await hideEmitters(false);
          save(await captureLive(page), `${spec.id}-f${i}.png`, null, t);
        }
      }
    } finally { await page.close().catch(() => undefined); }
    return res;
  };

  return deps.runLive(async () => {
    let exit = 0;
    try {
      for (const spec of specs) {
        let r: ShotResult;
        // A teleport that never lands (a far landblock still loading on a loaded box) is retried once with a fresh login: it is the one failure seen to be transient.
        const attempt = async (): Promise<ShotResult> => { try { return await runShot(spec); } catch (e) { if (/teleport never reached/.test((e as Error).message)) { log(`[milestone] ${spec.id}: the teleport never landed, retrying once with a fresh login`); return runShot(spec); } throw e; } };
        try { r = await attempt(); } catch (e) { r = { id: spec.id, scenario: spec.scenario, kind: spec.kind, status: 'failed', why: redactAll((e as Error).message).slice(0, 400), files: [], notes: [] }; }
        manifest.shots.push(r);
        writeManifest();
        const byDesign = r.why !== null && r.why.startsWith('not taken on this side');
        log(`[milestone] SHOT ${spec.id} ${r.status}${r.why ? ` (${r.why})` : ''}, ${r.files.length} files`);
        if (r.status === 'failed' && !byDesign) exit = 4;
      }
    } finally { await deps.closeOwnPages(); }
    console.log(`MILESTONE_SHOTS side=${args.side} driver=${args.driver} shots=${manifest.shots.length} ok=${manifest.shots.filter((s) => s.status === 'ok').length} dir=${args.out}`);
    return exit;
  });
}

if (process.argv[1] && /acgl2-milestone-shots\.ts$/.test(process.argv[1])) {
  void main().catch((e: unknown) => { console.error(`[milestone] ${redactAll((e as Error).stack ?? String(e))}`); return 1; }).then(async (code) => {
    const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
    await exitAfterClosingOwnPages(code);
  });
}

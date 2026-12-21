/**
 * w1-grade-shots: the vividGrade gallery. ONE login on ONE build (the page at AC_BASE) visits eastham-square (noon), eastham-square-night and dungeon-1 with the camera pulled back, and at
 * each takes a PNG per variant: `off` (High, vividGrade off: today's grade) and the three presets `warm`, `vivid`, `golden` (vividGrade on, `__ac.gfxDebug.set('gradePreset', 0|1|2)`).
 * The camera and the world do not move between a scene's variants, so the four frames differ by the grade alone. The owner picks a preset from them.
 *
 *   sim submit --class batch --no-page --mem 5 --budget 30m --source commit:<sha> --repo dreamweave-web --pull runs-acgl2 -- bash tools/acgl2-live-twin.sh npx tsx tools/w1-grade-shots.ts --out runs-acgl2/w1-grade
 *
 * Output: <out>/<scene>-<variant>.png and <out>/shots.json (the effects in force and the grade report at each shot; the run fails if a variant was not the one asked for).
 * Never reads or logs `location.search` (the login rides in it). Exit: 0 every shot taken, 4 a shot failed, 2 usage, 3 the page never loaded.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { LIVE_VIEWPORT, ablateGameUrl, defaultDeps } from './perf-ablate.ts';
import type { PerfScenario } from './lib/perf-scenario.ts';
import { redactAll } from './lib/acgl2-verify-redact.ts';
import { pinWorldLook } from './lib/acgl2-verify-run.ts';

export interface GradeScene { id: string; base: string; boom: number }
/** The three scenes, the camera pulled back past the scenario's own boom so the character and the street or room read together. */
export const SCENES: readonly GradeScene[] = [
  { id: 'eastham-square', base: 'eastham-square', boom: 8 },
  { id: 'eastham-square-night', base: 'eastham-square-night', boom: 8 },
  { id: 'dungeon-1', base: 'dungeon-1', boom: 4 },
];
export interface GradeVariant { id: string; vivid: boolean; preset: number }
export const VARIANTS: readonly GradeVariant[] = [
  { id: 'off', vivid: false, preset: 1 }, { id: 'warm', vivid: true, preset: 0 }, { id: 'vivid', vivid: true, preset: 1 }, { id: 'golden', vivid: true, preset: 2 },
];

/** The page expression that puts one variant in force and reads back what IS in force (High, vividGrade as asked, the preset the knob reports). */
export const variantJs = (v: GradeVariant): string => `(() => {
  const g = window.__ac && window.__ac.gfx, d = window.__ac && window.__ac.gfxDebug;
  if (!g || !d) return { ok: false, why: 'window.__ac.gfx / gfxDebug missing (a debug build exposes them)' };
  g.setPreset('high', { persist: false, clearOverrides: true });
  const e = { ...g.get().effects, vividGrade: ${v.vivid} };
  g.setEffects(e, { persist: false });
  if (d.set('gradeReset', true) !== true || d.set('gradePreset', ${v.preset}) !== true) return { ok: false, why: 'gfxDebug refused the grade knob' };
  const s = g.get(), i = d.info();
  let linkMs = null; try { linkMs = window.__ac.acgl2.debugInstance().gradeStats.vividLinkMs; } catch (e) { /* diag only */ }
  return { ok: true, active: s.active, vividGrade: s.effects.vividGrade, grade: s.effects.grade, report: i.vividGrade || null, vividLinkMs: linkMs };
})()`;

export function parseArgs(argv: readonly string[]): { out: string } {
  const i = argv.indexOf('--out');
  return { out: resolve(i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : 'runs-acgl2/w1-grade') };
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  const log = (s: string): void => { console.error(redactAll(s)); };
  const base = process.env.AC_BASE;
  if (!base) { log('[w1] AC_BASE is not set: run this through tools/acgl2-live-twin.sh'); return 2; }
  if (!process.env.AC_ACCOUNT) { log('[w1] AC_ACCOUNT is not set (the sim job gives it)'); return 2; }
  const deps = defaultDeps(log, { argv: process.argv.slice(2), attended: false });
  mkdirSync(args.out, { recursive: true });
  const first = deps.loadScenario(SCENES[0].base);
  const env: NodeJS.ProcessEnv = { ...process.env, AC_BASE: base };
  delete env.AC_URL;
  const url = await ablateGameUrl(first.pins, env, process.argv.slice(2));
  const { closeOwnPageWithBrowser, enterWorld, sessionArgs } = await import('./lib/game-session.ts');
  const { browser, page } = await enterWorld({ url, role: 'perf', cb: 'w1grade', needsStaff: true, timing: true, viewport: LIVE_VIEWPORT, ...sessionArgs() });
  closeOwnPageWithBrowser(browser, page);
  const pp = { evaluate: (js: string) => page.evaluate(js), waitForTimeout: (ms: number) => page.waitForTimeout(ms) };
  const rows: unknown[] = [];
  let exit = 0;
  const run = async (): Promise<void> => {
    for (const scene of SCENES) {
      const b = deps.loadScenario(scene.base);
      const sc: PerfScenario = { ...b, name: `w1-${scene.id}`, preset: 'high', cameraDistance: scene.boom, measure: { ...b.measure, settleMs: 3000 } };
      try {
        const went = await deps.goto(pp, sc);
        if (!went.arrived) throw new Error(`teleport did not arrive for ${scene.id}`);
        await pinWorldLook({ ...pp, front: async () => undefined, close: async () => undefined }, 2500, { timeOfDay: b.pins.timeOfDay, dayGroup: b.pins.dayGroup });
        await page.waitForTimeout(5000);
        for (const v of VARIANTS) {
          const tag = `${scene.id}-${v.id}`;
          try {
            const r = await page.evaluate(variantJs(v)) as { ok: boolean; why?: string; active?: string; vividGrade?: boolean; grade?: boolean; report?: { preset?: string }; vividLinkMs?: number | null };
            if (!r.ok) throw new Error(r.why ?? 'variant switch failed');
            if (r.active !== 'high' || r.grade !== true || r.vividGrade !== v.vivid) throw new Error(`variant ${v.id} is not in force: ${JSON.stringify(r)}`);
            await page.waitForTimeout(1500);
            await page.screenshot({ path: join(args.out, `${tag}.png`) });
            rows.push({ tag, scene: scene.id, variant: v.id, inForce: r });
            log(`[w1] ${tag}: ${JSON.stringify(r)}`);
          } catch (e) { exit = 4; rows.push({ tag, error: redactAll((e as Error).message).slice(0, 300) }); log(`[w1] ${tag} FAILED ${redactAll((e as Error).message).slice(0, 300)}`); }
        }
      } catch (e) { exit = 4; rows.push({ tag: scene.id, error: redactAll((e as Error).message).slice(0, 300) }); log(`[w1] ${scene.id} FAILED ${redactAll((e as Error).message).slice(0, 300)}`); }
      writeFileSync(join(args.out, 'shots.json'), JSON.stringify({ rows }, null, 1));
    }
  };
  try { await deps.runLive(async () => { await run(); return exit; }); } finally { await deps.closeOwnPages(); }
  console.log(`W1_GRADE_SHOTS shots=${rows.length} dir=${args.out}`);
  return exit;
}

if (process.argv[1] && /w1-grade-shots\.ts$/.test(process.argv[1])) {
  void main().catch((e: unknown) => { console.error(`[w1] ${redactAll((e as Error).stack ?? String(e))}`); return 1; }).then(async (code) => {
    const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
    await exitAfterClosingOwnPages(code);
  });
}

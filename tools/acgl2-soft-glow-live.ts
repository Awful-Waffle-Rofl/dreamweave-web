/**
 * acgl2-soft-glow-live: the live screenshot check of the `softGlow` effect (soft glow edges): ONE login, the same pose, the effect OFF, ON and OFF again (the noise control), with the grade on and off.
 * A screenshot check, not a measurement: the paired frame cost comes from tools/gfx-ab.ts (`--effects softGlow`).
 *
 *   sim submit --class batch --no-page --budget 40m --source commit:<sha> --repo dreamweave-web --label soft-glow-shots --pull runs-acgl2 -- \
 *     bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-soft-glow-live.ts --out runs-acgl2/soft-glow
 *
 * Cases (`--cases a,b`; default all): each is a scenario, an optional list of `@create` wcids sent after arrival (the account is staff: a god session creates its own props, nothing is owed
 * afterwards), and what it shows:
 *   shard-grass   a glowing pickup on grass (the Obsidian Shard, wcid 9225) next to the character on the Holtburg field: its sparkle emitter is a camera-facing particle sprite on the ground;
 *   ring-road     the player ring on the Holtburg road (High, `playerRing` on): a ground decal;
 *   portal-town   a swirling portal (wcid 14564) in the Holtburg square: an additive dat surface;
 *   torch-night   the square at night, torches and braziers: fire and ember particles crossing the ground.
 * Per case and per grade state (grade on, grade off) it takes a full-frame PNG OFF, ON, OFF2, a side-by-side crop of OFF and ON around the pixels that changed (<case>-<grade>-pair.png, 2x),
 * and records `acgl2.softGlowStats` (snapshots taken, refused) and the share of pixels that differ ON vs OFF and, as the noise control, OFF vs OFF2. Never reads or logs `location.search`.
 *
 * Exit 0 every shot taken, 3 the page did not load / no acgl2 contract / a teleport did not arrive, 2 usage. A case whose ON shot is identical to OFF is REPORTED (`differs: false`), not failed:
 * a view with no glow crossing the ground is a valid shot, and the exit code is not the verdict (the owner reads the pictures; the numbers are in soft-glow-live.json).
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { PNG } from 'pngjs';
import { LIVE_VIEWPORT, ablateGameUrl, defaultDeps } from './perf-ablate.ts';
import type { PerfScenario } from './lib/perf-scenario.ts';
import { redactAll } from './lib/acgl2-verify-redact.ts';
import { HIDE_SKY_PARTICLES_JS, pinWorldLook } from './lib/acgl2-verify-run.ts';
import { differingShare, r2, waitForQuietFx } from './lib/foliage-live-lib.ts';

export interface GlowCase { name: string; scene: string; wcids: number[]; settleMs: number }
export const CASES: readonly GlowCase[] = [
  { name: 'shard-grass', scene: 'grass-holtburg-field', wcids: [9225], settleMs: 4000 },
  { name: 'ring-road', scene: 'grass-holtburg-road', wcids: [], settleMs: 2500 },
  { name: 'portal-town', scene: 'eastham-square', wcids: [14564], settleMs: 4000 },
  { name: 'torch-night', scene: 'eastham-square-night', wcids: [], settleMs: 2500 },
];

const SET_JS = (soft: boolean, grade: boolean): string => `(() => { const g = window.__ac.gfx; g.setEffects({ softGlow: ${soft}, grade: ${grade} }, { persist: false }); const e = g.get().effects; return { softGlow: !!e.softGlow, grade: !!e.grade, playerRing: !!e.playerRing }; })()`;
const STATS_JS = `(() => { const a = window.__ac && window.__ac.acgl2; const g = a && typeof a.debugInstance === 'function' ? a.debugInstance() : null; return g && g.softGlowStats ? JSON.parse(JSON.stringify(g.softGlowStats)) : null; })()`;

/** The bounding box of the pixels that differ between two same-size PNGs by more than `tol` in any channel, or null when none do. */
export function diffBox(a: PNG, b: PNG, tol = 8): { x0: number; y0: number; x1: number; y1: number; count: number } | null {
  if (a.width !== b.width || a.height !== b.height) return null;
  let x0 = a.width, y0 = a.height, x1 = -1, y1 = -1, count = 0;
  for (let y = 0; y < a.height; y++) for (let x = 0; x < a.width; x++) {
    const i = (y * a.width + x) * 4;
    if (Math.abs(a.data[i]! - b.data[i]!) > tol || Math.abs(a.data[i + 1]! - b.data[i + 1]!) > tol || Math.abs(a.data[i + 2]! - b.data[i + 2]!) > tol) {
      count++;
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
    }
  }
  return count === 0 ? null : { x0, y0, x1, y1, count };
}

/** A side-by-side crop (left `a`, right `b`) of the `w` x `h` window centred on the box, each scaled up `k` times by nearest neighbour, with a 4 px gap. */
export function pairCrop(a: PNG, b: PNG, box: { x0: number; y0: number; x1: number; y1: number }, w = 280, h = 200, k = 2): PNG {
  const cx = Math.round((box.x0 + box.x1) / 2), cy = Math.round((box.y0 + box.y1) / 2);
  const sx = Math.max(0, Math.min(a.width - w, cx - (w >> 1))), sy = Math.max(0, Math.min(a.height - h, cy - (h >> 1)));
  const out = new PNG({ width: w * k * 2 + 4, height: h * k });
  out.data.fill(255);
  const put = (src: PNG, ox: number): void => {
    for (let y = 0; y < h * k; y++) for (let x = 0; x < w * k; x++) {
      const si = ((sy + (y / k | 0)) * src.width + (sx + (x / k | 0))) * 4, di = (y * out.width + ox + x) * 4;
      out.data[di] = src.data[si]!; out.data[di + 1] = src.data[si + 1]!; out.data[di + 2] = src.data[si + 2]!; out.data[di + 3] = 255;
    }
  };
  put(a, 0); put(b, w * k + 4);
  return out;
}

async function main(argv: string[]): Promise<number> {
  const flag = (n: string, d: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] !== undefined && !argv[i + 1]!.startsWith('--') ? argv[i + 1]! : d; };
  const log = (s: string): void => { console.error(redactAll(s)); };
  const want = flag('cases', CASES.map((c) => c.name).join(',')).split(',').map((s) => s.trim()).filter(Boolean);
  const cases = CASES.filter((c) => want.includes(c.name));
  if (!cases.length || cases.length !== want.length) { log(`[softglow] --cases is a list of ${CASES.map((c) => c.name).join(', ')}, got '${want.join(',').slice(0, 60)}'`); return 2; }
  const out = resolve(flag('out', 'runs-acgl2/soft-glow'));
  const base = process.env.AC_BASE;
  if (!base) { log('[softglow] AC_BASE is not set: run this through tools/acgl2-live-twin.sh'); return 2; }
  if (!process.env.AC_ACCOUNT) { log('[softglow] AC_ACCOUNT is not set (the sim job gives it)'); return 2; }
  const deps = defaultDeps(log, { argv, attended: false });
  mkdirSync(out, { recursive: true });
  const loaded = new Map<string, PerfScenario>();
  try { for (const c of cases) loaded.set(c.name, deps.loadScenario(c.scene)); } catch (e) { log(`[softglow] ${(e as Error).message}`); return 2; }
  const report: Record<string, unknown> = { cases: cases.map((c) => c.name), shots: [] as unknown[] };
  let exit = 0;
  const env: NodeJS.ProcessEnv = { ...process.env, AC_BASE: base };
  delete env.AC_URL;
  const first = loaded.get(cases[0]!.name)!;
  const url = await ablateGameUrl(first.pins, env, argv);
  const { closeOwnPageWithBrowser, enterWorld, sessionArgs } = await import('./lib/game-session.ts');
  const { browser, page } = await enterWorld({ url, role: 'perf', cb: 'softglow', needsStaff: true, timing: true, viewport: LIVE_VIEWPORT, ...sessionArgs() });
  closeOwnPageWithBrowser(browser, page);
  const pp = { evaluate: (js: string) => page.evaluate(js), waitForTimeout: (ms: number) => page.waitForTimeout(ms) };
  const bp = { ...pp, front: async () => undefined, close: async () => undefined };
  const run = async (): Promise<void> => {
    const shots = report.shots as Array<Record<string, unknown>>;
    let firstCase = true;
    for (const c of cases) {
      const b = loaded.get(c.name)!;
      const went = await deps.goto(pp, { ...b, name: `softglow-${c.name}`, measure: { ...b.measure, settleMs: 5000 } });
      if (!went.arrived) throw new Error(`${c.name}: the teleport did not arrive`);
      if (!(await page.evaluate(`!!(window.acDebug && window.acDebug.acgl2Info && window.__ac && window.__ac.gfx && window.__ac.acgl2)`))) throw new Error('no acgl2 contract on the page');
      if (firstCase) { report.loginFxWait = await waitForQuietFx(page); firstCase = false; }
      await pinWorldLook(bp, 2500, { timeOfDay: b.pins.timeOfDay, dayGroup: b.pins.dayGroup });
      await page.evaluate(HIDE_SKY_PARTICLES_JS);
      for (const w of c.wcids) { await page.evaluate(`window.acDebug.sendChat(${JSON.stringify(`@create ${w}`)})`); await page.waitForTimeout(1500); }
      await page.waitForTimeout(c.settleMs);
      for (const grade of [true, false]) {
        const png: Record<string, PNG> = {}, stats: Record<string, unknown> = {}, inForce: Record<string, unknown> = {};
        for (const [arm, soft] of [['off', false], ['on', true], ['off2', false]] as const) {
          inForce[arm] = await page.evaluate(SET_JS(soft, grade));
          await page.waitForTimeout(2500);
          const file = join(out, `${c.name}-${grade ? 'grade' : 'nograde'}-${arm}.png`);
          await page.screenshot({ path: file });
          stats[arm] = await page.evaluate(STATS_JS);
          png[arm] = PNG.sync.read(readFileSync(file));
        }
        const share = differingShare(png.off!, png.on!, 8), control = differingShare(png.off!, png.off2!, 8);
        const box = diffBox(png.off!, png.on!);
        if (box) writeFileSync(join(out, `${c.name}-${grade ? 'grade' : 'nograde'}-pair.png`), PNG.sync.write(pairCrop(png.off!, png.on!, box)));
        shots.push({ case: c.name, scene: c.scene, grade, differs: box !== null, differingSharePct: r2(share * 100), controlOffVsOff2Pct: r2(control * 100), box, inForce, softGlowStats: stats });
        log(`[softglow] ${c.name} grade=${grade}: ${(share * 100).toFixed(3)}% differ ON vs OFF (control ${(control * 100).toFixed(3)}%), stats on=${JSON.stringify(stats.on)}`);
      }
      await page.evaluate(SET_JS(false, true));
    }
  };
  try { await deps.runLive(async () => { await run(); return exit; }); } catch (e) { log(`[softglow] FAILED ${redactAll((e as Error).message).slice(0, 400)}`); exit = exit || 3; } finally { await deps.closeOwnPages(); writeFileSync(join(out, 'soft-glow-live.json'), JSON.stringify(report, null, 1)); }
  console.log(`SOFT_GLOW_LIVE dir=${out} exit=${exit}`);
  return exit;
}

if (process.argv[1] && /acgl2-soft-glow-live\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[softglow] ${redactAll((e as Error).stack ?? String(e))}`); return 1; }).then(async (code) => {
    const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
    await exitAfterClosingOwnPages(code);
  });
}

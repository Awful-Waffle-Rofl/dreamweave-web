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
 *   ring-chain    the same view with the post chain forced on (knob `post` = identity): the ring is drawn by the deferred marker pass after the chain, the path the F1 review found broken;
 *   portal-town   a swirling portal (wcid 14564) in the Holtburg square: an additive dat surface;
 *   lifestone     a Life Stone (wcid 509) in the square: additive glow geometry standing on the ground;
 *   leyline       a Ley Line (wcid 34952): a ground glow lying ON the surface (the coplanar exemption: it must not be erased);
 *   torch-night   the square at night, torches and braziers: fire and ember particles crossing the ground.
 * Per case and per grade state (grade on, grade off) it takes a full-frame PNG OFF, ON, OFF2, a side-by-side crop OFF | ON | OFF2 around the densest cluster of STABLE differences (pixels where ON differs from both OFF shots and the two OFF shots agree, so animation is not counted; <case>-<grade>-crop-off-on-off2.png, 2x),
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

export interface GlowCase { name: string; scene: string; wcids: number[]; settleMs: number; post?: 'identity' }
export const CASES: readonly GlowCase[] = [
  { name: 'shard-grass', scene: 'grass-holtburg-field', wcids: [9225, 10803], settleMs: 4000 },
  { name: 'ring-road', scene: 'grass-holtburg-road', wcids: [], settleMs: 2500 },
  { name: 'ring-chain', scene: 'grass-holtburg-road', wcids: [], settleMs: 2500, post: 'identity' },
  { name: 'portal-town', scene: 'eastham-square', wcids: [14564], settleMs: 4000 },
  { name: 'lifestone', scene: 'eastham-square', wcids: [509], settleMs: 4000 },
  { name: 'leyline', scene: 'eastham-square', wcids: [34952], settleMs: 4000 },
  { name: 'torch-night', scene: 'eastham-square-night', wcids: [], settleMs: 2500 },
];

const SET_JS = (soft: boolean, grade: boolean): string => `(() => { const g = window.__ac.gfx; g.setEffects({ softGlow: ${soft}, grade: ${grade}, vividGrade: ${grade}, godRays: true }, { persist: false }); const e = g.get().effects; return { softGlow: !!e.softGlow, grade: !!e.grade, vividGrade: !!e.vividGrade, playerRing: !!e.playerRing }; })()`;
/** What the page says about the post chain and the effects that drive it (the ring draws after the chain when it is active: the deferred-marker pass). */
const POST_JS = `(() => { try { const p = window.__ac.acgl2.debugInstance().post.info(); return { active: p.active, stages: p.stages, format: p.format, frames: p.frames, lastPasses: p.lastPasses }; } catch (e) { return { error: String(e) }; } })()`;
/** The post chain's diagnostics knob (acgl2.knobs.post): 'identity' keeps the chain on with no stage that needs the sun, so the markers draw in the deferred pass after it. */
/** The vivid grade's state in the core (High: vividGrade + softGlow): the soft variants' vivid twins must link, else the core latches the vivid grade off for the whole context (`vividFailure`). */
const VIVID_JS = `(() => { try { const g = window.__ac.acgl2.debugInstance(); return { gradeVivid: g.gradeVivid === true, vividActive: g.vividActive === true, vividFailure: g.vividFailure === undefined ? 'unreadable' : g.vividFailure }; } catch (e) { return { error: String(e) }; } })()`;
const KNOB_JS = (v: string): string => `(() => { const k = window.__ac.acgl2.knobs; if (!k) return null; const was = k.post; k.post = ${JSON.stringify(v)}; return was; })()`;
const STATS_JS = `(() => { const a = window.__ac && window.__ac.acgl2; const g = a && typeof a.debugInstance === 'function' ? a.debugInstance() : null; return g && g.softGlowStats ? JSON.parse(JSON.stringify(g.softGlowStats)) : null; })()`;

const chan = (p: PNG, q: PNG, i: number): number => Math.max(Math.abs(p.data[i]! - q.data[i]!), Math.abs(p.data[i + 1]! - q.data[i + 1]!), Math.abs(p.data[i + 2]! - q.data[i + 2]!));

/**
 * The STABLE difference between the ON shot and the two OFF shots: pixels where ON differs from both OFF and OFF2 by more than `tol` while OFF and OFF2 agree (within `noise`), so animation (grass, water,
 * particles) is not counted. Returns the count and the top-left of the densest `w` x `h` window of them (found on a 20 px grid), or null when there are none.
 */
export function stableDiff(off: PNG, on: PNG, off2: PNG, w = 280, h = 200, tol = 20, noise = 8): { count: number; x: number; y: number } | null {
  if (off.width !== on.width || off.height !== on.height || off2.width !== on.width || off2.height !== on.height) return null;
  const cell = 20, gx = Math.ceil(on.width / cell), gy = Math.ceil(on.height / cell), grid = new Int32Array(gx * gy);
  let count = 0;
  for (let y = 0; y < on.height; y++) for (let x = 0; x < on.width; x++) {
    const i = (y * on.width + x) * 4;
    if (chan(off, on, i) > tol && chan(off2, on, i) > tol && chan(off, off2, i) <= noise) { count++; grid[((y / cell) | 0) * gx + ((x / cell) | 0)]!++; }
  }
  if (count === 0) return null;
  const cw = Math.max(1, Math.floor(w / cell)), ch = Math.max(1, Math.floor(h / cell));
  let best = -1, bx = 0, by = 0;
  for (let j = 0; j + ch <= gy; j++) for (let i = 0; i + cw <= gx; i++) {
    let sum = 0;
    for (let a = 0; a < ch; a++) for (let b = 0; b < cw; b++) sum += grid[(j + a) * gx + i + b]!;
    if (sum > best) { best = sum; bx = i * cell; by = j * cell; }
  }
  return { count, x: bx, y: by };
}

/** The `w` x `h` window at (x, y) of OFF, ON and OFF2 side by side, each scaled up `k` times by nearest neighbour, 4 px gaps. */
export function tripleCrop(off: PNG, on: PNG, off2: PNG, x: number, y: number, w = 280, h = 200, k = 2): PNG {
  const out = new PNG({ width: (w * k + 4) * 3 - 4, height: h * k });
  out.data.fill(255);
  [off, on, off2].forEach((src, n) => {
    const ox = n * (w * k + 4);
    for (let yy = 0; yy < h * k; yy++) for (let xx = 0; xx < w * k; xx++) {
      const si = ((y + ((yy / k) | 0)) * src.width + (x + ((xx / k) | 0))) * 4, di = (yy * out.width + ox + xx) * 4;
      out.data[di] = src.data[si]!; out.data[di + 1] = src.data[si + 1]!; out.data[di + 2] = src.data[si + 2]!; out.data[di + 3] = 255;
    }
  });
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
  const report: Record<string, unknown> = { cases: cases.map((c) => c.name), shots: [] as unknown[], vividWarnings: 0 };
  let exit = 0;
  const env: NodeJS.ProcessEnv = { ...process.env, AC_BASE: base };
  delete env.AC_URL;
  const first = loaded.get(cases[0]!.name)!;
  const url = await ablateGameUrl(first.pins, env, argv);
  const { closeOwnPageWithBrowser, enterWorld, sessionArgs } = await import('./lib/game-session.ts');
  const { browser, page } = await enterWorld({ url, role: 'perf', cb: 'softglow', needsStaff: true, timing: true, viewport: LIVE_VIEWPORT, ...sessionArgs() });
  closeOwnPageWithBrowser(browser, page);
  page.on('console', (m) => { if (/vivid colour grade programs failed/.test(m.text())) report.vividWarnings = (report.vividWarnings as number) + 1; });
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
      if (c.post) await page.evaluate(KNOB_JS(c.post));
      await page.waitForTimeout(c.settleMs);
      for (const grade of [true, false]) {
        const png: Record<string, PNG> = {}, stats: Record<string, unknown> = {}, inForce: Record<string, unknown> = {}, post: Record<string, unknown> = {}, vivid: Record<string, unknown> = {};
        for (const [arm, soft] of [['off', false], ['on', true], ['off2', false]] as const) {
          inForce[arm] = await page.evaluate(SET_JS(soft, grade));
          await page.waitForTimeout(2500);
          const file = join(out, `${c.name}-${grade ? 'grade' : 'nograde'}-${arm}.png`);
          await page.screenshot({ path: file });
          stats[arm] = await page.evaluate(STATS_JS);
          post[arm] = await page.evaluate(POST_JS);
          vivid[arm] = await page.evaluate(VIVID_JS);
          png[arm] = PNG.sync.read(readFileSync(file));
        }
        const share = differingShare(png.off!, png.on!, 8), control = differingShare(png.off!, png.off2!, 8);
        const box = stableDiff(png.off!, png.on!, png.off2!);
        if (box) writeFileSync(join(out, `${c.name}-${grade ? 'grade' : 'nograde'}-crop-off-on-off2.png`), PNG.sync.write(tripleCrop(png.off!, png.on!, png.off2!, box.x, box.y)));
        shots.push({ case: c.name, scene: c.scene, grade, differs: box !== null, differingSharePct: r2(share * 100), controlOffVsOff2Pct: r2(control * 100), box, inForce, post, vivid, softGlowStats: stats });
        const vOn = vivid.on as { gradeVivid?: boolean; vividFailure?: unknown };
        if (grade && (vOn.gradeVivid !== true || vOn.vividFailure !== null)) { log(`[softglow] ${c.name}: the vivid grade is NOT on with softGlow on (${JSON.stringify(vivid.on)})`); exit = exit || 4; }
        if (c.post && (post.on as { active?: boolean }).active !== true) log(`[softglow] ${c.name}: the post chain is NOT active in the ON arm (${JSON.stringify(post.on)}): the deferred marker pass was not exercised`);
        log(`[softglow] ${c.name} grade=${grade}: ${(share * 100).toFixed(3)}% differ ON vs OFF (control ${(control * 100).toFixed(3)}%), stats on=${JSON.stringify(stats.on)}`);
      }
      await page.evaluate(SET_JS(false, true));
      if (c.post) await page.evaluate(KNOB_JS('none'));
    }
  };
  try { await deps.runLive(async () => { await run(); return exit; }); } catch (e) { log(`[softglow] FAILED ${redactAll((e as Error).message).slice(0, 400)}`); exit = exit || 3; } finally { await deps.closeOwnPages(); if ((report.vividWarnings as number) > 0) { log(`[softglow] the core logged ${report.vividWarnings} vivid-failure warning(s)`); exit = exit || 4; } writeFileSync(join(out, 'soft-glow-live.json'), JSON.stringify(report, null, 1)); }
  console.log(`SOFT_GLOW_LIVE dir=${out} exit=${exit}`);
  return exit;
}

if (process.argv[1] && /acgl2-soft-glow-live\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[softglow] ${redactAll((e as Error).stack ?? String(e))}`); return 1; }).then(async (code) => {
    const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
    await exitAfterClosingOwnPages(code);
  });
}

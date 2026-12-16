/**
 * acgl2-live-weapon-glow: the live check of the elemental weapon light (E7, docs/acgl2-dropped-enhanced.md section 7).
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-live-weapon-glow.ts --scenario eastham-square-night --label wg-night --runs-dir runs-acgl2 [--walk 1] [--wcid 1438 --name "Fire Spear"] [--rounds 8]
 *   Another effect key instead of `lights` (the E1 bloom check, a picture check only: no timing rounds, no walk, the tool refuses `--rounds` above 0 for it): `--effect bloom --with grade --shot png --rounds 0`. The `--with` keys are on in both arms, so the effect is the only difference; section A then reports the post chain (`stages`, `sceneKept`, `format`) instead of the light table.
 *
 * One session on one scenario (the account must be an admin: `@ci` creates the weapon). The character wields a fire weapon (default weenie 1438, the Fire Spear, UiEffects Fire), then
 *   A  screenshots with the `lights` effect ON and OFF (`__ac.gfx.setEffects`, never persisted): the weapon glow is the only difference between the two on a still scene (the lamp statics glow in both);
 *   B  the cost: `--rounds` interleaved rounds of 120 frames each, effect on then off, timing `sceneManager.render()` (CPU) and render + `gl.finish()` (total); sync = total - cpu is a GPU PROXY, not GPU time;
 *   C  with `--walk 1`: walk forward through the scene while a page-side frame hook counts, per frame, whether the light-set MEMBERSHIP changed against the frame before (the Lights block's set
 *      indices, camera-independent), the light table uploads, and the cell rebakes; reported per second, effect on then off.
 * Output `<runs-dir>/<label>/weapon-glow.json` (numbers only) and `on.jpg` / `off.jpg` / `walk-on-<i>.jpg`. Screenshots show the character name and HUD text: they stay in the gitignored runs dir.
 * Exit 0, 3 the page, acgl2 or the weapon did not come up. Never reads `location.search`.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { defaultDeps } from './perf-ablate.ts';
import { prebuildAcgl2 } from './perf-pixel-twin.ts';
import { FINISH_INSTALL_JS, INSTALL_TWIN_JS, UNINSTALL_TWIN_JS } from './lib/pixel-twin-lib.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';
import { holdKey } from './lib/acgl2-live-drive.ts';
import { ensureCaster, ensureHeld, type SetupPage } from './lib/views-setup.ts';
import { redactAll } from './lib/acgl2-verify-redact.ts';
import { LIGHT_SETS_OFFSET, LIGHT_SET_SIZE } from '../packages/acgl2/src/gl/Lights.js';

/** Page-side: set the `lights` effect. No backtick in this string. */
export const SET_LIGHTS_JS = (on: boolean): string => `(() => { const g = window.__ac.gfx; g.setEffects({ lights: ${on} }, { persist: false }); return g.get().effects ? g.get().effects.lights : null; })()`;

/**
 * Page-side: set one effect key (and keep the `with` keys on), never persisted. The E1 bloom check uses it with `bloom` and `grade` on, so the only difference between the two arms is the bloom stage.
 * No backtick in this string.
 */
export const SET_EFFECT_JS = (key: string, on: boolean, withKeys: readonly string[] = []): string => `(() => { const g = window.__ac.gfx; const e = {}; ${JSON.stringify(withKeys)}.forEach((k) => { e[k] = true; }); e[${JSON.stringify(key)}] = ${on}; g.setEffects(e, { persist: false }); return g.get().effects ? g.get().effects[${JSON.stringify(key)}] : null; })()`;

/** Page-side: the post chain as acgl2 holds it (stages in this frame, scene format, the third target), for the post-chain effects (grade, bloom). No timing. */
export const POST_STATE_JS = `(() => {
  const inst = window.__ac.acgl2 && window.__ac.acgl2.debugInstance && window.__ac.acgl2.debugInstance();
  if (!inst || !inst.post) return { ok: false };
  const i = inst.post.info();
  return { ok: true, active: i.active, stages: i.stages, format: i.format, samples: i.samples, width: i.width, height: i.height, depthTexture: i.depthTexture, sceneKept: i.sceneKept, fused: i.fused, lastPasses: i.lastPasses, bloomFlag: inst.post.bloom, gradeFlag: inst.post.grade };
})()`;

/** Page-side: the state of the weapon glow as acgl2 holds it. */
export const GLOW_STATE_JS = `(() => {
  const inst = window.__ac.acgl2 && window.__ac.acgl2.debugInstance && window.__ac.acgl2.debugInstance();
  if (!inst) return { ok: false };
  const t = inst.lightTable, so = inst.serverObjects;
  return { ok: true, glowCount: t.glowCount, lights: t.lightCount, sets: t.setsInUse, glowObjects: so && so.glowObjects !== undefined ? so.glowObjects : -1, litObjects: so ? so.litObjects : -1 };
})()`;

/** Page-side: 120 frames of render(), CPU and CPU + finish() per frame (ms). Returns the two arrays. */
export const COST_ROUND_JS = `(() => {
  const sm = window.__ac.sceneManager, gl = sm.renderer.getContext(), cpu = [], total = [];
  for (let i = 0; i < 120; i++) {
    const t0 = performance.now(); sm.render(); const t1 = performance.now(); gl.finish(); const t2 = performance.now();
    if (i >= 10) { cpu.push(t1 - t0); total.push(t2 - t0); }
  }
  return { cpu, total };
})()`;

/** Page-side: start counting per frame (rAF) the light-set membership changes, uploads and rebakes; `stop` returns the totals. */
export const WALK_START_JS = `(() => {
  const inst = window.__ac.acgl2 && window.__ac.acgl2.debugInstance && window.__ac.acgl2.debugInstance();
  if (!inst) return false;
  const S = { frames: 0, changed: 0, uploads0: inst.lightTable.uploads, rebakes0: inst.cellBake.stats.rebakes, bakes0: inst.cellBake.stats.bakes, t0: performance.now(), prev: 0, alive: true, maxSets: 0 };
  const I32off = ${LIGHT_SETS_OFFSET} >> 2, N = ${LIGHT_SET_SIZE};
  const tick = () => {
    if (!S.alive) return;
    const t = inst.lightTable, I = new Int32Array(t.bytes.buffer);
    let h = 2166136261 ^ t.setsInUse;
    const n = t.setsInUse * N;
    for (let i = 0; i < n; i++) h = Math.imul(h ^ I[I32off + i], 16777619);
    if (S.frames > 0 && h !== S.prev) S.changed++;
    S.prev = h; S.frames++; if (t.setsInUse > S.maxSets) S.maxSets = t.setsInUse;
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  window.__e7walk = S;
  return true;
})()`;
export const WALK_STOP_JS = `(() => {
  const S = window.__e7walk, inst = window.__ac.acgl2.debugInstance();
  if (!S) return null;
  S.alive = false;
  const secs = (performance.now() - S.t0) / 1000;
  return { secs: +secs.toFixed(2), frames: S.frames, setChanges: S.changed, setChangesPerSec: +(S.changed / secs).toFixed(2), uploads: inst.lightTable.uploads - S.uploads0, rebakes: inst.cellBake.stats.rebakes - S.rebakes0, bakes: inst.cellBake.stats.bakes - S.bakes0, rebakesPerSec: +((inst.cellBake.stats.rebakes - S.rebakes0) / secs).toFixed(2), maxSets: S.maxSets };
})()`;

const median = (xs: number[]): number => { const s = [...xs].sort((a, b) => a - b); return s.length === 0 ? NaN : s[(s.length - 1) >> 1]!; };
const p95 = (xs: number[]): number => { const s = [...xs].sort((a, b) => a - b); return s.length === 0 ? NaN : s[Math.min(s.length - 1, Math.ceil(s.length * 0.95) - 1)]!; };

/**
 * The argument guard for the post-chain effects. This tool's timing sections (B the cost, C the walk) were written for the `lights` effect and time on a shared machine without F0's
 * method (docs/acgl2-dropped-enhanced.md: cost is pending F0, PR #734), so another effect key (`--effect bloom`) is a PICTURE check only: it takes no timing rounds and no walk.
 * Returns the refusal text, or null when the arguments are fine.
 */
export function effectArgsRefusal(effect: string, rounds: number, walk: boolean): string | null {
  if (effect === 'lights') return null;
  if (!(rounds === 0)) return `--effect ${effect} is a picture check: no timing rounds (post-effect cost is measured with F0's tool, PR #734), so --rounds must be 0 (got ${rounds})`;
  if (walk) return `--effect ${effect} takes no walk: the walk counts the lights table, which this effect does not touch`;
  return null;
}

export async function main(argv: string[]): Promise<number> {
  const log = (s: string): void => { console.error(redactAll(s)); };
  const flag = (n: string, dflt: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1]! : dflt; };
  const scenarioName = flag('scenario', 'eastham-square-night'), label = flag('label', 'weapon-glow'), runsDir = flag('runs-dir', 'runs-acgl2');
  const effect = flag('effect', 'lights'), withKeys = flag('with', '').split(',').filter((k) => k !== ''), shotType = flag('shot', 'jpg') === 'png' ? 'png' : 'jpeg';
  if (!/^[A-Za-z]+$/.test(effect) || withKeys.some((k) => !/^[A-Za-z]+$/.test(k))) { log('[weapon-glow] --effect and --with take effect keys (letters only)'); return 2; }
  const setEffect = (on: boolean): string => (effect === 'lights' && withKeys.length === 0 ? SET_LIGHTS_JS(on) : SET_EFFECT_JS(effect, on, withKeys));
  const wcid = flag('wcid', '1438'), name = flag('name', 'Fire Spear'), rounds = Number(flag('rounds', effect === 'lights' ? '8' : '0')), walk = flag('walk', '0') === '1', steps = Number(flag('steps', '8')), stepMs = Number(flag('step-ms', '600'));
  const refusal = effectArgsRefusal(effect, rounds, walk);
  if (refusal !== null) { log(`[weapon-glow] ${refusal}`); return 2; }
  if (!/^[A-Za-z0-9._-]+$/.test(label)) { log('[weapon-glow] --label may hold letters, digits, dot, underscore and hyphen only'); return 2; }
  const deps = defaultDeps(log, { argv, attended: false });
  const scenario = deps.loadScenario(scenarioName);
  const dir = join(resolve(runsDir), label);
  mkdirSync(dir, { recursive: true });
  return deps.runLive(async () => {
    let session: Awaited<ReturnType<typeof deps.openSession>> | null = null;
    try {
      session = await deps.openSession(scenario);
      const page = session.page;
      const raw = session.rawPage as { screenshot(o: { type: 'jpeg' | 'png'; quality?: number }): Promise<Buffer> } | undefined;
      const shot = async (file: string): Promise<void> => { if (raw) writeFileSync(join(dir, shotType === 'png' ? file.replace(/\.jpg$/, '.png') : file), await raw.screenshot(shotType === 'png' ? { type: 'png' } : { type: 'jpeg', quality: 80 })); };
      const went = await deps.goto(page, scenario);
      if (!went.arrived || !went.report || !went.report.held) { log(`[weapon-glow] ${scenarioName}: ${gotoFailureText(went)}`); return 3; }
      await page.waitForTimeout(9000);
      const inst = await page.evaluate(INSTALL_TWIN_JS) as { ok: boolean; why?: string };
      if (!inst.ok) { log(`[weapon-glow] ${inst.why}`); return 3; }
      await page.waitForTimeout(1500);
      const fin = await page.evaluate(FINISH_INSTALL_JS) as { found: boolean };
      if (!fin.found) { log('[weapon-glow] game loop not found'); return 3; }
      if ((await prebuildAcgl2(page, log)) !== 'built') { log('[weapon-glow] acgl2 not built'); return 3; }
      // the weapon: the only main-hand item (a previous session's hammer would otherwise be the wielded one)
      let how = '';
      try { how = (await ensureCaster(page as unknown as SetupPage, wcid, name)).how; } catch (e) {
        try { how = (await ensureHeld(page as unknown as SetupPage, wcid, name)).how; } catch (e2) { log(`[weapon-glow] weapon setup failed: ${(e2 as Error).message}`); return 3; }
        log(`[weapon-glow] ensureCaster: ${(e as Error).message}`);
      }
      log(`[weapon-glow] weapon "${name}": ${how}`);
      await page.waitForTimeout(3000);
      const result: Record<string, unknown> = { scenario: scenarioName, weapon: name, how };

      // A. the pictures and the table state, on then off
      const stateJs = effect === 'lights' ? GLOW_STATE_JS : POST_STATE_JS;
      result.effect = effect; result.with = withKeys;
      await page.evaluate(setEffect(true)); await page.waitForTimeout(2500);
      result.stateOn = await page.evaluate(stateJs); await shot('on.jpg');
      await page.evaluate(setEffect(false)); await page.waitForTimeout(2500);
      result.stateOff = await page.evaluate(stateJs); await shot('off.jpg');
      log(`[weapon-glow] on ${JSON.stringify(result.stateOn)} off ${JSON.stringify(result.stateOff)}`);

      // B. the cost, interleaved (the `lights` effect only: see effectArgsRefusal)
      const cost = { on: { cpu: [] as number[], total: [] as number[] }, off: { cpu: [] as number[], total: [] as number[] } };
      for (let r = 0; r < rounds; r++) {
        for (const arm of (r % 2 === 0 ? ['on', 'off'] : ['off', 'on']) as Array<'on' | 'off'>) {
          await page.evaluate(setEffect(arm === 'on')); await page.waitForTimeout(400);
          const o = await page.evaluate(COST_ROUND_JS) as { cpu: number[]; total: number[] };
          cost[arm].cpu.push(...o.cpu); cost[arm].total.push(...o.total);
        }
      }
      const row = (a: { cpu: number[]; total: number[] }) => ({ n: a.cpu.length, cpuMedian: +median(a.cpu).toFixed(3), cpuP95: +p95(a.cpu).toFixed(3), totalMedian: +median(a.total).toFixed(3), totalP95: +p95(a.total).toFixed(3), syncMedian: +median(a.total.map((t, i) => t - a.cpu[i]!)).toFixed(3) });
      if (effect === 'lights') {
        result.cost = { on: row(cost.on), off: row(cost.off), note: 'cpu = sceneManager.render(); total = render + gl.finish(); sync = total - cpu, a GPU PROXY' };
        log(`[weapon-glow] cost ${JSON.stringify(result.cost)}`);
      }

      // C. the walk
      if (walk) {
        const walks: Record<string, unknown> = {};
        for (const arm of ['on', 'off'] as const) {
          await page.evaluate(setEffect(arm === 'on')); await page.waitForTimeout(1500);
          if (!(await page.evaluate(WALK_START_JS))) { log('[weapon-glow] walk hook: no acgl2 instance'); return 3; }
          for (let i = 0; i < steps; i++) await holdKey(page, 'KeyW', stepMs);
          walks[arm] = await page.evaluate(WALK_STOP_JS);
          await shot(`walk-${arm}.jpg`);
          log(`[weapon-glow] walk ${arm} ${JSON.stringify(walks[arm])}`);
          for (let i = 0; i < steps; i++) await holdKey(page, 'KeyS', stepMs); // back to the start
        }
        result.walk = walks;
      }
      await page.evaluate(setEffect(true));
      writeFileSync(join(dir, 'weapon-glow.json'), JSON.stringify(result, null, 1) + '\n');
      return 0;
    } finally {
      try { if (session) await session.page.evaluate(UNINSTALL_TWIN_JS).catch(() => undefined); } finally {
        try { await session?.close(); } finally { await deps.closeOwnPages(); }
      }
    }
  });
}

if (process.argv[1] && /acgl2-live-weapon-glow\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[weapon-glow] ${redactAll((e as Error).stack ?? String(e))}`); return 1; }).then(async (code) => {
    const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
    await exitAfterClosingOwnPages(code);
  });
}

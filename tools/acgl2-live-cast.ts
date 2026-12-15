/**
 * acgl2-live-cast: the live "a spell cast draws its effects" check (debug build). It boots a scenario (default ms-hand-cast: Eastham square), sends `@god` and `@addspell <id>`,
 * waits for the server, calls `window.__castSpell(<id>, null)` and samples the page every `--step-ms` for `--span-ms`: the script player's active scripts, the emitters the simulation holds (`__ac.spellEffects.activeCount`, and how many ride an object record), what acgl2 adopted and drew for them
 * (`acgl2.particles.stats`: emitters, instances, refused), and the `[AC] PScript` / cast console lines (which DAT script the server's PlayScript resolved to, or why nothing played).
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-live-cast.ts --label cast --runs-dir runs-acgl2
 *
 * Output: `<runs-dir>/<label>/cast.json` (the timeline) and `cast.png` (the frame with the most instances). Exit 0 when at some sample acgl2 held more adopted emitters than before the cast and drew at least `--min-instances` more particle
 * instances (default 1), 4 when it never did, 3 when the page did not load or has no acgl2 contract. Needs a Developer account (`@god`, `@addspell`). Never reads `location.search`.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_RUNS_DIR, defaultDeps } from './perf-ablate.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';
import { CAST_JS } from './lib/acgl2-milestone-lib.ts';
import { CAPTURE_LIT_JS } from './lib/acgl2-live-read.ts';
import { ensureHeld } from './lib/views-setup.ts';

/** Page task: hook the console for the PlayScript and cast lines (plain strings only). */
export const CAST_CONSOLE_JS = `(() => {
  const m = window.__castProbeMsgs = [];
  for (const k of ['log', 'warn', 'error']) { const o = console[k].bind(console); console[k] = (...a) => { try { const t = a.map(String).join(' '); if (m.length < 400 && /^\\[AC\\]|acgl2|particle/i.test(t) && !/Draw|Terrain|stream|Chunk|Block|dat /i.test(t)) m.push(k + ' ' + t.slice(0, 300)); } catch (e) {} o(...a); }; }
})()`;

/** Page task: one sample of the cast books. */
export const CAST_SAMPLE_JS = `(() => {
  const ac = window.__ac, d = window.acDebug, h = ac && ac.acgl2;
  const g = h && typeof h.debugInstance === 'function' ? h.debugInstance() : null;
  const w = g && g.particles ? g.particles.stats : null;
  let recordEmitters = 0, nodeEmitters = 0;
  if (ac && ac.spellEffects) ac.spellEffects.forEachSystem((s) => { if (s.parentKind === 'record') recordEmitters++; else nodeEmitters++; });
  const self = ac && ac.serverObjectManager ? ac.serverObjectManager.records.self : null;
  const eq = window.__playerState && window.__playerState.equipment ? window.__playerState.equipment.getAll().map((e) => (e.slot || 0).toString(16) + ':' + String(e.name)) : null;
  return {
    equipment: eq,
    scripts: d && typeof d.activeScripts === 'function' ? d.activeScripts() : null,
    simulated: ac && ac.spellEffects ? ac.spellEffects.activeCount : null,
    recordEmitters, nodeEmitters,
    wantPartFrames: self ? self.wantPartFrames : null,
    world: w ? { emitters: w.emitters, particles: w.particles, instances: w.instances, refused: w.refused, dropped: w.dropped, degradedOut: w.degradedOut } : null,
  };
})()`;

interface Sample { t: number; equipment?: string[] | null; scripts: number | null; simulated: number | null; recordEmitters: number; nodeEmitters: number; wantPartFrames: number | null; world: { emitters: number; particles: number; instances: number; refused: number; dropped: number; degradedOut: number } | null }

/** The strip's frames (ms after the cast), as the milestone's hand-cast shot. */
const FRAME_MS_DEFAULT = [150, 400, 800, 1400, 2300];

/** The verdict: at some sample acgl2 adopted more emitters than before the cast and drew at least `minInstances` more particle instances. */
export function castVerdict(before: Sample, samples: readonly Sample[], minInstances: number): { ok: boolean; peakInstances: number; peakSimulated: number; peakAdopted: number; baseInstances: number; baseAdopted: number } {
  let peakInstances = 0, peakSimulated = 0, peakAdopted = 0;
  for (const s of samples) {
    peakInstances = Math.max(peakInstances, s.world?.instances ?? 0);
    peakAdopted = Math.max(peakAdopted, s.world?.emitters ?? 0);
    peakSimulated = Math.max(peakSimulated, s.simulated ?? 0);
  }
  // The scene already holds ambient emitters (torches, fountains): the cast is what rises above that.
  const baseInstances = before.world?.instances ?? 0, baseAdopted = before.world?.emitters ?? 0;
  return { ok: peakInstances - baseInstances >= minInstances && peakAdopted > baseAdopted, peakInstances, peakSimulated, peakAdopted, baseInstances, baseAdopted };
}

export async function main(argv: string[]): Promise<number> {
  const log = (s: string): void => { console.error(s); };
  const flag = (n: string, dflt: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1]! : dflt; };
  const scenarioName = flag('scenario', 'ms-hand-cast'), label = flag('label', 'acgl2-live-cast');
  const runsDir = flag('runs-dir', DEFAULT_RUNS_DIR), settleMs = Number(flag('settle-ms', '8000'));
  const spell = Number(flag('spell', '1161')), stepMs = Number(flag('step-ms', '100')), spanMs = Number(flag('span-ms', '3000')), minInstances = Number(flag('min-instances', '1'));
  const FRAME_MS = flag('frames-ms', '') === '' ? FRAME_MS_DEFAULT : flag('frames-ms', '').split(',').map(Number);
  const deps = defaultDeps(log, { argv });
  const scenario = deps.loadScenario(scenarioName);
  const dir = join(resolve(runsDir), label);
  mkdirSync(dir, { recursive: true });
  return deps.runLive(async () => {
    const session = await deps.openSession(scenario);
    const page = session.page;
    try {
      const went = await deps.goto(page, scenario);
      if (!went.arrived) { log(`[live-cast] ${gotoFailureText(went)}`); return 3; }
      await page.waitForTimeout(settleMs);
      const has = await page.evaluate(`!!(window.acDebug && typeof window.acDebug.acgl2Info === 'function' && window.__ac && window.__ac.acgl2)`);
      if (!has) { log('[live-cast] the page has no acgl2 contract (a player build, or acgl2 did not install)'); return 3; }
      await page.evaluate(CAST_CONSOLE_JS);
      // A bare-handed or melee-wielding character cannot enter magic mode (CompatibleCombatMode), so the client sends no cast: put a wand in the main hand first.
      if (!argv.includes('--no-caster')) {
        try {
          for (const slot of ['MeleeWeapon', 'Held', 'TwoHanded', 'MissileWeapon']) await page.evaluate(`window.acDebug.unwield(${JSON.stringify(slot)})`);
          await page.waitForTimeout(1500);
          const got = await ensureHeld(page, flag('caster-wcid', '2472'), flag('caster-name', 'Wand'));
          log(`[live-cast] setup: "${flag('caster-name', 'Wand')}" held (${got.how})`);
          await page.waitForTimeout(1500);
        } catch (e) { log(`[live-cast] VIEWS_SETUP: ${(e as Error).message}`); return 3; }
      }
      const before = await page.evaluate(CAST_SAMPLE_JS) as Sample;
      log(`[live-cast] worn before the cast: ${JSON.stringify(before.equipment)}; emitters adopted ${before.world?.emitters}, instances ${before.world?.instances}`);
      // The server refuses a cast with 'You don't have all the components' (UseDone 0x400) once the account has burned its components: turn the requirement off for this character.
      await page.evaluate(`window.acDebug.sendChat('@requirecomps off')`);
      await page.waitForTimeout(1000);
      const answer = await page.evaluate(CAST_JS(spell));
      log(`[live-cast] cast ${spell} answered ${String(answer)}`);
      const samples: Sample[] = [];
      let best: { url: string | null; lit: number } | null = null, bestInstances = -1;
      const t0 = Date.now();
      let nextFrame = 0;
      while (Date.now() - t0 < spanMs) {
        await page.waitForTimeout(stepMs);
        const s = await page.evaluate(CAST_SAMPLE_JS) as Omit<Sample, 't'>;
        const sample = { t: Date.now() - t0, ...s };
        samples.push(sample);
        const inst = sample.world?.instances ?? 0;
        if (inst > bestInstances) { bestInstances = inst; best = await page.evaluate(CAPTURE_LIT_JS(30)) as { url: string | null; lit: number }; }
        while (nextFrame < FRAME_MS.length && sample.t >= FRAME_MS[nextFrame]!) {
          const f = await page.evaluate(CAPTURE_LIT_JS(30)) as { url: string | null; lit: number };
          if (typeof f.url === 'string' && f.url.startsWith('data:image/png;base64,')) writeFileSync(join(dir, `cast-f${nextFrame}.png`), Buffer.from(f.url.slice(22), 'base64'));
          nextFrame++;
        }
      }
      const msgs = await page.evaluate(`window.__castProbeMsgs || []`) as string[];
      const v = castVerdict(before, samples, minInstances);
      const url = best?.url;
      const hasPng = typeof url === 'string' && url.startsWith('data:image/png;base64,');
      if (hasPng) writeFileSync(join(dir, 'cast.png'), Buffer.from((url as string).slice(22), 'base64'));
      writeFileSync(join(dir, 'cast.json'), JSON.stringify({ scenario: scenarioName, spell, answer: String(answer), ...v, samples, console: msgs.slice(0, 400) }, null, 2) + '\n');
      for (const m of msgs.slice(0, 120)) log(`[live-cast] console: ${m}`);
      log(`[live-cast] ${scenarioName}: spell ${spell}, peak simulated ${v.peakSimulated}, peak adopted by acgl2 ${v.peakAdopted}, peak instances drawn ${v.peakInstances} (before the cast ${v.baseInstances}; adopted before ${v.baseAdopted}), ${v.ok ? 'OK' : 'NOTHING DRAWN BY THE CAST'}`);
      return v.ok ? 0 : 4;
    } finally {
      try { await session.close(); } finally { await deps.closeOwnPages(); }
    }
  });
}

if (process.argv[1] && /acgl2-live-cast\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[live-cast] ${(e as Error).stack ?? String(e)}`); return 1; }).then((code) => {
    process.exit(code);
  });
}

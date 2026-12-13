/**
 * acgl2-shadow-probe: read the M6 lightweight sun shadow's own state in the live client (debug build): the knob, what the caster list held on the last shadow frame,
 * how many parts carry caster bits, and whether three's shadow pass ran. Output: `<runs-dir>/<label>/shadow-probe.json`. Exit 0, or 3 when the page has no acgl2 contract.
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-shadow-probe.ts --scenario eastham-square --label shadowprobe --param acgl2shadow=1
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_RUNS_DIR, defaultDeps } from './perf-ablate.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';
import { FINISH_INSTALL_JS, INSTALL_TWIN_JS } from './lib/pixel-twin-lib.ts';

const FRAMES_JS = (n: number): string => `(() => { const T = window.__twin; if (!T || typeof T.loop !== 'function') return false; const realRaf = window.requestAnimationFrame;
  for (let i = 0; i < ${n}; i++) { window.requestAnimationFrame = () => 0; try { T.loop(performance.now()); } finally { window.requestAnimationFrame = realRaf; } } return true; })()`;

const READ_JS = `(() => {
  const h = window.__ac.acgl2, inst = h && h.debugInstance && h.debugInstance();
  const g = window.gfxDebug && window.gfxDebug.info ? window.gfxDebug.info() : null;
  if (!inst) return { err: 'no instance', knobs: h ? h.knobs : null };
  const w = inst.world, cf = w ? w.casterFlags : null;
  let near = 0, far = 0, clip = 0, total = 0;
  if (cf && w) for (let i = 0; i < w.partLimit; i++) { const f = cf[i]; if (f) total++; if (f & 1) near++; if (f & 2) far++; if (f & 4) clip++; }
  const cur = w ? w.casters : null; let listed = 0;
  if (cur) { cur.begin(0); for (let i = cur.next(); i >= 0; i = cur.next()) listed++; }
  return { enabled: h.enabled, shadowKnob: h.knobs.shadow, noPorted: h.knobs.noPorted, shadowStats: inst.shadowStats ? JSON.parse(JSON.stringify(inst.shadowStats)) : null,
    partLimit: w ? w.partLimit : null, flaggedParts: total, nearParts: near, farParts: far, clipParts: clip, nearListedNow: listed,
    threeShadows: g && g.shadows ? JSON.parse(JSON.stringify(g.shadows)) : null, hasCasterBitsFn: !!(w && w.store && w.store.casterBits), hasBatchCasterFn: !!(w && w.store && w.store.batchCaster) };
})()`;

export async function main(argv: string[]): Promise<number> {
  const log = (s: string): void => { console.error(s); };
  const flag = (n: string, dflt: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1]! : dflt; };
  const scenarioName = flag('scenario', 'eastham-square'), label = flag('label', 'shadowprobe');
  const runsDir = flag('runs-dir', DEFAULT_RUNS_DIR), settleMs = Number(flag('settle-ms', '8000'));
  const deps = defaultDeps(log, { argv });
  const scenario = deps.loadScenario(scenarioName);
  const dir = join(resolve(runsDir), label);
  mkdirSync(dir, { recursive: true });
  return deps.runLive(async () => {
    const session = await deps.openSession(scenario);
    const page = session.page;
    const out: Record<string, unknown> = { scenario: scenarioName };
    try {
      const went = await deps.goto(page, scenario);
      if (!went.arrived) { log(`[shadowprobe] ${gotoFailureText(went)}`); return 3; }
      await page.waitForTimeout(settleMs);
      const has = await page.evaluate(`!!(window.acDebug && typeof window.acDebug.setAcgl2 === 'function' && window.__ac && window.__ac.acgl2)`);
      if (!has) { log('[shadowprobe] the page has no acgl2 contract'); return 3; }
      const inst = await page.evaluate(INSTALL_TWIN_JS) as { ok: boolean; why?: string };
      if (!inst.ok) { log(`[shadowprobe] ${inst.why}`); return 3; }
      await page.waitForTimeout(1500);
      const fin = await page.evaluate(FINISH_INSTALL_JS) as { found: boolean };
      if (!fin.found) { log('[shadowprobe] the game loop callback was not found'); return 3; }
      out.beforeOn = await page.evaluate(READ_JS);
      await page.evaluate(`window.acDebug.setAcgl2(true)`);
      let built = false;
      for (let i = 0; i < 40 && !built; i++) {
        await page.waitForTimeout(1000);
        built = await page.evaluate(`(() => { const i = window.acDebug.acgl2Info(); return !!(i && i.built && i.healthOk); })()`) as boolean;
      }
      out.built = built;
      await page.waitForTimeout(8000);
      await page.evaluate(FRAMES_JS(8));
      out.shadowOn = await page.evaluate(READ_JS);
      await page.evaluate(`window.__ac.acgl2.knobs.shadow = false`);
      await page.evaluate(FRAMES_JS(8));
      out.shadowOff = await page.evaluate(READ_JS);
      await page.evaluate(`window.acDebug.setAcgl2(false)`);
      writeFileSync(join(dir, 'shadow-probe.json'), JSON.stringify(out, null, 2) + '\n');
      log(`[shadowprobe] wrote ${join(dir, 'shadow-probe.json')}`);
      console.log(JSON.stringify(out));
      return 0;
    } finally {
      try { await session.close(); } finally { await deps.closeOwnPages(); }
    }
  });
}

if (process.argv[1] && /acgl2-shadow-probe\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[shadowprobe] ${(e as Error).stack ?? String(e)}`); return 1; }).then(async (code) => {
    const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
    await exitAfterClosingOwnPages(code);
  });
}

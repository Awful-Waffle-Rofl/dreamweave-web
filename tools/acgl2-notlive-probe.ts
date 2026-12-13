/**
 * Probe: why the object feed declines some server objects as `not-live` under `?acgl2threeoff=1` (eastham-square High: the Eastham building wcid 475 and a Door wcid 412).
 * It wraps `mesh.visible` on the named objects with an accessor, and records every read that comes from the feed's `visitOne` together with the flags the feed's `live`
 * test depends on (`_culledByCell`, `lostCell`, `outOfWorld`, PhysicsState), whether the offscreen-objects decision (dreamweave/perf/offscreenObjects.ts) holds the root
 * suppressed at that moment, and the stack of the last writer that set `visible` false. Arms: threeoff (shipped knobs), threeoff-knobs (sky and shadow knobs on) and
 * threeoff with the offscreen-objects feature forced off.
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-notlive-probe.ts --scenario eastham-square --preset high --wcids 475,412 [--runs-dir runs-acgl2]
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { defaultDeps } from './perf-ablate.ts';
import { prebuildAcgl2 } from './perf-pixel-twin.ts';
import { FINISH_INSTALL_JS, INSTALL_TWIN_JS, UNINSTALL_TWIN_JS } from './lib/pixel-twin-lib.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';

function arg(name: string, dflt: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : dflt;
}

/** Wrap `visible` on the roots of the given wcids; the trace lands in window.__nlTrace[guid]. No backticks inside. */
const hookJs = (wcids: number[]): string => `(() => {
  const ac = window.__ac, som = ac && ac.serverObjectManager;
  if (!som || !som.getAllObjects) return { ok: false, why: 'no serverObjectManager' };
  const want = new Set(${JSON.stringify(wcids)});
  window.__nlTrace = window.__nlTrace || {};
  const found = [];
  for (const [guid, o] of som.getAllObjects()) {
    if (!o.mesh || !want.has(o.weenieClassId)) continue;
    const mesh = o.mesh;
    const tr = window.__nlTrace[guid] = window.__nlTrace[guid] || { wcid: o.weenieClassId, name: String(o.name || ''), reads: [], lastFalseWriter: null, sets: 0 };
    found.push({ guid, wcid: o.weenieClassId, name: tr.name });
    if (mesh.__nlHooked) continue;
    mesh.__nlHooked = true;
    const own = Object.getOwnPropertyDescriptor(mesh, 'visible');
    let value = mesh.visible;
    const frames = (s) => String(s || '').split('\\n').slice(2, 8).map((l) => l.trim().replace(/\\(?https?:[^)]*\\//, '(').slice(0, 90));
    const suppressed = () => { for (const sym of Object.getOwnPropertySymbols(mesh)) { if (String(sym.description) === 'dwOffscreenSuppressed') return mesh[sym] === true; } return null; };
    const hidden = () => { for (const sym of Object.getOwnPropertySymbols(mesh)) { if (String(sym.description) === 'dwOffscreenHidden') return mesh[sym] === true; } return null; };
    const getV = own && own.get ? own.get.bind(mesh) : () => value;
    const setV = own && own.set ? own.set.bind(mesh) : (v) => { value = v; };
    Object.defineProperty(mesh, 'visible', { configurable: true, enumerable: true,
      get() {
        const v = getV();
        const st = new Error().stack || '';
        if (/visitOne/.test(st)) {
          if (tr.reads.length >= 40) tr.reads.shift();
          tr.reads.push({ v, culled: !!o._culledByCell, lost: !!o.lostCell, oow: !!o.outOfWorld, ps: o.physicsState, suppressed: suppressed(), hidden: hidden(), t: performance.now() | 0 });
        }
        return v;
      },
      set(v) { tr.sets++; if (v === false) tr.lastFalseWriter = frames(new Error().stack); setV(v); } });
  }
  return { ok: true, found };
})()`;

const clearJs = '(() => { for (const k of Object.keys(window.__nlTrace || {})) { const t = window.__nlTrace[k]; t.reads = []; t.sets = 0; } return true; })()';
const readJs = '(() => JSON.parse(JSON.stringify(window.__nlTrace || {})))()';
const knobsJs = (takeover: boolean): string => `(() => { const k = window.__ac.acgl2.knobs; if (!window.__nlDef) window.__nlDef = { sky: k.sky, skyClouds: k.skyClouds, skyDetail: k.skyDetail, skyVeil: k.skyVeil, shadow: k.shadow, threeOff: k.threeOff }; Object.assign(k, window.__nlDef); k.threeOff = true; if (${takeover}) { k.sky = true; k.skyClouds = true; k.skyDetail = true; k.skyVeil = true; k.shadow = true; } return { ...k }; })()`;
const restoreJs = '(() => { const k = window.__ac.acgl2.knobs; if (window.__nlDef) Object.assign(k, window.__nlDef); window.acDebug.setOffscreenObjects(null); return true; })()';
const feedJs = '(() => { const h = window.__ac.acgl2, s = h && h.feedStats ? h.feedStats() : null; return s; })()';

async function main(): Promise<number> {
  const scenarioName = arg('scenario', 'eastham-square');
  const preset = arg('preset', 'high');
  const wcids = arg('wcids', '475,412').split(',').map(Number);
  const runsDir = resolve(arg('runs-dir', 'runs-acgl2'));
  const log = (s: string): void => { console.error(s); };
  const deps = defaultDeps(log, { argv: process.argv.slice(2), attended: false });
  const scenario = deps.loadScenario(preset === 'classic' && !scenarioName.endsWith('-classic') ? `${scenarioName}-classic` : scenarioName);
  return deps.runLive(async () => {
    let session: Awaited<ReturnType<typeof deps.openSession>> | null = null;
    try {
      session = await deps.openSession(scenario);
      const page = session.page;
      const went = await deps.goto(page, scenario);
      if (!went.arrived || !went.report || !went.report.held) { log(`[probe] ${gotoFailureText(went)}`); return 3; }
      await page.waitForTimeout(8000);
      const inst = await page.evaluate(INSTALL_TWIN_JS) as { ok: boolean; why?: string };
      if (!inst.ok) { log(`[probe] ${inst.why}`); return 3; }
      await page.waitForTimeout(1500);
      const fin = await page.evaluate(FINISH_INSTALL_JS) as { found: boolean };
      if (!fin.found) { log('[probe] game loop not found'); return 3; }
      if ((await prebuildAcgl2(page, log)) !== 'built') { log('[probe] acgl2 not built'); return 3; }
      const hooked = await page.evaluate(hookJs(wcids)) as { ok: boolean; why?: string; found?: unknown[] };
      log(`[probe] hooked ${JSON.stringify(hooked)}`);
      if (!hooked.ok) return 3;
      const out: Record<string, unknown> = { scenario: scenarioName, preset, hooked };
      await page.evaluate('window.acDebug.setAcgl2(true)');
      for (const arm of [
        { name: 'threeoff', takeover: false, offscreenOff: false },
        { name: 'threeoff-knobs', takeover: true, offscreenOff: false },
        { name: 'threeoff-offscreen-off', takeover: false, offscreenOff: true },
        { name: 'threeoff-again', takeover: false, offscreenOff: false },
      ]) {
        await page.evaluate(restoreJs);
        const k = await page.evaluate(knobsJs(arm.takeover));
        const off = await page.evaluate(`window.acDebug.setOffscreenObjects(${arm.offscreenOff ? 'false' : 'null'})`);
        await page.waitForTimeout(3000);
        await page.evaluate(clearJs);
        await page.waitForTimeout(1500);
        const tr = await page.evaluate(readJs);
        const feed = await page.evaluate(feedJs).catch(() => null);
        out[arm.name] = { knobs: k, offscreen: off, feed, trace: tr };
        log(`[probe] ${arm.name}: ${JSON.stringify(tr).slice(0, 600)}`);
      }
      await page.evaluate(restoreJs).catch(() => undefined);
      await page.evaluate('window.acDebug.setAcgl2(false)').catch(() => undefined);
      const dir = join(runsDir, `notlive-probe-${scenarioName}-${preset}`);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'probe.json'), JSON.stringify(out, null, 1) + '\n');
      log(`[probe] wrote ${join(dir, 'probe.json')}`);
      return 0;
    } finally {
      try { if (session) await session.page.evaluate(UNINSTALL_TWIN_JS).catch(() => undefined); } finally {
        try { await session?.close(); } finally { await deps.closeOwnPages(); }
      }
    }
  });
}

void main().catch((e: unknown) => { console.error(`[probe] ${(e as Error).stack ?? String(e)}`); return 1; }).then(async (code) => {
  const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
  await exitAfterClosingOwnPages(code);
});

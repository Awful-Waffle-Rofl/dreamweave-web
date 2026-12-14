/**
 * The live check of a server object's draw state (C1b-3f-3): selection highlight, a server Translucency and a script-ramped fade, in the real client with acgl2 drawing.
 * The state is the object's record's (nothing writes a three Material or a mesh flag), so the check reads the record and the pixels acgl2 draws:
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-live-object-state.ts --scenario eastham-square --label c1b3f3-state --runs-dir runs-acgl2
 *
 * Method: teleport to the scenario's spot, wait for acgl2 and its feed, take the creatures that project into the middle of the view (not players). For the nearest one A:
 *   SELECT   click it with the real mouse; `acDebug.getTarget()` is A, and over the next 4 s the object's `lightLevels` (what the selection blink sets) is read every 120 ms:
 *            it must be set at least once and be restored (unset) by the end. A second creature B is then clicked: A is unlit, B was lit. A canvas capture is saved while A is lit
 *            (`select-lit.png`) and one before the click (`select-before.png`); the pixel difference in a window around A is printed.
 *   SERVER   `serverObjectManager.setServerTranslucency(A, 0.5)`: the record's slots read 500000 and its live value 0.5; back to 0, the slots read 0. The pixel sum of a window
 *            around A is printed at each step and the captures (`server-half.png`) show the fade; the verdict is on the record, the pixels are for the eye.
 *   SCRIPT   `physicsScriptPlayer.executeHook` with a Transparent hook (0 -> 0.6, instant) on A's record anchor: the slots read 600000 (`script-fade.png`); an instant Transparent
 *            back to 0 returns them. A floor test: with the server value 0.3, a script fade to 0.1 stays at 0.3.
 *   MATERIAL (informational) the first mesh material of A's three root: opacity, transparent and emissive, printed before and after the fades. A build that writes materials prints
 *            changed values here, one that does not prints the authored ones.
 * One verdict line per stage: `OBJSTATE_SELECT`, `OBJSTATE_SERVER`, `OBJSTATE_SCRIPT`. Exit 0 all passed, 4 one failed, 3 a control failed (page, acgl2, no candidates).
 * Never reads `location.search`; no account or URL is printed.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ItemType, ObjectDescriptionFlag } from '@ac/shared';
import { AnimationHookType } from '@ac/dat-parser';
import type { Page } from 'playwright';
import { DEFAULT_RUNS_DIR, defaultDeps } from './perf-ablate.ts';
import { prebuildAcgl2 } from './perf-pixel-twin.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';
import { redactAll } from './lib/acgl2-verify-redact.ts';
import { CAPTURE_LIT_JS } from './lib/acgl2-live-read.ts';

function arg(name: string, dflt: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : dflt;
}

interface Cand { guid: number; name: string; x: number; y: number; dist: number }

const candidatesJs = (creature: number, player: number): string => `(() => {
  const dbg = window.acDebug, cam = window.__ac.sceneManager.camera;
  const w = innerWidth, h = innerHeight, out = [];
  for (const o of dbg.getObjects()) {
    if ((o.objectDescFlags & ${player}) !== 0 || (o.type & ${creature}) === 0) continue;
    const p = dbg.screenPosOf(o.guid);
    if (!p || p.x < w * 0.15 || p.x > w * 0.85 || p.y < h * 0.2 || p.y > h * 0.75) continue;
    const ob = window.__ac.serverObjectManager.getObject(o.guid);
    if (!ob || !ob.record || !ob.record.drawn || ob.record.partCount < 1) continue;
    const d = o.pos ? Math.hypot(o.pos.x - cam.position.x, o.pos.y - cam.position.y, o.pos.z - cam.position.z) : 1e9;
    out.push({ guid: o.guid, name: o.name, x: p.x, y: p.y, dist: +d.toFixed(2) });
  }
  out.sort((a, b) => a.dist - b.dist);
  return out;
})()`;

/** The object's record state as plain numbers, and the first mesh material of its three root. */
const stateJs = (guid: number): string => `(() => {
  const ob = window.__ac.serverObjectManager.getObject(${guid});
  if (!ob || !ob.record) return null;
  const r = ob.record, q = [], hid = [], lum = [];
  for (let i = 0; i < r.partCount; i++) { q.push(r.translucencyQ[i]); hid.push(r.partHidden[i]); lum.push(Number.isNaN(r.luminous[i]) ? null : +r.luminous[i].toFixed(3)); }
  let mat = null;
  if (ob.mesh) ob.mesh.traverse((c) => { if (mat || !c.isMesh) return; const m = Array.isArray(c.material) ? c.material[0] : c.material; if (m) mat = { opacity: m.opacity, transparent: m.transparent, emissive: m.emissive ? +m.emissive.r.toFixed(3) : null, visible: c.visible }; });
  return { q, hid, lum, live: Number.isNaN(r.liveTranslucency) ? null : r.liveTranslucency, orig: r.translucencyOriginal === undefined ? null : r.translucencyOriginal,
    lit: ob.lightLevels ? { l: ob.lightLevels.luminosity, d: ob.lightLevels.diffuse } : null, drawn: r.drawn, mat };
})()`;

/** A window of the canvas around (x, y) as a checksum string: sum of channel values and a coarse hash, read inside a frame. */
const windowJs = (x: number, y: number, half: number): string => `(async () => {
  const gl = window.__ac.sceneManager.renderer.getContext(), c = gl.canvas;
  await new Promise((r) => requestAnimationFrame(() => r(null)));
  const sx = c.width / innerWidth, sy = c.height / innerHeight, w = ${half * 2}, h = ${half * 2};
  const px = new Uint8Array(w * h * 4);
  gl.readPixels(Math.max(0, Math.round((${x} - ${half}) * sx)), Math.max(0, Math.round((c.height - ${y} * sy) - ${half})), w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
  let sum = 0; for (let i = 0; i < px.length; i += 4) sum += px[i] + px[i + 1] + px[i + 2];
  return { sum, n: w * h };
})()`;

const hex = (g: number): string => (g >>> 0).toString(16);
const Q = (n: number): number => Math.round(n * 1e6);

async function main(): Promise<number> {
  const scenarioName = arg('scenario', 'eastham-square');
  const label = arg('label', 'c1b3f3-state');
  const runsDir = resolve(arg('runs-dir', DEFAULT_RUNS_DIR));
  const outDir = join(runsDir, label);
  mkdirSync(outDir, { recursive: true });
  const log = (s: string): void => { console.error(redactAll(s)); };
  const deps = defaultDeps(log, { argv: process.argv.slice(2), attended: false });
  const scenario = deps.loadScenario(scenarioName);
  return deps.runLive(async () => {
    let session: Awaited<ReturnType<typeof deps.openSession>> | null = null;
    try {
      session = await deps.openSession(scenario);
      const page = session.page;
      const raw = session.rawPage as Page | undefined;
      if (!raw) { log('[obj-state] no Playwright page behind the session'); return 3; }
      const went = await deps.goto(page, scenario);
      if (!went.arrived || !went.report || !went.report.held) { log(`[obj-state] ${scenarioName}: ${gotoFailureText(went)}`); return 3; }
      await page.waitForTimeout(8000);
      if ((await prebuildAcgl2(page, log)) !== 'built') { log('[obj-state] acgl2 not built'); return 3; }
      await page.waitForTimeout(4000);
      const cands = await page.evaluate(candidatesJs(ItemType.Creature as number, ObjectDescriptionFlag.Player as number)) as Cand[];
      console.log(`OBJSTATE candidates: ${cands.length} creatures drawn near the middle of the view`);
      if (cands.length < 2) { log('[obj-state] fewer than two candidates'); return 3; }
      const A = cands[0], B = cands[1];
      const state = async (g: number): Promise<any> => page.evaluate(stateJs(g)); // eslint-disable-line @typescript-eslint/no-explicit-any
      const save = async (name: string): Promise<void> => {
        const cap = await page.evaluate(CAPTURE_LIT_JS(8)) as { url: string; lit: number };
        writeFileSync(join(outDir, name), Buffer.from(cap.url.replace(/^data:image\/png;base64,/, ''), 'base64'));
      };
      const win = async (g: number): Promise<number> => {
        const at = await page.evaluate(`window.acDebug.screenPosOf(${g})`) as { x: number; y: number } | null;
        if (!at) return NaN;
        const w = await page.evaluate(windowJs(at.x, at.y, 60)) as { sum: number };
        return w.sum;
      };
      const start = await state(A.guid);
      console.log(`OBJSTATE A ${hex(A.guid)} "${A.name}" start ${JSON.stringify(start)}`);
      const base = await win(A.guid);
      await save('select-before.png');

      // ---- SELECT
      const at = await page.evaluate(`window.acDebug.screenPosOf(${A.guid})`) as { x: number; y: number };
      await raw.mouse.move(at.x, at.y); await page.waitForTimeout(250);
      await raw.mouse.click(at.x, at.y);
      const samples: Array<{ t: number; lit: unknown }> = [];
      let litImg = false, litWin = NaN;
      for (let t = 0; t < 4000; t += 120) {
        const s = await state(A.guid);
        samples.push({ t, lit: s ? s.lit : null });
        if (s && s.lit && !litImg) { litImg = true; litWin = await win(A.guid); await save('select-lit.png'); }
        await page.waitForTimeout(120);
      }
      const target = (await page.evaluate('window.acDebug.getTarget()')) as number | null;
      const everLit = samples.some((s) => s.lit !== null), endLit = samples[samples.length - 1].lit !== null;
      const kinds = new Set(samples.filter((s) => s.lit !== null).map((s) => JSON.stringify(s.lit)));
      const bat = await page.evaluate(`window.acDebug.screenPosOf(${B.guid})`) as { x: number; y: number } | null;
      let bLit = false, aAfter = true;
      if (bat) {
        await raw.mouse.move(bat.x, bat.y); await page.waitForTimeout(250); await raw.mouse.click(bat.x, bat.y); await page.waitForTimeout(200);
        bLit = !!(await state(B.guid))?.lit; aAfter = !!(await state(A.guid))?.lit;
      }
      const selOk = target === A.guid && everLit && !endLit && (bat === null || (bLit && !aAfter));
      console.log(`OBJSTATE_SELECT ${selOk ? 'PASS' : 'FAIL'}: target ${target === null ? 'none' : hex(target)} (intended ${hex(A.guid)}), lit at some sample ${everLit} (${kinds.size} distinct level pairs: ${[...kinds].join(' ')}), restored by the end ${!endLit}, a click on ${hex(B.guid)} lit it ${bLit} and left ${hex(A.guid)} unlit ${!aAfter}; window pixel sum before ${base}, lit ${litWin}`);

      // ---- SERVER translucency
      const mat0 = (await state(A.guid))?.mat;
      await page.evaluate(`window.__ac.serverObjectManager.setServerTranslucency(${A.guid}, 0.5)`);
      await page.waitForTimeout(600);
      const s1 = await state(A.guid), w1 = await win(A.guid);
      await save('server-half.png');
      await page.evaluate(`window.__ac.serverObjectManager.setServerTranslucency(${A.guid}, 0)`);
      await page.waitForTimeout(600);
      const s2 = await state(A.guid), w2 = await win(A.guid);
      const srvOk = !!s1 && s1.q.every((v: number) => v === Q(0.5)) && Math.abs((s1.live ?? -1) - 0.5) < 1e-9 && !!s2 && s2.q.every((v: number) => v === 0);
      console.log(`OBJSTATE_SERVER ${srvOk ? 'PASS' : 'FAIL'}: slots at 0.5 ${JSON.stringify(s1?.q)} live ${s1?.live}; pixels start ${base} half ${w1} back ${w2}; slots back ${JSON.stringify(s2?.q)}`);

      // ---- SCRIPT-ramped fade, and the server floor
      const hook = (end: number): string => `(() => { const ac = window.__ac, ob = ac.serverObjectManager.getObject(${A.guid});
        ac.physicsScriptPlayer.executeHook({ hookType: ${AnimationHookType.Transparent as number}, direction: 0, start: 0, end: ${end}, time: 0 }, ob.record); })()`;
      await page.evaluate(hook(0.6)); await page.waitForTimeout(600);
      const s3 = await state(A.guid), w3 = await win(A.guid);
      await save('script-fade.png');
      await page.evaluate(hook(0)); await page.waitForTimeout(600);
      const s4 = await state(A.guid), w4 = await win(A.guid);
      await page.evaluate(`window.__ac.serverObjectManager.setServerTranslucency(${A.guid}, 0.3)`);
      await page.evaluate(hook(0.1)); await page.waitForTimeout(400);
      const s5 = await state(A.guid);
      await page.evaluate(`window.__ac.serverObjectManager.setServerTranslucency(${A.guid}, 0)`);
      await page.evaluate(hook(0)); await page.waitForTimeout(400);
      const s6 = await state(A.guid), w6 = await win(A.guid);
      const scrOk = !!s3 && s3.q.every((v: number) => v === Q(0.6)) && !!s4 && s4.q.every((v: number) => v === 0)
        && !!s5 && s5.q.every((v: number) => v === Q(0.3)) && !!s6 && s6.q.every((v: number) => v === 0);
      console.log(`OBJSTATE_SCRIPT ${scrOk ? 'PASS' : 'FAIL'}: fade to 0.6 slots ${JSON.stringify(s3?.q)}; pixels fade ${w3} (start ${base}); back ${JSON.stringify(s4?.q)} pixels ${w4}; floor 0.3 then a fade to 0.1 holds ${JSON.stringify(s5?.q)}; reset ${JSON.stringify(s6?.q)} pixels ${w6}`);
      console.log(`OBJSTATE_MATERIAL (informational) first mesh material of A: start ${JSON.stringify(mat0)} at server 0.5 ${JSON.stringify(s1?.mat)} at script 0.6 ${JSON.stringify(s3?.mat)}`);
      writeFileSync(join(outDir, 'object-state.json'), JSON.stringify({ A: hex(A.guid), start, samples, s1, s2, s3, s4, s5, s6 }, null, 1));
      return selOk && srvOk && scrOk ? 0 : 4;
    } finally {
      try { await session?.close(); } finally { await deps.closeOwnPages(); }
    }
  });
}

void main().catch((e: unknown) => { console.error(`[obj-state] ${redactAll((e as Error).stack ?? String(e))}`); return 1; }).then(async (code) => {
  const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
  await exitAfterClosingOwnPages(code);
});

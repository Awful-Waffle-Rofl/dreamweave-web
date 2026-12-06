/**
 * probe-occlusion-slot - do ANY_SAMPLES_PASSED and ANY_SAMPLES_PASSED_CONSERVATIVE share one occlusion-query slot in this browser (ANGLE)?
 *
 * The doorway queries use the CONSERVATIVE target and tools/visibility-census.ts the plain one; the review hypothesis (docs/superpowers/specs/2026-12-06-doorway-occlusion-design.md, F6)
 * is that a query open on either target blocks a begin on the other. GLES 3.0 says so (INVALID_OPERATION); this probe measures it on the live context with the doorway rule off
 * and no frame in between: begin CONSERVATIVE, then begin ANY_SAMPLES_PASSED and read the GL error and each target's CURRENT_QUERY; and the same the other way round, and
 * each target alone (the control: a lone begin must raise no error, else the check proves nothing).
 * Exit 0 printed `shared-slot: yes|no` with the raw rows; the control failing is exit 1. Output: ~/perf-lab/probes/occlusion-slot-<utc>.json.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { enterWorld, sessionArgs } from './lib/game-session.ts';
import { pinnedSessionUrl, probeOutFile } from './lib/doorway-cull-ab-session.ts';
import { loadScenario } from './lib/perf-scenario.ts';

export const SLOT_SCRIPT = `(() => {
  const gl = window.__ac.sceneManager.renderer.getContext();
  try { window.acDebug.setDoorwayQuery(false); } catch (e) { /* no hook */ }
  const names = { 0x8c2f: 'ANY_SAMPLES_PASSED', 0x8d6a: 'ANY_SAMPLES_PASSED_CONSERVATIVE' };
  const T = [gl.ANY_SAMPLES_PASSED, gl.ANY_SAMPLES_PASSED_CONSERVATIVE];
  const drain = () => { let n = 0; while (gl.getError() !== gl.NO_ERROR && n++ < 20); };
  const cur = (t) => { const q = gl.getQuery(t, gl.CURRENT_QUERY); return q ? 'a query' : null; };
  const row = (first, second) => {
    drain(); const q1 = gl.createQuery(), q2 = gl.createQuery();
    gl.beginQuery(first, q1); const e1 = gl.getError();
    const c1 = [cur(T[0]), cur(T[1])];
    let e2 = null, c2 = null;
    if (second !== null) { gl.beginQuery(second, q2); e2 = gl.getError(); c2 = [cur(T[0]), cur(T[1])]; }
    const endErr = [];
    for (const t of T) { gl.endQuery(t); endErr.push(gl.getError()); }
    gl.deleteQuery(q1); gl.deleteQuery(q2); drain();
    const en = (e) => e === null ? null : e === gl.NO_ERROR ? 'NO_ERROR' : e === gl.INVALID_OPERATION ? 'INVALID_OPERATION' : '0x' + e.toString(16);
    return { first: names[first], second: second === null ? null : names[second], errAfterFirstBegin: en(e1), currentAfterFirst: { [names[T[0]]]: c1[0], [names[T[1]]]: c1[1] }, errAfterSecondBegin: en(e2), currentAfterSecond: c2 && { [names[T[0]]]: c2[0], [names[T[1]]]: c2[1] }, endErrors: endErr.map(en) };
  };
  const rows = [row(T[1], null), row(T[0], null), row(T[1], T[0]), row(T[0], T[1])];
  const controlOk = rows[0].errAfterFirstBegin === 'NO_ERROR' && rows[1].errAfterFirstBegin === 'NO_ERROR' && rows[0].currentAfterFirst.ANY_SAMPLES_PASSED_CONSERVATIVE === 'a query' && rows[1].currentAfterFirst.ANY_SAMPLES_PASSED === 'a query';
  const shared = rows[2].errAfterSecondBegin !== 'NO_ERROR' && rows[3].errAfterSecondBegin !== 'NO_ERROR';
  return { renderer: gl.getParameter(gl.RENDERER), version: gl.getParameter(gl.VERSION), controlOk, shared, rows };
})()`;

if (import.meta.url === `file://${process.argv[1]}`) {
  const sc = loadScenario(process.env.SCENARIO ?? 'town-40fps');
  const { browser, page } = await enterWorld({ gpu: true, attach: sessionArgs().attach, timeoutMs: 420000, url: pinnedSessionUrl(sc) });
  let code = 0;
  try {
    const res = await page.evaluate(SLOT_SCRIPT) as { controlOk: boolean; shared: boolean; rows: unknown[] };
    const file = probeOutFile({ stamp: new Date().toISOString().replace(/[:.]/g, '-'), tag: 'occlusion-slot' });
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(res, null, 1));
    console.log(`[slot] control ${res.controlOk ? 'ok' : 'FAILED'}; shared-slot: ${res.shared ? 'yes' : 'no'}`);
    for (const r of res.rows) console.log(`[slot] ${JSON.stringify(r)}`);
    console.log(`[slot] wrote ${file}`);
    if (!res.controlOk) code = 1;
  } finally { await browser.close(); }
  process.exit(code);
}

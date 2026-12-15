/**
 * The acgl2 pick live check (P5, extended by the picking unit): in the real client, click-select an NPC (a creature) and a world object (a non-creature), and report what got selected.
 * acgl2 is the only pick (three's object raycast is deleted) and the mouse ray is unprojected through the camera record (there is no three camera), so a click that selects the intended
 * object proves the host's find (`acgl2FindUnderRay`) answers from acgl2's drawn parts along the record's ray. The same run then checks, against the same intended guids:
 * the hover find (`acDebug.hoverFound`, after a real mouse move onto the object), a double-click on a door / portal / gate object when one is on screen (the use gesture selects the found
 * object before it sends the use, so `getTarget` is the expected guid), and the own-body line of sight (`acDebug.ownBodyPickProbe`: the ray from the camera to the player's chest).
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-pick-live.ts --scenario eastham-square [--tries 8]
 *
 * Method: teleport to the scenario's spot (the census's own goto), wait for acgl2 to be built and the feed to fill, list the live server objects that are on screen (acDebug.getObjects
 * and acDebug.screenPosOf: the host's own records, no player objects), then for the nearest candidates of each class move the real mouse to the object's screen point, click, and read
 * acDebug.getTarget(). The first click of a class that selects the intended guid is its pass; an object another object stands in front of may select that one instead, which is
 * reported (`other`), not failed, as long as some candidate of the class selects its own guid.
 *
 * Output: one `PICK_LIVE` line per click (guids in hex, names are in-game content; player objects are never candidates) and the verdict lines `PICK_NPC` / `PICK_OBJECT` / `PICK_VERDICT`.
 * No account, URL or credential is printed. Exit: 0 both classes selected their own object, 4 a class never did, 3 a control failed (acgl2 off, no candidates).
 */
import { ItemType, ObjectDescriptionFlag } from '@ac/shared';
import type { Page } from 'playwright';
import { defaultDeps } from './perf-ablate.ts';
import { prebuildAcgl2 } from './perf-pixel-twin.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';
import { redactAll } from './lib/acgl2-verify-redact.ts';

function arg(name: string, dflt: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : dflt;
}

interface Cand { guid: number; name: string; creature: boolean; x: number; y: number; dist: number }

/** The live non-player server objects whose chest point projects into the middle of the view, nearest to the camera first. */
const candidatesJs = (creature: number, player: number): string => `(() => {
  const dbg = window.acDebug, cam = window.__ac.sceneManager.cameraRecord.pos;
  const w = innerWidth, h = innerHeight, out = [];
  for (const o of dbg.getObjects()) {
    if ((o.objectDescFlags & ${player}) !== 0) continue;
    const p = dbg.screenPosOf(o.guid);
    if (!p || p.x < w * 0.15 || p.x > w * 0.85 || p.y < h * 0.2 || p.y > h * 0.75) continue;
    const d = o.pos ? Math.hypot(o.pos.x - cam[0], o.pos.y - cam[1], o.pos.z - cam[2]) : 1e9;
    out.push({ guid: o.guid, name: o.name, creature: (o.type & ${creature}) !== 0, x: p.x, y: p.y, dist: +d.toFixed(2) });
  }
  out.sort((a, b) => a.dist - b.dist);
  return out;
})()`;

const DOORISH = /door|portal|gate|archway|entrance/i;
const hex = (g: number | null): string => (g === null || g === 0 ? 'none' : (g >>> 0).toString(16));

async function main(): Promise<number> {
  const scenarioName = arg('scenario', 'eastham-square');
  const tries = Number(arg('tries', '8'));
  const log = (s: string): void => { console.error(redactAll(s)); };
  const deps = defaultDeps(log, { argv: process.argv.slice(2), attended: false });
  const scenario = deps.loadScenario(scenarioName);
  return deps.runLive(async () => {
    let session: Awaited<ReturnType<typeof deps.openSession>> | null = null;
    try {
      session = await deps.openSession(scenario);
      const page = session.page;
      const raw = session.rawPage as Page | undefined;
      if (!raw) { log('[pick-live] no Playwright page behind the session (the Firefox lane has no mouse here)'); return 3; }
      const went = await deps.goto(page, scenario);
      if (!went.arrived || !went.report || !went.report.held) { log(`[pick-live] ${scenarioName}: ${gotoFailureText(went)}`); return 3; }
      await page.waitForTimeout(8000);
      const built = await prebuildAcgl2(page, log);
      if (built !== 'built') { log('[pick-live] acgl2 not built'); return 3; }
      await page.waitForTimeout(4000);
      const cands = await page.evaluate(candidatesJs(ItemType.Creature as number, ObjectDescriptionFlag.Player as number)) as Cand[];
      const npcs = cands.filter((c) => c.creature).slice(0, tries), objs = cands.filter((c) => !c.creature).slice(0, tries);
      console.log(`PICK_LIVE candidates: ${cands.length} on screen, ${npcs.length} creatures and ${objs.length} objects to try`);
      if (npcs.length === 0 || objs.length === 0) { log('[pick-live] a class has no candidate on screen: nothing to click'); return 3; }
      const nameOf = async (g: number): Promise<string> => (await page.evaluate(`(() => { const o = window.acDebug.getObjects().find((x) => x.guid === ${g}); return o ? o.name : ''; })()`)) as string;
      const results: Record<'NPC' | 'OBJECT', { passed: Cand | null; clicks: number }> = { NPC: { passed: null, clicks: 0 }, OBJECT: { passed: null, clicks: 0 } };
      let prev = 0;
      for (const kind of ['NPC', 'OBJECT'] as const) {
        for (const c of kind === 'NPC' ? npcs : objs) {
          // The object may have moved since the list was read: ask for its point again.
          const at = await page.evaluate(`window.acDebug.screenPosOf(${c.guid})`) as { x: number; y: number } | null;
          if (!at) continue;
          await raw.mouse.move(at.x, at.y);
          await page.waitForTimeout(300);
          await raw.mouse.click(at.x, at.y);
          await page.waitForTimeout(600);
          const sel = (await page.evaluate('window.acDebug.getTarget()')) as number | null;
          results[kind].clicks++;
          const selName = sel ? await nameOf(sel) : '';
          const match = sel === c.guid;
          console.log(`PICK_LIVE ${kind} click ${results[kind].clicks}: intended ${hex(c.guid)} "${c.name}" at (${Math.round(at.x)},${Math.round(at.y)}) -> selected ${hex(sel)} "${selName}" ${match ? 'MATCH' : sel && sel !== prev ? 'other' : 'none'}`);
          if (sel) prev = sel;
          if (match) { results[kind].passed = c; break; }
        }
      }
      // Hover: a real mouse move onto an object that a click already selected; the per-frame find names it.
      const hoverOf = async (c: Cand): Promise<number> => {
        const at = await page.evaluate(`window.acDebug.screenPosOf(${c.guid})`) as { x: number; y: number } | null;
        if (!at) return -1;
        await raw.mouse.move(at.x - 40, at.y - 40); // off the object first: a move onto it is a change of the found object
        await page.waitForTimeout(300);
        await raw.mouse.move(at.x, at.y);
        await page.waitForTimeout(700);
        return (await page.evaluate('window.acDebug.hoverFound()')) as number;
      };
      let hoverOk = true;
      for (const kind of ['NPC', 'OBJECT'] as const) {
        const c = results[kind].passed;
        if (!c) continue;
        const got = await hoverOf(c);
        const ok = got === c.guid;
        hoverOk = hoverOk && ok;
        console.log(`PICK_HOVER ${kind} ${ok ? 'PASS' : 'FAIL'}: intended ${hex(c.guid)} "${c.name}" hover find ${hex(got < 0 ? null : got)}`);
      }
      // Line of sight: the ray from the camera to the player's chest, through the camera record, finds the own body (id 0) no farther than the chest.
      const los = (await page.evaluate('window.acDebug.ownBodyPickProbe()')) as { distance: number; id: number; toChest: number } | null;
      const losOk = !!los && los.id === 0 && los.distance > 0 && los.distance <= los.toChest + 0.5;
      console.log(`PICK_LOS ${losOk ? 'PASS' : 'FAIL'}: ${los ? `own body at ${los.distance.toFixed(2)} m, chest at ${los.toChest.toFixed(2)} m, id ${los.id}` : 'no own-body find (model not drawn, or the ray missed it)'}`);
      // Use: double-click a door / portal when one is on screen (target selection happens before the use is sent).
      const doorish = objs.filter((c) => DOORISH.test(c.name));
      // The door's own pixels: scan a box around its centre point with the mouse find (acDebug.findAt, no mouse event) and keep the points whose find IS the door; aim at the match nearest their centroid.
      // Then the gesture proper: a real mouse move there (the hover find must name the door), a real double-click, and the wire send ("Sent Use (0x0036) for entity 0x<guid>") read off the page console.
      const sent: number[] = [];
      raw.on('console', (m) => { const r = /Sent Use \(0x0036\) for entity 0x([0-9a-f]+)/i.exec(m.text()); if (r) sent.push(parseInt(r[1], 16)); });
      let useOk = false, useTried = 0;
      for (const c of doorish.slice(0, 8)) {
        const at = await page.evaluate(`window.acDebug.screenPosOf(${c.guid})`) as { x: number; y: number } | null;
        if (!at) continue;
        const pts = (await page.evaluate(`(() => { const out = []; const W = window.innerWidth, H = window.innerHeight; for (let y = ${at.y} - 160; y <= ${at.y} + 160; y += 8) for (let x = ${at.x} - 160; x <= ${at.x} + 160; x += 8) { if (x < 2 || y < 2 || x > W - 2 || y > H - 2) continue; if (window.acDebug.findAt(x, y) === ${c.guid}) out.push([x, y]); } return out; })()`)) as Array<[number, number]>;
        if (pts.length === 0) { console.log(`PICK_USE door ${hex(c.guid)} "${c.name}": no point in the 320 px box around ${Math.round(at.x)},${Math.round(at.y)} finds it (hidden or off screen); next`); continue; }
        const cx = pts.reduce((t, q) => t + q[0], 0) / pts.length, cy = pts.reduce((t, q) => t + q[1], 0) / pts.length;
        const [px, py] = pts.reduce((best, q) => (Math.hypot(q[0] - cx, q[1] - cy) < Math.hypot(best[0] - cx, best[1] - cy) ? q : best), pts[0]);
        await raw.mouse.move(px - 30, py - 30);
        await page.waitForTimeout(300);
        await raw.mouse.move(px, py);
        await page.waitForTimeout(700);
        const hov = (await page.evaluate('window.acDebug.hoverFound()')) as number;
        sent.length = 0;
        await raw.mouse.dblclick(px, py);
        await page.waitForTimeout(1500);
        const sel = (await page.evaluate('window.acDebug.getTarget()')) as number | null;
        useTried++;
        const wire = sent.includes(c.guid);
        console.log(`PICK_USE door ${hex(c.guid)} "${c.name}": ${pts.length} finding points, aimed (${Math.round(px)},${Math.round(py)}); hover find ${hex(hov)} ${hov === c.guid ? 'OK' : 'WRONG'}; selected ${hex(sel)} ${sel === c.guid ? 'OK' : 'WRONG'}; Use sent for ${sent.map(hex).join(',') || 'nothing'} ${wire ? 'OK' : 'MISSING'}`);
        if (hov === c.guid && sel === c.guid && wire) { useOk = true; break; }
      }
      console.log(`PICK_USE ${useTried === 0 ? 'SKIPPED: no door, portal or gate had a point that finds it' : useOk ? 'PASS: the hover find, the selection and the wire Use all named the same door' : 'FAIL: a door point was found but the gesture did not carry it through'}`);
      if (useTried === 0) useOk = false; // a stage that tried nothing proves nothing: not a pass
      const npcOk = results.NPC.passed !== null, objOk = results.OBJECT.passed !== null;
      console.log(`PICK_NPC ${npcOk ? 'PASS' : 'FAIL'}: ${npcOk ? `selected ${hex(results.NPC.passed!.guid)} "${results.NPC.passed!.name}"` : 'no creature selected its own guid'} after ${results.NPC.clicks} click(s)`);
      console.log(`PICK_OBJECT ${objOk ? 'PASS' : 'FAIL'}: ${objOk ? `selected ${hex(results.OBJECT.passed!.guid)} "${results.OBJECT.passed!.name}"` : 'no object selected its own guid'} after ${results.OBJECT.clicks} click(s)`);
      const all = npcOk && objOk && hoverOk && useOk && losOk;
      console.log(`PICK_VERDICT ${all ? 'PASS' : 'FAIL'}`);
      return all ? 0 : 4;
    } finally {
      try { await session?.close(); } finally { await deps.closeOwnPages(); }
    }
  });
}

void main().catch((e: unknown) => { console.error(`[pick-live] ${redactAll((e as Error).stack ?? String(e))}`); return 1; }).then(async (code) => {
  const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
  await exitAfterClosingOwnPages(code);
});

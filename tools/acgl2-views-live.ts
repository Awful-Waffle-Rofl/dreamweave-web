/**
 * acgl2-views-live - the live check for the creature views (C10): the paperdoll, an examined creature, self-examine and the barber, each drawn by acgl2's creature
 * views and nothing else. Screenshots go to <out>/ (default verification/acgl2-views); each view's canvas is also read back for a non-blank check, so a blank
 * view is a failure, not a pretty picture. After the self-examine it wields an item (an ObjDescEvent) with the window open and reads the portrait again.
 *
 * Run it through the sim queue (it serves its own Vite page): see tools/acgl2-live-twin.sh, which sets AC_BASE:
 *   sim submit --class batch --no-page --account simb01 --mem 5 --budget 25m --source worktree:<path> --pull verification/acgl2-views --label c10-views-live \
 *     -- bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-views-live.ts
 * Needs an account with @-command access (@create, @barbershop). Usage: npx tsx tools/acgl2-views-live.ts [--out dir] [--scenario eastham-square]
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { Page } from 'playwright';
import { adminCommand, enterWorld, gameUrl, sessionArgs, shot, withParams } from './lib/game-session.ts';

const outIdx = process.argv.indexOf('--out');
const OUT = outIdx >= 0 ? process.argv[outIdx + 1] : 'verification/acgl2-views';
const results: Record<string, unknown> = {};

/** Non-transparent pixel count of every canvas matching `selector` (the view canvases are read back into 2D canvases). */
const inkOf = (page: Page, selector: string): Promise<number[]> => page.evaluate(`(() => {
  const out = [];
  for (const c of document.querySelectorAll(${JSON.stringify(selector)})) {
    const ctx = c.getContext('2d'); if (!ctx || !c.width || !c.height) { out.push(0); continue; }
    const d = ctx.getImageData(0, 0, c.width, c.height).data; let n = 0;
    for (let i = 3; i < d.length; i += 4) if (d[i] > 0) n++;
    out.push(n);
  }
  return out;
})()`) as Promise<number[]>;

const views = (page: Page): Promise<unknown> => page.evaluate(`(() => { const v = window.__ac && window.__ac.acgl2CreatureViews; return v ? 'present' : 'absent'; })()`);

/** The window's state, for a log line that says why an attempt did not open it. */
const examineState = (page: Page): Promise<unknown> => page.evaluate(`(() => { const u = window.__ac.gameUI, a = document.activeElement;
  return { open: !!u.examinePanelHandle, cur: u.examineCurrentGuid, page: u.examineCurrentPage, selected: (u.hudState && u.hudState.target && u.hudState.target.id) ?? null, focus: a ? a.tagName + (a.id ? '#' + a.id : '') : null }; })()`);

/**
 * Open the examination window on `guid` and wait for its figure: close any window first (closing keeps the old guid, so "the guid matches" alone proves nothing, the window must be open),
 * then try, in order, select + the E key, a right-click on the object's screen position, and select + E again (for the own guid the right-click goes first: the local player is no ServerObject, so select cannot reach it). Each failed attempt logs the window state to `results.examineAttempts`.
 */
async function examineFigure(page: Page, guid: number, label: string): Promise<boolean> {
  const log = ((results.examineAttempts as unknown[] | undefined) ??= []) as unknown[];
  const shown = (): Promise<boolean> => page.evaluate(`window.__ac.gameUI.isExaminingFigure(${guid})`) as Promise<boolean>;
  const selfGuid = await page.evaluate(`window.__ac.charGuid`) as number;
  const selectE: [string, () => Promise<void>] = ['select+E', async () => { await page.evaluate(`window.acDebug.select(${guid})`); await page.keyboard.press('e'); }];
  const rightClick: [string, () => Promise<void>] = ['right-click', async () => {
      const at = await page.evaluate(`window.acDebug.screenPosOf(${guid})`) as { x: number; y: number } | null;
      ((results.examineClickAt ??= {}) as Record<string, unknown>)[String(guid)] = at;
      if (at) { await page.mouse.move(at.x, at.y); await page.mouse.down({ button: 'right' }); await page.mouse.up({ button: 'right' }); }
  }];
  const attempts: Array<[string, () => Promise<void>]> = [
    // acDebug.select only knows ServerObjects, and the local player is none: for the own guid it selects nothing and E would examine whatever was selected before (the cause of
    // the earlier flake: the window opened on the previous creature). The own avatar is reached by a right-click on its chest (acDebug.screenPosOf).
    ...(guid === selfGuid ? [rightClick, selectE] : [selectE, rightClick]),
    ['select+E again', async () => { await page.evaluate(`window.acDebug.select(${guid})`); await page.waitForTimeout(500); await page.keyboard.press('e'); }],
  ];
  for (const [name, act] of attempts) {
    await page.evaluate(`window.__ac.gameUI.hideExaminePanel && window.__ac.gameUI.hideExaminePanel()`);
    await page.waitForTimeout(500);
    await act();
    for (let i = 0; i < 12 && !(await shown()); i++) await page.waitForTimeout(500);
    if (await shown()) { log.push({ label, attempt: name, ok: true }); return true; }
    log.push({ label, attempt: name, ok: false, state: await examineState(page) });
  }
  return false;
}

async function world(): Promise<void> {
  const s = await enterWorld({ url: withParams(gameUrl({ cb: 'c10-views' }), [['acgl2', '1']]), settleMs: 6000, ...sessionArgs(), gpu: true });
  const page = s.page;
  // `--scenario <name>`: stand where a perf-lab scenario stands (its `teleport`), so the creatures around are the scenario's.
  const scIdx = process.argv.indexOf('--scenario');
  if (scIdx >= 0) {
    if (!/^[\w-]+$/.test(process.argv[scIdx + 1] ?? '')) throw new Error('--scenario takes a perf-lab scenario name (letters, digits, - and _)');
    const sc = JSON.parse(readFileSync(`perf-lab/scenarios/${process.argv[scIdx + 1]}.json`, 'utf8')) as { teleport?: string };
    if (sc.teleport) { await adminCommand(page, sc.teleport); await page.waitForTimeout(6000); results.scenario = process.argv[scIdx + 1]; }
  }
  results.views = await views(page);
  await page.waitForTimeout(3000);

  // Paperdoll probe: what the seam is asked and what it answers (wraps are installed before the panel opens).
  await page.evaluate(`(() => { const ui = window.__ac.gameUI; const h = ui.uiHost; const log = (window.__pdProbe = { opens: [], figure: [], views: !!h.creatureViews });
    const v = h.creatureViews; if (v && !v.__w) { const o = v.open.bind(v); v.open = (k) => { const r = o(k); log.opens.push(k + ':' + (r === null ? 'null' : 'view')); return r; }; v.__w = 1; }
    const f = h.paperdollFigure; if (f && !f.__w) { const w = () => { const r = f(); log.figure.push(r === null ? 'null' : 'ok'); return r; }; w.__w = 1; h.paperdollFigure = w; } })()`);
  // Paperdoll: the inventory panel's figure.
  await page.evaluate(`(() => { const ui = window.__ac.gameUI; if (!ui.inventoryVisible) ui.toggleInventory(); ui.inventorySlotsView = false; ui.renderInventoryPanel(); })()`);
  await page.waitForTimeout(4000);
  results.paperdollProbe = await page.evaluate(`(() => { const ui = window.__ac.gameUI; const p = window.__pdProbe; let fr = 'no-poser';
    try { const fs = ui.paperdollPoser ? ui.paperdollPoser.framesFor(ui.paperdollHeritage) : null; fr = fs ? 'frames:' + fs.length : (ui.paperdollPoser ? 'null' : 'no-poser'); } catch (e) { fr = 'throw ' + e; }
    let shown = null; try { const sh = ui.inventoryShownEquipSlots(); shown = { bodySlots: sh.bodySlots, body: sh.body.length, flank: sh.flank.length }; } catch (e) { shown = 'throw ' + e; }
    const pe = ui.paperdollPortraitEl || (() => { const d = document.createElement('div'); d.style.cssText = 'position:fixed;left:300px;top:200px;width:224px;height:214px;background:#223;z-index:99999'; document.body.appendChild(d); return d; })(); const el = document.querySelector('[data-element-id="0x100001d5"]');
    let direct = 'skipped'; try { if (pe) { ui.renderPaperdollToElement(pe, 224, 214); direct = 'called'; } } catch (e) { direct = 'throw ' + e; }
    return { ...p, shown, portraitEl: !!pe, vpEl: !!el, direct, afterDirect: { opens: p.opens.slice(), figure: p.figure.slice(), canvases: document.querySelectorAll('canvas[data-paperdoll-portrait]').length, ink: (() => { const c = pe.querySelector('canvas'); if (!c) return -1; const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; let n = 0; for (let i = 3; i < d.length; i += 4) if (d[i] > 0) n++; return n; })() }, framesFor: fr, heritage: ui.paperdollHeritage, hasModel: ui.uiHost.playerFigure() > 0, setupId: window.__ac.playerSetupId ?? null }; })()`);

  // Examine: a spawned creature, right-clicked.
  await adminCommand(page, '@create 19257');
  await page.waitForTimeout(4000);
  const target = await page.evaluate(`(() => { const cs = window.acDebug.collisionState(); const out = [];
    for (const o of window.__ac.serverObjectManager.objects.values()) { if (!(o.itemType & 0x10) || !(o.record && o.record.geometry) || o.guid === window.__ac.charGuid) continue;
      const at = window.acDebug.screenPosOf(o.guid); if (!at || at.x < 20 || at.x > 1200 || at.y < 60 || at.y > 640) continue;
      out.push({ guid: o.guid, name: o.name, d: Math.hypot(o.worldX - cs.x, o.worldZ - cs.z), at }); }
    out.sort((a, b) => a.d - b.d); return out[0] || null; })()`) as { guid: number; name: string; at: { x: number; y: number } } | null;
  results.examineTarget = target ? target.name : null;
  if (target) {
    await examineFigure(page, target.guid, 'creature');
    results.examineGuid = { cur: await page.evaluate(`window.__ac.gameUI.isExaminingFigure(${target.guid}) ? ${target.guid} : null`), target: target.guid };
    results.examineInk = await inkOf(page, 'canvas.ac-examine-preview');
    await shot(page, `${OUT}/2-examine.png`);
  }

  results.paperdollInk = [(results.paperdollProbe as { afterDirect: { ink: number } }).afterDirect.ink];
  await shot(page, `${OUT}/1-paperdoll.png`);

  // Self-examine: the same helper on the character's own guid (it closes the creature's window first).
  await examineFigure(page, await page.evaluate(`window.__ac.charGuid`) as number, 'self');
  results.selfExamineInk = await inkOf(page, 'canvas.ac-examine-preview');
  results.selfExamineGuid = await page.evaluate(`(() => { const u = window.__ac.gameUI; return { cur: u.isExaminingFigure(window.__ac.charGuid) ? window.__ac.charGuid : null, self: window.__ac.charGuid }; })()`);
  await shot(page, `${OUT}/2b-self-examine.png`);

  // Equip while the self-examine window is open (C1b-2b): the wield is an ObjDescEvent that changes the own look. The portrait is redrawn through GameUI.redrawExaminePreview (the
  // call the host makes when a figure's mesh is replaced) and must still draw: its box is read from the Setup at that moment, not from a clone made earlier. Gated on the window
  // still being open on the own guid, so a closed window cannot pass as "drawn".
  const charGuid = await page.evaluate(`window.__ac.charGuid`) as number;
  results.selfExamineInkBeforeEquip = results.selfExamineInk;
  await adminCommand(page, '@ci 25638');
  await page.waitForTimeout(3500);
  results.equipWielded = await page.evaluate(`window.acDebug.wieldByName('Leather Vest')`);
  await page.waitForTimeout(5000);
  results.equipWindowOpen = await page.evaluate(`window.__ac.gameUI.isExaminingFigure(${charGuid})`);
  results.equipRedrawn = results.equipWindowOpen ? await page.evaluate(`window.__ac.gameUI.redrawExaminePreview(${charGuid})`) : false;
  await page.waitForTimeout(1500);
  results.selfExamineInkAfterEquip = await inkOf(page, 'canvas.ac-examine-preview');
  await shot(page, `${OUT}/2c-self-examine-equipped.png`);

  // Barber.
  await adminCommand(page, '@barbershop');
  await page.waitForTimeout(5000);
  results.barberOpen = await page.evaluate(`!!document.querySelector('[data-element-id="0x10000599"]')`);
  results.barberInk = await inkOf(page, 'canvas[data-barber-view]');
  await shot(page, `${OUT}/3-barber.png`);
  await adminCommand(page, '@smite all');
  await s.browser.close();
}

async function main(): Promise<void> {
  mkdirSync(OUT, { recursive: true });
  await world();
  writeFileSync(`${OUT}/result.json`, JSON.stringify(results, null, 2));
  console.log(JSON.stringify(results));
  const blank = ['paperdollInk', 'examineInk', 'selfExamineInk'].filter((k) => !Array.isArray(results[k]) || !(results[k] as number[]).some((n) => n > 0));
  const g = results.selfExamineGuid as { cur: number; self: number } | undefined;
  const eg = results.examineGuid as { cur: number | null; target: number } | undefined;
  const examineOk = !!eg && eg.cur === eg.target; // the creature examine really examined the creature, not the avatar
  const selfOk = !!g && g.self !== undefined && g.cur === g.self; // the self-examine really examined the local player
  const afterEquip = results.equipWindowOpen === true && results.equipRedrawn === true && Array.isArray(results.selfExamineInkAfterEquip) && (results.selfExamineInkAfterEquip as number[]).some((n) => n > 0);
  const barberInk = Array.isArray(results.barberInk) && (results.barberInk as number[]).some((n) => n > 0);
  if (blank.length > 0 || !results.barberOpen || !barberInk || !selfOk || !afterEquip || !examineOk) {
    console.error('blank or missing:', blank.join(','), results.barberOpen ? '' : 'barber-closed', barberInk ? '' : 'barber-blank', selfOk ? '' : 'self-examine-target', afterEquip ? '' : 'self-examine-not-drawn-after-equip', examineOk ? '' : 'examine-target');
    process.exit(4);
  }
}
main().catch((e) => { console.error(e); process.exit(1); });

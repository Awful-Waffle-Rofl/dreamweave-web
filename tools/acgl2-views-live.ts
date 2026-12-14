/**
 * acgl2-views-live - the live check for the creature views (C10): the paperdoll, an examined creature, the barber and chargen, each drawn by acgl2's creature
 * views and nothing else. Screenshots go to <out>/ (default verification/acgl2-views); each view's canvas is also read back for a non-blank check, so a blank
 * view is a failure, not a pretty picture.
 *
 * Run it through the sim queue (it serves its own Vite page): see tools/acgl2-live-twin.sh, which sets AC_BASE:
 *   sim submit --class batch --no-page --account simb01 --mem 5 --budget 25m --source worktree:<path> --pull verification/acgl2-views --label c10-views-live \
 *     -- bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-views-live.ts
 * Needs an account with @-command access (@create, @barbershop). Usage: npx tsx tools/acgl2-views-live.ts [--out dir]
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import type { Page } from 'playwright';
import { adminCommand, enterWorld, gameUrl, openSession, sessionArgs, shot, waitForCharSelect, withParams } from './lib/game-session.ts';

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

async function world(): Promise<void> {
  const s = await enterWorld({ url: withParams(gameUrl({ cb: 'c10-views' }), [['acgl2', '1']]), settleMs: 6000, ...sessionArgs(), gpu: true });
  const page = s.page;
  results.views = await views(page);
  await page.waitForTimeout(3000);

  // Paperdoll: the inventory panel's figure.
  await page.evaluate(`(() => { const ui = window.__ac.gameUI; if (!ui.inventoryVisible) ui.toggleInventory(); })()`);
  await page.waitForTimeout(4000);
  results.paperdollInk = await inkOf(page, 'canvas[data-paperdoll-portrait]');
  await shot(page, `${OUT}/1-paperdoll.png`);

  // Examine: a spawned creature, right-clicked.
  await adminCommand(page, '@create 19257');
  await page.waitForTimeout(4000);
  const target = await page.evaluate(`(() => { const cs = window.acDebug.collisionState(); const out = [];
    for (const o of window.__ac.serverObjectManager.objects.values()) { if (!(o.itemType & 0x10) || !o.mesh || o.guid === window.__ac.charGuid) continue;
      const at = window.acDebug.screenPosOf(o.guid); if (!at || at.x < 20 || at.x > 1200 || at.y < 60 || at.y > 640) continue;
      out.push({ guid: o.guid, name: o.name, d: Math.hypot(o.worldX - cs.x, o.worldZ - cs.z), at }); }
    out.sort((a, b) => a.d - b.d); return out[0] || null; })()`) as { guid: number; name: string; at: { x: number; y: number } } | null;
  results.examineTarget = target ? target.name : null;
  if (target) {
    await page.mouse.move(target.at.x, target.at.y);
    await page.mouse.down({ button: 'right' });
    await page.mouse.up({ button: 'right' });
    await page.waitForTimeout(3500);
    results.examineInk = await inkOf(page, 'canvas.ac-examine-preview');
    await shot(page, `${OUT}/2-examine.png`);
  }

  // Barber.
  await adminCommand(page, '@barbershop');
  await page.waitForTimeout(5000);
  results.barberOpen = await page.evaluate(`!!document.querySelector('[data-element-id="0x10000599"]')`);
  await shot(page, `${OUT}/3-barber.png`);
  await adminCommand(page, '@smite all');
  await s.browser.close();
}

async function chargen(): Promise<void> {
  const { browser, page } = await openSession({ clean: true, ...sessionArgs(), gpu: true, viewport: { width: 1280, height: 800 } });
  await page.goto(withParams(gameUrl({ autoenter: false, cb: 'c10-chargen' }), [['acgl2', '1']]), { waitUntil: 'domcontentloaded' });
  await waitForCharSelect(page, { timeoutMs: 240_000, pollMs: 1000, reloadEveryMs: 0 });
  await page.waitForTimeout(2000);
  await page.evaluate(`window.__ac.gameUI.showCharacterCreate()`);
  await page.waitForTimeout(1500);
  // Appearance page (the 3D view 0x100003bb), then the summary page.
  await page.evaluate(`(() => { const ui = window.__ac.gameUI; ui.wizard.setProgressState(3); ui.renderCharacterCreate(); })()`);
  await page.waitForTimeout(5000);
  results.chargenAppearanceInk = await inkOf(page, 'canvas.chargen-preview-canvas');
  await shot(page, `${OUT}/4-chargen-appearance.png`);
  await browser.close();
}

async function main(): Promise<void> {
  mkdirSync(OUT, { recursive: true });
  await world();
  try { await chargen(); } catch (e) { results.chargenError = String(e); }
  writeFileSync(`${OUT}/result.json`, JSON.stringify(results, null, 2));
  console.log(JSON.stringify(results));
  const blank = ['paperdollInk', 'examineInk', 'chargenAppearanceInk'].filter((k) => !Array.isArray(results[k]) || !(results[k] as number[]).some((n) => n > 0));
  if (blank.length > 0 || !results.barberOpen) { console.error('blank or missing:', blank.join(','), results.barberOpen ? '' : 'barber'); process.exit(4); }
}
main().catch((e) => { console.error(e); process.exit(1); });

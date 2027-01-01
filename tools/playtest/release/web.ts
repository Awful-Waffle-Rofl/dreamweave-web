/**
 * Release check, web client cases (B-*): the helpers that read and drive the page's DOM. Everything goes through ClientPort.evaluate, so a
 * click is the element's own click and a hover is a mouse event at the element's centre. Game text is drawn on canvases, so `hookText`
 * stamps each drawn canvas with its text (`data-rc-text`) and `visibleTexts` reads them back. The pure rules (names, amounts, order) are at
 * the top and have their own test (tests/verify-release-check-web.ts).
 */
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { REPO } from '../../lib/game-session.ts';
import { Blocked, type CaseClients, type CaseContext, type ReleaseClient } from './lib.ts';
import { teleloc } from './cases/common.ts';

// ── pure rules ──

/** How often `word` stands in `text`. */
export const countOf = (text: string, word: string): number => (word ? text.split(word).length - 1 : 0);

/** The name a material item must show: the material in front, and no second copy of it. */
export function materialName(raw: string, material: string): string {
  const rest = raw.includes(material) ? raw.split(material).join('').trim() : raw;
  return `${material} ${rest}`;
}

/** Why `shown` (a label or tooltip holding the name) breaks the rule, or null. */
export function materialNameProblem(shown: string, raw: string, material: string): string | null {
  const want = materialName(raw, material);
  if (!shown.includes(want)) return `does not read "${want}"`;
  return countOf(shown, material) === 1 ? null : `names "${material}" ${countOf(shown, material)} times`;
}

/** The number a Quest List amount line shows ("up to 1.2M XP", "3 stamps", "under 0.1 MMD"), or null. */
export function amountValue(text: string | null): number | null {
  if (!text) return null;
  const m = /([\d][\d,]*(?:\.\d+)?)\s*([KM])?\s*(XP|luminance|stamps?|MMDs?)/.exec(text);
  if (!m) return null;
  const n = Number(m[1]!.replace(/,/g, '')) * (m[2] === 'M' ? 1e6 : m[2] === 'K' ? 1e3 : 1);
  return /^under /.test(text) ? n / 2 : n;
}

/** Why a section is not "numbered rows first, highest first", or null. */
export function orderProblem(values: ReadonlyArray<number | null>): string | null {
  for (let i = 1; i < values.length; i++) {
    const a = values[i - 1]!, b = values[i]!;
    if (b === null) continue;
    if (a === null) return `row ${i + 1} has ${b} below a row with no number`;
    if (b > a) return `row ${i + 1} has ${b} below ${a}`;
  }
  return null;
}

/** Section ids of the Quest List, top to bottom. */
export const SECTION_ORDER = ['progress', 'readyAgain', 'onCooldown', 'complete', 'unavailable', 'notStarted'] as const;

/** True when `seen` keeps the order of SECTION_ORDER (a section with no rows is not listed). */
export function inSectionOrder(seen: readonly string[]): boolean {
  const at = seen.map((s) => (SECTION_ORDER as readonly string[]).indexOf(s));
  return at.every((v, i) => v >= 0 && (i === 0 || v > at[i - 1]!));
}

/** The unit each "Order by" choice must put on its rows. */
export const ORDER_UNITS: Readonly<Record<string, RegExp>> = { xp: /\bXP\b/, luminance: /\bluminance\b/, stamps: /\bstamps?\b/, mmds: /\bMMDs?\b/ };

/** Why the sections (cooldowns left out) are not ordered by `order`: no number, another unit, or a row out of order. Null when they are. */
export function orderByProblem(order: string, sections: ReadonlyArray<{ label: string; amounts: ReadonlyArray<string | null> }>): string | null {
  const unit = ORDER_UNITS[order];
  if (!unit) return `no unit known for "${order}"`;
  const numbered = sections.flatMap((s) => s.amounts).filter((a): a is string => amountValue(a) !== null);
  if (numbered.length === 0) return 'no row shows a number';
  const other = numbered.filter((a) => !unit.test(a));
  if (other.length > 0) return `${other.length} of ${numbered.length} numbered rows show another unit, e.g. "${other[0]}"`;
  for (const s of sections) { const p = orderProblem(s.amounts.map(amountValue)); if (p) return `${s.label}: ${p}`; }
  return null;
}

/** Why the Quests window is not showing its kill tasks: the tab body itself must hold a row or the empty line. Null when it does. */
export function killTabProblem(tab: { pressed: string | null; body: string; rows: number }): string | null {
  if (tab.pressed !== 'killTasks') return `the pressed tab is ${tab.pressed ?? 'none'}`;
  return tab.rows > 0 || tab.body.includes('No kill tasks yet.') ? null : `the tab body holds no kill task row and no "No kill tasks yet.": "${tab.body.slice(0, 80)}"`;
}

/** Corpse cells judged by the client's own item list: each item with a material must read with that material in front, once. */
export function corpseNames(
  cells: ReadonlyArray<{ guid: number; text: string }>,
  items: ReadonlyArray<{ guid: number; name: string; materialType?: number }>,
  materials: Readonly<Record<number, string>>,
): { checked: string[]; problems: string[] } {
  const checked: string[] = [], problems: string[] = [];
  for (const cell of cells) {
    const item = items.find((i) => i.guid === cell.guid);
    const material = item?.materialType ? materials[item.materialType] : undefined;
    if (!item || !material || material === 'Unknown') continue;
    checked.push(cell.text);
    const p = materialNameProblem(cell.text, item.name, material);
    if (p) problems.push(`"${cell.text}" ${p}`);
  }
  return { checked, problems };
}

/** The box under a Pins row after Directions: route rows, a note (planning, or why there is none), or nothing. */
export interface RouteBox { note: boolean; text: string; rows: number }
const NO_ROUTE = /No known route|another world|not available here|Target is gone|planner unavailable|You have arrived/;
export function routeVerdict(box: RouteBox | null): { state: 'pass' | 'fail' | 'blocked'; evidence: string } {
  if (!box) return { state: 'blocked', evidence: 'no route box' };
  if (!box.note && box.rows > 0) return { state: 'pass', evidence: `${box.rows} route row(s): ${box.text}` };
  if (box.note && NO_ROUTE.test(box.text)) return { state: 'fail', evidence: `no route: "${box.text}"` };
  return { state: 'blocked', evidence: `no route yet: "${box.text}"` };
}

// ── the page ──

const q = JSON.stringify;

/** Wait until `js` gives a truthy value. */
export const until = <T>(c: ReleaseClient, js: string, ms = 8000): Promise<T | null> => c.waitFor<T>(async () => c.evaluate<T>(js), ms);

/** The element's own click, on the first match (whose text holds `text`, when given). Blocked when there is none. */
export async function click(c: ReleaseClient, selector: string, text?: string): Promise<void> {
  const js = `(() => { const all = [...document.querySelectorAll(${q(selector)})]; const e = all.find((x) => ${text === undefined ? 'true' : `(x.textContent || '').includes(${q(text)})`}); if (!e) return false; e.click(); return true; })()`;
  if (!(await until(c, js))) throw new Blocked(`${c.name}: nothing to click for ${selector}${text === undefined ? '' : ` "${text}"`}`);
  await c.sleep(250);
}

/** The keyboard action's own key, as a player presses it. */
export async function press(c: ReleaseClient, action: string): Promise<void> {
  const r = await c.evaluate<{ ok: boolean; message: string }>(`window.__acAgent.press(${q(action)})`);
  if (!r.ok) throw new Blocked(`${c.name}: could not press ${action}: ${r.message}`);
  await c.sleep(600);
}

export const select = async (c: ReleaseClient, guid: number): Promise<void> => {
  await c.evaluate(`window.__acAgent.select(${guid >>> 0})`);
  await c.sleep(900);
};

/** Stamp each canvas the client draws text on with that text. Once per page load. */
export async function hookText(c: ReleaseClient): Promise<void> {
  const ok = await until(c, `(() => {
    if (window.__rcTextHook) return true;
    const r = window.__ac && window.__ac.gameUI && window.__ac.gameUI.fontRenderer;
    if (!r) return false;
    for (let p = Object.getPrototypeOf(r); p && p !== Object.prototype; p = Object.getPrototypeOf(p)) {
      for (const m of ['renderTextToCanvas', 'renderWrappedTextToCanvas', 'renderWrappedRunsToCanvasWithLayout']) {
        if (!Object.prototype.hasOwnProperty.call(p, m)) continue;
        const orig = p[m];
        p[m] = function (text, ...rest) {
          const out = orig.call(this, text, ...rest);
          const cv = out instanceof HTMLCanvasElement ? out : out && out.canvas;
          if (cv) cv.dataset.rcText = Array.isArray(text) ? text.map((t) => t.text).join('') : String(text);
          return out;
        };
      }
    }
    // Titles and readouts are drawn onto a canvas that already exists: renderToCanvas(context, text, ...).
    for (let p = Object.getPrototypeOf(r); p && p !== Object.prototype; p = Object.getPrototypeOf(p)) {
      if (!Object.prototype.hasOwnProperty.call(p, 'renderToCanvas')) continue;
      const draw = p.renderToCanvas;
      p.renderToCanvas = function (ctx, text, ...rest) { if (ctx && ctx.canvas) ctx.canvas.dataset.rcText = String(text); return draw.call(this, ctx, text, ...rest); };
    }
    window.__rcTextHook = true;
    return true;
  })()`);
  if (!ok) throw new Blocked(`${c.name}: the page's text renderer is not reachable`);
}

export interface Seen { text: string; x: number; y: number; w: number; h: number }

/** Every visible drawn or DOM text holding `needle`, the hover tooltip included. */
export const visibleTexts = (c: ReleaseClient, needle: string): Promise<Seen[]> => c.evaluate<Seen[]>(`(() => {
  const out = [];
  const ui = window.__ac && window.__ac.gameUI;
  // The chat repeats item names ("... gives you ..."): the chat windows and the on-screen message box are never the label under test.
  const chats = ui ? [ui.chatContainer, ...(ui.floatyChatInstances || []).map((i) => i.panelEl), document.querySelector('[data-element-id="0x10000048"]')].filter(Boolean) : [];
  for (const e of document.querySelectorAll('canvas[data-rc-text], [data-ac-text], span')) {
    if (chats.some((box) => box.contains(e))) continue;
    const text = e.dataset.rcText || e.dataset.acText || (e.tagName === 'SPAN' && e.childElementCount === 0 ? e.textContent : '') || '';
    if (!text.includes(${q(needle)})) continue;
    const r = e.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0 || (e.checkVisibility && !e.checkVisibility({ visibilityProperty: true, opacityProperty: true }))) continue;
    out.push({ text, x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) });
  }
  return out;
})()`);

/**
 * Point the mouse at the first item cell whose tooltip text holds `needle` and read what then comes up: DreamWeave shows its item card
 * (`.dw-item-popover`) on a cell that has one, else the plain tooltip. `shown` holds the drawn or written texts of that card holding
 * `needle`; `cell` is the cell's own tooltip text.
 */
export async function hoverItem(c: ReleaseClient, needle: string): Promise<{ cell: string | null; shown: string[] }> {
  const away = "document.body.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 0, clientY: 0 }))";
  await c.evaluate(away);
  await c.sleep(600);
  const cell = await c.evaluate<string | null>(`(() => {
    const e = [...document.querySelectorAll('[data-ac-tooltip-text]')].find((x) => x.dataset.acTooltipText.includes(${q(needle)}) && x.getBoundingClientRect().width > 0);
    if (!e) return null;
    const r = e.getBoundingClientRect();
    const o = { bubbles: true, clientX: r.x + r.width / 2, clientY: r.y + r.height / 2 };
    e.dispatchEvent(new PointerEvent('pointermove', o));
    e.dispatchEvent(new MouseEvent('mousemove', o));
    return e.dataset.acTooltipText;
  })()`);
  if (cell === null) return { cell: null, shown: [] };
  const read = `(() => {
    const roots = [...document.querySelectorAll('.dw-item-popover'), ...[...document.body.children].filter((e) => e.dataset && e.dataset.acText)];
    const out = [];
    for (const r of roots) {
      if (r.dataset.acText) out.push(r.dataset.acText);
      for (const e of r.querySelectorAll('*')) {
        const t = e.dataset.rcText || (e.childElementCount === 0 ? e.textContent : '');
        if (t) out.push(t);
      }
    }
    return [...new Set(out.filter((t) => t.includes(${q(needle)})))];
  })()`;
  await until(c, `${read}.length > 0`, 5000);
  const shown = await c.evaluate<string[]>(read);
  await c.evaluate(away);
  return { cell, shown };
}

/** Log out to character select and enter again as the same character, without a page load. Blocked if the page reloaded. */
export async function relog(ctx: CaseContext, c: ReleaseClient): Promise<void> {
  const name = (await c.self()).name;
  await c.evaluate('(() => { window.__rcNoReload = true; window.__acAgent.logout(); })()');
  ctx.require(await until(c, "window.__acAgent.status().screen === 'character-select'", 45_000), `${name} did not reach character select after logging out (screen ${await c.evaluate<string>('window.__acAgent.status().screen')})`);
  await c.sleep(3000);
  const r = await c.evaluate<{ ok: boolean; message: string }>(`window.__acAgent.enterWorld(${q(name)})`);
  ctx.require(r.ok, `${name} did not get back into the world: ${r.message}`);
  ctx.require(await c.evaluate<boolean>('window.__rcNoReload === true'), 'the page reloaded during the relog');
  await c.sleep(6000);
}

/** Where pictures go: beside the report (`--out`, as release-check.ts reads it), so a job that pulls the report gets them too. */
export function picturesDir(argv: readonly string[], repo: string): string {
  const at = argv.indexOf('--out');
  return join(resolve((at >= 0 ? argv[at + 1] : undefined) ?? join(repo, 'verification', 'release-check')), 'pictures');
}

/** A picture of the client, kept with the report. */
export async function snap(ctx: CaseContext, c: ReleaseClient, name: string): Promise<string> {
  const dir = picturesDir(process.argv, REPO);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${name}.png`);
  try { await c.raw.screenshot(path); ctx.log(`  picture ${path}`); } catch (e) { ctx.log(`  no picture ${name}: ${(e as Error).message}`); }
  return path;
}

/** `@qst` on the plain character, by the staff character who has it selected. */
export async function stampOn(staff: ReleaseClient, verb: 'stamp' | 'erase', quest: string): Promise<void> {
  const said = await staff.send(`@qst ${verb} ${quest}`, { until: /stamped|erased|not found|Couldn't/i, timeoutMs: 4000 });
  const done = verb === 'stamp' ? /stamped with/i : /erased|not found/i;
  if (!said.some((l) => done.test(l))) throw new Blocked(`@qst ${verb} ${quest} was not answered: ${said.slice(-2).join(' | ') || 'no line'}`);
}

/** The staff stands in the Marketplace beside the plain character and has it selected. */
export async function staffTargets(ctx: CaseContext, staff: ReleaseClient, plain: ReleaseClient): Promise<number> {
  const guid = (await plain.self()).guid;
  const cell = (await staff.self()).cell >>> 16;
  if (cell !== 0x01f5) {
    await staff.send('/mp', { timeoutMs: 3000, quietMs: 800 });
    ctx.require(await staff.waitFor(async () => ((await staff.self()).cell >>> 16) === 0x01f5, 35_000), '/mp did not bring the staff to the Marketplace');
    await staff.sleep(2500);
  }
  await staff.send(`@teletome ${plain.name}`, { timeoutMs: 3000, quietMs: 500 });
  ctx.require(await plain.waitFor(async () => ((await plain.self()).cell >>> 16) === 0x01f5, 25_000), `@teletome did not bring ${plain.name}`);
  await plain.sleep(3000);
  await targetPlain(ctx, staff, plain);
  return guid;
}

/**
 * The staff selects the plain character, proved by `@qst list` naming it: `@qst` acts on whatever the server last heard the staff ask
 * about, and a selection made before the other character is in view asks about nothing.
 */
export async function targetPlain(ctx: CaseContext, staff: ReleaseClient, plain: ReleaseClient): Promise<void> {
  const guid = (await plain.self()).guid;
  let last = '';
  for (let tries = 0; tries < 6; tries++) {
    // Clearing first makes the next selection a change, which is what sends the query.
    await select(staff, (await staff.self()).guid);
    const r = await staff.evaluate<{ ok: boolean; message: string }>(`window.__acAgent.select(${guid >>> 0})`);
    await staff.sleep(1500);
    const lines = await staff.send('@qst list zzrcnone', { until: /Quest Registry for|not found/i, timeoutMs: 5000 });
    if (lines.some((l) => l.includes(`Quest Registry for ${plain.name}`))) return;
    last = `${r.message}; ${lines.slice(-2).join(' | ')}`;
    await staff.sleep(2000);
  }
  ctx.require(false, `the staff could not select ${plain.name} for @qst: ${last}`);
}

/** The Quests window on screen: open it from its HUD icon when it is closed. */
export async function openQuests(c: ReleaseClient): Promise<void> {
  if (await c.evaluate<boolean>("!!document.querySelector('#dw-quests-pins')")) return;
  await click(c, '.dwap-quests');
  if (!(await until(c, "!!document.querySelector('#dw-quests-pins')"))) throw new Blocked(`${c.name}: the Quests window did not open`);
}

/** The guid of a nearby object by name: the whole list, not its first entries. */
export const nearbyGuid = (name: string): string => `(() => { const o = window.__acAgent.observe({ radius: 40, max: 2000 }).nearby.find((x) => x.name === ${q(name)}); return o ? o.guid : null; })()`;

/**
 * `@create` one monster and give its guid from the server's own line. Its delete is registered BEFORE anything can fail, so a case that
 * stops early leaves nothing standing on a shared server. Null when the server made nothing.
 */
export async function createMonster(ctx: CaseContext, staff: ReleaseClient, wcid: number): Promise<number | null> {
  const made: number[] = [];
  ctx.restore(`delete the created ${wcid}`, async (raw) => {
    for (const guid of made) {
      const inView = (): Promise<boolean> => raw.staff.evaluate<boolean>(`window.__acAgent.observe({ radius: 200, max: 5000 }).nearby.some((o) => o.guid === ${guid})`);
      if (!(await inView())) continue; // dead or gone already
      const picked = await raw.staff.evaluate<{ ok: boolean; message: string }>(`window.__acAgent.select(${guid})`);
      if (!picked.ok) throw new Error(`could not select the monster to delete it: ${picked.message}`);
      await raw.staff.sleep(1000);
      await raw.staff.send('@delete', { until: /has deleted/i, timeoutMs: 5000 });
      await raw.staff.sleep(1500);
      if (await inView()) throw new Error(`the created ${wcid} is still there after @delete`);
    }
  });
  const lines = await staff.send(`@create ${wcid}`, { until: /has created .*\(0x[0-9A-F]+\) at/i, timeoutMs: 6000 });
  for (const l of lines) {
    const m = /has created .*\(0x([0-9A-F]+)\) at/i.exec(l);
    if (m && l.includes(staff.name)) made.push(parseInt(m[1]!, 16) >>> 0);
  }
  await staff.sleep(1500);
  return made.at(-1) ?? null;
}

/** An outdoor spot far from every town (ace_world_prod: an object of landblock 0x3126 stands at it), for a monster of a case's own. */
export const FAR_SPOT = { cell: 0x3126002a, x: 127.9, y: 36.9, z: 101.5 };

/** The staff cannot die until the case ends (a private server's staff has about 30 health). Call before a monster is made. */
export async function immortal(ctx: CaseContext, staff: ReleaseClient): Promise<void> {
  ctx.restore('mortal again', (raw) => raw.staff.send('@neversaydie off', { timeoutMs: 3000, quietMs: 600 }));
  const said = await staff.send('@neversaydie on', { until: /immortal/i, timeoutMs: 5000 });
  ctx.require(said.some((l) => /now immortal/i.test(l)), `@neversaydie on was not answered: ${said.slice(-2).join(' | ') || 'no line'}`);
}

/** The last `[REALM]` line the character was sent: the realm it stands in. */
export const realmLine = async (c: ReleaseClient): Promise<string> => (await c.linesSince(0)).filter((l) => l.includes('[REALM]')).at(-1) ?? 'no [REALM] line';

/**
 * Into realm 0, where the old world's people and vendors stand (`/mp` leaves a character in realm 1), then to `to`. `to` must be in
 * another landblock than the one left: a realm change inside one landblock leaves other objects unseen.
 */
export async function toRealm0(ctx: CaseContext, c: ReleaseClient, to: { cell: number; x: number; y: number; z: number }): Promise<void> {
  await c.send('@telerealm 0', { timeoutMs: 6000, quietMs: 1500 });
  await c.sleep(4000);
  await teleloc(ctx, c, to);
  const line = await realmLine(c);
  ctx.require(/\[REALM\] id=0\b/.test(line), `${c.name} is not in realm 0: ${line}`);
}

/** The texts on show inside the assess window (element 0x100005f2); null while it is not open. Needs `hookText`. */
export const ASSESS_TEXTS = `(() => {
  const w = document.querySelector('[data-element-id="0x100005f2"]');
  if (!w || w.getBoundingClientRect().width === 0) return null;
  return [...new Set([...w.querySelectorAll('canvas[data-rc-text]')].filter((e) => e.getBoundingClientRect().width > 0 && getComputedStyle(e).visibility !== 'hidden').map((e) => e.dataset.rcText))];
})()`;

/**
 * True once the client has drawn a new frame of the world since the last ask: the frame loop moved on, with no portal space over the
 * world and the tab shown (the client's own rule for a world frame, main.ts). The page must draw (`norender=0`).
 */
export const WORLD_FRAME = `(() => {
  const ui = window.__ac && window.__ac.gameUI;
  const frames = window.acDebug.frameStats().frames;
  const before = window.__rcFrames;
  window.__rcFrames = frames;
  return before !== undefined && frames > before && !!ui && !ui.portalSpaceCovering && !ui.worldHiddenByPortalSpace && document.visibilityState === 'visible';
})()`;

/** An evidence string on one line: tooltips and server messages carry line breaks. */
export const oneLine = (text: string): string => text.replace(/\s*\n\s*/g, ' / ');

const IN_WORLD = "!!(window.__acAgent && window.__acAgent.self() && window.__acAgent.status().screen === 'world')";
/** In the world, in a document loaded after `loadPage` marked the one it left: the old page is in the world too. */
export const LOADED = `!window.__rcOld && ${IN_WORLD}`;
/** Longer than `loadPage` waits: the runner cuts a restore off after its limit, and this one loads a page. */
export const PAGE_RESTORE_MS = 210_000;

/** Load the address kept or built in the page itself (it may carry the login, so it never leaves the page) and wait for the world. */
async function loadPage(c: ReleaseClient, urlExpression: string): Promise<boolean> {
  await c.evaluate(`(() => { const to = ${urlExpression}; window.__rcOld = true; setTimeout(() => location.assign(to), 100); })()`);
  await c.sleep(5000);
  return (await c.waitFor(async () => c.evaluate<boolean>(LOADED).catch(() => false), 180_000)) !== null;
}

/**
 * The page again with `params` in its address, and back as it was when the case ends. The restore is registered first, so it is there when
 * the load fails and runs after every other undo. `of` names the same client among the restore's own.
 */
export async function forcedPage(ctx: CaseContext, c: ReleaseClient, params: Record<string, string>, of: (raw: CaseClients) => ReleaseClient): Promise<void> {
  await c.evaluate("sessionStorage.setItem('rcBack', location.href)");
  ctx.restore('the page as it was', async (raw) => {
    const back = of(raw);
    if (!(await loadPage(back, "sessionStorage.getItem('rcBack') || location.href"))) throw new Error('the page did not come back into the world');
  }, PAGE_RESTORE_MS);
  const set = Object.entries(params).map(([k, v]) => `u.searchParams.set(${q(k)}, ${q(v)});`).join(' ');
  ctx.require(await loadPage(c, `(() => { const u = new URL(location.href); ${set} return u.href; })()`), `the page with ${JSON.stringify(params)} did not get back into the world`);
  await c.sleep(5000);
}

/**
 * The page with drawing on (the runner's pages do not draw, and a picture of such a page is one frame): for pictures of things only the
 * graphics card draws. The page hooks (`hookText`) are gone afterwards.
 */
export async function drawPage(ctx: CaseContext, c: ReleaseClient, of: (raw: CaseClients) => ReleaseClient): Promise<void> {
  await forcedPage(ctx, c, { norender: '0' }, of);
  ctx.log(`  drawing page; saved graphics settings: ${await c.evaluate<string>("localStorage.getItem('dw.gfx.v1') || 'none (the default)'")}`);
}

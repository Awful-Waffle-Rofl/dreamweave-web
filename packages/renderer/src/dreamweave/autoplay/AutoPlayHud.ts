/**
 * DreamWeave auto-play HUD (owner 2026-12-04): the upper-left Automations button, a down arrow beside it that opens the
 * details panel, and the light that circles the button's border while auto-play runs.
 *
 * One small DOM root on body, fixed in the upper-left under the status indicators (#hud-indicators is a 150x30 strip
 * at the HUD's top-left; the vitals plate is centred at the top, the radar top-right, chat along the bottom, so the
 * 36px / 8px corner is free). A row: the Automations button with its arrow; `extraIcons` (Abilities, Market) follow.
 * Z order: the HUD toolbar tier, so the chat band sits under it and every panel (1000+) and the tips card over it.
 *
 * The master button is the one switch: a click starts auto-play with the enabled modules, or stops it. The details panel
 * (the arrow's click pins it; an outside pointerdown or Escape closes it) is a row of four icon switches, Attack, Nav, Buff
 * and Loot (owner 2026-12-27: these icons, no status section; the circling light says whether auto-play runs). Lit is on, dim off.
 * They are PREFERENCES (localStorage `dw-autoplay-attack` / `-nav` / `-buff` / `-loot`; all on at first,
 * any other stored value ignored): they choose what the master button runs, and a stop the controller makes (takeover,
 * portal, death, a Thread) never changes them. Changing Attack or Nav while auto-play runs restarts the run with the new set
 * (both off stops it); changing Buff, Loot or the loot filter is applied to the run going (setAssist). With neither Attack
 * nor Nav on, the master button starts nothing and a line under the row says to enable one, until a switch is clicked.
 *
 * Pointing at an icon names it and its state; while a run goes, Buff and Loot also say why they are not doing their part (a full
 * pack, no usable wand; owner 2026-12-27).
 *
 * Loot is the last icon, and the right arrow on it opens the filter list (lootFilterStore.ts's picker) to the panel's right:
 * the presets, the player's loaded files (each removable) and "Load a file...", with the picker's notes below. It stays open
 * after a pick, so the pick and its notes are seen, and is there with Loot off too, so a filter can be picked first. It is
 * built of buttons, not a native <select>: a select keeps the keyboard while open and says nothing when it closes unchanged.
 *
 * While something else may not run beside auto-play (RynthLink, owner 2026-12-29), setBlocked greys out the button and its
 * arrow, names the reason in their tooltips and closes the panel. The preferences stay as they were and nothing starts when
 * it lifts.
 *
 * Keys: a button that keeps focus swallows WASD (the movement keys), and moving is what stops automation, so every
 * button is blurred right after its click.
 */
import { ZLayer, zLayer } from '../../ui/ZIndexRegistry.js';
import { HELP_JOINED_CLASS } from '../guides/chrome.js';
import { setRynthTier } from '../ui/rynthTiers.js';
import type { AutoPlayAssist } from './controller.js';
import { AUTO_PICK_MODULE, type AssistProblems } from './copy.js';
import { createLootFilterPicker, createLootFilterStore, memoryFilterBackend, type LootFilterPicker } from './lootFilterStore.js';

export const AUTO_HUD_ROOT_ID = 'dw-autoplay-hud';
const STYLE_ID = 'dw-autoplay-hud-style';
const ACTIVE_CLASS = 'dw-autoplay-active';
const BLOCKED_CLASS = 'dw-autoplay-blocked';
const MASTER_TITLE = 'Automations: click to turn on or off';
const MORE_TITLE = 'Details';

/** The four switches. The master button runs Attack (Fight) and Nav (Patrol), neither on is the stop; Buff and Loot add to a run. */
export interface AutoPlayModules { attack: boolean; nav: boolean; buff: boolean; loot: boolean }

/** A file the browser's picker handed over (File, or a test's stand-in). */
type PickedFile = Parameters<LootFilterPicker['addFile']>[0];

export interface AutoPlayHudDeps {
  /** Starts (or restarts) auto-play with these modules; attack and nav both false stops it. */
  setRun(mods: AutoPlayModules, assist: AutoPlayAssist): void;
  /** Buff, Loot or the filter changed while auto-play runs. */
  setAssist?(assist: AutoPlayAssist): void;
  /** Why Buff and Loot are not doing their part in the run going (the controller's `problems`), read as the pointer or the keyboard arrives on one. */
  problems?(): AssistProblems;
  /** The loot filter in force and the list's contents. Unset: the presets only, and nothing is kept. */
  picker?: LootFilterPicker;
  /** The browser's file picker; a cancel calls nothing. Unset: a detached .utl file input. */
  pickFile?(onFile: (file: PickedFile) => void): void;
  /** Icons that sit after Automations in the row (Abilities, Market). */
  extraIcons?: HTMLElement[];
  /** The player opened the details panel. */
  onDetailsOpened?(): void;
}

export interface AutoPlayHud {
  /** The controller's state: the master button shows on while either is. Never touches the Attack/Nav preferences. */
  render(s: { fight: boolean; patrol: boolean }): void;
  /** The stored preferences. */
  modules(): AutoPlayModules;
  /** Shown in the world, hidden in portal space and before the world. Cheap to call every frame. */
  setVisible(on: boolean): void;
  /** Why auto-play may not run at all (null: it may): the button and arrow look off. Cheap to call every frame. */
  setBlocked(reason: string | null): void;
  dispose(): void;
}

const COG_PLAY_SVG =
  '<svg viewBox="0 0 32 32" width="24" height="24" aria-hidden="true" focusable="false">'
  + '<path fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" d="M13.5 3h5l.8 3.3 2.2 1 2.9-1.8 3.5 3.5-1.8 2.9 1 2.2L30 14v5l-3.3.8-1 2.2 1.8 2.9-3.5 3.5-2.9-1.8-2.2 1-.8 3.3h-5l-.8-3.3-2.2-1-2.9 1.8-3.5-3.5 1.8-2.9-1-2.2L2 19v-5l3.3-.8 1-2.2-1.8-2.9 3.5-3.5 2.9 1.8 2.2-1z"/>'
  + '<path fill="currentColor" d="M13 11.5v9l8-4.5z"/></svg>';

const MORE_SVG =
  '<svg viewBox="0 0 10 10" width="10" height="10" aria-hidden="true" focusable="false"><path fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" d="M2 3.5l3 3 3-3"/></svg>';

/** The right arrow on Loot. */
const EXPAND_SVG =
  '<svg viewBox="0 0 10 10" width="10" height="10" aria-hidden="true" focusable="false"><path fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" d="M3.5 2l3 3-3 3"/></svg>';

/** A switch's icon, in the size and line of the row's other icons. */
const toggleSvg = (body: string): string =>
  `<svg viewBox="0 0 32 32" width="22" height="22" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;
/** Attack: crossed swords. */
const ATTACK_SVG = toggleSvg('<path d="M5.5 5.5l21 21M26.5 5.5l-21 21"/><path stroke-width="2.6" d="M18.8 24.2l5.4-5.4M13.2 24.2l-5.4-5.4"/>');
/** Nav: a route between two points. */
const NAV_SVG = toggleSvg('<circle cx="7.5" cy="25" r="3.2"/><circle cx="24.5" cy="7" r="3.2"/><path d="M11 25h9.5a4.5 4.5 0 0 0 0-9h-9a4.5 4.5 0 0 1 0-9H21"/>');
/** Buff: a shield with an arrow up. */
const BUFF_SVG = toggleSvg('<path d="M16 3.5l10.5 3.8v8.2c0 6.2-4.3 10.7-10.5 13-6.2-2.3-10.5-6.8-10.5-13V7.3z"/><path d="M16 21.5v-10M11.6 15.6l4.4-4.4 4.4 4.4"/>');
/** Loot: a chest. */
const LOOT_SVG = toggleSvg('<path d="M4 14.5V12a6 6 0 0 1 6-6h12a6 6 0 0 1 6 6v13a1.5 1.5 0 0 1-1.5 1.5h-21A1.5 1.5 0 0 1 4 25z"/><path d="M4 14.5h9M19 14.5h9"/><rect x="13" y="12" width="6" height="7" rx="1.2"/>');

/** localStorage keys of the four preferences (`dw-autoplay-` prefix), stored as "1" / "0". */
export const AUTO_PREF_ATTACK = 'dw-autoplay-attack';
export const AUTO_PREF_NAV = 'dw-autoplay-nav';
export const AUTO_PREF_BUFF = 'dw-autoplay-buff';
export const AUTO_PREF_LOOT = 'dw-autoplay-loot';
const PREF_DEFAULT = { [AUTO_PREF_ATTACK]: true, [AUTO_PREF_NAV]: true, [AUTO_PREF_BUFF]: true, [AUTO_PREF_LOOT]: true } as const;
type PrefKey = keyof typeof PREF_DEFAULT;

function readPref(win: Window | null, key: PrefKey): boolean {
  try {
    const v = win?.localStorage?.getItem(key);
    if (v === '1') return true;
    if (v === '0') return false;
  } catch { /* storage unavailable: the default */ }
  return PREF_DEFAULT[key];
}
function writePref(win: Window | null, key: string, on: boolean): void {
  try { win?.localStorage?.setItem(key, on ? '1' : '0'); } catch { /* storage unavailable: kept for this page only */ }
}

/** The default file picker (the pattern of ui/automation/vtankFileIn.ts): a detached input, clicked inside the player's click. */
function pickLootFile(doc: Document, onFile: (file: PickedFile) => void): void {
  const input = doc.createElement('input');
  input.type = 'file';
  input.accept = '.utl';
  input.addEventListener('change', () => { const f = input.files?.[0]; if (f) onFile(f); });
  input.click();
}

function css(): string {
  const r = `#${AUTO_HUD_ROOT_ID}`;
  return `
${r}{--dw-panel:#16140a;--dw-edge:#c9a04a;--dw-edge-hi:#e4cc83;--dw-text:#e9e1c8;
  position:fixed;top:36px;left:8px;display:flex;gap:6px;align-items:flex-start;pointer-events:none;font:13px/1.3 Inter,system-ui,sans-serif;color:var(--dw-text)}
${r}[hidden]{display:none}
${r} .dwap-slot{position:relative;pointer-events:auto}
${r} .dwap-icon{position:relative;display:flex;align-items:center;justify-content:center;box-sizing:border-box;width:36px;height:36px;padding:0;margin:0;
  background:var(--dw-panel);border:1px solid var(--dw-edge);border-radius:6px;color:var(--dw-edge-hi);overflow:hidden;font:inherit}
${r} .dwap-icon:hover,${r} .dwap-icon:focus-visible{color:#fff3c4;border-color:var(--dw-edge-hi)}
${r} .dwap-icon>.dwap-art{position:relative;z-index:2;display:flex}
${r} .dwap-light{position:absolute;left:50%;top:50%;width:90px;height:90px;margin:-45px 0 0 -45px;z-index:0;opacity:0;pointer-events:none;
  background:conic-gradient(from 0deg,transparent 0deg,transparent 250deg,rgba(228,204,131,.0) 270deg,#ffe9a0 345deg,#fff7d6 360deg)}
${r} .dwap-icon::after{content:"";position:absolute;inset:2px;z-index:1;border-radius:4px;background:var(--dw-panel);pointer-events:none}
${r}.${ACTIVE_CLASS} .dwap-auto .dwap-light{opacity:1;animation:dwap-spin 2.4s linear infinite}
${r}.${ACTIVE_CLASS} .dwap-auto{box-shadow:0 0 8px rgba(228,204,131,.55)}
@keyframes dwap-spin{to{transform:rotate(360deg)}}
@media (prefers-reduced-motion:reduce){${r}.${ACTIVE_CLASS} .dwap-auto .dwap-light{animation:none}}
${r} .dwap-slot.dwap-main{display:flex;align-items:stretch}
${r} .dwap-more{box-sizing:border-box;width:16px;height:36px;margin:0 0 0 -1px;padding:0;display:flex;align-items:center;justify-content:center;
  background:var(--dw-panel);border:1px solid var(--dw-edge);border-radius:0 6px 6px 0;color:var(--dw-edge-hi);font:inherit}
${r} .dwap-more:hover,${r} .dwap-more:focus-visible,${r} .dwap-more[aria-expanded="true"]{color:#fff3c4;border-color:var(--dw-edge-hi)}
${r} .dwap-more svg{transition:transform .15s ease}
${r} .dwap-more[aria-expanded="true"] svg{transform:rotate(180deg)}
@media (prefers-reduced-motion:reduce){${r} .dwap-more svg{transition:none}}
${r} .dwap-auto{border-radius:6px 0 0 6px}
/* A guide's strip grows out of the Help icon (dreamweave/guides/strip.ts). */
${r} .dwap-icon.${HELP_JOINED_CLASS}{border-radius:6px 0 0 6px}
${r} .dwap-tray{position:absolute;left:0;top:100%;padding-top:6px}
${r} .dwap-tray[hidden]{display:none}
${r} .dwap-tray-in{display:flex;flex-direction:column;gap:6px;padding:6px;background:var(--dw-panel);border:1px solid var(--dw-edge);border-radius:8px;box-shadow:0 6px 18px rgba(0,0,0,.55)}
${r} .dwap-toggles{display:flex;gap:6px}
${r} .dwap-toggle,${r} .dwap-filter-btn{box-sizing:border-box;height:34px;margin:0;padding:0;display:flex;align-items:center;justify-content:center;background:var(--dw-panel);
  border:1px solid rgba(201,160,74,.35);border-radius:6px;color:rgba(233,225,200,.4);font:inherit}
${r} .dwap-toggle{width:34px}
${r} .dwap-toggle[aria-checked="true"]{color:var(--dw-edge-hi);border-color:var(--dw-edge-hi);box-shadow:0 0 9px rgba(228,204,131,.5),inset 0 0 6px rgba(228,204,131,.2)}
${r} .dwap-toggle:hover,${r} .dwap-filter-btn:hover{color:var(--dw-text);border-color:var(--dw-edge)}
${r} .dwap-toggle[aria-checked="true"]:hover{color:#fff3c4}
${r} .dwap-toggle[aria-checked="false"]:hover{color:rgba(233,225,200,.6)}
${r} .dwap-hint{width:0;min-width:100%;font-size:11px;color:var(--dw-edge-hi)}
${r} .dwap-hint[hidden]{display:none}
${r} .dwap-loot-slot{position:relative;display:flex}
${r} .dwap-loot-slot .dwap-toggle{position:relative;z-index:1;border-radius:6px 0 0 6px}
${r} .dwap-filter-btn{width:16px;margin-left:-1px;border-radius:0 6px 6px 0;color:var(--dw-edge-hi)}
${r} .dwap-filter-btn svg{transition:transform .15s ease}
${r} .dwap-filter-btn[aria-expanded="true"]{color:#fff3c4;border-color:var(--dw-edge-hi)}
${r} .dwap-filter-btn[aria-expanded="true"] svg{transform:rotate(180deg)}
@media (prefers-reduced-motion:reduce){${r} .dwap-filter-btn svg{transition:none}}
/* The filter list, beside the panel and level with its top: the panel's padding and border (7px), then a 6px gap. */
${r} .dwap-filter{position:absolute;left:calc(100% + 13px);top:-7px;box-sizing:border-box;width:max-content;min-width:150px;max-width:min(240px,calc(100vw - 210px));display:flex;flex-direction:column;gap:4px;padding:6px;
  background:var(--dw-panel);border:1px solid var(--dw-edge);border-radius:8px;box-shadow:0 6px 18px rgba(0,0,0,.55)}
${r} .dwap-filter[hidden]{display:none}
${r} .dwap-filter-head{padding:0 2px;font-size:11px;opacity:.85}
${r} .dwap-filter-opt,${r} .dwap-filter-load,${r} .dwap-filter-remove{box-sizing:border-box;margin:0;padding:2px 8px;min-height:24px;
  background:var(--dw-panel);border:1px solid rgba(201,160,74,.35);border-radius:6px;color:var(--dw-text);font:inherit;text-align:left}
${r} .dwap-filter-opt:hover,${r} .dwap-filter-load:hover,${r} .dwap-filter-remove:hover{color:#fff3c4;border-color:var(--dw-edge)}
${r} .dwap-filter-opt{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
${r} .dwap-filter-list{display:flex;flex-direction:column;gap:2px;max-height:180px;overflow-y:auto}
${r} .dwap-filter-item{display:flex;gap:2px}
${r} .dwap-filter-opt{flex:1;min-width:0}
${r} .dwap-filter-opt[aria-selected="true"]{color:var(--dw-edge-hi);border-color:var(--dw-edge-hi)}
${r} .dwap-filter-notes:empty{display:none}
${r} .dwap-filter-note{font-size:11px;opacity:.85;overflow-wrap:anywhere}
${r}.${BLOCKED_CLASS} .dwap-auto,${r}.${BLOCKED_CLASS} .dwap-more{opacity:.4}
${r}.${BLOCKED_CLASS} .dwap-auto:hover,${r}.${BLOCKED_CLASS} .dwap-auto:focus-visible,
${r}.${BLOCKED_CLASS} .dwap-more:hover,${r}.${BLOCKED_CLASS} .dwap-more:focus-visible{color:var(--dw-edge-hi);border-color:var(--dw-edge)}
/* No cursor rule: the game's own window-wide cursor (ui/GlobalCursor.ts) stays over these icons, as over every retail control (owner 2026-12-02). */
`;
}

export function createAutoPlayHud(doc: Document, host: HTMLElement, deps: AutoPlayHudDeps): AutoPlayHud {
  const win = doc.defaultView;
  if (!doc.getElementById(STYLE_ID)) {
    const style = doc.createElement('style');
    style.id = STYLE_ID;
    style.textContent = css();
    (doc.head ?? doc.body).appendChild(style);
  }
  const reduced = (): boolean => { try { return !!win?.matchMedia?.('(prefers-reduced-motion: reduce)').matches; } catch { return false; } };

  const root = doc.createElement('div');
  root.id = AUTO_HUD_ROOT_ID;
  root.style.zIndex = zLayer(ZLayer.HUD_TOOLBAR);
  setRynthTier(root, 'body-docked'); // under Rynth's windows while they show
  root.hidden = true;

  const slot = doc.createElement('div');
  slot.className = 'dwap-slot dwap-main';
  const icon = doc.createElement('button');
  icon.type = 'button';
  icon.className = 'dwap-icon dwap-auto';
  icon.setAttribute('aria-label', 'Automations');
  icon.title = MASTER_TITLE;
  icon.setAttribute('aria-pressed', 'false');
  const more = doc.createElement('button');
  more.type = 'button';
  more.className = 'dwap-more';
  more.setAttribute('aria-label', 'Automation details');
  more.title = MORE_TITLE;
  more.setAttribute('aria-haspopup', 'true');
  more.setAttribute('aria-expanded', 'false');
  more.innerHTML = MORE_SVG;
  const light = doc.createElement('span');
  light.className = 'dwap-light';
  const art = doc.createElement('span');
  art.className = 'dwap-art';
  art.innerHTML = COG_PLAY_SVG;
  icon.append(light, art);

  const tray = doc.createElement('div');
  tray.className = 'dwap-tray';
  tray.hidden = true;
  const trayIn = doc.createElement('div');
  trayIn.className = 'dwap-tray-in';
  tray.appendChild(trayIn);
  const toggleRow = doc.createElement('div');
  toggleRow.className = 'dwap-toggles';
  // The master button clicked with neither Attack nor Nav on.
  const hint = doc.createElement('div');
  hint.className = 'dwap-hint';
  hint.setAttribute('role', 'status');
  hint.textContent = AUTO_PICK_MODULE;
  hint.hidden = true;
  trayIn.append(toggleRow, hint);

  let running = false;
  let blocked: string | null = null;
  const prefs: AutoPlayModules = {
    attack: readPref(win, AUTO_PREF_ATTACK), nav: readPref(win, AUTO_PREF_NAV), buff: readPref(win, AUTO_PREF_BUFF), loot: readPref(win, AUTO_PREF_LOOT),
  };
  const picker = deps.picker ?? createLootFilterPicker({ store: createLootFilterStore({ files: memoryFilterBackend(), prefs: null }), who: () => '' });
  const assist = (): AutoPlayAssist => ({ buff: prefs.buff, loot: prefs.loot ? picker.rules() : null });
  const toggles: Array<{ el: HTMLButtonElement; label: string; field: keyof AutoPlayModules }> = [];
  function paintTitle({ el, label, field }: (typeof toggles)[number]): void {
    const on = prefs[field];
    const why = running && on && (field === 'buff' || field === 'loot') ? deps.problems?.()[field] ?? [] : [];
    el.title = [`${label}: ${on ? 'on' : 'off'}`, ...why].join('\n');
  }
  function paintToggles(): void {
    for (const t of toggles) { t.el.setAttribute('aria-checked', prefs[t.field] ? 'true' : 'false'); paintTitle(t); }
  }
  function addToggle(label: string, cls: string, svg: string, key: PrefKey, field: keyof AutoPlayModules): HTMLButtonElement {
    const b = doc.createElement('button');
    b.type = 'button';
    b.className = `dwap-toggle ${cls}`;
    b.setAttribute('role', 'switch');
    b.setAttribute('aria-label', label);
    b.innerHTML = svg;
    b.addEventListener('click', () => {
      if (blocked !== null) { b.blur(); return; }
      prefs[field] = !prefs[field];
      writePref(win, key, prefs[field]);
      paintToggles();
      hint.hidden = true; // it was about the old choice
      // A run going restarts with the new Attack and Nav (both off stops it) and takes Buff and Loot as it is; nothing runs while the master is off.
      if (running) {
        if (field === 'attack' || field === 'nav') deps.setRun({ ...prefs }, assist());
        else deps.setAssist?.(assist());
      }
      b.blur();
    });
    const toggle = { el: b, label, field };
    for (const type of ['pointerenter', 'focus']) b.addEventListener(type, () => { paintTitle(toggle); });
    toggles.push(toggle);
    return b;
  }
  toggleRow.append(
    addToggle('Attack', 'dwap-fight', ATTACK_SVG, AUTO_PREF_ATTACK, 'attack'),
    addToggle('Nav', 'dwap-patrol', NAV_SVG, AUTO_PREF_NAV, 'nav'),
    addToggle('Buff', 'dwap-buff', BUFF_SVG, AUTO_PREF_BUFF, 'buff'),
  );
  // Loot with the filter's arrow on its right edge; the list opens from here.
  const lootSlot = doc.createElement('div');
  lootSlot.className = 'dwap-loot-slot';
  lootSlot.appendChild(addToggle('Loot', 'dwap-loot', LOOT_SVG, AUTO_PREF_LOOT, 'loot'));
  toggleRow.appendChild(lootSlot);
  paintToggles();

  // The loot filter list. Its controls never keep the keyboard: no focus on a press, blurred after a click.
  const button = (cls: string, onClick: () => void): HTMLButtonElement => {
    const b = doc.createElement('button');
    b.type = 'button';
    b.className = cls;
    b.addEventListener('mousedown', (e) => { e.preventDefault(); });
    b.addEventListener('click', () => { onClick(); b.blur(); });
    return b;
  };
  const filterPanel = doc.createElement('div');
  filterPanel.className = 'dwap-filter';
  filterPanel.id = `${AUTO_HUD_ROOT_ID}-filter`;
  filterPanel.hidden = true;
  const filterHead = doc.createElement('div');
  filterHead.className = 'dwap-filter-head';
  filterHead.textContent = 'Loot filter';
  const filterList = doc.createElement('div');
  filterList.className = 'dwap-filter-list';
  filterList.setAttribute('role', 'listbox');
  filterList.setAttribute('aria-label', 'Loot filter');
  const showFilter = (open: boolean): void => {
    filterPanel.hidden = !open;
    filterBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
  };
  const filterBtn = button('dwap-filter-btn', () => {
    const open = filterPanel.hidden;
    showFilter(open);
    if (open) void picker.open();
  });
  filterBtn.innerHTML = EXPAND_SVG;
  filterBtn.setAttribute('aria-controls', filterPanel.id);
  filterBtn.setAttribute('aria-expanded', 'false');
  const loadBtn = button('dwap-filter-load', () => {
    const pick = deps.pickFile ?? ((onFile: (file: PickedFile) => void) => pickLootFile(doc, onFile));
    pick((file) => { void picker.addFile(file); });
  });
  loadBtn.textContent = 'Load a file...';
  const filterNotes = doc.createElement('div');
  filterNotes.className = 'dwap-filter-notes';
  filterPanel.append(filterHead, filterList, loadBtn, filterNotes);
  lootSlot.append(filterBtn, filterPanel);

  function paintFilter(): void {
    const name = `Loot filter: ${picker.label()}`;
    filterBtn.setAttribute('aria-label', name);
    filterBtn.title = [name, ...picker.notes()].join('\n');
    const items = picker.options().map((o) => {
      const item = doc.createElement('div');
      item.className = 'dwap-filter-item';
      const opt = button('dwap-filter-opt', () => { void picker.choose(o.choice); });
      opt.setAttribute('role', 'option');
      opt.setAttribute('aria-selected', o.selected ? 'true' : 'false');
      opt.textContent = o.label;
      opt.title = o.label;
      item.appendChild(opt);
      if (o.removable) {
        const remove = button('dwap-filter-remove', () => { void picker.remove(o.label); });
        remove.setAttribute('aria-label', `Remove ${o.label}`);
        remove.title = `Remove ${o.label}`;
        remove.textContent = 'x';
        item.appendChild(remove);
      }
      return item;
    });
    filterList.replaceChildren(...items);
    filterNotes.replaceChildren(...picker.notes().map((line) => { const d = doc.createElement('div'); d.className = 'dwap-filter-note'; d.textContent = line; return d; }));
  }
  // The filter's rules change when the player picks one and when a stored file has been read.
  let rulesSeen = picker.rules();
  picker.onChange = () => {
    paintFilter();
    const rules = picker.rules();
    if (rules === rulesSeen) return;
    rulesSeen = rules;
    if (running) deps.setAssist?.(assist());
  };
  paintFilter();

  // The details panel is pinned open by the arrow's click; a second click, an outside pointerdown or Escape closes it.
  let pinned = false;
  const sync = (): void => {
    tray.hidden = !pinned;
    // The Quests window docks just under this row (PANEL_BASE and up); an open tray lifts the row above every panel.
    root.style.zIndex = zLayer(pinned ? ZLayer.PANEL_MAX : ZLayer.HUD_TOOLBAR);
    setRynthTier(root, pinned ? null : 'body-docked'); // the open tray stays over Rynth's windows
    more.setAttribute('aria-expanded', pinned ? 'true' : 'false');
    if (!pinned) { showFilter(false); hint.hidden = true; }
  };
  more.addEventListener('click', () => { if (blocked === null) { pinned = !pinned; sync(); if (pinned) deps.onDetailsOpened?.(); } more.blur(); });
  // The master button: stops a run; starts one with the enabled modules; with neither enabled starts nothing and says so.
  icon.addEventListener('click', () => {
    if (blocked !== null) {
      // Asked as a start all the same: the controller refuses it and says why in chat.
      if (prefs.attack || prefs.nav) deps.setRun({ ...prefs }, assist());
    } else if (running) deps.setRun({ ...prefs, attack: false, nav: false }, assist());
    else if (!prefs.attack && !prefs.nav) {
      hint.hidden = false;
      pinned = true; sync();
    } else deps.setRun({ ...prefs }, assist());
    icon.blur();
  });
  const onOutside = (e: Event): void => {
    const node = e.target instanceof (win?.Node ?? Node) ? (e.target as Node) : null;
    // With the filter list open, a press outside it and Loot closes only that.
    if (!filterPanel.hidden) {
      if (node && !lootSlot.contains(node)) showFilter(false);
      return;
    }
    if (!pinned) return;
    if (node && slot.contains(node)) return;
    pinned = false; sync();
  };
  doc.addEventListener('pointerdown', onOutside, true);
  // Escape closes the panel. Every control blurs itself after a click, so focus is on the body and a listener on the slot
  // would never hear it: this one is on the document and does not stop the event (the use-on-target cancel also takes Escape).
  const onKey = (e: Event): void => {
    if ((e as KeyboardEvent).key !== 'Escape') return;
    if (!filterPanel.hidden) showFilter(false);
    else if (pinned) { pinned = false; sync(); }
  };
  doc.addEventListener('keydown', onKey);

  slot.append(icon, more, tray);
  root.appendChild(slot);
  for (const el of deps.extraIcons ?? []) {
    const s = doc.createElement('div');
    s.className = 'dwap-slot';
    s.appendChild(el);
    root.appendChild(s);
  }
  host.appendChild(root);

  function render(s: { fight: boolean; patrol: boolean }): void {
    running = s.fight || s.patrol;
    paintToggles(); // the last run's reasons go with it
    if (running) hint.hidden = true;
    icon.setAttribute('aria-pressed', running ? 'true' : 'false');
    root.classList.toggle(ACTIVE_CLASS, running);
    // Static under prefers-reduced-motion: the light stays lit but does not turn.
    light.style.animationName = running && reduced() ? 'none' : '';
  }

  return {
    render,
    modules: () => ({ ...prefs }),
    setVisible(on: boolean): void {
      if (root.hidden !== on) return;
      root.hidden = !on;
      // Shown in the world again: the character may be another one, with its own filter.
      if (on) void picker.sync();
      else { pinned = false; sync(); }
    },
    setBlocked(reason: string | null): void {
      if (reason === blocked) return;
      blocked = reason;
      root.classList.toggle(BLOCKED_CLASS, reason !== null);
      // Not the `disabled` attribute: some browsers show no tooltip on a disabled button.
      for (const [el, title] of [[icon, MASTER_TITLE], [more, MORE_TITLE]] as const) {
        if (reason === null) el.removeAttribute('aria-disabled');
        else el.setAttribute('aria-disabled', 'true');
        el.title = reason ?? title;
      }
      if (reason !== null) { pinned = false; sync(); }
    },
    dispose(): void { picker.onChange = null; doc.removeEventListener('pointerdown', onOutside, true); doc.removeEventListener('keydown', onKey); root.remove(); },
  };
}

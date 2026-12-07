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
 * (the arrow's click pins it; an outside pointerdown or Escape closes it) holds two switches, Attack and Nav. They are
 * PREFERENCES (localStorage `dw-autoplay-attack` / `dw-autoplay-nav`; Attack on and Nav off at first, any other stored
 * value ignored): they choose what the master button runs, and a stop the controller makes (takeover, portal, death, a
 * Thread) never changes them. Changing one while auto-play runs restarts the run with the new set (both off stops it).
 * With neither on, the master button starts nothing and the status section says to enable one.
 *
 * Keys: a button that keeps focus swallows WASD (the movement keys), and moving is what stops automation, so every
 * button is blurred right after its click.
 *
 * The panel's status section, under the switches (setStatus; owner 2026-12-03): what the run going fights with and what it
 * carries (weaponPick.ts buildStatusLines), or AUTO_STATUS.off while auto-play is off. It starts collapsed and a click
 * on its header expands or collapses it; the header never keeps focus (no focus on mousedown, blurred after the click),
 * so it never takes the movement keys either.
 */
import { ZLayer, zLayer } from '../../ui/ZIndexRegistry.js';
import { AUTO_STATUS } from './copy.js';

export const AUTO_HUD_ROOT_ID = 'dw-autoplay-hud';
const STYLE_ID = 'dw-autoplay-hud-style';
const ACTIVE_CLASS = 'dw-autoplay-active';

/** What the master button runs: Attack (Fight) and Nav (Patrol). Neither on is the stop. */
export interface AutoPlayModules { attack: boolean; nav: boolean }

export interface AutoPlayHudDeps {
  /** Starts (or restarts) auto-play with these modules; `{ attack: false, nav: false }` stops it. */
  setRun(mods: AutoPlayModules): void;
  /** Icons that sit after Automations in the row (Abilities, Market). */
  extraIcons?: HTMLElement[];
}

export interface AutoPlayHud {
  /** The controller's state: the master button shows on while either is. Never touches the Attack/Nav preferences. */
  render(s: { fight: boolean; patrol: boolean }): void;
  /** The stored Attack/Nav preferences. */
  modules(): AutoPlayModules;
  /** Shown in the world, hidden in portal space and before the world. Cheap to call every frame. */
  setVisible(on: boolean): void;
  /** The status section's lines (the controller's deps.status); `[]` shows AUTO_STATUS.off. */
  setStatus(lines: string[]): void;
  dispose(): void;
}

const COG_PLAY_SVG =
  '<svg viewBox="0 0 32 32" width="24" height="24" aria-hidden="true" focusable="false">'
  + '<path fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" d="M13.5 3h5l.8 3.3 2.2 1 2.9-1.8 3.5 3.5-1.8 2.9 1 2.2L30 14v5l-3.3.8-1 2.2 1.8 2.9-3.5 3.5-2.9-1.8-2.2 1-.8 3.3h-5l-.8-3.3-2.2-1-2.9 1.8-3.5-3.5 1.8-2.9-1-2.2L2 19v-5l3.3-.8 1-2.2-1.8-2.9 3.5-3.5 2.9 1.8 2.2-1z"/>'
  + '<path fill="currentColor" d="M13 11.5v9l8-4.5z"/></svg>';

const MORE_SVG =
  '<svg viewBox="0 0 10 10" width="10" height="10" aria-hidden="true" focusable="false"><path fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" d="M2 3.5l3 3 3-3"/></svg>';

/** localStorage keys of the two preferences (`dw-autoplay-` prefix), stored as "1" / "0". */
export const AUTO_PREF_ATTACK = 'dw-autoplay-attack';
export const AUTO_PREF_NAV = 'dw-autoplay-nav';
const PREF_DEFAULT = { [AUTO_PREF_ATTACK]: true, [AUTO_PREF_NAV]: false } as const;

function readPref(win: Window | null, key: typeof AUTO_PREF_ATTACK | typeof AUTO_PREF_NAV): boolean {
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
${r} .dwap-tray{position:absolute;left:0;top:100%;padding-top:6px}
${r} .dwap-tray[hidden]{display:none}
${r} .dwap-tray-in{display:flex;flex-direction:column;gap:6px;padding:6px;background:var(--dw-panel);border:1px solid var(--dw-edge);border-radius:8px;box-shadow:0 6px 18px rgba(0,0,0,.55)}
${r} .dwap-toggle{box-sizing:border-box;min-width:120px;height:28px;padding:0 10px;display:flex;align-items:center;justify-content:space-between;gap:12px;background:var(--dw-panel);
  border:1px solid rgba(201,160,74,.35);border-radius:6px;color:rgba(233,225,200,.55);font:inherit}
${r} .dwap-toggle .dwap-state{font-size:11px;letter-spacing:.04em;text-transform:uppercase}
${r} .dwap-toggle[aria-checked="true"]{color:var(--dw-edge-hi);border-color:var(--dw-edge-hi);box-shadow:0 0 9px rgba(228,204,131,.5),inset 0 0 6px rgba(228,204,131,.2)}
${r} .dwap-toggle:hover{color:var(--dw-text);border-color:var(--dw-edge)}
${r} .dwap-toggles{display:flex;flex-direction:column;gap:6px}
${r} .dwap-status{border-top:1px solid rgba(201,160,74,.35);padding-top:4px;min-width:120px;max-width:340px}
${r} .dwap-status-head{display:flex;align-items:center;gap:4px;width:100%;padding:2px 0;margin:0;background:none;border:0;color:var(--dw-text);font:inherit;text-align:left}
${r} .dwap-status-head:hover{color:#fff3c4}
${r} .dwap-chevron{display:inline-block;width:10px;transition:transform .15s ease}
${r} .dwap-status-head[aria-expanded="true"] .dwap-chevron{transform:rotate(90deg)}
${r} .dwap-status-body{padding:2px 0 0 14px;user-select:none;white-space:nowrap}
${r} .dwap-status-body[hidden]{display:none}
${r} .dwap-status-line{overflow:hidden;text-overflow:ellipsis}
${r} .dwap-status-line:first-child{color:var(--dw-edge-hi)}
${r} .dwap-status-off{opacity:.65}
@media (prefers-reduced-motion:reduce){${r} .dwap-chevron{transition:none}}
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
  root.hidden = true;

  const slot = doc.createElement('div');
  slot.className = 'dwap-slot dwap-main';
  const icon = doc.createElement('button');
  icon.type = 'button';
  icon.className = 'dwap-icon dwap-auto';
  icon.setAttribute('aria-label', 'Automations');
  icon.title = 'Automations: click to turn on or off';
  icon.setAttribute('aria-pressed', 'false');
  const more = doc.createElement('button');
  more.type = 'button';
  more.className = 'dwap-more';
  more.setAttribute('aria-label', 'Automation details');
  more.title = 'Details';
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
  trayIn.appendChild(toggleRow);

  let running = false;
  const prefs: AutoPlayModules = { attack: readPref(win, AUTO_PREF_ATTACK), nav: readPref(win, AUTO_PREF_NAV) };
  const toggles: Array<{ el: HTMLButtonElement; state: HTMLElement; get(): boolean }> = [];
  function paintToggles(): void {
    for (const t of toggles) { const on = t.get(); t.el.setAttribute('aria-checked', on ? 'true' : 'false'); t.state.textContent = on ? 'On' : 'Off'; }
  }
  function addToggle(label: string, cls: string, key: typeof AUTO_PREF_ATTACK | typeof AUTO_PREF_NAV, field: keyof AutoPlayModules): void {
    const b = doc.createElement('button');
    b.type = 'button';
    b.className = `dwap-toggle ${cls}`;
    b.setAttribute('role', 'switch');
    b.setAttribute('aria-label', label);
    b.title = `${label}: enabled or disabled`;
    const name = doc.createElement('span');
    name.textContent = label;
    const st = doc.createElement('span');
    st.className = 'dwap-state';
    b.append(name, st);
    b.addEventListener('click', () => {
      prefs[field] = !prefs[field];
      writePref(win, key, prefs[field]);
      paintToggles();
      // The 'enable Attack or Nav' line was about the old choice: back to the off line.
      if (!running) setStatus([]);
      // A run going restarts with the new set (both off stops it); nothing runs while the master is off.
      if (running) deps.setRun({ ...prefs });
      b.blur();
    });
    toggleRow.appendChild(b);
    toggles.push({ el: b, state: st, get: () => prefs[field] });
  }
  addToggle('Attack', 'dwap-fight', AUTO_PREF_ATTACK, 'attack');
  addToggle('Nav', 'dwap-patrol', AUTO_PREF_NAV, 'nav');
  paintToggles();

  // The status section: a header that expands it (collapsed at first), and its lines.
  const status = doc.createElement('div');
  status.className = 'dwap-status';
  const statusHead = doc.createElement('button');
  statusHead.type = 'button';
  statusHead.className = 'dwap-status-head';
  statusHead.setAttribute('aria-expanded', 'false');
  const chevron = doc.createElement('span');
  chevron.className = 'dwap-chevron';
  chevron.setAttribute('aria-hidden', 'true');
  chevron.textContent = '>';
  const headText = doc.createElement('span');
  headText.textContent = AUTO_STATUS.header;
  statusHead.append(chevron, headText);
  const statusBody = doc.createElement('div');
  statusBody.className = 'dwap-status-body';
  statusBody.hidden = true;
  statusBody.id = `${AUTO_HUD_ROOT_ID}-status`;
  statusHead.setAttribute('aria-controls', statusBody.id);
  status.append(statusHead, statusBody);
  trayIn.appendChild(status);
  // Never focused: no focus on mousedown, and blurred after the click (a focused button would take the movement keys).
  statusHead.addEventListener('mousedown', (e) => { e.preventDefault(); });
  statusHead.addEventListener('click', () => {
    const open = statusBody.hidden;
    statusBody.hidden = !open;
    statusHead.setAttribute('aria-expanded', open ? 'true' : 'false');
    statusHead.blur();
  });
  function setStatus(lines: string[]): void {
    const shown = lines.length ? lines : [AUTO_STATUS.off];
    statusBody.replaceChildren(...shown.map((l) => { const d = doc.createElement('div'); d.className = 'dwap-status-line'; d.textContent = l; return d; }));
    statusBody.classList.toggle('dwap-status-off', lines.length === 0);
  }
  setStatus([]);

  // The details panel is pinned open by the arrow's click; a second click, an outside pointerdown or Escape closes it.
  let pinned = false;
  const sync = (): void => {
    tray.hidden = !pinned;
    // The Quests & Pins window docks just under this row (PANEL_BASE and up); an open tray lifts the row above every panel.
    root.style.zIndex = zLayer(pinned ? ZLayer.PANEL_MAX : ZLayer.HUD_TOOLBAR);
    more.setAttribute('aria-expanded', pinned ? 'true' : 'false');
  };
  more.addEventListener('click', () => { pinned = !pinned; sync(); more.blur(); });
  // The master button: stops a run; starts one with the enabled modules; with neither enabled starts nothing and says so.
  icon.addEventListener('click', () => {
    if (running) deps.setRun({ attack: false, nav: false });
    else if (!prefs.attack && !prefs.nav) {
      setStatus([AUTO_STATUS.pickModule]);
      statusBody.hidden = false;
      statusHead.setAttribute('aria-expanded', 'true');
      pinned = true; sync();
    } else deps.setRun({ ...prefs });
    icon.blur();
  });
  const onOutside = (e: Event): void => {
    if (!pinned) return;
    if (e.target instanceof (win?.Node ?? Node) && slot.contains(e.target as Node)) return;
    pinned = false; sync();
  };
  doc.addEventListener('pointerdown', onOutside, true);
  // Escape closes the panel. Every control blurs itself after a click, so focus is on the body and a listener on the slot
  // would never hear it: this one is on the document and does not stop the event (the use-on-target cancel also takes Escape).
  const onKey = (e: Event): void => { if (pinned && (e as KeyboardEvent).key === 'Escape') { pinned = false; sync(); } };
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
    icon.setAttribute('aria-pressed', running ? 'true' : 'false');
    root.classList.toggle(ACTIVE_CLASS, running);
    // Static under prefers-reduced-motion: the light stays lit but does not turn.
    light.style.animationName = running && reduced() ? 'none' : '';
  }

  return {
    render,
    modules: () => ({ ...prefs }),
    setVisible(on: boolean): void { if (root.hidden === on) { root.hidden = !on; if (!on) { pinned = false; sync(); } } },
    setStatus,
    dispose(): void { doc.removeEventListener('pointerdown', onOutside, true); doc.removeEventListener('keydown', onKey); root.remove(); },
  };
}

/**
 * Guides & news in the game: what the strip, the clip player and the Help menu share. The look is the HUD's (the approved
 * drawings). None of the three ever takes the keyboard from the game: a press never moves focus (`keepKeyboard`), and a
 * button that got it anyway gives it back after its click.
 */
export const CHROME_STYLE_ID = 'dw-guides-style';
export const HELP_ICON_CLASS = 'dwap-help';
/** On the Help icon while a strip grows out of it. */
export const HELP_JOINED_CLASS = 'dwg-joined';
export const STRIP_ROOT_ID = 'dw-guide-strip';
export const PLAYER_ROOT_ID = 'dw-guide-player';
export const HELP_MENU_ROOT_ID = 'dw-help-menu';

export const PLAY_SVG = (size: number): string =>
  `<svg aria-hidden="true" width="${size}" height="${size}" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"></path></svg>`;
export const CROSS_SVG =
  '<svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M6 6l12 12M18 6L6 18"></path></svg>';

/** "starter quests" -> "Starter quests": a clip's second half on a line of its own. */
export const sentence = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

/** Our own static SVG into a span. */
export function icon(doc: Document, markup: string, cls = 'dwg-ico'): HTMLSpanElement {
  const s = doc.createElement('span');
  s.className = cls;
  s.setAttribute('aria-hidden', 'true');
  s.innerHTML = markup;
  return s;
}

/**
 * Presses and clicks end at this element (they must not act on the world or a panel under it) and never move focus.
 * Releases are left alone: a panel drag ends on a document mouseup.
 */
export function keepKeyboard(root: HTMLElement): void {
  for (const type of ['mousedown', 'pointerdown', 'click', 'dblclick', 'wheel'] as const) {
    root.addEventListener(type, (e) => {
      if (type === 'mousedown') e.preventDefault();
      e.stopPropagation();
    });
  }
  root.addEventListener('contextmenu', (e) => { e.preventDefault(); e.stopPropagation(); });
}

/** A button that keeps focus takes the game's keys. */
export function gameButton(doc: Document, cls: string, onClick: () => void): HTMLButtonElement {
  const b = doc.createElement('button');
  b.type = 'button';
  b.className = cls;
  b.addEventListener('click', () => { b.blur(); onClick(); });
  return b;
}

function css(): string {
  const vars = '--dwg-panel:#16140a;--dwg-edge:#c9a04a;--dwg-text:#e9e1c8;--dwg-dim:#cfc6a8;--dwg-gold:#e4cc83;--dwg-bright:#ffd24a;--dwg-fill:#e3b660;--dwg-on-fill:#1a1408;';
  const s = `#${STRIP_ROOT_ID}`;
  const p = `#${PLAYER_ROOT_ID}`;
  const m = `#${HELP_MENU_ROOT_ID}`;
  return `
${s},${p},${m}{${vars}position:fixed;box-sizing:border-box;background:var(--dwg-panel);border:1px solid var(--dwg-edge);color:var(--dwg-text);
  font:14px/1.3 Inter,system-ui,sans-serif;text-align:left;user-select:none}
${s} button,${p} button,${m} button{font:inherit;cursor:pointer}
${s}{display:flex;align-items:center;border-radius:6px;white-space:nowrap;box-shadow:0 6px 20px rgba(0,0,0,.45);animation:dwg-in .2s ease-out}
${s}[data-joined="true"]{border-radius:0 6px 6px 0}
@keyframes dwg-in{from{opacity:0;transform:translateX(-8px)}to{opacity:1;transform:none}}
@media (prefers-reduced-motion: reduce){${s}{animation:none}}
${s} .dwg-lead{padding:0 12px;overflow:hidden;text-overflow:ellipsis}
${s} .dwg-lead strong{font-weight:600}
${s} .dwg-watch{height:26px;padding:0 10px 0 6px;border:0;border-radius:5px;background:var(--dwg-fill);color:var(--dwg-on-fill);font-size:13px;font-weight:700;display:flex;align-items:center;gap:3px;flex:none}
${s} .dwg-x{width:34px;height:34px;border:0;background:transparent;color:var(--dwg-dim);display:flex;align-items:center;justify-content:center;flex:none;padding:0}
${p}{width:420px;max-width:calc(100vw - 16px);border-radius:8px;overflow:hidden;box-shadow:0 10px 32px rgba(0,0,0,.6)}
${p} .dwg-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding-left:12px;height:36px;cursor:move;touch-action:none}
${p} .dwg-title{font-weight:600;color:var(--dwg-gold);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
${p} .dwg-x{width:36px;height:36px;border:0;background:transparent;color:var(--dwg-dim);display:flex;align-items:center;justify-content:center;flex:none;padding:0}
${p} .dwg-screen{position:relative;width:100%;aspect-ratio:16/9;background:#000}
${p} video{display:block;width:100%;height:100%;object-fit:cover;cursor:pointer}
${p} .dwg-paused{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;pointer-events:none;color:#fff;filter:drop-shadow(0 2px 8px rgba(0,0,0,.8))}
${p} .dwg-paused[hidden]{display:none}
${p} .dwg-failed{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;padding:0 16px;text-align:center;color:var(--dwg-dim)}
${p} .dwg-progress{height:4px;background:#4a3f20}
${p} .dwg-done{width:0;height:100%;background:var(--dwg-bright)}
${p} .dwg-foot{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:0 12px;height:40px;font-size:13px}
${p} .dwg-time{color:var(--dwg-dim)}
${p} a{color:var(--dwg-bright);text-decoration:none;font-weight:600}
${m}{width:316px;max-width:calc(100vw - 16px);padding:6px;border-radius:8px;overflow-y:auto;box-shadow:0 10px 32px rgba(0,0,0,.6)}
${m} .dwg-heading{padding:6px 12px 8px;font-size:13px;font-weight:600;color:var(--dwg-gold)}
${m} .dwg-now{display:flex;flex-direction:column;gap:6px}
${m} .dwg-item{display:flex;align-items:center;gap:12px;width:100%;min-height:44px;padding:8px 12px;border:0;border-radius:6px;background:transparent;color:var(--dwg-text);text-align:left}
${m} .dwg-now .dwg-item{background:#2a2512}
${m} .dwg-item.dwg-active,${m} .dwg-now .dwg-item.dwg-active{background:#3a3218;box-shadow:inset 0 0 0 1px var(--dwg-edge)}
${m} .dwg-ico{flex:none;color:var(--dwg-gold);display:flex}
${m} .dwg-now .dwg-ico{color:var(--dwg-bright)}
${m} .dwg-words{flex:1;min-width:0;display:flex;flex-direction:column;gap:1px}
${m} .dwg-name{font-weight:600}
${m} .dwg-sub{font-size:12px;color:var(--dwg-dim)}
${m} .dwg-len{flex:none;font-size:13px;color:var(--dwg-dim)}
${m} .dwg-sep{height:1px;margin:8px 6px;background:#4a3f20}
/* The engine's window-wide cursor is "html * {cursor: ... !important}"; ours win by specificity. */
html ${s} button,html ${p} button,html ${p} a,html ${p} video,html ${m} button{cursor:pointer!important}
html ${p} .dwg-head{cursor:move!important}
`;
}

export function ensureChromeStyle(doc: Document): void {
  if (doc.getElementById(CHROME_STYLE_ID)) return;
  const style = doc.createElement('style');
  style.id = CHROME_STYLE_ID;
  style.textContent = css();
  (doc.head ?? doc.body).appendChild(style);
}

/**
 * DreamWeave fork: the "Report an issue" modal and its "!" HUD icon. One form at a time; while it is open no keydown reaches the
 * game (same rule as the framed web pages, webpages/WebPagePanel.ts); main.ts closes it on logout and character switch.
 */
import { isKeyboardField } from '../../input/BrowserDefaults.js';
import { ZLayer, zLayer } from '../../ui/ZIndexRegistry.js';
import { closeWebPagePanel, createWebPageIcon, openWebPagePanel, type WebPagePanelOpts } from '../webpages/WebPagePanel.js';
import {
  DESCRIPTION_MAX, DESCRIPTION_MIN, REPORT_CATEGORIES, REPORT_FAILURE_TEXT, checkDescription, isReportCategory,
  type ReportCategory, type ReportDiagnostics, type ReportResult,
} from './reportIssue.js';
import { waitingText } from '../quests/stampRewards.js';

export const REPORT_FORM_ROOT_ID = 'dw-report-issue';
const STYLE_ID = 'dw-report-issue-style';

export const REPORT_NOTE = 'We include your character name, location and client details to help us fix it.';

export interface ReportIssueFormOpts {
  /** Sends one report; resolves with the outcome (ReportIssueSender.send). */
  send(cat: ReportCategory, diagnostics: ReportDiagnostics, description: string): Promise<ReportResult>;
  /** The client diagnostics, read when Send is pressed. */
  diagnostics(): ReportDiagnostics;
}

function css(): string {
  const r = `#${REPORT_FORM_ROOT_ID}`;
  return `
${r}{position:fixed;left:50%;top:50%;transform:translate(-50%,-50%);width:min(460px,92vw);box-sizing:border-box;padding:14px 16px;display:flex;flex-direction:column;gap:10px;
  background:#16140a;border:1px solid #c9a04a;border-radius:8px;box-shadow:0 10px 40px rgba(0,0,0,.7);color:#e9e1c8;font:14px/1.4 Inter,system-ui,sans-serif}
${r} h2{margin:0;font-size:16px;font-weight:600;color:#e4cc83}
${r} label{display:flex;flex-direction:column;gap:4px}
${r} select,${r} textarea{background:#0e0d06;color:#e9e1c8;border:1px solid #c9a04a;border-radius:6px;padding:6px 8px;font:inherit;box-sizing:border-box;width:100%}
${r} textarea{min-height:130px;resize:vertical}
${r} .dwri-count{align-self:flex-end;font-size:12px;color:#b9ae8a}
${r} .dwri-count.dwri-bad{color:#e08a6a}
${r} .dwri-note{font-size:12px;color:#b9ae8a;margin:0}
${r} .dwri-status{min-height:1.4em;margin:0}
${r} .dwri-status.dwri-error{color:#f0a080}
${r} .dwri-status.dwri-ok{color:#c8e8a0}
${r} .dwri-id{font-weight:600;letter-spacing:.05em}
${r} .dwri-row{display:flex;justify-content:flex-end;gap:8px}
${r} button{background:#16140a;color:#e4cc83;border:1px solid #c9a04a;border-radius:6px;padding:4px 12px;font:inherit}
${r} button:disabled{opacity:.5}
`;
}

/** One form at a time: the open one's close(), run before another opens so its key listener goes too. */
let closeCurrent: (() => void) | null = null;

/** Closes the open form, if any, and releases its key listener (main.ts teardownWorldState: a logout or character switch). */
export function closeReportIssueForm(): void {
  closeCurrent?.();
}

export function openReportIssueForm(doc: Document, host: HTMLElement, opts: ReportIssueFormOpts): { close(): void } {
  closeCurrent?.();
  closeWebPagePanel(); // the framed pages and this form are both modal: one at a time
  doc.getElementById(REPORT_FORM_ROOT_ID)?.remove();
  if (!doc.getElementById(STYLE_ID)) {
    const style = doc.createElement('style');
    style.id = STYLE_ID;
    style.textContent = css();
    (doc.head ?? doc.body).appendChild(style);
  }
  const root = doc.createElement('div');
  root.id = REPORT_FORM_ROOT_ID;
  root.style.zIndex = zLayer(ZLayer.MODAL_CONTENT);
  root.setAttribute('role', 'dialog');
  root.setAttribute('aria-label', 'Report an issue');
  root.tabIndex = -1;

  const title = doc.createElement('h2');
  title.textContent = 'Report an issue';

  const catLabel = doc.createElement('label');
  catLabel.append('Category');
  const select = doc.createElement('select');
  select.className = 'dwri-cat';
  for (const c of REPORT_CATEGORIES) {
    const o = doc.createElement('option');
    o.value = c.id;
    o.textContent = c.label;
    select.appendChild(o);
  }
  catLabel.appendChild(select);

  const descLabel = doc.createElement('label');
  descLabel.append('What went wrong?');
  const text = doc.createElement('textarea');
  text.className = 'dwri-desc';
  text.maxLength = DESCRIPTION_MAX + 200; // a soft stop; checkDescription is the rule (line breaks shrink on send)
  text.placeholder = `Describe the problem (at least ${DESCRIPTION_MIN} characters).`;
  descLabel.appendChild(text);

  const count = doc.createElement('div');
  count.className = 'dwri-count';

  const note = doc.createElement('p');
  note.className = 'dwri-note';
  note.textContent = REPORT_NOTE;

  const status = doc.createElement('p');
  status.className = 'dwri-status';
  status.setAttribute('role', 'status');

  const row = doc.createElement('div');
  row.className = 'dwri-row';
  const sendBtn = doc.createElement('button');
  sendBtn.type = 'button';
  sendBtn.className = 'dwri-send';
  sendBtn.textContent = 'Send';
  const cancelBtn = doc.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'dwri-cancel';
  cancelBtn.textContent = 'Cancel';
  row.append(sendBtn, cancelBtn);

  root.append(title, catLabel, descLabel, count, note, status, row);

  let sending = false;
  let done = false;
  const setStatus = (msg: string, kind: '' | 'error' | 'ok'): void => {
    status.textContent = msg;
    status.className = `dwri-status${kind ? ` dwri-${kind}` : ''}`;
  };
  const refresh = (): void => {
    const c = checkDescription(text.value);
    count.textContent = `${c.length} / ${DESCRIPTION_MAX}`;
    count.className = `dwri-count${c.length > DESCRIPTION_MAX ? ' dwri-bad' : ''}`;
    sendBtn.disabled = sending || !c.ok;
    select.disabled = sending;
    cancelBtn.disabled = sending;
    text.disabled = sending;
  };
  text.addEventListener('input', refresh);
  refresh();

  const onKey = (e: Event): void => {
    if (isKeyboardField(e.target as Element | null)) return; // a field's own handlers run; Esc in a field closes via the root listener below
    e.stopPropagation();
    if ((e as KeyboardEvent).key === 'Escape' && !sending) close();
  };
  // The capture listener above leaves field keys alone, so Esc typed in the textarea or select reaches the root here.
  // The Esc is consumed here: left to bubble, it would reach the game's document handler with the field gone and open Options.
  root.addEventListener('keydown', (e) => {
    if ((e as KeyboardEvent).key !== 'Escape') return;
    e.stopPropagation();
    e.preventDefault();
    if (!sending) close(); // a pending reply must land in a live form
  });
  function close(): void {
    doc.removeEventListener('keydown', onKey, true);
    root.remove();
    if (closeCurrent === close) closeCurrent = null;
  }

  const showDone = (id: string): void => {
    done = true;
    status.className = 'dwri-status dwri-ok';
    status.textContent = '';
    status.append('Report ');
    const idEl = doc.createElement('span');
    idEl.className = 'dwri-id';
    idEl.textContent = id;
    status.append(idEl, ' sent. Thank you!');
    catLabel.hidden = true;
    descLabel.hidden = true;
    count.hidden = true;
    sendBtn.hidden = true;
    cancelBtn.textContent = 'Close';
    cancelBtn.disabled = false;
  };

  sendBtn.addEventListener('click', () => {
    if (sending || done) return;
    const c = checkDescription(text.value);
    const cat = select.value;
    if (!c.ok || !isReportCategory(cat)) return;
    sending = true;
    sendBtn.textContent = 'Sending...';
    setStatus('', '');
    refresh();
    let diag: ReportDiagnostics = [];
    try { diag = opts.diagnostics(); } catch { /* a report without client details is still worth sending */ }
    void opts.send(cat, diag, text.value).then((r) => {
      sending = false;
      sendBtn.textContent = 'Send';
      if (r.ok) { showDone(r.id); return; }
      setStatus(r.why === 'server' ? r.message : REPORT_FAILURE_TEXT[r.why], 'error');
      refresh();
      text.focus();
    });
  });
  cancelBtn.addEventListener('click', close);
  doc.addEventListener('keydown', onKey, true);
  host.appendChild(root);
  closeCurrent = close;
  text.focus();
  return { close };
}

/** Opens a framed web page over the game with no report form behind it (both are modal: one at a time). */
export function openWebPagePanelExclusive(doc: Document, host: HTMLElement, opts: WebPagePanelOpts): { close(): void } {
  closeReportIssueForm();
  return openWebPagePanel(doc, host, opts);
}

/** The "!" icon: an exclamation mark in a circle, in the coin's size and style. */
const REPORT_SVG =
  '<svg viewBox="0 0 32 32" width="22" height="22" aria-hidden="true" focusable="false"><circle cx="16" cy="16" r="12" fill="none" stroke="currentColor" stroke-width="2.5"/><path fill="currentColor" d="M14.6 8.5h2.8l-.5 9.2h-1.8z"/><circle cx="16" cy="21.6" r="1.6" fill="currentColor"/></svg>';

export function createReportIssueIcon(doc: Document, onClick: () => void): HTMLButtonElement {
  const b = doc.createElement('button');
  b.type = 'button';
  b.className = 'dwap-icon dwap-report';
  b.setAttribute('aria-label', 'Report Issue');
  b.title = 'Report Issue';
  const art = doc.createElement('span');
  art.className = 'dwap-art';
  art.innerHTML = REPORT_SVG;
  b.appendChild(art);
  // The movement keys must not stay on a focused button (the HUD's rule).
  b.addEventListener('click', () => { onClick(); b.blur(); });
  return b;
}

const QUESTS_LABEL = 'Quests';
const QUESTS_TITLE = 'Quests (Ctrl+K)';
const BADGE_CSS = 'position:absolute;right:-8px;top:-8px;z-index:3;min-width:18px;height:18px;padding:0 5px;box-sizing:border-box;border-radius:9px;'
  + 'background:#ffd24a;color:#16140a;font:700 11px/18px Inter,system-ui,sans-serif;text-align:center;pointer-events:none';
/** The Quests icon: a scroll with a map pin, in the coin's size and style. It shows only while the Quests window is closed. */
const QUESTS_SVG =
  '<svg viewBox="0 0 32 32" width="22" height="22" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6h14a2 2 0 0 1 2 2v16a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2z"/><path d="M11.5 12h9M11.5 16h9M11.5 20h5"/></svg>';

export function createQuestsIcon(doc: Document, onClick: () => void): HTMLButtonElement {
  return createWindowIcon(doc, 'quests', QUESTS_LABEL, QUESTS_TITLE, QUESTS_SVG, onClick);
}

/** The gold count of waiting stamp rewards at the Quests icon's top right corner; 0 takes it off and puts the plain name back. */
export function setQuestsIconBadge(icon: HTMLElement, count: number): void {
  let pill = icon.querySelector<HTMLElement>('.dwap-badge');
  if (count > 0) {
    if (!pill) {
      pill = icon.ownerDocument.createElement('span');
      pill.className = 'dwap-badge';
      // Over the icon's face and art (z-index 1 and 2), and never in the way of the click.
      pill.style.cssText = BADGE_CSS;
      icon.appendChild(pill);
    }
    pill.textContent = String(count);
  } else pill?.remove();
  const title = count > 0 ? `${QUESTS_TITLE}\n${waitingText(count)}` : QUESTS_TITLE;
  icon.title = title;
  icon.setAttribute('aria-label', count > 0 ? title : QUESTS_LABEL);
  icon.style.overflow = count > 0 ? 'visible' : ''; // the icon clips its children otherwise
}

/** An icon that brings a closed window back. */
function createWindowIcon(doc: Document, name: string, label: string, title: string, svg: string, onClick: () => void): HTMLButtonElement {
  const b = doc.createElement('button');
  b.type = 'button';
  b.className = `dwap-icon dwap-${name}`;
  b.setAttribute('aria-label', label);
  b.title = title;
  const art = doc.createElement('span');
  art.className = 'dwap-art';
  art.innerHTML = svg;
  b.appendChild(art);
  b.addEventListener('click', () => { onClick(); b.blur(); });
  b.hidden = true; // the window starts open: the icon appears when the player closes it
  return b;
}

/** Shows or hides a window's icon (Quests) and its row slot. */
export function setWindowIconVisible(icon: HTMLElement, visible: boolean): void {
  icon.hidden = !visible;
  icon.style.display = visible ? '' : 'none';
  const slot = icon.parentElement;
  if (slot && slot.classList.contains('dwap-slot')) slot.style.display = visible ? '' : 'none';
}

/**
 * The HUD's extra icon row, in order: Abilities and Market (only when the market origin is known), then Report Issue, which
 * has no market dependency and is always present, then Quests (last, only when its opener is given). It
 * starts hidden: `setWindowIconVisible` shows it while its window is closed.
 */
export function buildHudIcons(doc: Document, o: { marketOrigin: string; openMarketPage(page: 'abilities' | 'market'): void; openReport(): void; openQuests?(): void }): HTMLElement[] {
  const icons: HTMLElement[] = [];
  if (o.marketOrigin) {
    icons.push(createWebPageIcon(doc, 'abilities', () => o.openMarketPage('abilities')));
    icons.push(createWebPageIcon(doc, 'market', () => o.openMarketPage('market')));
  }
  icons.push(createReportIssueIcon(doc, o.openReport));
  if (o.openQuests) icons.push(createQuestsIcon(doc, o.openQuests));
  return icons;
}

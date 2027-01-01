/**
 * DreamWeave front door: the Start screen (design: Main.dc.html). Two cards that run at the same time: the account
 * (sign in or make one) and the game files. The DOM is built once; `update` patches it from the state, so typing,
 * focus and an open tooltip survive a progress tick.
 */
import { START_COPY as C } from './copy.js';
import type { AccountFlow } from './accountFlow.js';
import type { FilesFlow } from './filesFlow.js';
import { ICONS, button, card, checkbox, h, message, setButtonBusy, textField, tip } from './kit.js';
import type { FrontDoorState } from './state.js';
import { createFilesPanel } from './filesPanel.js';
import type { ViewHandle } from './frontDoor.js';
import { createStartGuide, type StartGuideDeps } from '../guides/startGuide.js';
import { createZoomWarning, type WidthSource } from './zoomCheck.js';

export interface StartDeps {
  doc: Document; account: AccountFlow; files: FilesFlow;
  /** The window the zoom check reads; absent = the document's own. A test passes a fake. */
  win?: (WidthSource & Pick<Window, 'addEventListener' | 'removeEventListener'>) | null;
  /** Guides & news: the video in the files card while it downloads. Absent = none. */
  guides?: Omit<StartGuideDeps, 'doc'>;
}

export function createStartView(d: StartDeps): ViewHandle {
  const { doc } = d;
  const root = h(doc, 'div', 'dwfd-start');
  root.append(
    h(doc, 'h1', 'dwfd-h1', C.heading),
    h(doc, 'p', 'dwfd-lead', C.intro),
  );
  const zoom = createZoomWarning(doc, d.win === undefined ? doc.defaultView : d.win);
  root.append(zoom.el);
  const grid = h(doc, 'div', 'dwfd-grid');
  root.append(grid, h(doc, 'p', 'dwfd-fine', C.footer, ' ', h(doc, 'span', 'dwfd-source-offer', C.sourceOffer)));

  // -- account card --
  const tips = [tip(doc, C.accountTip, C.accountTipLabel), tip(doc, C.rememberTip, C.rememberTipLabel, { small: true }), tip(doc, C.filesTip, C.filesTipLabel)];
  const acct = card(doc, { step: '1', headingId: 'dwfd-acct-h', heading: C.accountHeading, tip: tips[0] });
  const hint = h(doc, 'div', 'dwfd-hint',
    h(doc, 'div', 'dwfd-hint-row', ICONS.plus(doc), h(doc, 'span', '', h(doc, 'strong', '', C.newHereLead), C.newHereBody)),
    h(doc, 'div', 'dwfd-hint-row', ICONS.signIn(doc), h(doc, 'span', '', h(doc, 'strong', '', C.playedBeforeLead), C.playedBeforeBody)));
  const form = h(doc, 'form', 'dwfd-stack');
  form.style.gap = '16px';
  form.noValidate = true;
  const name = textField(doc, { id: 'dwfd-acct', label: C.accountNameLabel, autocomplete: 'username', name: 'username', placeholder: C.accountNamePlaceholder });
  const pw = textField(doc, { id: 'dwfd-pw', label: C.passwordLabel, type: 'password', autocomplete: 'current-password', name: 'password', placeholder: C.passwordPlaceholder, showLabel: C.show, hideLabel: C.hide, showAria: C.showPasswordLabel });
  const remember = checkbox(doc, C.remember, { checked: true, onChange: (c) => d.account.setRemember(c) });
  // The (i) sits beside the label, not inside it: a click on the tooltip button must not toggle the box.
  const rememberRow = h(doc, 'div', 'dwfd-check-row', remember.label, tips[1].root);
  const cont = button(doc, C.continue, { large: true });
  cont.type = 'submit';
  cont.dataset.dwTest = 'start-continue';
  const result = h(doc, 'div', 'dwfd-stack');
  result.style.gap = '16px';
  const note = h(doc, 'p', 'dwfd-note', C.continueNote);
  form.append(name.wrap, pw.wrap, rememberRow, cont, result, note);
  // A browser (Chrome's saved-password fill, autofill) can set a field with no input event, or set both fields and then
  // fire an event on one only. So any input/change/submit pulls BOTH fields' DOM values into the state, and the state
  // only ever reaches the DOM through `lastPushed` below: a DOM value the state has not seen is never overwritten.
  const pullFields = (): void => {
    const cur = d.account.current();
    if (name.input.value !== cur.name) d.account.setName(name.input.value);
    if (pw.input.value !== cur.password) d.account.setPassword(pw.input.value);
  };
  for (const i of [name.input, pw.input]) for (const t of ['input', 'change'] as const) i.addEventListener(t, pullFields);
  // Fields filled with no event leave the state empty, so Continue is disabled and a submit cannot be reached: focusing
  // or pressing anywhere in the form pulls the values first, which enables Continue.
  for (const t of ['focusin', 'pointerdown'] as const) form.addEventListener(t, pullFields);
  form.addEventListener('submit', (e) => { e.preventDefault(); pullFields(); void d.account.continue(); });
  acct.body.append(hint, form);

  // -- files card --
  const files = card(doc, { step: '2', headingId: 'dwfd-files-h', heading: C.filesHeading, tip: tips[2] });
  grid.append(acct.section, files.section);
  const guides = d.guides;
  const filesPanel = createFilesPanel(doc, d.files, guides && (() => createStartGuide({ doc, ...guides })));
  files.body.append(filesPanel.el);

  // -- patching --
  // The last state value this view wrote into each input. A store update (a download progress tick) must not copy the
  // state over a value the browser filled that the state has not caught up with yet; only a state value that CHANGED
  // since the last push (prefill, sign out) is written.
  const lastPushed = { name: '', password: '' };
  const syncAccount = (s: FrontDoorState): void => {
    const a = s.account;
    if (a.name !== lastPushed.name) { lastPushed.name = a.name; if (name.input.value !== a.name) name.input.value = a.name; }
    if (a.password !== lastPushed.password) { lastPushed.password = a.password; if (pw.input.value !== a.password) pw.input.value = a.password; }
    if (remember.input.checked !== a.remember) remember.input.checked = a.remember;
    cont.disabled = a.busy || a.name.trim() === '' || a.password === '';
    setButtonBusy(cont, a.busy);
    const r = a.result;
    const nm = a.name.trim().toLowerCase();
    const msgs: HTMLElement[] = [];
    if (r.kind === 'created') msgs.push(message(doc, 'ok', C.createdPrefix, h(doc, 'strong', '', nm), C.createdSuffix));
    else if (r.kind === 'wrongPassword') msgs.push(message(doc, 'error', C.wrongPrefix, h(doc, 'strong', '', nm), C.wrongSuffix));
    else if (r.kind === 'error') msgs.push(message(doc, 'error', r.message));
    const bad = r.kind === 'error' || r.kind === 'wrongPassword';
    for (const i of [name.input, pw.input]) {
      if (bad) { i.setAttribute('aria-invalid', 'true'); i.setAttribute('aria-describedby', 'dwfd-acct-msg'); } else { i.removeAttribute('aria-invalid'); i.removeAttribute('aria-describedby'); }
    }
    if (msgs[0]) msgs[0].id = 'dwfd-acct-msg';
    const key = `${r.kind}|${nm}|${r.kind === 'error' ? r.message : ''}`;
    if (result.dataset.key !== key) { result.dataset.key = key; result.replaceChildren(...msgs); }
  };
  const syncFiles = (s: FrontDoorState): void => { filesPanel.update(s.files); };

  return {
    el: root,
    update(s) { syncAccount(s); syncFiles(s); },
    dispose() { zoom.dispose(); filesPanel.dispose(); for (const t of tips) t.dispose(); },
  };
}

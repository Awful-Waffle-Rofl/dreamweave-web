/**
 * The strict playtest's dialog policy (packages/renderer/src/dreamweave/dialogPolicy.ts) and the GameUI plates it reads.
 *
 * The first half is the pure engine on a fake page (chooseButton, DialogPolicy, createDialogPolicy's build gate). The second half is the REAL GameUI under
 * happy-dom with no LayoutRenderer, so every dialog is the hand-placed fallback plate: a PopupString is listed in agentDialogs, auto-OK'd with an event,
 * an unmatched confirmation is answered No, and a rule can answer Yes.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chooseButton, compileRules, createDialogPolicy, DialogPolicy, MAX_PENDING_ANSWERS, type DialogPolicyDeps, type PolicyDialog } from '../packages/renderer/src/dreamweave/dialogPolicy.js';
import { mountGameUI, type GameUIFixture } from './_harness/gameui.js';

/** A page with a list of open dialogs and windows; `answer` removes the dialog it presses. */
function fakePage(dialogs: PolicyDialog[], windows: string[] = []) {
  const pressed: string[] = [];
  const events: string[] = [];
  const closed: string[] = [];
  let modal: string | null = null;
  const deps: DialogPolicyDeps = {
    dialogs: () => dialogs.map((d) => ({ text: d.text, buttons: [...d.buttons] })),
    answer: (label, index) => { const d = dialogs[index]; if (!d || !d.buttons.includes(label)) return false; pressed.push(`${label}:${d.text}`); dialogs.splice(index, 1); return true; },
    openWindows: () => [...windows],
    closeWindow: (name) => { const i = windows.findIndex((w) => w === name || w.startsWith(`${name} (`)); if (i < 0) return `no ${name}`; windows.splice(i, 1); closed.push(name); return null; },
    modal: () => modal,
    emit: (t) => events.push(t),
  };
  return { deps, pressed, events, closed, setModal: (m: string | null) => { modal = m; } };
}

describe('chooseButton', () => {
  const rules = compileRules([{ text: 'abandon', button: 'Yes' }, { text: 'sell', button: 'Maybe' }]);
  it('a dialog with ONE button is answered with it, whatever it says and whatever the rules say', () => {
    expect(chooseButton(rules, { text: 'Welcome', buttons: ['OK'] })).toEqual({ button: 'OK', why: 'ok-only' });
    expect(chooseButton(rules, { text: 'abandon it', buttons: ['Continue'] })).toEqual({ button: 'Continue', why: 'ok-only' });
  });
  it('a Yes/No takes the first matching rule whose button the dialog has (case-insensitive), else No', () => {
    expect(chooseButton(rules, { text: 'Do you want to ABANDON your house?', buttons: ['Yes', 'No'] })).toEqual({ button: 'Yes', why: 'rule' });
    // A rule that matches the text but names a button the dialog lacks is skipped, not forced.
    expect(chooseButton(rules, { text: 'sell this?', buttons: ['Yes', 'No'] })).toEqual({ button: 'No', why: 'default-no' });
    expect(chooseButton([], { text: 'Are you sure?', buttons: ['Yes', 'No'] })).toEqual({ button: 'No', why: 'default-no' });
    expect(chooseButton(rules, { text: 'Are you sure?', buttons: ['yes', 'no'] })).toEqual({ button: 'no', why: 'default-no' });
  });
  it('a Done/Cancel box is Cancelled; a dialog with no No, no Cancel and no rule is left open; one with no buttons too', () => {
    expect(chooseButton([], { text: 'Type the name', buttons: ['Done', 'Cancel'] })).toEqual({ button: 'Cancel', why: 'default-no' });
    expect(chooseButton([], { text: 'Pick', buttons: ['Red', 'Blue'] })).toBeNull();
    expect(chooseButton([], { text: 'Entering World', buttons: [] })).toBeNull();
  });
  it('the first matching rule wins, in order', () => {
    const r = compileRules([{ text: 'house', button: 'No' }, { text: 'house', button: 'Yes' }]);
    expect(chooseButton(r, { text: 'your house', buttons: ['Yes', 'No'] })).toEqual({ button: 'No', why: 'rule' });
  });
  it('a bad rule is an Error naming it, at set time', () => {
    expect(() => compileRules([{ text: '(', button: 'Yes' }])).toThrow(/rule 0: bad regex/);
    expect(() => compileRules([{ text: 'x', button: ' ' }])).toThrow(/rule 0/);
  });
});

describe('DialogPolicy', () => {
  it('does nothing until the runner sets rules: a hand-driven page keeps its dialogs', () => {
    const p = fakePage([{ text: 'Hello', buttons: ['OK'] }]);
    const pol = new DialogPolicy(p.deps);
    pol.tick();
    expect(p.pressed).toEqual([]);
    expect(pol.sweep()).toEqual({ answered: [], modal: null });
    expect(p.pressed).toEqual([]);
  });

  it('the tick answers at once and emits one event per answer with the text and the button; the next sweep hands the answers over once', () => {
    const p = fakePage([{ text: 'Welcome to\n  Asheron\'s Call', buttons: ['OK'] }, { text: 'Leave?', buttons: ['Yes', 'No'] }]);
    const pol = new DialogPolicy(p.deps);
    pol.setRules([]);
    pol.tick();
    expect(p.pressed).toEqual(['OK:Welcome to\n  Asheron\'s Call', 'No:Leave?']);
    expect(p.events).toEqual(['answered "OK" (ok-only): Welcome to Asheron\'s Call', 'answered "No" (default-no): Leave?']);
    p.setModal('popup');
    const r = pol.sweep();
    expect(r.answered).toEqual([{ text: 'Welcome to\n  Asheron\'s Call', button: 'OK', why: 'ok-only' }, { text: 'Leave?', button: 'No', why: 'default-no' }]);
    expect(r.modal).toBe('popup');
    expect(pol.sweep().answered).toEqual([]);
  });

  it('a sweep follows a chain (an answer that opens the next dialog) but not forever', () => {
    const open: PolicyDialog[] = [{ text: 'one', buttons: ['OK'] }];
    const p = fakePage(open);
    let opened = 0;
    const answer = p.deps.answer;
    p.deps.answer = (l, i) => { const ok = answer(l, i); if (ok && opened++ < 100) open.push({ text: `next ${opened}`, buttons: ['OK'] }); return ok; };
    const pol = new DialogPolicy(p.deps);
    pol.setRules([]);
    const r = pol.sweep();
    expect(r.answered.length).toBe(12);
    expect(open.length).toBe(1);
  });

  it('a press that did not take (the dialog went between the read and the press) is not an answer', () => {
    const p = fakePage([{ text: 'gone', buttons: ['OK'] }]);
    p.deps.answer = () => false;
    const pol = new DialogPolicy(p.deps);
    pol.setRules([]);
    expect(pol.sweep().answered).toEqual([]);
    expect(p.events).toEqual([]);
  });

  it('closes an open Book and Examine window, not the others, and says so as an answer', () => {
    const p = fakePage([], ['Inventory', 'Examine', 'Book (open over the Character panel)']);
    const pol = new DialogPolicy(p.deps);
    pol.setRules([]);
    const r = pol.sweep();
    expect(p.closed).toEqual(['Examine', 'Book']);
    expect(r.answered).toEqual([{ text: 'Examine', button: 'close', why: 'close' }, { text: 'Book', button: 'close', why: 'close' }]);
  });

  it('the tick answers dialogs but never closes a Book or Examine window; only a sweep does', () => {
    const p = fakePage([{ text: 'Welcome', buttons: ['OK'] }], ['Book', 'Examine']);
    const pol = new DialogPolicy(p.deps);
    pol.setRules([]);
    pol.tick();
    pol.tick();
    expect(p.pressed).toEqual(['OK:Welcome']);
    expect(p.closed).toEqual([]);
    expect(pol.sweep().answered.map((a) => a.button)).toEqual(['OK', 'close', 'close']);
    expect(p.closed).toEqual(['Book', 'Examine']);
  });

  it('a policy nobody sweeps stays bounded: a dialog that reopens on OK, a thousand ticks, keeps the newest answers and emits a capped number of events', () => {
    const open: PolicyDialog[] = [];
    const p = fakePage(open);
    const answer = p.deps.answer;
    p.deps.answer = (l, i) => { const ok = answer(l, i); open.push({ text: 'again', buttons: ['OK'] }); return ok; };
    open.push({ text: 'again', buttons: ['OK'] });
    const pol = new DialogPolicy(p.deps);
    pol.setRules([]);
    for (let i = 0; i < 1000; i++) pol.tick();
    expect(p.events.length).toBe(MAX_PENDING_ANSWERS);
    const r = pol.sweep();
    expect(r.answered.length).toBe(MAX_PENDING_ANSWERS);
    // The sweep resets the event budget.
    const before = p.events.length;
    pol.tick();
    expect(p.events.length).toBeGreaterThan(before);
  });

  it('a dialog nobody can answer (no buttons, or two with no No) stays open: the sweep reports the blocking window for the runner to fail on', () => {
    const p = fakePage([{ text: 'Entering World', buttons: [] }, { text: 'Pick one', buttons: ['Red', 'Blue'] }]);
    p.setModal('dialog');
    const pol = new DialogPolicy(p.deps);
    pol.setRules([]);
    expect(pol.sweep()).toEqual({ answered: [], modal: 'dialog' });
    expect(p.pressed).toEqual([]);
  });

  it('setRules with a bad rule throws and keeps the earlier rules', () => {
    const p = fakePage([{ text: 'Abandon?', buttons: ['Yes', 'No'] }]);
    const pol = new DialogPolicy(p.deps);
    pol.setRules([{ text: 'abandon', button: 'Yes' }]);
    expect(() => pol.setRules([{ text: '[', button: 'Yes' }])).toThrow();
    pol.tick();
    expect(p.pressed).toEqual(['Yes:Abandon?']);
  });
});

describe('createDialogPolicy: agent TEST build only', () => {
  const deps = fakePage([]).deps;
  it('a player build gets none; the test build gets one', () => {
    expect(createDialogPolicy(deps, false)).toBeNull();
    expect(createDialogPolicy(deps, true)).toBeNull(); // no DreamWeave edition set: agentTestApiAllowed also needs it
  });
  it('and with the DreamWeave edition set, only `build` true builds it; the define absent (vitest) is a player build', async () => {
    const { setEdition, resetEdition } = await import('../packages/renderer/src/dreamweave/edition.js');
    setEdition({ edition: 'dreamweave', features: { automation: false } });
    try {
      expect(createDialogPolicy(deps, true)).toBeInstanceOf(DialogPolicy);
      expect(createDialogPolicy(deps, false)).toBeNull();
      expect(createDialogPolicy(deps)).toBeNull();
      setEdition({ edition: 'webac', features: { automation: true } });
      expect(createDialogPolicy(deps, true)).toBeNull(); // upstream's edition is not the agent TEST build either
    } finally { resetEdition(); }
  });
});

describe('the real GameUI: fallback plates are listed and the policy answers them', () => {
  let H: GameUIFixture;
  beforeEach(async () => { H = await mountGameUI(); H.ui.playUISound = () => {}; });
  afterEach(() => { H.teardown(); });

  const policyOn = (events: string[]): DialogPolicy => {
    const pol = new DialogPolicy({
      dialogs: () => H.ui.agentDialogs(),
      answer: (label, index) => H.ui.agentAnswerDialog(label, index),
      openWindows: () => H.ui.agentOpenWindows(),
      closeWindow: (name) => H.ui.agentCloseWindow(name),
      modal: () => H.ui.openBlockingWindow(),
      emit: (t) => events.push(t),
    });
    return pol;
  };

  it('a PopupString fallback plate is in agentDialogs with its OK button, and the policy OKs it with an event', () => {
    H.ui.showPopupStringDialog('If you wish to skip this tutorial, go talk to Jonathan.');
    expect(H.ui.openBlockingWindow()).toBe('popup');
    expect(H.ui.agentDialogs()).toEqual([{ text: 'If you wish to skip this tutorial, go talk to Jonathan.', buttons: ['OK'] }]);
    const events: string[] = [];
    const pol = policyOn(events);
    pol.setRules([]);
    const r = pol.sweep();
    expect(r.answered).toEqual([{ text: 'If you wish to skip this tutorial, go talk to Jonathan.', button: 'OK', why: 'ok-only' }]);
    expect(r.modal).toBeNull();
    expect(H.ui.popupStringDialogCount).toBe(0);
    expect(H.ui.agentDialogs()).toEqual([]);
    expect(events).toEqual(['answered "OK" (ok-only): If you wish to skip this tutorial, go talk to Jonathan.']);
  });

  it('two popups open together are both answered, oldest first', () => {
    H.ui.showPopupStringDialog('first');
    H.ui.showPopupStringDialog('second');
    const pol = policyOn([]);
    pol.setRules([]);
    expect(pol.sweep().answered.map((a) => a.text)).toEqual(['first', 'second']);
    expect(H.ui.openBlockingWindow()).toBeNull();
  });

  it('the OK message dialog fallback plate is listed and its OK runs the dialog\'s own onOk', () => {
    let ok = 0;
    expect(H.ui.showMessageDialog('Your character is being deleted.', () => { ok++; })).toBe(true);
    expect(H.ui.agentDialogs()).toEqual([{ text: 'Your character is being deleted.', buttons: ['OK'] }]);
    const pol = policyOn([]);
    pol.setRules([]);
    pol.sweep();
    expect(ok).toBe(1);
    expect(H.ui.openBlockingWindow()).toBeNull();
  });

  it('an unmatched confirmation fallback plate is answered No; a rule that matches answers Yes', () => {
    const answers: boolean[] = [];
    H.ui.showConfirmationDialog('Do you really want to leave?', (a: boolean) => answers.push(a));
    expect(H.ui.openBlockingWindow()).toBe('confirm');
    expect(H.ui.agentDialogs()).toEqual([{ text: 'Do you really want to leave?', buttons: ['Yes', 'No'] }]);
    const events: string[] = [];
    const pol = policyOn(events);
    pol.setRules([{ text: 'abandon your house', button: 'Yes' }]);
    expect(pol.sweep().answered).toEqual([{ text: 'Do you really want to leave?', button: 'No', why: 'default-no' }]);
    expect(answers).toEqual([false]);
    expect(events).toEqual(['answered "No" (default-no): Do you really want to leave?']);

    H.ui.showConfirmationDialog('Do you want to abandon your house?', (a: boolean) => answers.push(a));
    expect(pol.sweep().answered).toEqual([{ text: 'Do you want to abandon your house?', button: 'Yes', why: 'rule' }]);
    expect(answers).toEqual([false, true]);
    expect(H.ui.openBlockingWindow()).toBeNull();
  });

  it('a Done/Cancel text-entry fallback plate is listed and Cancelled', () => {
    let typed: string | null = null;
    H.ui.showTextEntryDialog('Name your pet', (t: string) => { typed = t; });
    expect(H.ui.agentDialogs()).toEqual([{ text: 'Name your pet', buttons: ['Done', 'Cancel'] }]);
    const pol = policyOn([]);
    pol.setRules([]);
    expect(pol.sweep().answered).toEqual([{ text: 'Name your pet', button: 'Cancel', why: 'default-no' }]);
    expect(typed).toBeNull();
    expect(H.ui.openBlockingWindow()).toBeNull();
  });
});

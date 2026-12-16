/**
 * DreamWeave agent TEST build: the dialog policy of a strict playtest run (docs/superpowers/specs/strict-playtest-design, step 7).
 *
 * A server popup (a PopupString from an NPC's PopUp emote), a Yes/No confirmation or a book left open stops a strict run's next action, so the
 * test page answers them itself, the way a player would click through them:
 *   - a dialog with ONE button (an OK message or popup) is answered with that button at once;
 *   - a dialog with several buttons is answered by the first runner-supplied rule whose text regex matches the dialog text AND whose button the
 *     dialog has; with no such rule it is answered No (Cancel for a Done/Cancel entry box); with neither button it is left open;
 *   - an open Book or Examine window is closed, by `sweep()` only: the page tick never closes a window, because a book the agent just opened is still being
 *     read (AgentApi.use / readBook) when the next tick fires, and closing it there would reset the book state under the read.
 * "OK-only" means ANY dialog with exactly one button: the button is pressed whatever it says. Today every one-button plate is an OK plate (the message and
 * PopupString plates); a future single-button plate with a destructive label would be pressed too, so give it a second button or extend `chooseButton`.
 * Every answer is told to `emit` (the agent API's `dialog` event: the text and the button). `sweep()` is what the runner calls after each action:
 * it does the same work at once, then reports what it answered and which blocking window (GameUI.openBlockingWindow) is still open.
 *
 * Agent TEST build only. main.ts builds this inside the `DW_AGENT_BUILD && exposeApi` branch and hangs it on the page API as `dwDialogPolicy` and
 * `dwPopupSweep`; a DreamWeave player bundle folds that branch away, so this module and both property names leave the bundle
 * (tools/check-built-assets.mjs lists `dwDialogPolicy` in AGENT_MARKERS and tools/agent-build-proof.sh checks the built output). `createDialogPolicy`
 * also refuses to build outside an agent test build, so a caller that skipped the branch still gets nothing.
 */
import { agentTestApiAllowed } from './edition.js';

/** One rule of the runner's policy: a dialog whose text matches `text` (a RegExp source, case-insensitive) is answered `button`. */
export interface DialogRule { text: string; button: string }

/** An open dialog as GameUI.agentDialogs reports it. */
export interface PolicyDialog { text: string; buttons: string[] }

/** Why a button was pressed: the only button, a rule of the runner, the default No (or Cancel), or a window closed. */
export type AnswerWhy = 'ok-only' | 'rule' | 'default-no' | 'close';

/** One answer: the dialog's text (or the closed window's name) and the button (`close` for a window). */
export interface DialogAnswer { text: string; button: string; why: AnswerWhy }

/** What the runner reads after an action: what was answered since the last sweep, and the blocking window still open (GameUI.openBlockingWindow's class), if any. */
export interface SweepResult { answered: DialogAnswer[]; modal: string | null }

/** The windows the policy closes: a book or note, and the Examine panel. They are not dialogs (no button answers them). */
const CLOSED_WINDOWS: readonly string[] = ['Book', 'Examine'];

/** The most answers kept for the runner, and the most `dialog` events emitted between two sweeps: a policy left on with no runner (a dialog that reopens on OK) stays bounded; the oldest are dropped. */
export const MAX_PENDING_ANSWERS = 200;

/** The most answers one sweep makes: a dialog that opens the next one on its answer is followed, but never forever. */
const MAX_ANSWERS_PER_SWEEP = 12;

export interface DialogPolicyDeps {
  dialogs(): PolicyDialog[];
  /** Press `label` on the open dialog at `index` (oldest first); false when it is gone. */
  answer(label: string, index: number): boolean;
  openWindows(): string[];
  closeWindow(name: string): string | null;
  /** GameUI.openBlockingWindow. */
  modal(): string | null;
  /** The agent API's `dialog` event: one line per answer. */
  emit(text: string): void;
}

interface CompiledRule { re: RegExp; button: string }

/** The rules as regexes; an unusable rule (an empty button, a regex that does not compile) is an Error naming it, so a typo fails the run's start, not a popup. */
export function compileRules(rules: readonly DialogRule[]): CompiledRule[] {
  return rules.map((r, i) => {
    if (typeof r.text !== 'string' || typeof r.button !== 'string' || r.button.trim() === '') throw new Error(`dialog rule ${i}: needs a text regex and a button`);
    try { return { re: new RegExp(r.text, 'i'), button: r.button.trim() }; } catch (e) { throw new Error(`dialog rule ${i}: bad regex "${r.text}": ${(e as Error).message}`); }
  });
}

const same = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();

/** Which button answers `d`, and why; null when none can (no single button, no rule, no No or Cancel). Pure. */
export function chooseButton(rules: readonly CompiledRule[], d: PolicyDialog): { button: string; why: AnswerWhy } | null {
  if (d.buttons.length === 1) return { button: d.buttons[0]!, why: 'ok-only' };
  for (const r of rules) {
    if (!r.re.test(d.text)) continue;
    const b = d.buttons.find((x) => same(x, r.button));
    if (b !== undefined) return { button: b, why: 'rule' };
  }
  const no = d.buttons.find((x) => same(x, 'No')) ?? d.buttons.find((x) => same(x, 'Cancel'));
  return no !== undefined ? { button: no, why: 'default-no' } : null;
}

export class DialogPolicy {
  private rules: CompiledRule[] = [];
  /** Off until the runner sets rules (`setRules`): a page nobody set a policy on (the daemon's own tools, a hand-driven test tab) answers nothing by itself. */
  private enabled = false;
  /** Answers made since the runner last read them (the tick answers between its sweeps). */
  private pending: DialogAnswer[] = [];

  constructor(private readonly deps: DialogPolicyDeps) {}

  /** Replace the rules (an empty list leaves only the defaults). Throws on an unusable rule, leaving the old ones. */
  setRules(rules: readonly DialogRule[]): { ok: true; rules: number } {
    this.rules = compileRules(rules);
    this.enabled = true;
    return { ok: true, rules: this.rules.length };
  }

  /** Events emitted since the last sweep (capped at MAX_PENDING_ANSWERS). */
  private emitted = 0;

  private note(a: DialogAnswer): void {
    this.pending.push(a);
    if (this.pending.length > MAX_PENDING_ANSWERS) this.pending.splice(0, this.pending.length - MAX_PENDING_ANSWERS);
    if (this.emitted >= MAX_PENDING_ANSWERS) return;
    this.emitted++;
    this.deps.emit(`answered "${a.button}" (${a.why}): ${a.text.replace(/\s+/g, ' ').slice(0, 200)}`);
  }

  /** Answer every answerable open dialog, then (`closeWindows`, a sweep only) close an open Book or Examine window. */
  private act(closeWindows: boolean): void {
    for (let n = 0; n < MAX_ANSWERS_PER_SWEEP; n++) {
      const open = this.deps.dialogs();
      let done = false;
      for (let i = 0; i < open.length && !done; i++) {
        const pick = chooseButton(this.rules, open[i]!);
        if (pick === null) continue;
        // Only a press that took counts: a dialog that vanished between the read and the press is not an answer.
        if (this.deps.answer(pick.button, i)) { this.note({ text: open[i]!.text, button: pick.button, why: pick.why }); done = true; }
      }
      if (!done) break;
    }
    if (!closeWindows) return;
    for (const w of this.deps.openWindows()) {
      const name = CLOSED_WINDOWS.find((c) => w === c || w.startsWith(`${c} (`));
      if (name !== undefined && this.deps.closeWindow(name) === null) this.note({ text: name, button: 'close', why: 'close' });
    }
  }

  /** The page tick (about ten a second): answer dialogs at once. It never closes a window (see the header). */
  tick(): void { if (this.enabled) this.act(false); }

  /** After a runner action: answer and close what is open now, hand back every answer since the last read and the blocking window still open. */
  sweep(): SweepResult {
    if (this.enabled) this.act(true);
    const answered = this.pending;
    this.pending = [];
    this.emitted = 0;
    return { answered, modal: this.deps.modal() };
  }
}

/**
 * The policy for this build: null unless it is the agent TEST build (`build` overrides the define for a test), so a player bundle, or a caller that
 * missed main.ts's folded branch, never has one.
 */
export function createDialogPolicy(deps: DialogPolicyDeps, build?: boolean): DialogPolicy | null {
  return agentTestApiAllowed(build) ? new DialogPolicy(deps) : null;
}

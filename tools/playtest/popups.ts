/**
 * The runner's side of the strict playtest's popup handling (docs/superpowers/specs/strict-playtest-design, step 7).
 *
 * The page (agent TEST build only, packages/renderer/src/dreamweave/dialogPolicy.ts) answers game popups by itself: an OK-only dialog with its one
 * button, a Yes/No by the runner's rules (else No), and it closes Book and Examine windows. This file is what the runner does about it:
 *   - `setPolicy(rules)` once at session start (`window.__acAgent.dwDialogPolicy`);
 *   - `sweep()` after every action (`window.__acAgent.dwPopupSweep`): the answers made since the last sweep, and the blocking window still open;
 *   - the executor fails the guide `runner` with `modal-left-open:<kind>` when one stays open past the settle time.
 */
import { readFileSync } from 'node:fs';

/** One runner rule: a dialog whose text matches the regex `text` (case-insensitive) is answered with `button`. */
export interface DialogRule { text: string; button: string }

/** One answer the page made: the dialog's text (or the closed window's name) and the button (`close` for a window); `why` is ok-only | rule | default-no | close. */
export interface PopupAnswer { text: string; button: string; why: string }

export interface PopupSweep { answered: PopupAnswer[]; modal: string | null }

/** What the executor needs: set the policy, and sweep after an action. */
export interface PopupPort {
  setPolicy(rules: DialogRule[]): Promise<void>;
  sweep(): Promise<PopupSweep>;
}

/** The reason token of a guide failed by a window that stayed open: exactly `modal-left-open:<kind>` (kind: popup | message | confirm | dialog | book). */
export const modalLeftOpenReason = (kind: string): string => `modal-left-open:${kind}`;

/** How long a window may stay open after the sweep answered what it could: a dialog's close animation or the next dialog of a chain is not a failure. */
export const MODAL_SETTLE_MS = 3000;
/** How often the settle loop sweeps again. */
export const MODAL_POLL_MS = 500;

/** The slice of a Playwright page the port uses. */
export interface EvalPage { evaluate<R, A>(fn: (arg: A) => R, arg: A): Promise<R> }

/** The port over the page's `window.__acAgent.dwDialogPolicy` / `dwPopupSweep` (they exist in the agent TEST build only; a page without them is a setup error). */
export function makePopupPort(page: EvalPage): PopupPort {
  return {
    setPolicy: async (rules) => {
      const r = await page.evaluate((rs: DialogRule[]) => {
        const a = (window as unknown as { __acAgent?: { dwDialogPolicy?: (r: DialogRule[]) => { ok: boolean; message?: string } } }).__acAgent;
        if (!a || typeof a.dwDialogPolicy !== 'function') return { ok: false, message: 'this page has no dialog policy (not the agent TEST build?)' };
        return a.dwDialogPolicy(rs);
      }, rules);
      if (!r.ok) throw new Error(`could not set the dialog policy: ${r.message ?? 'refused'}`);
    },
    sweep: () => page.evaluate((_: null) => {
      const a = (window as unknown as { __acAgent?: { dwPopupSweep?: () => { answered: Array<{ text: string; button: string; why: string }>; modal: string | null } } }).__acAgent;
      if (!a || typeof a.dwPopupSweep !== 'function') return { answered: [], modal: null };
      return a.dwPopupSweep();
    }, null),
  };
}

/** Rules from a JSON file: an array of `{ "text": "<regex>", "button": "Yes" }`. Throws an Error naming the problem. */
export function loadDialogRules(path: string): DialogRule[] {
  let doc: unknown;
  try { doc = JSON.parse(readFileSync(path, 'utf8')); } catch (e) { throw new Error(`--dialog-rules ${path}: ${(e as Error).message}`); }
  return parseDialogRules(doc, path);
}

export function parseDialogRules(doc: unknown, from = 'dialog rules'): DialogRule[] {
  if (!Array.isArray(doc)) throw new Error(`${from}: expected an array of { "text": "<regex>", "button": "<label>" }`);
  return doc.map((r: unknown, i): DialogRule => {
    const o = r as { text?: unknown; button?: unknown } | null;
    if (o === null || typeof o !== 'object' || typeof o.text !== 'string' || typeof o.button !== 'string' || o.button.trim() === '') throw new Error(`${from}: rule ${i} needs a string "text" (a regex) and a non-empty "button"`);
    try { new RegExp(o.text, 'i'); } catch (e) { throw new Error(`${from}: rule ${i}: bad regex: ${(e as Error).message}`); }
    return { text: o.text, button: o.button };
  });
}

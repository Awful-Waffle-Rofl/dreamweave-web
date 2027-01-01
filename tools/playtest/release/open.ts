/**
 * Release check: a client that never reaches the world gets ONE second try (a page was seen to hang before it connected, cause unknown). A
 * server refusal is not a hang: it is reported with its words and not retried. Pure: the page work is the caller's.
 */

export const FIRST_TRY_MS = 120_000;
export const SECOND_TRY_MS = 180_000;

/** What the page showed when the wait for the world ran out. */
export interface PageState { screen: string; visibility: string; connecting: boolean; characters: boolean; chargen: boolean; disconnected: string; dialogs: Array<{ text: string; buttons: string[] }> }

/** The console line the caller adds when the tab's renderer dies. */
export const CRASHED = 'page crashed';

/** A try that did not get there, or a second try that did: in report.json and summary.md. */
export interface OpenNote { text: string; console: string[]; files: string[] }

export class OpenFailed extends Error {
  constructor(message: string, readonly notes: OpenNote[]) { super(message); this.name = 'OpenFailed'; }
}

/** The client's own "nothing came back" (no socket, no answer to the login or to enter-world): not the server refusing. */
const CLIENT_SIDE = /connection failure (ID_NetError_CantSocket|ID_ConnectionError_ClientTimedOutServer)\b|no answer to the enter-world request/;

/** The server's answer when it did answer, else null (a hang). */
export function refusalOf(state: PageState | null, console: readonly string[]): string | null {
  // The client's own lines (main.ts): `[AC] ACE: ...`, `[AC] AccountBoot: ...`, `[AC] AccountBanned: ...`.
  const said = console.find((l) => /\[AC\] (ACE: .*(connection failure|refus|banned|character ?error|booted|already logged on)|Account(Boot|Banned):)/i.test(l) && !CLIENT_SIDE.test(l));
  if (said) return said;
  if (!state) return null;
  if (state.screen === 'game') return 'the client was already in the game';
  if (state.chargen) return 'the server answered: character creation is up';
  // "Entering World" lies over character select: while it is up, plain and without a button, the enter-world request is still unanswered.
  const entering = state.dialogs.some((d) => d.buttons.length === 0 && d.text === 'Entering World');
  if (state.characters && !entering) return 'the server answered: character select is up';
  // A dialog without a button is the client waiting ("Please Wait", "Entering World"), not the server answering.
  const shown = [state.disconnected, ...state.dialogs.filter((d) => d.buttons.length > 0).map((d) => d.text)].filter(Boolean).join(' | ');
  return shown && !console.some((l) => CLIENT_SIDE.test(l)) ? shown : null;
}

export type Tried<T> =
  | { ok: true; value: T }
  /** Never in the world. Any other failure (wrong build, the daemon) is thrown by the try itself and not retried. */
  | { ok: false; state: PageState | null; console: string[]; files: string[]; close: () => Promise<void> };

function describeState(s: PageState | null, console: readonly string[]): string {
  if (console.includes(CRASHED)) return 'the page crashed';
  return s ? `screen ${s.screen}, tab ${s.visibility}${s.connecting ? ', connecting screen up' : ''}` : 'the page did not answer';
}

export async function openWithRetry<T>(who: string, attempt: (n: 1 | 2, worldMs: number) => Promise<Tried<T>>): Promise<{ value: T; notes: OpenNote[] }> {
  const notes: OpenNote[] = [];
  for (const n of [1, 2] as const) {
    const worldMs = n === 1 ? FIRST_TRY_MS : SECOND_TRY_MS;
    let got: Tried<T>;
    try {
      got = await attempt(n, worldMs);
    } catch (e) {
      if (notes.length === 0) throw e;
      // A second try that breaks must not take the first try's hang with it.
      const why = `try ${n} failed: ${e instanceof Error ? e.message : String(e)}`;
      notes.push({ text: `${who}: ${why}`, console: [], files: [] });
      throw new OpenFailed(`${who} did not open: ${why}`, notes);
    }
    if (got.ok) {
      if (n === 2) notes.push({ text: `${who} opened on the second try`, console: [], files: [] });
      return { value: got.value, notes };
    }
    const refused = refusalOf(got.state, got.console);
    notes.push({ text: `${who}: try ${n} did not reach the world in ${worldMs / 1000} s (${describeState(got.state, got.console)})`, console: got.console, files: got.files });
    await got.close().catch(() => undefined);
    if (refused !== null) throw new OpenFailed(`${who} did not open, not retried: ${refused}`, notes);
  }
  throw new OpenFailed(`${who} did not open: it did not reach the world on either try`, notes);
}

/**
 * Release check: a client that never reaches the world gets ONE second try (a page was seen to hang before it connected, cause unknown). A
 * server refusal is not a hang: it is reported with its words and not retried. Pure: the page work is the caller's.
 */

export const FIRST_TRY_MS = 120_000;
export const SECOND_TRY_MS = 180_000;

/** What the page showed when the wait for the world ran out. */
export interface PageState { screen: string; visibility: string; connecting: boolean; characters: boolean; chargen: boolean; disconnected: string; dialogs: string[] }

/** A try that did not get there, or a second try that did: in report.json and summary.md. */
export interface OpenNote { text: string; console: string[]; files: string[] }

export class OpenFailed extends Error {
  constructor(message: string, readonly notes: OpenNote[]) { super(message); this.name = 'OpenFailed'; }
}

/** The client's own "nothing came back" (no socket, no answer): not the server refusing. */
const CLIENT_SIDE = /connection failure (ID_NetError_CantSocket|ID_ConnectionError_ClientTimedOutServer)\b/;

/** The server's answer when it did answer, else null (a hang). */
export function refusalOf(state: PageState | null, console: readonly string[]): string | null {
  const said = console.find((l) => /\[AC\] ACE: .*(connection failure|refus|banned|character error|booted|already logged on)/i.test(l) && !CLIENT_SIDE.test(l));
  if (said) return said;
  if (!state) return null;
  if (state.screen === 'game') return 'the client was already in the game';
  if (state.chargen) return 'the server answered: character creation is up';
  if (state.characters) return 'the server answered: character select is up';
  const shown = [state.disconnected, ...state.dialogs].filter(Boolean).join(' | ');
  return shown && !console.some((l) => CLIENT_SIDE.test(l)) ? shown : null;
}

export type Tried<T> =
  | { ok: true; value: T }
  /** Never in the world. Any other failure (wrong build, the daemon) is thrown by the try itself and not retried. */
  | { ok: false; state: PageState | null; console: string[]; files: string[]; close: () => Promise<void> };

const describeState = (s: PageState | null): string => (s ? `screen ${s.screen}, tab ${s.visibility}${s.connecting ? ', connecting screen up' : ''}` : 'the page did not answer');

export async function openWithRetry<T>(who: string, attempt: (n: 1 | 2, worldMs: number) => Promise<Tried<T>>): Promise<{ value: T; notes: OpenNote[] }> {
  const notes: OpenNote[] = [];
  for (const n of [1, 2] as const) {
    const worldMs = n === 1 ? FIRST_TRY_MS : SECOND_TRY_MS;
    const got = await attempt(n, worldMs);
    if (got.ok) {
      if (n === 2) notes.push({ text: `${who} opened on the second try`, console: [], files: [] });
      return { value: got.value, notes };
    }
    const refused = refusalOf(got.state, got.console);
    notes.push({ text: `${who}: try ${n} did not reach the world in ${worldMs / 1000} s (${describeState(got.state)})`, console: got.console, files: got.files });
    await got.close().catch(() => undefined);
    if (refused !== null) throw new OpenFailed(`${who} did not open, not retried: ${refused}`, notes);
  }
  throw new OpenFailed(`${who} did not open: it did not reach the world on either try`, notes);
}

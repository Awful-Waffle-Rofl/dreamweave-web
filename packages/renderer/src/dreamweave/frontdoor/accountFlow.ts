/**
 * DreamWeave front door: what "Continue" does on the account card.
 *
 * One login whose result is the CharacterList (the door's DoorSession.signIn, which keeps the session up; in tests onboarding/headlessSession.ts listCharactersHeadless),
 * mapped to the design's states. ACE creates an unknown account at its first login (AuthenticationHandler.DoLoginCore,
 * when AllowAutoAccountCreation and account_creation_enabled are on), so "new" and "returning" use the same call.
 *
 * "Created" cannot be read from the wire: ACE answers a created account and an existing one with no characters
 * identically. The flow sets `likelyCreated` when the CharacterList was empty (characters marked for deletion count)
 * AND this browser holds no stored account of that name. A returning player with an empty account on a fresh browser
 * therefore also sees the welcome line; it is cosmetic (the account is theirs either way).
 *
 * Account names: ACE accepts 1-50 characters (it rejects only Length > 50), lower-cased the retail way (A-Z only),
 * so Continue pre-blocks only a name over 50.
 *
 * Remember me on: the credential is written to the existing `dreamweave.account.v1` record (accountStore.ts
 * saveSignedInAccount, which never destroys a record it should keep) after the login succeeded. Off: it lives only in
 * `Session.password`, in memory for this tab.
 */
import { retailLowercase } from '@ac/network';
import { ACCOUNT_RECORD_KEPT, type DreamWeaveAccountRecord } from '../onboarding/accountStore.js';
import type { FailureReason, HeadlessListOptions, ListOutcome } from '../onboarding/headlessSession.js';
import { TODO_COPY, fill } from './copy.js';
import type { AccountForm as FrontDoorAccount, AccountResult, Store, ViewId } from './state.js';

export interface AccountFlowDeps {
  server: string;
  bridgeUrl: string;
  list(opts: HeadlessListOptions): Promise<ListOutcome>;
  /**
   * The re-list of the signed-in account (the select screen after the creator, the return from the world): on the door's live
   * session when there is one (doorSession.ts), otherwise the same as `list`. Absent = `list`.
   */
  refresh?(opts: HeadlessListOptions): Promise<ListOutcome>;
  save(server: string, username: string, password: string): Promise<unknown>;
  /** Sign out: delete the remembered record when that is safe (accountStore.forgetSignedInAccount). */
  forget?(server: string, username: string): Promise<unknown>;
  getStored(server: string): Promise<DreamWeaveAccountRecord | null>;
  show(view: ViewId): void;
  /** True when the creator is wired: an account with no characters then opens it straight after sign-in. */
  creatorAvailable?: boolean;
  /**
   * Offer the browser's password manager the credentials that just signed in (offerBrowserCredential). Sign-in runs
   * over the relay WebSocket and the form's submit is cancelled, so the browser never sees a navigation or a fetch it
   * could treat as a successful login: without this it never saves the password, and picking a remembered account name
   * later fills only that one field. Called only when Remember me is on; never awaited, and a failure is ignored.
   */
  offerCredential?(username: string, password: string): Promise<unknown> | void;
  /**
   * Tell the browser a sign-in happened: a same-document navigation after the Start form left the DOM, which is what
   * Chrome's save-password heuristic looks for (the form submit is cancelled and sign-in runs over a WebSocket, so it
   * sees nothing else). Called after show(...), only when Remember me is on; a throw is ignored.
   */
  noteSignedIn?(): void;
  /** Undo what noteSignedIn did to the URL (sign out). A throw is ignored. */
  noteSignedOut?(): void;
  /** How long the "Welcome! We created..." line stays before the view changes. */
  welcomeDelayMs?: number;
}

export const MAX_ACCOUNT_NAME = 50;

/** The name ACE stores: trimmed, A-Z lower-cased (the retail rule, network/LoginProfile.ts retailLowercase). */
export function normalizeAccountName(raw: string): string { return retailLowercase(raw.trim()); }

export function resultForFailure(reason: FailureReason): AccountResult {
  if (reason === 'credentials_refused') return { kind: 'wrongPassword' };
  if (reason === 'account_in_use') return { kind: 'error', message: TODO_COPY.accountInUse };
  return { kind: 'error', message: fill(TODO_COPY.signInFailed, { reason: TODO_COPY.reasons[reason] }) };
}

/**
 * Store a signed-in login in the browser's password manager through the Credential Management API, where the browser
 * has one (Chromium: `PasswordCredential`). The browser shows its own save prompt, so the player still decides.
 * Resolves false when the API is missing or refuses; never throws. The claim screen has its own copy
 * (return/claimScreen.ts defaultStoreCredential), which throws instead: keep the two in step.
 */
export async function offerBrowserCredential(win: Window | null | undefined, username: string, password: string): Promise<boolean> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const w = win as any;
  const Ctor = w?.PasswordCredential;
  const store = w?.navigator?.credentials?.store;
  if (typeof Ctor !== 'function' || typeof store !== 'function') return false;
  try {
    await w.navigator.credentials.store(new Ctor({ id: username, password, name: username }));
    return true;
  } catch { return false; }
}

export class AccountFlow {
  constructor(private readonly store: Store, private readonly deps: AccountFlowDeps) {}

  current(): FrontDoorAccount { return this.store.get().account; }
  setName(name: string): void { this.store.update((s) => ({ ...s, account: { ...s.account, name, result: { kind: 'none' } } })); }
  setPassword(password: string): void { this.store.update((s) => ({ ...s, account: { ...s.account, password } })); }
  setRemember(remember: boolean): void { this.store.update((s) => ({ ...s, account: { ...s.account, remember } })); }

  private result(result: AccountResult, busy = false): void {
    this.store.update((s) => ({ ...s, account: { ...s.account, busy, result } }));
  }

  /** Continue. Resolves when the attempt is over (including the welcome pause before the view changes). */
  async continue(): Promise<void> {
    const a = this.store.get().account;
    if (a.busy) return;
    const username = normalizeAccountName(a.name);
    const password = a.password;
    if (username.length === 0 || password.length === 0) return;
    if (username.length > MAX_ACCOUNT_NAME) { this.result({ kind: 'error', message: TODO_COPY.accountNameTooLong }); return; }
    this.result({ kind: 'none' }, true);

    const storedP = this.deps.getStored(this.deps.server).catch(() => null);
    let outcome: Awaited<ReturnType<AccountFlowDeps['list']>>;
    try { outcome = await this.deps.list({ url: this.deps.bridgeUrl, username, password, withSummaries: true }); } catch { outcome = { kind: 'unreachable' }; } // a rejection must not leave Continue busy forever
    if (outcome.kind === 'unreachable') { this.result({ kind: 'error', message: TODO_COPY.unreachable }); return; }
    if (outcome.kind === 'failed') { this.result(resultForFailure(outcome.reason)); return; }

    const stored = await storedP;
    const likelyCreated = outcome.characters.length === 0 && !(stored && stored.username === username);
    let notice: string | null = null;
    if (this.store.get().account.remember) { // read now: the box may have changed while the login ran
      try { void Promise.resolve(this.deps.offerCredential?.(username, password)).catch(() => undefined); } catch { /* the browser's prompt is optional */ }
      try { await this.deps.save(this.deps.server, username, password); } catch (e) {
        notice = e instanceof Error && e.message === ACCOUNT_RECORD_KEPT ? TODO_COPY.recordKept : TODO_COPY.rememberFailed;
      }
    }
    this.store.update((s) => ({
      ...s,
      session: { username, password, accountName: outcome.accountName, characters: outcome.characters, slotCount: outcome.slotCount, summaries: outcome.summaries ?? null, likelyCreated, notice },
    }));
    if (likelyCreated) {
      this.result({ kind: 'created' }, true);
      await new Promise<void>((r) => setTimeout(r, this.deps.welcomeDelayMs ?? 1500));
    }
    // Signed out during the welcome pause: the session is gone, so no view change (signOut already went to Start).
    if (!this.store.get().session) { this.result({ kind: 'none' }); return; } // clear busy: the Start form must work again
    this.result({ kind: 'none' });
    const remembered = this.store.get().account.remember;
    this.deps.show(this.deps.creatorAvailable && !outcome.characters.some((c) => !c.deleted) ? 'creator' : 'character');
    if (remembered) { try { this.deps.noteSignedIn?.(); } catch { /* optional */ } } // after the Start form left the DOM
  }

  private calls = 0;
  private applied = 0;
  private signOuts = 0;

  /**
   * List the account again (with summaries) for the select screen when it comes back from the creator, so a new
   * character shows its level and look. The signed-in credential is reused. An unreachable or failed list keeps what
   * the screen already has, and so does an answer with no summaries (the older ones stay). A character this tab already
   * lists (the creator just recorded it) is kept even when the answer lacks it. The newest listed answer wins: an older one
   * that returns later is dropped, a newer failure keeps an older success, and a call still running at sign out is dropped.
   */
  async refresh(): Promise<void> {
    const s0 = this.store.get().session;
    if (!s0) return;
    const mine = ++this.calls;
    const outs = this.signOuts;
    try {
      const { username, password } = s0;
      const o = { url: this.deps.bridgeUrl, username, password, withSummaries: true };
      const outcome = await (this.deps.refresh ? this.deps.refresh(o) : this.deps.list(o));
      // A failed answer never discards an older success; a listed one is dropped only after a sign out, or when a newer
      // listed answer already went in.
      if (outcome.kind !== 'listed' || outs !== this.signOuts || mine < this.applied) return;
      this.applied = mine;
      this.store.update((s) => {
        const cur = s.session;
        if (!cur || cur.username !== s0.username || cur.password !== s0.password) return s; // signed out, or another account since
        // Never drop a character this tab already knows (the creator just recorded it): a list can only add, a slot leaves only by deletion.
        const extra = cur.characters.filter((c) => !outcome.characters.some((o) => o.guid === c.guid));
        return { ...s, session: { ...cur, characters: [...outcome.characters, ...extra], slotCount: outcome.slotCount, summaries: outcome.summaries ?? cur.summaries ?? null } };
      });
    } catch { /* the list never rejects; a broken fake must not break the screen */ }
  }

  /**
   * Forget the signed-in session (the password leaves memory), delete the remembered record when that is safe
   * (never one with characters or an unclaimed one: forgetSignedInAccount), and go back to the Start screen.
   */
  signOut(): void {
    this.signOuts++; // a refresh still running belongs to the account that left
    const who = this.store.get().session?.username ?? null;
    this.store.update((s) => ({ ...s, session: null, play: null, account: { ...s.account, password: '', result: { kind: 'none' } } }));
    this.deps.show('start');
    try { this.deps.noteSignedOut?.(); } catch { /* optional */ }
    if (who && this.deps.forget) void this.deps.forget(this.deps.server, who).catch(() => undefined);
  }
}

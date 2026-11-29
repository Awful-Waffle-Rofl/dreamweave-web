/**
 * DreamWeave front door: what "Continue" does on the account card.
 *
 * One headless login that ends after the CharacterList (onboarding/headlessSession.ts listCharactersHeadless),
 * mapped to the design's states. ACE creates an unknown account at its first login (AuthenticationHandler.DoLoginCore,
 * when AllowAutoAccountCreation and account_creation_enabled are on), so "new" and "returning" use the same call.
 *
 * "Created" cannot be read from the wire: ACE answers a created account and an existing one with no characters
 * identically. The flow reports `created` when the login listed no characters AND this browser holds no stored
 * account of that name. A returning player with an empty account on a fresh browser therefore also sees the welcome
 * line; it is cosmetic (the account is theirs either way).
 *
 * Remember me on: the credential is written to the existing `dreamweave.account.v1` record (accountStore.ts) after
 * the login succeeded. Off: it lives only in `Session.password`, in memory for this tab.
 */
import { validGeneratedUsername, type DreamWeaveAccountRecord } from '../onboarding/accountStore.js';
import type { FailureReason, HeadlessListOptions, ListOutcome } from '../onboarding/headlessSession.js';
import { TODO_COPY, fill } from './copy.js';
import type { AccountResult, Store, ViewId } from './state.js';

export interface AccountFlowDeps {
  server: string;
  bridgeUrl: string;
  list(opts: HeadlessListOptions): Promise<ListOutcome>;
  save(server: string, username: string, password: string): Promise<unknown>;
  getStored(server: string): Promise<DreamWeaveAccountRecord | null>;
  show(view: ViewId): void;
  /** How long the "Welcome! We created..." line stays before the view changes. */
  welcomeDelayMs?: number;
}

/** ACE stores account names lower-cased; the stored record accepts [a-z0-9]{1,50} only. */
export function normalizeAccountName(raw: string): string { return raw.trim().toLowerCase(); }

export function resultForFailure(reason: FailureReason): AccountResult {
  if (reason === 'credentials_refused') return { kind: 'wrongPassword' };
  return { kind: 'error', message: fill(TODO_COPY.signInFailed, { reason: TODO_COPY.reasons[reason] }) };
}

export class AccountFlow {
  constructor(private readonly store: Store, private readonly deps: AccountFlowDeps) {}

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
    if (!validGeneratedUsername(username)) { this.result({ kind: 'error', message: TODO_COPY.accountNameRule }); return; }
    this.result({ kind: 'none' }, true);

    const storedP = this.deps.getStored(this.deps.server).catch(() => null);
    const outcome = await this.deps.list({ url: this.deps.bridgeUrl, username, password });
    if (outcome.kind === 'unreachable') { this.result({ kind: 'error', message: TODO_COPY.unreachable }); return; }
    if (outcome.kind === 'failed') { this.result(resultForFailure(outcome.reason)); return; }

    const stored = await storedP;
    const created = outcome.characters.length === 0 && !(stored && stored.username === username);
    let notice: string | null = null;
    if (a.remember) {
      try { await this.deps.save(this.deps.server, username, password); } catch { notice = TODO_COPY.rememberFailed; }
    }
    this.store.update((s) => ({
      ...s,
      session: { username, password, accountName: outcome.accountName, characters: outcome.characters, slotCount: outcome.slotCount, created, notice },
    }));
    if (created) {
      this.result({ kind: 'created' }, true);
      await new Promise<void>((r) => setTimeout(r, this.deps.welcomeDelayMs ?? 1500));
    }
    this.result({ kind: 'none' });
    this.deps.show('character');
  }

  /** Forget the signed-in session (the password leaves memory) and go back to the Start screen. */
  signOut(): void {
    this.store.update((s) => ({ ...s, session: null, account: { ...s.account, password: '', result: { kind: 'none' } } }));
    this.deps.show('start');
  }
}

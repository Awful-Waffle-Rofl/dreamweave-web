/**
 * DreamWeave onboarding (plan r2 step 8, invariant 6): the generated account, kept in this browser.
 *
 * Interface pinned for step 9 (one-click return and claim), which builds against it:
 *   DreamWeaveAccountRecord { v: 1, server, username, password, createdAt, claimed, characters: [{ name, createdAt }] }
 *   getAccount(server), markClaimed(server)
 * Timestamps are epoch milliseconds. `server` is the edition id. Storage: IndexedDB database "dreamweave", object
 * store "accounts", key = server (record name `dreamweave.account.v1`, v = 1).
 *
 * The account does not exist on the server until its first login: ACE creates an unknown account on a
 * password login (AuthenticationHandler.DoLoginCore, Config.js Server.Accounts.AllowAutoAccountCreation AND the
 * account_creation_enabled server setting) with that first password. So the record is written (and read back)
 * BEFORE the first login attempt; a crash after the server made the account can never lose its password.
 *
 * The password is never logged, and leaves this module only for the login packet.
 */

export interface DreamWeaveCharacterRecord { name: string; createdAt: number }
export interface DreamWeaveAccountRecord {
  v: 1;
  server: string;
  username: string;
  password: string;
  createdAt: number;
  claimed: boolean;
  characters: DreamWeaveCharacterRecord[];
}

export const ACCOUNT_RECORD_NAME = 'dreamweave.account.v1';
export const ACCOUNT_DB_NAME = 'dreamweave';
export const ACCOUNT_DB_VERSION = 1;
export const ACCOUNT_STORE = 'accounts';

/** The key-value backend (IndexedDB in the browser; an in-memory one in tests), keyed by server. */
export interface AccountBackend {
  get(server: string): Promise<unknown>;
  put(server: string, value: unknown): Promise<void>;
}

// -- generation ---------------------------------------------------------

/** RFC 4648 base32, lower-case: ACE stores account names lower-cased (AuthenticationDatabase.CreateAccount gets ToLower()). */
const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';
const PASSWORD_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
export const USERNAME_PREFIX = 'dw';
export const USERNAME_RANDOM_CHARS = 10;
export const PASSWORD_LENGTH = 24;

export type RandomFill = (buf: Uint8Array) => Uint8Array;
function cryptoFill(): RandomFill {
  const c = (globalThis as { crypto?: Crypto }).crypto;
  if (!c?.getRandomValues) throw new Error('this browser has no secure random source');
  return (buf) => c.getRandomValues(buf);
}

/** Unbiased picks from `alphabet` (rejection sampling over random bytes). */
function randomString(alphabet: string, length: number, fill: RandomFill): string {
  const limit = 256 - (256 % alphabet.length);
  let out = '';
  const buf = new Uint8Array(length * 2);
  while (out.length < length) {
    fill(buf);
    for (const b of buf) {
      if (b >= limit) continue;
      out += alphabet[b % alphabet.length];
      if (out.length === length) break;
    }
  }
  return out;
}

/** "dw" + 10 base32 characters: 12 characters of [a-z2-7], well inside ACE's 50-character account limit. */
export function generateUsername(fill: RandomFill = cryptoFill()): string {
  return USERNAME_PREFIX + randomString(BASE32, USERNAME_RANDOM_CHARS, fill);
}

/** 24 characters of [A-Za-z0-9] (about 143 bits). No NUL, colon or space, so every login encoding carries it intact. */
export function generatePassword(fill: RandomFill = cryptoFill()): string {
  return randomString(PASSWORD_ALPHABET, PASSWORD_LENGTH, fill);
}

/** ACE's limits for an account name the creator generates: 1-50 characters (HandleLoginRequest), lower case. */
export function validGeneratedUsername(name: string): boolean {
  return /^[a-z0-9]{1,50}$/.test(name);
}

// -- the record ---------------------------------------------------------

const isTime = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;

/** Validate a stored value as a v1 record for `server`; anything else reads as no record. */
export function parseAccountRecord(v: unknown, server?: string): DreamWeaveAccountRecord | null {
  if (!v || typeof v !== 'object') return null;
  const r = v as Record<string, unknown>;
  if (r.v !== 1 || typeof r.server !== 'string' || typeof r.username !== 'string' || typeof r.password !== 'string') return null;
  if (server !== undefined && r.server !== server) return null;
  if (!validGeneratedUsername(r.username) || r.password.length === 0 || !isTime(r.createdAt) || typeof r.claimed !== 'boolean') return null;
  if (!Array.isArray(r.characters)) return null;
  const characters: DreamWeaveCharacterRecord[] = [];
  for (const c of r.characters) {
    const ch = c as DreamWeaveCharacterRecord;
    if (!ch || typeof ch !== 'object' || typeof ch.name !== 'string' || !isTime(ch.createdAt)) return null;
    characters.push({ name: ch.name, createdAt: ch.createdAt });
  }
  return { v: 1, server: r.server, username: r.username, password: r.password, createdAt: r.createdAt, claimed: r.claimed, characters };
}

export function newAccountRecord(server: string, now: number = Date.now(), fill?: RandomFill): DreamWeaveAccountRecord {
  return { v: 1, server, username: generateUsername(fill), password: generatePassword(fill), createdAt: now, claimed: false, characters: [] };
}

// -- IndexedDB ----------------------------------------------------------

function req<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error ?? new Error('IndexedDB request failed'));
  });
}

/** The browser backend: database "dreamweave", object store "accounts", out-of-line key = server. */
export function indexedDbBackend(factory: IDBFactory | undefined = (globalThis as { indexedDB?: IDBFactory }).indexedDB): AccountBackend {
  let db: Promise<IDBDatabase> | null = null;
  const open = (): Promise<IDBDatabase> => {
    if (!factory) return Promise.reject(new Error('this browser has no IndexedDB'));
    db ??= new Promise<IDBDatabase>((resolve, reject) => {
      const r = factory.open(ACCOUNT_DB_NAME, ACCOUNT_DB_VERSION);
      r.onupgradeneeded = () => { if (!r.result.objectStoreNames.contains(ACCOUNT_STORE)) r.result.createObjectStore(ACCOUNT_STORE); };
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error ?? new Error('IndexedDB open failed'));
      r.onblocked = () => reject(new Error('IndexedDB open blocked'));
    }).catch((e) => { db = null; throw e; });
    return db;
  };
  return {
    async get(server) {
      const d = await open();
      return req(d.transaction(ACCOUNT_STORE, 'readonly').objectStore(ACCOUNT_STORE).get(server));
    },
    async put(server, value) {
      const d = await open();
      const tx = d.transaction(ACCOUNT_STORE, 'readwrite');
      tx.objectStore(ACCOUNT_STORE).put(value, server);
      // Resolved only once the transaction COMMITS: the login must not start before the password is durable.
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error('IndexedDB write failed'));
        tx.onabort = () => reject(tx.error ?? new Error('IndexedDB write aborted'));
      });
    },
  };
}

export function memoryBackend(): AccountBackend & { data: Map<string, unknown> } {
  const data = new Map<string, unknown>();
  return {
    data,
    async get(key) { return data.has(key) ? structuredClone(data.get(key)) : undefined; },
    async put(key, value) { data.set(key, structuredClone(value)); },
  };
}

let backend: AccountBackend | null = null;
const store = (): AccountBackend => (backend ??= indexedDbBackend());

/** Test hook: route the store to another backend (null = back to IndexedDB on next use). */
export function setAccountBackend(b: AccountBackend | null): void { backend = b; }

// -- the pinned API (step 9) --------------------------------------------

/** The stored account for `server`, or null (none, unreadable, or not a v1 record). Never throws. */
export async function getAccount(server: string): Promise<DreamWeaveAccountRecord | null> {
  try { return parseAccountRecord(await store().get(server), server); } catch { return null; }
}

/** Mark the account claimed (the player saved the credentials elsewhere). No record: nothing happens. */
export async function markClaimed(server: string): Promise<void> {
  const s = store();
  const r = parseAccountRecord(await s.get(server), server);
  if (!r || r.claimed) return;
  await s.put(server, { ...r, claimed: true });
}

// -- step 8's writers ---------------------------------------------------

/**
 * The account to log in with: the stored one for `server`, else a new one WRITTEN FIRST and read back. Rejects
 * when the new record could not be saved, so no login is attempted with credentials the browser does not hold.
 */
export async function saveNewAccountIfMissing(server: string, now?: number, fill?: RandomFill): Promise<DreamWeaveAccountRecord> {
  const s = store();
  const existing = parseAccountRecord(await s.get(server), server);
  if (existing) return existing;
  const rec = newAccountRecord(server, now, fill);
  await s.put(server, rec);
  const back = parseAccountRecord(await s.get(server), server);
  if (!back || back.username !== rec.username || back.password !== rec.password) throw new Error('the account could not be saved in this browser');
  return back;
}

/** Add a created character to the record (idempotent by name, case-insensitive). */
export async function addCharacter(server: string, name: string, now: number = Date.now()): Promise<DreamWeaveAccountRecord | null> {
  const s = store();
  const r = parseAccountRecord(await s.get(server), server);
  if (!r) return null;
  if (r.characters.some((c) => c.name.toLowerCase() === name.toLowerCase())) return r;
  const next = { ...r, characters: [...r.characters, { name, createdAt: now }] };
  await s.put(server, next);
  return next;
}

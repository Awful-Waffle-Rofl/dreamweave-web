/**
 * DreamWeave onboarding (plan r2 step 8, invariant 6): the generated account, kept in this browser.
 *
 * Record `dreamweave.account.v1`, shared with step 9 (one-click return and claim):
 *   { v: 1, server, username, password, createdAt, claimed: false, characters: [{ name, createdAt }] }
 * `server` is the edition id (IndexedDB is per origin, so web. and web-stage. never see each other's record).
 *
 * The account does not exist on the server until its first login: ACE creates an unknown account on a
 * password login (AuthenticationHandler.DoLoginCore, Config.js Server.Accounts.AllowAutoAccountCreation AND the
 * account_creation_enabled server setting) with that first password. So the record is written BEFORE the first
 * login attempt; a crash after the server made the account can then never lose its password.
 *
 * The password is never logged, and leaves this module only for the login packet.
 */

export const ACCOUNT_RECORD_KEY = 'dreamweave.account.v1';
export const ONBOARDING_DB_NAME = 'dreamweave-onboarding';
export const ONBOARDING_DB_VERSION = 1;
export const ONBOARDING_STORE = 'records';

export interface AccountCharacter { name: string; createdAt: string }
export interface AccountRecordV1 {
  v: 1;
  server: string;
  username: string;
  password: string;
  createdAt: string;
  claimed: boolean;
  characters: AccountCharacter[];
}

/** A small key-value store; the IndexedDB one in the browser, an in-memory one in tests. */
export interface RecordStore {
  get(key: string): Promise<unknown>;
  put(key: string, value: unknown): Promise<void>;
}

// -- generation -----------------------------------------------------------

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

// -- the record -----------------------------------------------------------

const isIso = (v: unknown): v is string => typeof v === 'string' && !Number.isNaN(Date.parse(v));

/** Validate a stored value as a v1 record; anything else reads as no record. */
export function parseAccountRecord(v: unknown): AccountRecordV1 | null {
  if (!v || typeof v !== 'object') return null;
  const r = v as Record<string, unknown>;
  if (r.v !== 1 || typeof r.server !== 'string' || typeof r.username !== 'string' || typeof r.password !== 'string') return null;
  if (!validGeneratedUsername(r.username) || r.password.length === 0 || !isIso(r.createdAt) || typeof r.claimed !== 'boolean') return null;
  if (!Array.isArray(r.characters)) return null;
  const characters: AccountCharacter[] = [];
  for (const c of r.characters) {
    if (!c || typeof c !== 'object' || typeof (c as AccountCharacter).name !== 'string' || !isIso((c as AccountCharacter).createdAt)) return null;
    characters.push({ name: (c as AccountCharacter).name, createdAt: (c as AccountCharacter).createdAt });
  }
  return { v: 1, server: r.server, username: r.username, password: r.password, createdAt: r.createdAt, claimed: r.claimed, characters };
}

export function newAccountRecord(server: string, now: Date = new Date(), fill?: RandomFill): AccountRecordV1 {
  return {
    v: 1, server, username: generateUsername(fill), password: generatePassword(fill),
    createdAt: now.toISOString(), claimed: false, characters: [],
  };
}

// -- IndexedDB ------------------------------------------------------------

function req<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error ?? new Error('IndexedDB request failed'));
  });
}

/** The browser store: database `dreamweave-onboarding`, object store `records`, out-of-line keys. */
export function indexedDbStore(factory: IDBFactory | undefined = (globalThis as { indexedDB?: IDBFactory }).indexedDB): RecordStore {
  let db: Promise<IDBDatabase> | null = null;
  const open = (): Promise<IDBDatabase> => {
    if (!factory) return Promise.reject(new Error('this browser has no IndexedDB'));
    db ??= new Promise<IDBDatabase>((resolve, reject) => {
      const r = factory.open(ONBOARDING_DB_NAME, ONBOARDING_DB_VERSION);
      r.onupgradeneeded = () => { if (!r.result.objectStoreNames.contains(ONBOARDING_STORE)) r.result.createObjectStore(ONBOARDING_STORE); };
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error ?? new Error('IndexedDB open failed'));
      r.onblocked = () => reject(new Error('IndexedDB open blocked'));
    }).catch((e) => { db = null; throw e; });
    return db;
  };
  return {
    async get(key) {
      const d = await open();
      return req(d.transaction(ONBOARDING_STORE, 'readonly').objectStore(ONBOARDING_STORE).get(key));
    },
    async put(key, value) {
      const d = await open();
      const tx = d.transaction(ONBOARDING_STORE, 'readwrite');
      tx.objectStore(ONBOARDING_STORE).put(value, key);
      // Resolved only once the transaction COMMITS: the login must not start before the password is durable.
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error('IndexedDB write failed'));
        tx.onabort = () => reject(tx.error ?? new Error('IndexedDB write aborted'));
      });
    },
  };
}

export function memoryStore(): RecordStore & { data: Map<string, unknown> } {
  const data = new Map<string, unknown>();
  return {
    data,
    async get(key) { return data.has(key) ? structuredClone(data.get(key)) : undefined; },
    async put(key, value) { data.set(key, structuredClone(value)); },
  };
}

let defaultStore: RecordStore | null = null;
const storeOr = (s?: RecordStore): RecordStore => s ?? (defaultStore ??= indexedDbStore());

// -- the API step 9 uses --------------------------------------------------

/** The stored account, or null (none, unreadable, or not a v1 record). Never throws. */
export async function getAccount(store?: RecordStore): Promise<AccountRecordV1 | null> {
  try { return parseAccountRecord(await storeOr(store).get(ACCOUNT_RECORD_KEY)); } catch { return null; }
}

/** Mark the account claimed (the player saved the credentials elsewhere). Resolves the updated record, or null with none. */
export async function markClaimed(store?: RecordStore): Promise<AccountRecordV1 | null> {
  const s = storeOr(store);
  const r = parseAccountRecord(await s.get(ACCOUNT_RECORD_KEY));
  if (!r) return null;
  const next = { ...r, claimed: true };
  await s.put(ACCOUNT_RECORD_KEY, next);
  return next;
}

/**
 * The account to log in with: the stored one for this server, else a new one WRITTEN FIRST. Rejects when the
 * new record could not be saved, so no login is attempted with credentials the browser does not hold.
 */
export async function ensureAccount(server: string, store?: RecordStore, now?: Date, fill?: RandomFill): Promise<AccountRecordV1> {
  const s = storeOr(store);
  const existing = parseAccountRecord(await s.get(ACCOUNT_RECORD_KEY));
  if (existing && existing.server === server) return existing;
  if (existing) throw new Error(`this browser already holds an account for ${existing.server}`);
  const rec = newAccountRecord(server, now, fill);
  await s.put(ACCOUNT_RECORD_KEY, rec);
  const back = parseAccountRecord(await s.get(ACCOUNT_RECORD_KEY));
  if (!back || back.username !== rec.username || back.password !== rec.password) throw new Error('the account could not be saved in this browser');
  return back;
}

/** Add a created character to the record (idempotent by name, case-insensitive). */
export async function recordCharacter(name: string, store?: RecordStore, now: Date = new Date()): Promise<AccountRecordV1 | null> {
  const s = storeOr(store);
  const r = parseAccountRecord(await s.get(ACCOUNT_RECORD_KEY));
  if (!r) return null;
  if (r.characters.some((c) => c.name.toLowerCase() === name.toLowerCase())) return r;
  const next = { ...r, characters: [...r.characters, { name, createdAt: now.toISOString() }] };
  await s.put(ACCOUNT_RECORD_KEY, next);
  return next;
}

/** Test hook: forget the cached default store. */
export function resetDefaultStore(): void { defaultStore = null; }

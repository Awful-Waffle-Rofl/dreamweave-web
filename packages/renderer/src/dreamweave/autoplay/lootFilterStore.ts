/**
 * DreamWeave fork, auto-play: the player's loot filter files and which filter the Loot switch uses (design "Filters: Picker").
 *
 * The store keeps each loaded file as its text in the browser (IndexedDB, parsed again at load), shared by every character
 * and replaced by a file of the same name; the choice is kept per `who` (server and character) in localStorage. Storage that
 * fails never throws into the panel: the file is kept for this page and save() says it was not remembered.
 *
 * Its own database: a new store in `dreamweave-files` (files/folderBinding.ts) would need that database's version raised,
 * and a tab or an older build that opens it at version 1 would then get a VersionError and lose its folder binding.
 *
 * The picker is the panel's view of the two, without a DOM: the filter in force (`rules`), the dropdown's options and the
 * lines said under it. Nothing is uploaded.
 */
import type { LootRule } from '@ac/shared';
import { loadLootFilterFile, parseLootFilter, type LootFilterLoad } from './lootFilter.js';
import { DEFAULT_LOOT_PRESET, LOOT_PRESETS, type LootPresetId } from './lootPresets.js';

export type LootFilterChoice = { kind: 'preset'; id: LootPresetId } | { kind: 'file'; name: string };

export const LOOT_FILTER_DB_NAME = 'dreamweave-loot-filters';
const LOOT_FILTER_STORE = 'files';
/** localStorage key prefix of a character's choice (`dw-autoplay-` prefix, as the panel's switches). */
export const LOOT_FILTER_CHOICE_KEY = 'dw-autoplay-loot-filter:';
/** A database open that neither answers nor fails is given up. */
const IDB_OPEN_TIMEOUT_MS = 3000;

/** One stored file. */
interface FilterRecord { v: 1; name: string; text: string }

export interface FilterFileBackend {
  all(): Promise<unknown[]>;
  get(name: string): Promise<unknown>;
  put(name: string, record: unknown): Promise<void>;
  delete(name: string): Promise<void>;
}

const asRecord = (v: unknown): FilterRecord | null => {
  const r = v as Partial<FilterRecord> | null | undefined;
  return r && r.v === 1 && typeof r.name === 'string' && r.name !== '' && typeof r.text === 'string' ? (r as FilterRecord) : null;
};

export function memoryFilterBackend(): FilterFileBackend & { data: Map<string, unknown> } {
  const data = new Map<string, unknown>();
  return {
    data,
    async all() { return [...data.values()]; },
    async get(name) { return data.get(name); },
    async put(name, record) { data.set(name, record); },
    async delete(name) { data.delete(name); },
  };
}

export function indexedDbFilterBackend(factory: IDBFactory | undefined = (globalThis as { indexedDB?: IDBFactory }).indexedDB): FilterFileBackend {
  let db: Promise<IDBDatabase> | null = null;
  const open = (): Promise<IDBDatabase> => {
    if (!factory) return Promise.reject(new Error('this browser has no IndexedDB'));
    db ??= new Promise<IDBDatabase>((resolve, reject) => {
      let settled = false;
      const fail = (e: unknown): void => { if (settled) return; settled = true; clearTimeout(timer); reject(e); };
      const timer = setTimeout(() => fail(new Error('IndexedDB open timed out')), IDB_OPEN_TIMEOUT_MS);
      const r = factory.open(LOOT_FILTER_DB_NAME, 1);
      r.onupgradeneeded = () => { if (!r.result.objectStoreNames.contains(LOOT_FILTER_STORE)) r.result.createObjectStore(LOOT_FILTER_STORE); };
      r.onsuccess = () => {
        const d = r.result;
        if (settled) { d.close(); return; }
        settled = true;
        clearTimeout(timer);
        d.onversionchange = () => { d.close(); db = null; };
        d.onclose = () => { db = null; };
        resolve(d);
      };
      r.onerror = () => fail(r.error ?? new Error('IndexedDB open failed'));
      r.onblocked = () => fail(new Error('IndexedDB open blocked by another connection'));
    }).catch((e) => { db = null; throw e; });
    return db;
  };
  const read = async <T>(run: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> => {
    const d = await open();
    const r = run(d.transaction(LOOT_FILTER_STORE, 'readonly').objectStore(LOOT_FILTER_STORE));
    return new Promise<T>((resolve, reject) => {
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error ?? new Error('IndexedDB request failed'));
    });
  };
  const write = async (run: (s: IDBObjectStore) => void): Promise<void> => {
    const d = await open();
    const tx = d.transaction(LOOT_FILTER_STORE, 'readwrite');
    const done = new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('IndexedDB write failed'));
      tx.onabort = () => reject(tx.error ?? new Error('IndexedDB write aborted'));
    });
    run(tx.objectStore(LOOT_FILTER_STORE));
    await done;
  };
  return {
    all: () => read((s) => s.getAll()),
    get: (name) => read((s) => s.get(name)),
    put: (name, record) => write((s) => { s.put(record, name); }),
    delete: (name) => write((s) => { s.delete(name); }),
  };
}

export interface LootFilterStore {
  /** The names of the files kept, sorted. */
  list(): Promise<string[]>;
  /** null: no such file (or its record is not one). Rejects when storage cannot be read. */
  load(name: string): Promise<LootFilterLoad | null>;
  /** `remembered` false: storage failed, the file is kept for this page only. */
  save(name: string, text: string): Promise<{ remembered: boolean }>;
  remove(name: string): Promise<void>;
  choice(who: string): LootFilterChoice;
  choose(who: string, choice: LootFilterChoice): void;
}

const DEFAULT_CHOICE: LootFilterChoice = { kind: 'preset', id: DEFAULT_LOOT_PRESET };
const isPreset = (id: unknown): id is LootPresetId => typeof id === 'string' && Object.prototype.hasOwnProperty.call(LOOT_PRESETS, id);

function parseChoice(raw: string | null | undefined): LootFilterChoice {
  try {
    const c = JSON.parse(raw ?? 'null') as { kind?: unknown; id?: unknown; name?: unknown } | null;
    if (c?.kind === 'preset' && isPreset(c.id)) return { kind: 'preset', id: c.id };
    if (c?.kind === 'file' && typeof c.name === 'string' && c.name !== '') return { kind: 'file', name: c.name };
  } catch { /* a garbage value: the default */ }
  return DEFAULT_CHOICE;
}

export function createLootFilterStore(o: {
  files: FilterFileBackend;
  prefs: Pick<Storage, 'getItem' | 'setItem'> | null;
  parse?: typeof parseLootFilter;
}): LootFilterStore {
  const parse = o.parse ?? parseLootFilter;
  /** Files storage would not take: kept for this page. */
  const session = new Map<string, string>();
  /** Choices made on this page, ahead of a storage that may refuse the write. */
  const chosen = new Map<string, LootFilterChoice>();
  return {
    async list() {
      const names = new Set(session.keys());
      try { for (const v of await o.files.all()) { const r = asRecord(v); if (r) names.add(r.name); } } catch { /* storage unavailable: this page's files */ }
      return [...names].sort((a, b) => a.localeCompare(b));
    },
    async load(name) {
      const text = session.get(name) ?? asRecord(await o.files.get(name))?.text;
      return text === undefined ? null : parse(name, text);
    },
    async save(name, text) {
      try {
        const record: FilterRecord = { v: 1, name, text };
        await o.files.put(name, record);
        session.delete(name);
        return { remembered: true };
      } catch {
        session.set(name, text);
        return { remembered: false };
      }
    },
    async remove(name) {
      session.delete(name);
      try { await o.files.delete(name); } catch { /* storage unavailable: it was never kept */ }
    },
    choice(who) {
      const here = chosen.get(who);
      if (here) return here;
      try { return parseChoice(o.prefs?.getItem(LOOT_FILTER_CHOICE_KEY + who)); } catch { return DEFAULT_CHOICE; }
    },
    choose(who, choice) {
      chosen.set(who, choice);
      try { o.prefs?.setItem(LOOT_FILTER_CHOICE_KEY + who, JSON.stringify(choice)); } catch { /* storage unavailable: kept for this page */ }
    },
  };
}

export interface LootFilterOption { choice: LootFilterChoice; label: string; removable: boolean; selected: boolean }

export interface LootFilterPicker {
  /** The filter in force: a preset's label or the file's name. */
  label(): string;
  /** Its rules; null while the character's stored file is still being read (nothing is looted by guesswork meanwhile). */
  rules(): LootRule[] | null;
  /** The presets, then the loaded files. */
  options(): LootFilterOption[];
  /** The lines under the dropdown: a refused or vanished file, one that won't be remembered, rules that can't be used. */
  notes(): string[];
  /** Follows `who`: reads the character's choice when the character has changed. */
  sync(): Promise<void>;
  /** Reads the list of files again. */
  refresh(): Promise<void>;
  /** The dropdown opened: a file storage could not give is tried again, and the list read. */
  open(): Promise<void>;
  choose(choice: LootFilterChoice): Promise<void>;
  /** A file the player picked: refused (the choice stays), or kept and chosen. */
  addFile(file: Parameters<typeof loadLootFilterFile>[0]): Promise<void>;
  remove(name: string): Promise<void>;
  /** Anything above changed. */
  onChange: (() => void) | null;
}

interface InForce { choice: LootFilterChoice; rules: LootRule[] | null; total: number; unusable: number }

const preset = (id: LootPresetId): InForce => ({ choice: { kind: 'preset', id }, rules: LOOT_PRESETS[id].rules, total: 0, unusable: 0 });

export function createLootFilterPicker(o: {
  store: LootFilterStore;
  /** Server and character; '' before there is a character. */
  who(): string;
  read?: typeof loadLootFilterFile;
}): LootFilterPicker {
  const read = o.read ?? loadLootFilterFile;
  let who = '';
  let inForce = preset(DEFAULT_LOOT_PRESET);
  let files: string[] = [];
  /** Why the last file was refused, or the chosen one could not be used; cleared by the next choice. */
  let said: string | null = null;
  const unremembered = new Set<string>();
  /** A newer choice wins over a read still going; a newer picked file over an earlier one. */
  let gen = 0;
  let picks = 0;
  /** The chosen file storage could not give, to try again. */
  let unread: LootFilterChoice | null = null;

  const changed = (): void => { try { picker.onChange?.(); } catch { /* a listener never breaks the picker */ } };

  /** Puts `choice` in force. `keep`: the rules used while a file is read (a change mid-run keeps the old ones). */
  async function apply(choice: LootFilterChoice, keep: LootRule[] | null): Promise<void> {
    const mine = ++gen;
    said = null;
    unread = null;
    if (choice.kind === 'preset') { inForce = preset(choice.id); changed(); return; }
    inForce = { choice, rules: keep, total: 0, unusable: 0 };
    changed();
    let loaded: LootFilterLoad | null = null;
    let failed = false;
    try { loaded = await o.store.load(choice.name); } catch { failed = true; }
    if (mine !== gen) return;
    if (loaded?.ok) inForce = { choice, rules: loaded.filter.rules, total: loaded.filter.total, unusable: loaded.filter.unusable };
    else {
      // The stored choice stays: the same file loaded again brings it back.
      inForce = preset(DEFAULT_LOOT_PRESET);
      const starter = LOOT_PRESETS[DEFAULT_LOOT_PRESET].label;
      if (failed) unread = choice;
      said = loaded ? `${loaded.message}: using ${starter}`
        : failed ? `"${choice.name}" couldn't be read from this browser's storage: using ${starter}`
          : `"${choice.name}" is gone: using ${starter}`;
    }
    changed();
  }

  const label = (c: LootFilterChoice): string => (c.kind === 'preset' ? LOOT_PRESETS[c.id].label : c.name);
  const same = (a: LootFilterChoice, b: LootFilterChoice): boolean => (a.kind === 'preset' ? b.kind === 'preset' && a.id === b.id : b.kind === 'file' && a.name === b.name);

  const picker: LootFilterPicker = {
    onChange: null,
    label: () => label(inForce.choice),
    rules: () => inForce.rules,
    options(): LootFilterOption[] {
      const choices: LootFilterChoice[] = [
        ...(Object.keys(LOOT_PRESETS) as LootPresetId[]).map((id): LootFilterChoice => ({ kind: 'preset', id })),
        ...files.map((name): LootFilterChoice => ({ kind: 'file', name })),
      ];
      return choices.map((choice) => ({ choice, label: label(choice), removable: choice.kind === 'file', selected: same(choice, inForce.choice) }));
    },
    notes(): string[] {
      const c = inForce.choice;
      return [
        ...(said ? [said] : []),
        ...(c.kind === 'file' && unremembered.has(c.name) ? [`"${c.name}" won't be remembered after this visit`] : []),
        ...(inForce.unusable > 0 ? [`${inForce.unusable} of ${inForce.total} rules can't be used`] : []),
      ];
    },
    async sync() {
      const now = o.who();
      if (!now || now === who) return;
      who = now;
      await Promise.all([apply(o.store.choice(now), null), picker.refresh()]);
    },
    async refresh() {
      try { files = await o.store.list(); } catch { return; }
      changed();
    },
    async open() {
      if (unread) await apply(unread, inForce.rules);
      await picker.refresh();
    },
    async choose(choice) {
      if (who) o.store.choose(who, choice);
      await apply(choice, inForce.rules);
    },
    async addFile(file) {
      // A choice or a character switch (both move `gen`), or a later file, made while this one is read or saved wins.
      const since = gen;
      const mine = ++picks;
      const stale = (): boolean => since !== gen || mine !== picks;
      const loaded = await read(file);
      if (!loaded.ok) { if (mine === picks) { said = loaded.message; changed(); } return; }
      const { name, text, rules, total, unusable } = loaded.filter;
      const { remembered } = await o.store.save(name, text);
      if (remembered) unremembered.delete(name); else unremembered.add(name);
      // Overtaken while read or saved (both counts only rise): the file is kept, and nobody's choice changes.
      if (stale()) { await picker.refresh(); return; }
      if (who) o.store.choose(who, { kind: 'file', name });
      gen++;
      said = null;
      unread = null;
      inForce = { choice: { kind: 'file', name }, rules, total, unusable };
      await picker.refresh();
    },
    async remove(name) {
      await o.store.remove(name);
      unremembered.delete(name);
      // The stored choice too: a file that no longer read has the default in force and its own name stored.
      const used = [inForce.choice, ...(who ? [o.store.choice(who)] : [])].some((c) => c.kind === 'file' && c.name === name);
      if (used) await picker.choose(DEFAULT_CHOICE);
      await picker.refresh();
    },
  };
  return picker;
}

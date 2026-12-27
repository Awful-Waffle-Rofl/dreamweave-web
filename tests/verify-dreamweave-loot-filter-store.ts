/**
 * DreamWeave fork, auto-play: the Loot switch's filter files and choice (dreamweave/autoplay/lootFilterStore.ts).
 * The file parser is a fake that answers with the contract's LootFilterLoad; the parser itself has its own tests.
 */
import { describe, expect, it, vi } from 'vitest';
import { LOOT_PRESETS } from '../packages/renderer/src/dreamweave/autoplay/lootPresets.ts';
import {
  createLootFilterPicker, createLootFilterStore, indexedDbFilterBackend, memoryFilterBackend, LOOT_FILTER_DB_NAME, type FilterFileBackend,
} from '../packages/renderer/src/dreamweave/autoplay/lootFilterStore.ts';
import { fakeFilterFile, fakeParse, fakePrefs, fakeRead } from './_harness/lootFilterFakes.ts';

const throwing = (): FilterFileBackend => {
  const fail = async (): Promise<never> => { throw new Error('no storage'); };
  return { all: fail, get: fail, put: fail, delete: fail };
};
const store = (files: FilterFileBackend = memoryFilterBackend(), prefs: ReturnType<typeof fakePrefs> | null = fakePrefs()) =>
  createLootFilterStore({ files, prefs, parse: fakeParse });

describe('the loot filter store', () => {
  it('a saved file is listed, loads equal, is replaced by the same name and is gone after remove', async () => {
    const s = store();
    expect(await s.list()).toEqual([]);
    expect(await s.save('a.utl', '3,0,one')).toEqual({ remembered: true });
    expect(await s.list()).toEqual(['a.utl']);
    expect(await s.load('a.utl')).toEqual(fakeParse('a.utl', '3,0,one'));
    await s.save('a.utl', '4,0,two');
    expect(await s.list()).toEqual(['a.utl']);
    expect(await s.load('a.utl')).toEqual(fakeParse('a.utl', '4,0,two'));
    await s.remove('a.utl');
    expect(await s.list()).toEqual([]);
    expect(await s.load('a.utl')).toBeNull();
  });

  it('files are kept in the backend as text: another store over it reads them', async () => {
    const files = memoryFilterBackend();
    await store(files).save('b.utl', '2,0,kept');
    expect([...files.data.values()]).toEqual([{ v: 1, name: 'b.utl', text: '2,0,kept' }]);
    expect(await store(files).load('b.utl')).toEqual(fakeParse('b.utl', '2,0,kept'));
  });

  it('the choice is kept per who, Quest Items by default', () => {
    const prefs = fakePrefs();
    const s = store(memoryFilterBackend(), prefs);
    expect(s.choice('Srv:Ann')).toEqual({ kind: 'preset', id: 'quest' });
    s.choose('Srv:Ann', { kind: 'preset', id: 'light' });
    s.choose('Srv:Bo', { kind: 'file', name: 'a.utl' });
    expect(s.choice('Srv:Ann')).toEqual({ kind: 'preset', id: 'light' });
    expect(s.choice('Srv:Bo')).toEqual({ kind: 'file', name: 'a.utl' });
    expect(s.choice('Other:Ann')).toEqual({ kind: 'preset', id: 'quest' });
    // Kept for the next page too.
    expect(store(memoryFilterBackend(), prefs).choice('Srv:Ann')).toEqual({ kind: 'preset', id: 'light' });
  });

  it('a garbage stored choice is Quest Items; prefs that throw keep the choice for this page', () => {
    const prefs = fakePrefs();
    prefs.setItem('dw-autoplay-loot-filter:x', '{"kind":"preset","id":"nope"}');
    prefs.setItem('dw-autoplay-loot-filter:y', 'not json');
    const s = store(memoryFilterBackend(), prefs);
    expect(s.choice('x')).toEqual({ kind: 'preset', id: 'quest' });
    expect(s.choice('y')).toEqual({ kind: 'preset', id: 'quest' });
    const broken = createLootFilterStore({
      files: memoryFilterBackend(), parse: fakeParse,
      prefs: { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); } },
    });
    expect(broken.choice('x')).toEqual({ kind: 'preset', id: 'quest' });
    broken.choose('x', { kind: 'preset', id: 'light' });
    expect(broken.choice('x')).toEqual({ kind: 'preset', id: 'light' });
  });

  it('a backend that throws: not remembered, and the filter still loads for this page', async () => {
    const s = store(throwing());
    expect(await s.save('a.utl', '3,0,one')).toEqual({ remembered: false });
    expect(await s.list()).toEqual(['a.utl']);
    expect(await s.load('a.utl')).toEqual(fakeParse('a.utl', '3,0,one'));
    // A file it cannot read is not a file that is gone.
    await expect(s.load('other.utl')).rejects.toThrow(/no storage/);
    await s.remove('a.utl');
    expect(await s.list()).toEqual([]);
  });

  it('a corrupt stored record is skipped', async () => {
    const files = memoryFilterBackend();
    files.data.set('bad.utl', { v: 1, name: 'bad.utl' });
    files.data.set('worse', 17);
    files.data.set('old.utl', { v: 9, name: 'old.utl', text: '1,0,x' });
    const s = store(files);
    await s.save('good.utl', '1,0,x');
    expect(await s.list()).toEqual(['good.utl']);
    expect(await s.load('bad.utl')).toBeNull();
    expect(await s.load('old.utl')).toBeNull();
  });
});

describe('the loot filter picker', () => {
  const picker = (o: { files?: FilterFileBackend; prefs?: ReturnType<typeof fakePrefs>; who?: () => string } = {}) => {
    const s = store(o.files ?? memoryFilterBackend(), o.prefs ?? fakePrefs());
    return { s, p: createLootFilterPicker({ store: s, who: o.who ?? (() => 'Srv:Ann'), read: fakeRead }) };
  };

  it('starts on Quest Items, with the preset rules', async () => {
    const { p } = picker();
    await p.sync();
    expect(p.label()).toBe('Quest Items');
    expect(p.rules()).toBe(LOOT_PRESETS.quest.rules);
    expect(p.options().map((o) => [o.label, o.removable, o.selected])).toEqual([['Quest Items', false, true], ['Starter', false, false], ['Light', false, false]]);
    expect(p.notes()).toEqual([]);
  });

  it('a chosen file that is gone gives Quest Items and is reported; the stored choice stays', async () => {
    const { s, p } = picker();
    s.choose('Srv:Ann', { kind: 'file', name: 'gone.utl' });
    await p.sync();
    expect(p.label()).toBe('Quest Items');
    expect(p.rules()).toBe(LOOT_PRESETS.quest.rules);
    expect(p.notes()).toEqual(['"gone.utl" is gone: using Quest Items']);
    expect(s.choice('Srv:Ann')).toEqual({ kind: 'file', name: 'gone.utl' });
  });

  it('a stored file that no longer reads gives Quest Items and says why', async () => {
    const { s, p } = picker();
    await s.save('a.utl', 'BAD');
    s.choose('Srv:Ann', { kind: 'file', name: 'a.utl' });
    await p.sync();
    expect(p.rules()).toBe(LOOT_PRESETS.quest.rules);
    expect(p.notes()).toEqual(['a.utl is not a VTank loot filter: using Quest Items']);
  });

  it('rules are null while the character\'s stored file is being read, and follow a character switch', async () => {
    const files = memoryFilterBackend();
    let who = 'Srv:Ann';
    const { s, p } = picker({ files, who: () => who });
    await s.save('a.utl', '3,0,ann');
    s.choose('Srv:Ann', { kind: 'file', name: 'a.utl' });
    s.choose('Srv:Bo', { kind: 'preset', id: 'light' });
    const reading = p.sync();
    expect(p.rules()).toBeNull();
    await reading;
    expect(p.rules()).toEqual([{ label: 'ann', action: 'keep', match: {} }]);
    who = 'Srv:Bo';
    await p.sync();
    expect(p.label()).toBe('Light');
    expect(p.rules()).toBe(LOOT_PRESETS.light.rules);
  });

  it('no character yet: nothing is read or stored', async () => {
    const prefs = fakePrefs();
    const { p } = picker({ prefs, who: () => '' });
    await p.sync();
    await p.choose({ kind: 'preset', id: 'light' });
    expect(p.label()).toBe('Light');
    expect(prefs.data.size).toBe(0);
  });

  it('a late read never overwrites a newer choice', async () => {
    const { s, p } = picker();
    await p.sync();
    await s.save('a.utl', '3,0,slow');
    const slow = p.choose({ kind: 'file', name: 'a.utl' });
    await p.choose({ kind: 'preset', id: 'light' });
    await slow;
    expect(p.label()).toBe('Light');
    expect(p.rules()).toBe(LOOT_PRESETS.light.rules);
  });

  it('a file added becomes the choice; unusable rules are counted; a refused one keeps the choice', async () => {
    const { s, p } = picker();
    await p.sync();
    let changes = 0;
    p.onChange = () => { changes++; };
    await p.addFile(fakeFilterFile('mine.utl', '335,12,mine'));
    expect(changes).toBeGreaterThan(0);
    expect(p.label()).toBe('mine.utl');
    expect(p.notes()).toEqual(["12 of 335 rules can't be used"]);
    expect(s.choice('Srv:Ann')).toEqual({ kind: 'file', name: 'mine.utl' });
    await p.addFile(fakeFilterFile('notes.txt', 'BAD'));
    expect(p.label()).toBe('mine.utl');
    expect(p.notes()).toEqual(['notes.txt is not a VTank loot filter', "12 of 335 rules can't be used"]);
    expect(await s.list()).toEqual(['mine.utl']);
  });

  it('without storage the file is used and the picker says it will not be remembered', async () => {
    const { p } = picker({ files: throwing() });
    await p.sync();
    await p.addFile(fakeFilterFile('mine.utl', '3,0,mine'));
    expect(p.label()).toBe('mine.utl');
    expect(p.rules()).toEqual([{ label: 'mine', action: 'keep', match: {} }]);
    expect(p.notes()).toEqual(['"mine.utl" won\'t be remembered after this visit']);
  });

  it('removing the file in use falls back to Quest Items; removing another keeps the one in use', async () => {
    const { s, p } = picker();
    await p.sync();
    await p.addFile(fakeFilterFile('a.utl', '3,0,a'));
    await p.addFile(fakeFilterFile('b.utl', '3,0,b'));
    expect(p.options().map((o) => o.label)).toEqual(['Quest Items', 'Starter', 'Light', 'a.utl', 'b.utl']);
    await p.remove('a.utl');
    expect(p.label()).toBe('b.utl');
    await p.remove('b.utl');
    expect(p.label()).toBe('Quest Items');
    expect(p.notes()).toEqual([]);
    expect(s.choice('Srv:Ann')).toEqual({ kind: 'preset', id: 'quest' });
    expect(await s.list()).toEqual([]);
  });

  /** A backend whose reads or writes can be held back or broken. */
  const flaky = () => {
    const files = memoryFilterBackend();
    const gate: { broken: boolean; put: Promise<void> | null } = { broken: false, put: null };
    const backend: FilterFileBackend = {
      all: () => files.all(), delete: (n) => files.delete(n),
      get: async (n) => { if (gate.broken) throw new Error('disk on fire'); return files.get(n); },
      put: async (n, r) => { await gate.put; await files.put(n, r); },
    };
    return { files, gate, backend };
  };

  it('a file still being read does not override a choice made since; it is still kept', async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    const s = store();
    const p = createLootFilterPicker({ store: s, who: () => 'Srv:Ann', read: async (f) => { await held; return fakeRead(f); } });
    await p.sync();
    const adding = p.addFile(fakeFilterFile('slow.utl', '3,0,slow'));
    await p.choose({ kind: 'preset', id: 'light' });
    release();
    await adding;
    expect(p.label()).toBe('Light');
    expect(p.rules()).toBe(LOOT_PRESETS.light.rules);
    expect(s.choice('Srv:Ann')).toEqual({ kind: 'preset', id: 'light' });
    expect(p.options().map((o) => o.label)).toEqual(['Quest Items', 'Starter', 'Light', 'slow.utl']);
  });

  it('nor does one still being saved', async () => {
    const f = flaky();
    let release!: () => void;
    f.gate.put = new Promise<void>((r) => { release = r; });
    const { s, p } = picker({ files: f.backend });
    await p.sync();
    const adding = p.addFile(fakeFilterFile('slow.utl', '3,0,slow'));
    await new Promise((r) => setTimeout(r, 0));
    await p.choose({ kind: 'preset', id: 'light' });
    release();
    await adding;
    expect(p.label()).toBe('Light');
    expect(s.choice('Srv:Ann')).toEqual({ kind: 'preset', id: 'light' });
  });

  it('of two files picked, the later one is chosen even when the earlier is read first or last', async () => {
    const releases: Array<() => void> = [];
    const s = store();
    const p = createLootFilterPicker({
      store: s, who: () => 'Srv:Ann',
      read: async (file) => { await new Promise<void>((r) => { releases.push(r); }); return fakeRead(file); },
    });
    await p.sync();
    const first = p.addFile(fakeFilterFile('first.utl', '3,0,first'));
    const second = p.addFile(fakeFilterFile('second.utl', '3,0,second'));
    releases[0]();
    await first;
    releases[1]();
    await second;
    expect(p.label()).toBe('second.utl');
    const third = p.addFile(fakeFilterFile('third.utl', '3,0,third'));
    const fourth = p.addFile(fakeFilterFile('fourth.utl', '3,0,fourth'));
    releases[3]();
    await fourth;
    releases[2]();
    await third;
    expect(p.label()).toBe('fourth.utl');
    expect(s.choice('Srv:Ann')).toEqual({ kind: 'file', name: 'fourth.utl' });
  });

  it('a storage that cannot be read is not a file that is gone, and is tried again when the dropdown opens', async () => {
    const f = flaky();
    const { s, p } = picker({ files: f.backend });
    await s.save('a.utl', '3,0,a');
    s.choose('Srv:Ann', { kind: 'file', name: 'a.utl' });
    f.gate.broken = true;
    await p.sync();
    expect(p.rules()).toBe(LOOT_PRESETS.quest.rules);
    expect(p.notes()).toEqual(['"a.utl" couldn\'t be read from this browser\'s storage: using Quest Items']);
    await p.open();
    expect(p.label()).toBe('Quest Items');
    f.gate.broken = false;
    await p.open();
    expect(p.label()).toBe('a.utl');
    expect(p.notes()).toEqual([]);
  });

  it('a choice made after a read error is not undone by the next open', async () => {
    const f = flaky();
    const { s, p } = picker({ files: f.backend });
    await s.save('a.utl', '3,0,a');
    s.choose('Srv:Ann', { kind: 'file', name: 'a.utl' });
    f.gate.broken = true;
    await p.sync();
    await p.choose({ kind: 'preset', id: 'light' });
    f.gate.broken = false;
    await p.open();
    expect(p.label()).toBe('Light');
  });

  it('removing a stored file that no longer reads clears its note and the stored choice', async () => {
    const { s, p } = picker();
    await s.save('a.utl', 'BAD');
    s.choose('Srv:Ann', { kind: 'file', name: 'a.utl' });
    await p.sync();
    expect(p.notes()).toHaveLength(1);
    await p.remove('a.utl');
    expect(p.notes()).toEqual([]);
    expect(s.choice('Srv:Ann')).toEqual({ kind: 'preset', id: 'quest' });
    expect(await s.list()).toEqual([]);
  });
});

/** As much of IndexedDB as the backend uses: requests answer in a microtask, a transaction completes after its writes. */
function fakeIndexedDb() {
  const stores = new Map<string, Map<string, unknown>>();
  const seen = { opens: [] as Array<[string, number]>, created: 0, closed: 0, failOpen: false, abortWrites: false, db: null as null | Record<string, unknown> };
  const later = (run: () => void): void => { queueMicrotask(run); };
  const factory = {
    open(name: string, version: number) {
      seen.opens.push([name, version]);
      const request: Record<string, unknown> = {};
      const db: Record<string, unknown> = {
        objectStoreNames: { contains: (n: string) => stores.has(n) },
        createObjectStore: (n: string) => { seen.created++; stores.set(n, new Map()); },
        close: () => { seen.closed++; },
        transaction(storeName: string) {
          const data = stores.get(storeName)!;
          const tx: Record<string, unknown> = {};
          const answer = (value: () => unknown) => {
            const r: Record<string, unknown> = {};
            later(() => { r.result = value(); (r.onsuccess as () => void)(); });
            return r;
          };
          const write = (run: () => void): void => {
            later(() => {
              if (seen.abortWrites) { tx.error = new Error('quota'); (tx.onabort as () => void)(); return; }
              run();
              (tx.oncomplete as () => void)();
            });
          };
          tx.objectStore = () => ({
            getAll: () => answer(() => [...data.values()]),
            get: (key: string) => answer(() => data.get(key)),
            put: (value: unknown, key: string) => write(() => { data.set(key, structuredClone(value)); }),
            delete: (key: string) => write(() => { data.delete(key); }),
          });
          return tx;
        },
      };
      seen.db = db;
      later(() => {
        if (seen.failOpen) { request.error = new Error('denied'); (request.onerror as () => void)(); return; }
        request.result = db;
        if (!stores.size) (request.onupgradeneeded as () => void)();
        (request.onsuccess as () => void)();
      });
      return request;
    },
  } as unknown as IDBFactory;
  return { factory, seen };
}

describe('the loot filter files in IndexedDB', () => {
  it('writes, reads, lists and deletes in its own database at version 1, opened once', async () => {
    const { factory, seen } = fakeIndexedDb();
    const files = indexedDbFilterBackend(factory);
    await files.put('a.utl', { v: 1, name: 'a.utl', text: 'x' });
    await files.put('b.utl', { v: 1, name: 'b.utl', text: 'y' });
    expect(await files.get('a.utl')).toEqual({ v: 1, name: 'a.utl', text: 'x' });
    expect(await files.all()).toHaveLength(2);
    await files.delete('a.utl');
    expect(await files.get('a.utl')).toBeUndefined();
    expect(seen.opens).toEqual([[LOOT_FILTER_DB_NAME, 1]]);
    expect(seen.created).toBe(1);
    expect(LOOT_FILTER_DB_NAME).not.toBe('dreamweave-files');
  });

  it('a failed open rejects and the next call opens again; an aborted write rejects', async () => {
    const { factory, seen } = fakeIndexedDb();
    const files = indexedDbFilterBackend(factory);
    seen.failOpen = true;
    await expect(files.all()).rejects.toThrow('denied');
    seen.failOpen = false;
    expect(await files.all()).toEqual([]);
    expect(seen.opens).toHaveLength(2);
    seen.abortWrites = true;
    await expect(files.put('a.utl', { v: 1, name: 'a.utl', text: 'x' })).rejects.toThrow('quota');
  });

  it('gives its connection up to a newer version and opens again', async () => {
    const { factory, seen } = fakeIndexedDb();
    const files = indexedDbFilterBackend(factory);
    await files.all();
    (seen.db!.onversionchange as () => void)();
    expect(seen.closed).toBe(1);
    await files.all();
    expect(seen.opens).toHaveLength(2);
  });

  it('without IndexedDB, and with an open that never answers, it rejects', async () => {
    await expect(indexedDbFilterBackend(undefined).all()).rejects.toThrow(/IndexedDB/);
    vi.useFakeTimers();
    try {
      const silent = indexedDbFilterBackend({ open: () => ({}) } as unknown as IDBFactory);
      const answer = silent.all().then(() => 'resolved', (e: Error) => e.message);
      await vi.advanceTimersByTimeAsync(3000);
      expect(await answer).toBe('IndexedDB open timed out');
    } finally { vi.useRealTimers(); }
  });
});

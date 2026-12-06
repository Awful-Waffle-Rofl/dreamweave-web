/**
 * DreamWeave item popover settings store: enabled defaults ON, dwell defaults 250 ms and clamps to 100..1000; corrupt
 * or throwing storage reads the defaults.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ITEM_POPOVER_STORE_KEY as KEY, itemPopoverListenerCount, onItemPopoverChange, readItemPopoverSettings,
  setItemPopoverDwellMs, setItemPopoverEnabled,
} from '../packages/renderer/src/dreamweave/ui/itemPopover/settings.js';

class MemStorage {
  private m = new Map<string, string>();
  getItem(k: string): string | null { return this.m.get(k) ?? null; }
  setItem(k: string, v: string): void { this.m.set(k, v); }
  removeItem(k: string): void { this.m.delete(k); }
  clear(): void { this.m.clear(); }
}

const realLs = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
function useStorage(s: unknown): void {
  Object.defineProperty(globalThis, 'localStorage', { value: s, configurable: true, writable: true });
}
function restoreStorage(): void {
  if (realLs) Object.defineProperty(globalThis, 'localStorage', realLs);
  else delete (globalThis as { localStorage?: unknown }).localStorage;
}
const DEFAULTS = { enabled: true, dwellMs: 250 };

describe('item popover settings store', () => {
  let mem: MemStorage;
  beforeEach(() => { mem = new MemStorage(); useStorage(mem); });
  afterEach(restoreStorage);

  it('defaults ON and 250 ms', () => {
    expect(readItemPopoverSettings()).toEqual(DEFAULTS);
  });

  it('each field persists independently under the v1 shape', () => {
    setItemPopoverEnabled(false);
    expect(JSON.parse(mem.getItem(KEY)!)).toEqual({ v: 1, enabled: false, dwellMs: 250 });
    setItemPopoverDwellMs(400);
    expect(JSON.parse(mem.getItem(KEY)!)).toEqual({ v: 1, enabled: false, dwellMs: 400 });
    expect(readItemPopoverSettings()).toEqual({ enabled: false, dwellMs: 400 });
  });

  it('dwell clamps to 100..1000 at the boundaries, on write and on read', () => {
    for (const [input, want] of [[99, 100], [100, 100], [101, 101], [999, 999], [1000, 1000], [1001, 1000], [-5, 100], [1e9, 1000]] as const) {
      setItemPopoverDwellMs(input);
      expect(readItemPopoverSettings().dwellMs, `write ${input}`).toBe(want);
    }
    mem.setItem(KEY, JSON.stringify({ v: 1, enabled: true, dwellMs: 5000 }));
    expect(readItemPopoverSettings().dwellMs).toBe(1000);
    mem.setItem(KEY, JSON.stringify({ v: 1, enabled: true, dwellMs: 3 }));
    expect(readItemPopoverSettings().dwellMs).toBe(100);
  });

  it('a non-finite dwell reads as the default', () => {
    setItemPopoverDwellMs(NaN);
    expect(readItemPopoverSettings().dwellMs).toBe(250);
    setItemPopoverDwellMs(Infinity);
    expect(readItemPopoverSettings().dwellMs).toBe(250);
  });

  it('corrupt storage reads the defaults', () => {
    for (const raw of ['{x', 'null', '7', '{"v":2,"enabled":false,"dwellMs":400}']) {
      mem.setItem(KEY, raw);
      expect(readItemPopoverSettings(), raw).toEqual(DEFAULTS);
    }
  });

  it('a wrong-typed field falls back alone, the other field survives', () => {
    mem.setItem(KEY, '{"v":1,"enabled":"no","dwellMs":400}');
    expect(readItemPopoverSettings()).toEqual({ enabled: true, dwellMs: 400 });
    mem.setItem(KEY, '{"v":1,"enabled":false,"dwellMs":"slow"}');
    expect(readItemPopoverSettings()).toEqual({ enabled: false, dwellMs: 250 });
  });

  it('throwing storage reads the defaults and a write does not throw', () => {
    useStorage({ getItem() { throw new Error('blocked'); }, setItem() { throw new Error('blocked'); } });
    expect(readItemPopoverSettings()).toEqual(DEFAULTS);
    expect(() => setItemPopoverEnabled(false)).not.toThrow();
  });

  it('blocked storage: the second setter builds on the first, not on the stored defaults', () => {
    useStorage({ getItem() { throw new Error('blocked'); }, setItem() { throw new Error('blocked'); } });
    const seen: unknown[] = [];
    const off = onItemPopoverChange((s) => seen.push(s));
    setItemPopoverEnabled(false);
    setItemPopoverDwellMs(600);
    expect(seen[seen.length - 1]).toEqual({ enabled: false, dwellMs: 600 });
    setItemPopoverEnabled(true);
    expect(seen[seen.length - 1]).toEqual({ enabled: true, dwellMs: 600 });
    off();
    useStorage(mem); // storage works again: it is the source of truth once a write lands
    setItemPopoverDwellMs(300);
    expect(readItemPopoverSettings()).toEqual({ enabled: true, dwellMs: 300 });
  });

  it('listeners fire with both values and unsubscribe works', () => {
    const seen: unknown[] = [];
    const off = onItemPopoverChange((s) => seen.push(s));
    expect(itemPopoverListenerCount()).toBe(1);
    setItemPopoverEnabled(false);
    expect(seen).toEqual([{ enabled: false, dwellMs: 250 }]);
    off();
    expect(itemPopoverListenerCount()).toBe(0);
    setItemPopoverDwellMs(500);
    expect(seen).toHaveLength(1);
  });

  it('a throwing listener does not stop the others or the write', () => {
    const seen: unknown[] = [];
    const a = onItemPopoverChange(() => { throw new Error('bad listener'); });
    const b = onItemPopoverChange((s) => seen.push(s));
    expect(() => setItemPopoverEnabled(false)).not.toThrow();
    expect(seen).toHaveLength(1);
    expect(readItemPopoverSettings().enabled).toBe(false);
    a(); b();
  });
});

/**
 * DreamWeave combat overlay settings store: two toggles, both default ON; corrupt or throwing storage reads ON.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  COMBAT_OVERLAY_STORE_KEY as KEY, listenerCount, onCombatOverlayChange, readCombatOverlayToggles,
  setCombatTextEnabled, setDebuffIconsEnabled,
} from '../packages/renderer/src/dreamweave/combat/combatOverlaySettings.js';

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

describe('combat overlay settings store', () => {
  let mem: MemStorage;
  beforeEach(() => { mem = new MemStorage(); useStorage(mem); });
  afterEach(restoreStorage);

  it('defaults both ON', () => {
    expect(readCombatOverlayToggles()).toEqual({ debuffIcons: true, combatText: true });
  });

  it('each toggle persists independently', () => {
    setCombatTextEnabled(false);
    expect(JSON.parse(mem.getItem(KEY)!)).toEqual({ v: 1, debuffIcons: true, combatText: false });
    expect(readCombatOverlayToggles()).toEqual({ debuffIcons: true, combatText: false });
    setDebuffIconsEnabled(false);
    expect(JSON.parse(mem.getItem(KEY)!)).toEqual({ v: 1, debuffIcons: false, combatText: false });
  });

  it('corrupt storage reads ON', () => {
    for (const raw of ['{x', 'null', '7', '{"v":2,"debuffIcons":false}', '{"v":1,"combatText":"no"}']) {
      mem.setItem(KEY, raw);
      expect(readCombatOverlayToggles()).toEqual({ debuffIcons: true, combatText: true });
    }
  });

  it('throwing storage reads ON and a write does not throw', () => {
    useStorage({
      getItem() { throw new Error('blocked'); },
      setItem() { throw new Error('blocked'); },
    });
    expect(readCombatOverlayToggles()).toEqual({ debuffIcons: true, combatText: true });
    expect(() => setDebuffIconsEnabled(false)).not.toThrow();
  });

  it('blocked storage: the second setter builds on the first, not on the stored defaults', () => {
    useStorage({ getItem() { throw new Error('blocked'); }, setItem() { throw new Error('blocked'); } });
    const seen: unknown[] = [];
    const off = onCombatOverlayChange((t) => seen.push(t));
    setDebuffIconsEnabled(false);
    setCombatTextEnabled(false);
    expect(seen[seen.length - 1]).toEqual({ debuffIcons: false, combatText: false });
    setDebuffIconsEnabled(true);
    expect(seen[seen.length - 1]).toEqual({ debuffIcons: true, combatText: false });
    off();
    useStorage(mem); // storage works again: it is the source of truth once a write lands
    setCombatTextEnabled(true);
    expect(readCombatOverlayToggles()).toEqual({ debuffIcons: true, combatText: true });
  });

  it('listeners fire with both values and unsubscribe works', () => {
    const seen: unknown[] = [];
    const off = onCombatOverlayChange((t) => seen.push(t));
    expect(listenerCount()).toBe(1);
    setDebuffIconsEnabled(false);
    expect(seen).toEqual([{ debuffIcons: false, combatText: true }]);
    off();
    expect(listenerCount()).toBe(0);
    setCombatTextEnabled(false);
    expect(seen).toHaveLength(1);
  });
});

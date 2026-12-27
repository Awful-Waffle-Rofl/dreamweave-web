/**
 * DreamWeave combat overlay settings store: two toggles, both default ON; corrupt or throwing storage reads ON.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  setHealthBarsEnabled,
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
    expect(readCombatOverlayToggles()).toEqual({ debuffIcons: true, combatText: true, healthBars: false });
  });

  it('a record from before the health bars switch keeps its two values and reads the bars OFF', () => {
    mem.setItem(KEY, JSON.stringify({ v: 1, debuffIcons: false, combatText: true }));
    expect(readCombatOverlayToggles()).toEqual({ debuffIcons: false, combatText: true, healthBars: false });
  });

  it('health bars are OFF unless the stored field is exactly true', () => {
    for (const bad of ['"yes"', '1', 'null', '{}']) {
      mem.setItem(KEY, `{"v":1,"healthBars":${bad}}`);
      expect(readCombatOverlayToggles(), bad).toEqual({ debuffIcons: true, combatText: true, healthBars: false });
    }
    setHealthBarsEnabled(true);
    expect(JSON.parse(mem.getItem(KEY)!)).toEqual({ v: 1, debuffIcons: true, combatText: true, healthBars: true });
    expect(readCombatOverlayToggles().healthBars).toBe(true);
    setCombatTextEnabled(false); // another setter keeps it
    expect(readCombatOverlayToggles()).toEqual({ debuffIcons: true, combatText: false, healthBars: true });
    setHealthBarsEnabled(false);
    expect(readCombatOverlayToggles().healthBars).toBe(false);
  });

  it('each toggle persists independently', () => {
    setCombatTextEnabled(false);
    expect(JSON.parse(mem.getItem(KEY)!)).toEqual({ v: 1, debuffIcons: true, combatText: false, healthBars: false });
    expect(readCombatOverlayToggles()).toEqual({ debuffIcons: true, combatText: false, healthBars: false });
    setDebuffIconsEnabled(false);
    expect(JSON.parse(mem.getItem(KEY)!)).toEqual({ v: 1, debuffIcons: false, combatText: false, healthBars: false });
  });

  it('corrupt storage reads ON', () => {
    for (const raw of ['{x', 'null', '7', '{"v":2,"debuffIcons":false}', '{"v":1,"combatText":"no"}']) {
      mem.setItem(KEY, raw);
      expect(readCombatOverlayToggles()).toEqual({ debuffIcons: true, combatText: true, healthBars: false });
    }
  });

  it('throwing storage reads ON and a write does not throw', () => {
    useStorage({
      getItem() { throw new Error('blocked'); },
      setItem() { throw new Error('blocked'); },
    });
    expect(readCombatOverlayToggles()).toEqual({ debuffIcons: true, combatText: true, healthBars: false });
    expect(() => setDebuffIconsEnabled(false)).not.toThrow();
  });

  it('blocked storage: the second setter builds on the first, not on the stored defaults', () => {
    useStorage({ getItem() { throw new Error('blocked'); }, setItem() { throw new Error('blocked'); } });
    const seen: unknown[] = [];
    const off = onCombatOverlayChange((t) => seen.push(t));
    setDebuffIconsEnabled(false);
    setCombatTextEnabled(false);
    expect(seen[seen.length - 1]).toEqual({ debuffIcons: false, combatText: false, healthBars: false });
    setDebuffIconsEnabled(true);
    expect(seen[seen.length - 1]).toEqual({ debuffIcons: true, combatText: false, healthBars: false });
    off();
    useStorage(mem); // storage works again: it is the source of truth once a write lands
    setCombatTextEnabled(true);
    expect(readCombatOverlayToggles()).toEqual({ debuffIcons: true, combatText: true, healthBars: false });
  });

  it('listeners fire with both values and unsubscribe works', () => {
    const seen: unknown[] = [];
    const off = onCombatOverlayChange((t) => seen.push(t));
    expect(listenerCount()).toBe(1);
    setDebuffIconsEnabled(false);
    expect(seen).toEqual([{ debuffIcons: false, combatText: true, healthBars: false }]);
    off();
    expect(listenerCount()).toBe(0);
    setCombatTextEnabled(false);
    expect(seen).toHaveLength(1);
  });
});

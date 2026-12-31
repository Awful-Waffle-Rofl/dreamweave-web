/** DreamWeave graphics tiers: first-visit detection (runFirstVisitDetection) over injected storage and probe. */
import { afterEach, describe, expect, it } from 'vitest';
import { GameUI } from '../packages/renderer/src/ui/GameUI.js';
import { eraClientRules } from '../packages/renderer/src/era/EraFeatures.js';
import { EOR_ERA_ID, eraProfile } from '../packages/renderer/src/era/EraProfiles.js';
import { AC1999_WORLD_RULES, EOR_WORLD_RULES } from '../packages/renderer/src/era/EraWorldRules.js';
import { eraOptionsStoreKey } from '../packages/renderer/src/ui/EraOptionPrefs.js';
import { migrateAddedTierRows, readDetectionBlob, runFirstVisitDetection, runFirstVisitStartup, type FirstVisitDeps } from '../packages/renderer/src/dreamweave/gfx/firstVisit.js';
import { GFX_STORAGE_KEY } from '../packages/renderer/src/dreamweave/gfx/GfxSettings.js';
import { TIER_META_KEY } from '../packages/renderer/src/dreamweave/gfx/tierMeta.js';
import { TIER_ROWS, deriveTier, tierRowValues, untouchedValues, visibleTierRows, type TierRowKey } from '../packages/renderer/src/dreamweave/gfx/qualityTiers.js';

class MemStorage implements Storage {
  private m = new Map<string, string>();
  get length(): number { return this.m.size; }
  clear(): void { this.m.clear(); }
  getItem(k: string): string | null { return this.m.get(k) ?? null; }
  key(i: number): string | null { return [...this.m.keys()][i] ?? null; }
  removeItem(k: string): void { this.m.delete(k); }
  setItem(k: string, v: string): void { this.m.set(k, v); }
}
class ThrowingStorage extends MemStorage {
  override getItem(): string | null { throw new Error('blocked'); }
  override setItem(): void { throw new Error('blocked'); }
}

const ALL: TierRowKey[] = ['landscapeTextureDetail', 'environmentTextureDetail', 'textureFiltering', 'landscapeDrawDistance',
  'buildingDetailTextures', 'landscapeDetailTextures', 'adaptiveDegrade', 'adaptiveDegradeBias', 'degradeDistance', 'farTerrainDetail', 'farScenery'];
const DEFAULTS = { landscapeTextureDetail: 2, environmentTextureDetail: 1, textureFiltering: 0, landscapeDrawDistance: 8,
  buildingDetailTextures: false, landscapeDetailTextures: false, adaptiveDegrade: false, adaptiveDegradeBias: 0, degradeDistance: 50, farTerrainDetail: 0, farScenery: false };
const untouched = untouchedValues(DEFAULTS, { landscapeDrawDistance: 3, adaptiveDegrade: true });
const visible = new Set<TierRowKey>(ALL.filter((k) => k !== 'degradeDistance'));

function setup(over: Partial<FirstVisitDeps> & { blob?: Record<string, unknown> | null } = {}) {
  const store = new MemStorage();
  const persisted: Record<string, number | boolean>[] = [];
  const deps: FirstVisitDeps = {
    storage: () => store,
    probe: { software: false, gpuClass: 'discrete', deviceMemoryGb: 8 },
    now: 1234,
    visibleRows: visible,
    untouched,
    readBlob: () => over.blob ?? null,
    persistRows: (p) => { persisted.push(p); },
    ...over,
  };
  return { store, persisted, deps };
}
const meta = (s: MemStorage) => JSON.parse(s.getItem(TIER_META_KEY)!);

describe('runFirstVisitDetection', () => {
  it('fresh storage + discrete probe picks high, writes rows, store and meta', () => {
    const { store, persisted, deps } = setup();
    expect(runFirstVisitDetection(deps)).toBe('high');
    expect(persisted).toEqual([tierRowValues('high', visible)]);
    expect('degradeDistance' in persisted[0]).toBe(false);
    expect(persisted[0].landscapeDrawDistance).toBe(TIER_ROWS.high.landscapeDrawDistance);
    expect(JSON.parse(store.getItem(GFX_STORAGE_KEY)!)).toEqual({ chosen: 'high', overrides: {} });
    expect(meta(store)).toMatchObject({ detectedTier: 'high', detectedAt: 1234, slowPromptShown: false, pendingChatNotice: null });
  });
  it('an existing untouched blob + integrated probe picks low and queues the chat notice', () => {
    const { store, deps } = setup({ blob: { ...DEFAULTS }, probe: { software: false, gpuClass: 'integrated', deviceMemoryGb: 8 } });
    expect(runFirstVisitDetection(deps)).toBe('low');
    expect(meta(store).pendingChatNotice).toBe('low');
  });
  it('a second call is not eligible and writes nothing', () => {
    const { persisted, deps } = setup();
    runFirstVisitDetection(deps);
    expect(runFirstVisitDetection(deps)).toBeNull();
    expect(persisted).toHaveLength(1);
  });
  it('a blob with a changed tier row is not eligible', () => {
    const { store, persisted, deps } = setup({ blob: { ...DEFAULTS, landscapeDrawDistance: 12 } });
    expect(runFirstVisitDetection(deps)).toBeNull();
    expect(persisted).toHaveLength(0);
    expect(store.getItem(GFX_STORAGE_KEY)).toBeNull();
    expect(store.getItem(TIER_META_KEY)).toBeNull();
  });
  it('throwing storage returns null without throwing', () => {
    const { deps } = setup({ storage: () => new ThrowingStorage() });
    expect(runFirstVisitDetection(deps)).toBeNull();
  });
  it('a throwing persistRows returns null', () => {
    const { deps } = setup({ persistRows: () => { throw new Error('x'); } });
    expect(runFirstVisitDetection(deps)).toBeNull();
  });
  it('a software probe picks classic', () => {
    const { deps } = setup({ probe: { software: true, gpuClass: 'software', deviceMemoryGb: null } });
    expect(runFirstVisitDetection(deps)).toBe('classic');
  });
});

describe('GameUI.persistOptionsPatch', () => {
  const g = globalThis as { localStorage?: Storage };
  const saved = g.localStorage;
  afterEach(() => { if (saved === undefined) delete g.localStorage; else g.localStorage = saved; });

  it('keeps the blob\'s other keys, moves era-defaulted keys to the era store', () => {
    const ls = new MemStorage();
    g.localStorage = ls;
    ls.setItem('ac_options_settings_v1', JSON.stringify({ chatFontSize: 3 }));
    const era = eraProfile('ac1999-retail')!;
    const defaults = eraClientRules(era).optionDefaults;
    expect(defaults.landscapeTextureDetail).toBe(1);
    GameUI.persistOptionsPatch({ landscapeTextureDetail: 3, landscapeDrawDistance: 11 }, { id: era.id, optionDefaults: defaults }, defaults);
    const blob = JSON.parse(ls.getItem('ac_options_settings_v1')!);
    expect(blob.chatFontSize).toBe(3);
    expect(blob.landscapeDrawDistance).toBe(11);
    expect('landscapeTextureDetail' in blob).toBe(false);
    expect('buildingDetailTextures' in blob).toBe(false);
    expect(JSON.parse(ls.getItem(eraOptionsStoreKey(era.id))!).landscapeTextureDetail).toBe(3);
  });
});

describe('visibleTierRows', () => {
  it('1999 rules drop the rows that era has no option for', () => {
    const rows = visibleTierRows(AC1999_WORLD_RULES);
    for (const k of ['textureFiltering', 'landscapeDrawDistance', 'degradeDistance'] as const) expect(rows.has(k)).toBe(false);
    expect(rows.has('landscapeTextureDetail')).toBe(true);
  });
  it('end of retail keeps the rows it offers', () => {
    const rows = visibleTierRows(EOR_WORLD_RULES);
    expect(rows.has('landscapeDrawDistance')).toBe(true);
    expect(rows.has('degradeDistance')).toBe(true);
  });
});


describe('detection reads the per-era option stores too', () => {
  const g = globalThis as { localStorage?: Storage };
  const saved = g.localStorage;
  afterEach(() => { if (saved === undefined) delete g.localStorage; else g.localStorage = saved; });

  // The real untouched table: the blob persistOptionsPatch writes holds the real option defaults for every other row.
  const realUntouched = untouchedValues(GameUI.OPTIONS_DEFAULTS, GameUI.FRESH_PROFILE_OVERRIDES);
  function run(ls: MemStorage) {
    const persisted: Record<string, number | boolean>[] = [];
    const out = runFirstVisitDetection({
      storage: () => ls, probe: { software: false, gpuClass: 'discrete', deviceMemoryGb: 8 }, now: 1, visibleRows: visible, untouched: realUntouched,
      readBlob: () => readDetectionBlob(() => ls), persistRows: (p) => { persisted.push(p); },
    });
    return { out, persisted };
  }
  for (const eraId of [EOR_ERA_ID, 'ac1999-retail']) {
    it(`a tier row the player set through persistOptionsPatch (${eraId}) makes detection ineligible and writes nothing`, () => {
      const ls = new MemStorage();
      g.localStorage = ls;
      const era = eraProfile(eraId)!;
      const defaults = eraClientRules(era).optionDefaults;
      expect(defaults.landscapeTextureDetail).not.toBe(0);
      GameUI.persistOptionsPatch({ landscapeTextureDetail: 0 }, { id: era.id, optionDefaults: defaults }, defaults);
      expect('landscapeTextureDetail' in JSON.parse(ls.getItem(eraOptionsStoreKey(era.id))!)).toBe(true);
      const { out, persisted } = run(ls);
      expect(out).toBeNull();
      expect(persisted).toHaveLength(0);
      expect(ls.getItem(GFX_STORAGE_KEY)).toBeNull();
      expect(ls.getItem(TIER_META_KEY)).toBeNull();
    });
  }
  it('control: persistOptionsPatch of a non-tier key leaves detection eligible', () => {
    const ls = new MemStorage();
    g.localStorage = ls;
    const era = eraProfile(EOR_ERA_ID)!;
    const defaults = eraClientRules(era).optionDefaults;
    GameUI.persistOptionsPatch({ chatFontSize: 3 }, { id: era.id, optionDefaults: defaults }, defaults);
    expect(run(ls).out).toBe('high');
  });
  it('an era entry holding only non-tier keys stays eligible', () => {
    const ls = new MemStorage();
    ls.setItem(eraOptionsStoreKey('ac1999-retail'), JSON.stringify({ someOtherEraKey: true }));
    expect(run(ls).out).toBe('high');
  });
  it('a malformed era entry is ignored', () => {
    const ls = new MemStorage();
    ls.setItem(eraOptionsStoreKey('ac1999-retail'), '{not json');
    expect(run(ls).out).toBe('high');
  });
});

describe('migrateAddedTierRows: players saved before a row existed', () => {
  /** A saved graphics choice plus a saved options blob (the tier rows a Medium or High player would have written before the row). */
  function saved(chosen: string | null, blob: Record<string, unknown> | null) {
    const store = new MemStorage();
    if (chosen !== null) store.setItem(GFX_STORAGE_KEY, JSON.stringify({ chosen, overrides: {} }));
    const written: Record<string, unknown>[] = [];
    const deps = {
      storage: () => store as Storage | null,
      visibleRows: visible,
      readBlob: () => blob,
      persistRows: (p: Record<string, number | boolean>) => { written.push(p); blob = { ...(blob ?? {}), ...p }; },
    };
    return { deps, written, blob: () => blob };
  }
  const without = (t: 'medium' | 'high') => { const r = { ...tierRowValues(t, visible) }; delete r.farTerrainDetail; return r; };

  it.each([['medium', 1], ['high', 2]] as const)('chosen %s with no farTerrainDetail key persists the tier value once, so the tier derives and is not Custom', (chosen, want) => {
    const s = saved(chosen, without(chosen));
    expect(deriveTier({ ...without(chosen), farTerrainDetail: 0 }, chosen, visible)).toBe('custom'); // the bug being fixed
    expect(migrateAddedTierRows(s.deps)).toBe(true);
    expect(s.written).toEqual([{ farTerrainDetail: want }]);
    expect(deriveTier(s.blob()!, chosen, visible)).toBe(chosen);
    expect(migrateAddedTierRows(s.deps)).toBe(false); // idempotent: the key is there now
    expect(s.written.length).toBe(1);
  });
  it('a blob with no tier rows at all (only the choice saved) also gets the tier values', () => {
    const s = saved('high', null);
    expect(migrateAddedTierRows(s.deps)).toBe(true);
    expect(s.written).toEqual([{ farTerrainDetail: 2, farScenery: true }]);
  });
  it('a High player saved before Distant Trees gets it on, once; a Medium player gets nothing written, because off is what a missing key reads as', () => {
    const old = (t: 'medium' | 'high') => { const r = { ...tierRowValues(t, visible) }; delete r.farScenery; return r; };
    const s = saved('high', old('high'));
    expect(deriveTier({ ...old('high'), farScenery: false }, 'high', visible)).toBe('custom'); // what the player would see without the upgrade
    expect(migrateAddedTierRows(s.deps)).toBe(true);
    expect(s.written).toEqual([{ farScenery: true }]);
    expect(deriveTier(s.blob()!, 'high', visible)).toBe('high');
    expect(migrateAddedTierRows(s.deps)).toBe(false);
    const med = saved('medium', old('medium'));
    expect(migrateAddedTierRows(med.deps)).toBe(false);
    expect(med.written).toEqual([]);
    const off = saved('high', { ...old('high'), farScenery: false }); // the player's own choice
    expect(migrateAddedTierRows(off.deps)).toBe(false);
    expect(off.written).toEqual([]);
  });
  it('a present key is never overwritten, whatever its value', () => {
    for (const v of [0, 1, 2]) {
      const s = saved('high', { ...without('high'), farTerrainDetail: v });
      expect(migrateAddedTierRows(s.deps)).toBe(false);
      expect(s.written).toEqual([]);
    }
  });
  it('classic, low, an unknown choice, no saved choice and unreadable storage are left alone', () => {
    for (const chosen of ['classic', 'low', 'custom', 'extreme', '', null]) {
      const s = saved(chosen, without('high'));
      expect(migrateAddedTierRows(s.deps), String(chosen)).toBe(false);
      expect(s.written).toEqual([]);
    }
    const bad = saved('high', without('high'));
    bad.deps.storage = () => new ThrowingStorage();
    expect(migrateAddedTierRows(bad.deps)).toBe(false);
    const corrupt = saved('high', without('high'));
    (corrupt.deps.storage() as MemStorage).setItem(GFX_STORAGE_KEY, '{not json');
    expect(migrateAddedTierRows(corrupt.deps)).toBe(false);
    expect(corrupt.written).toEqual([]);
  });
  it('a stored choice of the withdrawn Ultra preset is left alone: the far-terrain upgrade is for Medium and High only (the settings store reads it as High; this raw migration does not)', () => {
    const s = saved('ultra', without('high'));
    expect(migrateAddedTierRows(s.deps)).toBe(false);
    expect(s.written).toEqual([]);
  });
  it('a row the era does not offer is not written', () => {
    const s = saved('high', without('high'));
    s.deps.visibleRows = new Set([...visible].filter((k) => k !== 'farTerrainDetail'));
    expect(migrateAddedTierRows(s.deps)).toBe(false);
  });
  it('after a first-visit detection the key is already there, so migration adds nothing', () => {
    const { store, persisted, deps } = setup();
    expect(runFirstVisitDetection(deps)).toBe('high');
    expect(migrateAddedTierRows({ storage: deps.storage, visibleRows: visible, readBlob: () => persisted[0], persistRows: () => { throw new Error('must not write'); } })).toBe(false);
    expect(store.getItem(GFX_STORAGE_KEY)).not.toBeNull();
  });
});

describe('runFirstVisitStartup: the boot step main.ts runs', () => {
  const without = (t: 'medium' | 'high') => { const r = { ...tierRowValues(t, visible) }; delete r.farTerrainDetail; return r; };
  /** A returning High player: untouched-looking storage would be eligible, so give them a saved choice and a touched blob. */
  function returning(chosen: string, blob: Record<string, unknown>) {
    const { store, persisted, deps } = setup({ blob });
    store.setItem(GFX_STORAGE_KEY, JSON.stringify({ chosen, overrides: {} }));
    return { store, persisted, deps };
  }
  it('an existing High player (not eligible for detection) gets the tier value, after detection declined', () => {
    const { persisted, deps } = returning('high', without('high'));
    expect(runFirstVisitStartup(deps)).toEqual({ tier: null, migrated: true });
    expect(persisted).toEqual([{ farTerrainDetail: 2 }]);
  });
  it('a first visit is detected and written once; the upgrade then finds the key and adds nothing', () => {
    const { store, persisted, deps } = setup();
    let blob: Record<string, unknown> | null = null;
    deps.readBlob = () => blob;
    deps.persistRows = (p) => { persisted.push(p); blob = { ...(blob ?? {}), ...p }; };
    expect(runFirstVisitStartup(deps)).toEqual({ tier: 'high', migrated: false });
    expect(persisted).toEqual([tierRowValues('high', visible)]);
    expect(JSON.parse(store.getItem(GFX_STORAGE_KEY)!).chosen).toBe('high');
  });
  it('a returning Medium player is upgraded to Medium, and a Low player is left alone', () => {
    const med = returning('medium', without('medium'));
    expect(runFirstVisitStartup(med.deps).migrated).toBe(true);
    expect(med.persisted).toEqual([{ farTerrainDetail: 1 }]);
    const low = returning('low', without('medium'));
    expect(runFirstVisitStartup(low.deps)).toEqual({ tier: null, migrated: false });
    expect(low.persisted).toEqual([]);
  });
  it('runs detection before the upgrade over the same deps (the upgrade sees what detection wrote)', () => {
    const { store, deps } = setup();
    const order: string[] = [];
    let blob: Record<string, unknown> | null = null;
    deps.readBlob = () => { order.push('read'); return blob; };
    deps.persistRows = (p) => { order.push('persist'); blob = { ...(blob ?? {}), ...p }; };
    runFirstVisitStartup(deps);
    expect(store.getItem(GFX_STORAGE_KEY)).not.toBeNull();
    expect(order).toEqual(['read', 'persist', 'read']); // detection reads then writes; the upgrade's read follows and finds the key
  });
  it('is best-effort: unreadable storage returns nothing and throws nothing', () => {
    const { deps } = setup();
    deps.storage = () => new ThrowingStorage();
    expect(runFirstVisitStartup(deps)).toEqual({ tier: null, migrated: false });
  });
});

/** DreamWeave graphics tiers: first-visit detection (runFirstVisitDetection) over injected storage and probe. */
import { describe, expect, it } from 'vitest';
import { runFirstVisitDetection, type FirstVisitDeps } from '../packages/renderer/src/dreamweave/gfx/firstVisit.js';
import { GFX_STORAGE_KEY } from '../packages/renderer/src/dreamweave/gfx/GfxSettings.js';
import { TIER_META_KEY } from '../packages/renderer/src/dreamweave/gfx/tierMeta.js';
import { TIER_ROWS, tierRowValues, untouchedValues, type TierRowKey } from '../packages/renderer/src/dreamweave/gfx/qualityTiers.js';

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
  'buildingDetailTextures', 'landscapeDetailTextures', 'adaptiveDegrade', 'adaptiveDegradeBias', 'degradeDistance'];
const DEFAULTS = { landscapeTextureDetail: 2, environmentTextureDetail: 1, textureFiltering: 0, landscapeDrawDistance: 8,
  buildingDetailTextures: false, landscapeDetailTextures: false, adaptiveDegrade: false, adaptiveDegradeBias: 0, degradeDistance: 50 };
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

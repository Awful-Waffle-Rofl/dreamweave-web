/**
 * DreamWeave graphics tiers: first-visit detection at boot. A browser with no saved graphics choice (and an
 * untouched options profile) gets the tier its GPU probe suggests, written to storage before the game first reads
 * its options. Pure of main.ts: every dependency is handed in.
 */
import type { GfxPreset } from './contract.js';
import { GFX_STORAGE_KEY } from './GfxSettings.js';
import { detectionEligible, detectTier, TIER_ROW_KEYS, TIER_ROWS, tierRowValues, type DetectProbe, type TierRowKey } from './qualityTiers.js';
import { eraOptionsStoreKey } from '../../ui/EraOptionPrefs.js';
import { saveTierMeta } from './tierMeta.js';

/** The shared options blob's key (GameUI's saveOptionsSettings writes it). */
const OPTIONS_BLOB_KEY = 'ac_options_settings_v1';
/** Stands in for a tier row the player has set in an era's own store: equal to no untouched value. */
const ERA_ENTRY_TOUCHED = 'era-entry';

/**
 * What detection judges "untouched" by: the shared options blob plus the per-era stores. Era-defaulted rows
 * (buildingDetailTextures, landscapeTextureDetail, ...) live in `acjs.eraOptions.v1.<era>`, not in the blob, and an
 * era entry holds only values that differ from that era's default, so a tier row's mere presence in any era entry
 * means the player touched it. Null when the player has no saved options at all.
 */
export function readDetectionBlob(storage: () => Storage | null): Record<string, unknown> | null {
  try {
    const store = storage();
    if (!store) return null;
    const raw = store.getItem(OPTIONS_BLOB_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    let blob: Record<string, unknown> | null = typeof parsed === 'object' && parsed !== null ? { ...(parsed as Record<string, unknown>) } : null;
    const prefix = eraOptionsStoreKey('');
    for (let i = 0; i < store.length; i++) {
      const key = store.key(i);
      if (!key || !key.startsWith(prefix)) continue;
      let entry: unknown;
      try { entry = JSON.parse(store.getItem(key) ?? 'null'); } catch { continue; }
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue;
      for (const k of TIER_ROW_KEYS) {
        if (k in (entry as Record<string, unknown>)) { blob ??= {}; blob[k] = ERA_ENTRY_TOUCHED; }
      }
    }
    return blob;
  } catch { return null; }
}

export interface FirstVisitDeps {
  storage: () => Storage | null;
  probe: DetectProbe;
  now: number;
  visibleRows: ReadonlySet<TierRowKey>;
  untouched: Readonly<Record<TierRowKey, readonly (number | boolean)[]>>;
  readBlob: () => Record<string, unknown> | null;
  persistRows: (patch: Record<string, number | boolean>) => void;
}

/** The detected tier when this visit was eligible and the rows were written; null when not eligible or on any failure. */
export function runFirstVisitDetection(deps: FirstVisitDeps): GfxPreset | null {
  try {
    const store = deps.storage();
    if (!store) return null;
    const { eligible, existingPlayer } = detectionEligible(deps.readBlob(), store.getItem(GFX_STORAGE_KEY), deps.untouched);
    if (!eligible) return null;
    const tier = detectTier(deps.probe);
    deps.persistRows(tierRowValues(tier, deps.visibleRows));
    store.setItem(GFX_STORAGE_KEY, JSON.stringify({ chosen: tier, overrides: {} }));
    saveTierMeta(deps.storage, {
      v: 1, detectedTier: tier, detectedAt: deps.now, slowPromptShown: false, pendingChatNotice: existingPlayer ? tier : null,
    });
    return tier;
  } catch {
    return null;
  }
}

/** The tier rows added after players had saved a tier, each with its option default (GameUI OPTIONS_DEFAULTS): what a blob without the key reads as. */
const ADDED_ROWS = { farTerrainDetail: 0, farScenery: false } as const;

/**
 * One-time upgrade for a player whose saved graphics choice is Medium or High but whose saved options predate a row in
 * `ADDED_ROWS`: without the key the row reads its default, which differs from the tier's value, so the tier would show as
 * Custom and the row's effect would stay off. Writes the chosen tier's value for each missing key, unless that is the default.
 * Never overwrites a key that is present (it is the player's, or an earlier run's), and leaves Classic, Low, an absent or
 * unreadable choice, and an invisible row alone. Idempotent: the key exists after the first write.
 */
export function migrateAddedTierRows(deps: Pick<FirstVisitDeps, 'storage' | 'visibleRows' | 'readBlob' | 'persistRows'>): boolean {
  try {
    const store = deps.storage();
    if (!store) return false;
    const raw = store.getItem(GFX_STORAGE_KEY);
    if (!raw) return false;
    const parsed: unknown = JSON.parse(raw);
    const chosen = typeof parsed === 'object' && parsed !== null ? (parsed as { chosen?: unknown }).chosen : null;
    if (chosen !== 'medium' && chosen !== 'high') return false;
    const blob = deps.readBlob();
    const patch: Record<string, number | boolean> = {};
    for (const k of Object.keys(ADDED_ROWS) as (keyof typeof ADDED_ROWS)[]) {
      if (!deps.visibleRows.has(k) || (blob && k in blob) || TIER_ROWS[chosen][k] === ADDED_ROWS[k]) continue;
      patch[k] = TIER_ROWS[chosen][k];
    }
    if (Object.keys(patch).length === 0) return false;
    deps.persistRows(patch);
    return true;
  } catch {
    return false;
  }
}

/**
 * The graphics-tier boot step main.ts runs before the options are first read: first-visit detection, then the
 * added-rows upgrade over the same deps (order matters: a first visit's detection already writes the rows, so the
 * upgrade then finds the keys and adds nothing; an existing player is not eligible for detection and gets the upgrade).
 * Each part is best-effort and never throws.
 */
export function runFirstVisitStartup(deps: FirstVisitDeps): { tier: GfxPreset | null; migrated: boolean } {
  const tier = runFirstVisitDetection(deps);
  const migrated = migrateAddedTierRows(deps);
  return { tier, migrated };
}

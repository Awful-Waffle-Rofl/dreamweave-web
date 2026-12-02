/**
 * DreamWeave graphics tiers: first-visit detection at boot. A browser with no saved graphics choice (and an
 * untouched options profile) gets the tier its GPU probe suggests, written to storage before the game first reads
 * its options. Pure of main.ts: every dependency is handed in.
 */
import type { GfxPreset } from './contract.js';
import { GFX_STORAGE_KEY } from './GfxSettings.js';
import { detectionEligible, detectTier, tierRowValues, type DetectProbe, type TierRowKey } from './qualityTiers.js';
import { saveTierMeta } from './tierMeta.js';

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

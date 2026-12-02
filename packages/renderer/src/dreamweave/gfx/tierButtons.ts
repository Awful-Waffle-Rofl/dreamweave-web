/**
 * Graphics quality tiers: the four side-by-side Classic / Low / Medium / High buttons at the head of the
 * Options Config page's Graphics Options section. GameUI calls `addTierButtons` from one guarded hook; the
 * buttons read and write only through the GfxController and the host's `applyRows`.
 *
 * The lit button is the derived tier (qualityTiers.deriveTier). When the player has moved any covered row off
 * the chosen tier's values, nothing is lit and a "Custom" caption shows.
 */
import { GFX_PRESET_ORDER, type GfxController, type GfxPreset } from './contract.js';
import { GFX_SOFTWARE_REASON, presetEffects } from './GfxSettings.js';
import { deriveTier, tierRowValues, type TierRowKey } from './qualityTiers.js';

export const GFX_PRESET_LABELS: Readonly<Record<GfxPreset, string>> = {
  classic: 'Classic', low: 'Low', medium: 'Medium', high: 'High',
};

export const GFX_CUSTOM_LABEL = 'Custom';

/** What GameUI lends the buttons: the live options dict, the era's visible rows, and the two ways to apply. */
export interface TierButtonsHost {
  settings: Record<string, boolean | number | string>;
  visibleRows: ReadonlySet<TierRowKey>;
  /** GameUI's applyOptionsBulk: merges, runs every apply hook, saves, and repaints an open panel. */
  applyRows(patch: Record<string, number | boolean>): void;
  /** A repaint, for the path where no row was applied (no visible rows). */
  rerender(): void;
}

/**
 * Choose a tier with no per-effect overrides. setEffects can only set booleans, so "no overrides" is every effect
 * patched to the tier's own preset value: the stored overrides then equal the preset.
 */
export function chooseTier(controller: GfxController, tier: GfxPreset): void {
  controller.setEffects({ ...presetEffects(tier) });
  controller.setPreset(tier);
}

export function addTierButtons(
  host: TierButtonsHost, container: HTMLElement, controller: GfxController,
  opts: { software: boolean; recommend?: GfxPreset | null },
): HTMLElement {
  const doc = container.ownerDocument;
  const derived = deriveTier(host.settings, controller.get().chosen, host.visibleRows);

  const wrap = doc.createElement('div');
  wrap.className = 'dw-gfx-tiers-wrap';
  Object.assign(wrap.style, { width: '100%', flexShrink: '0', boxSizing: 'border-box', padding: '2px 4px' });

  const group = doc.createElement('div');
  group.className = 'dw-gfx-tiers';
  group.setAttribute('data-dw-gfx-tiers', '');
  group.setAttribute('role', 'group');
  Object.assign(group.style, { display: 'flex', gap: '4px', width: '100%' });

  for (const tier of GFX_PRESET_ORDER) {
    const lit = derived === tier;
    const btn = doc.createElement('button');
    btn.type = 'button';
    btn.className = 'dw-gfx-tier-btn' + (lit ? ' dw-gfx-tier-lit' : '') + (opts.recommend === tier ? ' dw-gfx-tier-recommended' : '');
    btn.setAttribute('data-tier', tier);
    btn.setAttribute('aria-pressed', lit ? 'true' : 'false');
    btn.textContent = GFX_PRESET_LABELS[tier];
    btn.disabled = opts.software;
    Object.assign(btn.style, {
      flex: '1 1 0', minWidth: '0', height: '26px', padding: '0', cursor: opts.software ? 'default' : 'pointer',
      color: '#fff', font: 'inherit', fontSize: '13px', textAlign: 'center',
      background: lit ? '#7a1a1a' : '#2a0c0c',
      border: opts.recommend === tier ? '1px dashed #e8c766' : lit ? '1px solid #e8c766' : '1px solid #8a6d2b',
      opacity: opts.software ? '0.45' : '1',
    });
    btn.addEventListener('click', () => {
      if (opts.software) return;
      chooseTier(controller, tier);
      const patch = tierRowValues(tier, host.visibleRows);
      // applyRows repaints an open panel itself; repaint here only when it had nothing to apply.
      if (Object.keys(patch).length > 0) host.applyRows(patch); else host.rerender();
    });
    group.appendChild(btn);
  }
  wrap.appendChild(group);

  if (derived === 'custom' && !opts.software) {
    const cap = doc.createElement('div');
    cap.className = 'dw-gfx-custom-caption';
    cap.textContent = GFX_CUSTOM_LABEL;
    Object.assign(cap.style, { fontSize: '11px', opacity: '0.75', paddingTop: '2px', textAlign: 'right' });
    wrap.appendChild(cap);
  }
  if (opts.software) {
    const note = doc.createElement('div');
    note.className = 'dw-gfx-disabled-reason';
    note.textContent = GFX_SOFTWARE_REASON;
    Object.assign(note.style, { fontSize: '11px', opacity: '0.75', paddingTop: '2px' });
    wrap.appendChild(note);
  }
  container.appendChild(wrap);
  return group;
}

/**
 * Retail draws no floating combat text (and no world-anchored text of any kind); the DreamWeave edition adds an
 * opt-out overlay of its own (owner decision, 2026-12-05, design path
 * docs/superpowers/specs/2026-12-05-combat-overlays-design.md). This file pins both halves: what retail does, and
 * that the new layer is ours, gated, and not the removed one.
 *
 * Retail (EoL acclient, reference/client-eol/decomp): every combat
 * notification handler - ClientCombatSystem::HandleAttackerNotificationEvent
 * @ 0056b420, HandleDefenderNotificationEvent @ 0056c920,
 * HandleEvasionAttackerNotificationEvent @ 0056c7a0,
 * HandleEvasionDefenderNotificationEvent @ 0056c620 - builds its sentence and
 * hands it to ClientSystem::AddTextToScroll (the chat scroll); nothing else.
 * Speech is the same: Handle_Communication__HearSpeech @ 005712a0,
 * HearEmote @ 0057cbe0 (HearSoulEmote @ 0057d020 forwards to it) and
 * gmCCommunicationSystem::HandleRangedTalkEvent @ 00589f60 (HearRangedSpeech)
 * print to the scroll only. The client has no class that projects text into
 * the world (no bubble / billboard / floaty-text symbol in the 18k-symbol
 * PDB; the gmFloaty*UI classes are detachable panels). A hit's visual is the
 * server's Splatter PlayScript and the target's health is the selection
 * health bar. The decomp `describe` below records that and stays.
 *
 * DreamWeave: the old FloatingText layer (damage numbers, Evade!/Resist!/Protected! callouts, +N XP floats, speech
 * bubbles), its spell-chat parser, its XP-delta helper, its palette and its z-layer stay removed (first half
 * below). The new layer lives under packages/renderer/src/dreamweave/combat/, sits on ZLayer.COMBAT_OVERLAY, is on
 * in every era and is switched off by the 'Floating combat text' option; main.ts constructs and calls it only
 * behind isDreamWeave().
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import { testCamera } from './_harness/worldCameraMatrices.js';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import * as shared from '@ac/shared';
import { AC_COLORS } from '../packages/renderer/src/ui/GameUI.js';
import { ZLayer } from '../packages/renderer/src/ui/ZIndexRegistry.js';
import * as som from '../packages/renderer/src/world/ServerObjectManager.js';
import { CombatOverlayWiring, type CombatOverlayWiringDeps } from '../packages/renderer/src/dreamweave/combat/CombatOverlayWiring.js';
import { readCombatOverlayToggles, setCombatTextEnabled, setDebuffIconsEnabled } from '../packages/renderer/src/dreamweave/combat/combatOverlaySettings.js';
import { loadDomWindow } from './_harness/dom.js';

const REPO = resolve(__dirname, '..');

describe('the removed floating-text layer stays removed', () => {
  it('FloatingText, the spell-chat float parser and the XP-float helper no longer exist', async () => {
    const gone = [
      '../packages/renderer/src/effects/FloatingText.js',
      '../packages/renderer/src/effects/parseSpellFloatingText.js',
      '../packages/renderer/src/effects/formatXpGain.js',
    ];
    for (const m of gone) await expect(import(/* @vite-ignore */ m)).rejects.toThrow();
  });

  it('no floating-text palette entries, damage-type tint helpers or z-layer remain', () => {
    expect(Object.keys(AC_COLORS).filter((k) => k.startsWith('floating'))).toEqual([]);
    expect((ZLayer as Record<string, number>).FLOATING_TEXT).toBeUndefined();
    expect((shared as Record<string, unknown>).damageTypeColor).toBeUndefined();
    expect((shared as Record<string, unknown>).damageTypeColorNum).toBeUndefined();
    // Only the old floats needed the name-only notification -> object lookup in SOM; the new layer resolves names under dreamweave/.
    expect((som as Record<string, unknown>).resolveNotificationTarget).toBeUndefined();
  });

  it('combat results still reach chat in retail wording', () => {
    // The chat line is the retail output (HandleAttackerNotificationEvent ->
    // AddTextToScroll); it stays, whether or not the overlay is on.
    const line = shared.formatAttackerChat('Drudge Skulker', shared.DamageType.Slash, 0.1, 7, false);
    expect(line).toMatch(/Drudge Skulker/);
    expect(line).toMatch(/7 points of slashing damage/);
  });
});

describe('the DreamWeave combat text overlay (owner decision 2026-12-05)', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let win: any;
  beforeAll(async () => { win = await loadDomWindow({ innerWidth: 1000, innerHeight: 800 }); });
  beforeEach(() => {
    win.document.body.innerHTML = '';
    (globalThis as { localStorage?: unknown }).localStorage = win.localStorage;
    win.localStorage.clear();
  });
  afterEach(() => { win.localStorage.clear(); });

  function make(): CombatOverlayWiring {
    const cam = testCamera({ fovDeg: 60, aspect: 1.25 });
    const deps: CombatOverlayWiringDeps = {
      document: win.document as Document,
      camera: () => cam,
      viewport: () => ({ left: 0, top: 0, width: 1000, height: 800 }),
      selfGuid: () => 100,
      selectedGuid: () => 1,
      isFirstPerson: () => false,
      selfPos: (out) => { out.x = 0; out.y = 0; out.z = 0; return true; },
      anchorOf: (_g, out) => { out.x = 0; out.y = 0; out.z = -10; return true; },
      originOf: (_g, out) => { out.x = 0; out.y = 0; out.z = -10; return true; },
      iconUrl: () => null,
      send: () => {},
      log: () => {},
      now: () => 0,
      namedObjects: () => [{ guid: 1, name: 'Drudge', itemType: 0x10, x: 0, y: 0, z: -10 }],
      worldHidden: () => false,
    };
    return new CombatOverlayWiring(deps);
  }
  const numbers = (): HTMLElement[] => Array.from(win.document.querySelectorAll('[data-dw-ct]')) as HTMLElement[];

  it('ZLayer.COMBAT_OVERLAY sits over the canvas, under the portal tunnel and the HUD', () => {
    expect(ZLayer.COMBAT_OVERLAY).toBeGreaterThan(ZLayer.GAME_CANVAS);
    expect(ZLayer.COMBAT_OVERLAY).toBeLessThan(ZLayer.PORTAL_TUNNEL);
    expect(ZLayer.COMBAT_OVERLAY).toBeLessThan(ZLayer.HUD_CONTENT);
    expect((ZLayer as Record<string, number>).FLOATING_TEXT).toBeUndefined();
  });

  it('the overlay root is stacked on ZLayer.COMBAT_OVERLAY', () => {
    const w = make();
    w.onAttacker({ defenderName: 'Drudge', damage: 5, critical: false });
    const root = win.document.getElementById('dw-combat-overlay');
    expect(root).not.toBeNull();
    expect(root.style.zIndex).toBe(String(ZLayer.COMBAT_OVERLAY));
    w.dispose();
  });

  it('the layer draws a hit with Floating combat text on and nothing with it off', () => {
    const w = make();
    w.onAttacker({ defenderName: 'Drudge', damage: 7, critical: false });
    w.frame(0);
    expect(numbers().map((e) => e.textContent)).toEqual(['7']);
    setCombatTextEnabled(false);
    w.onAttacker({ defenderName: 'Drudge', damage: 8, critical: false });
    w.onDefender({ damage: 9, critical: false });
    w.onServerLine('You hit Drudge for 20 points with Flame Bolt.', 7);
    w.frame(0);
    expect(numbers()).toHaveLength(0);
    w.dispose();
  });

  it('with both toggles off from the start nothing is ever built', () => {
    setCombatTextEnabled(false);
    setDebuffIconsEnabled(false);
    const w = make();
    w.onAttacker({ defenderName: 'Drudge', damage: 7, critical: false });
    w.onEvasionDefender();
    w.frame(0);
    expect(win.document.getElementById('dw-combat-overlay')).toBeNull();
    w.dispose();
  });

  it('applies in every era: both toggles ON with no era input', () => {
    expect(readCombatOverlayToggles()).toEqual({ debuffIcons: true, combatText: true, healthBars: false });
  });
});

const DECOMP = resolve(REPO, 'reference/client-eol/decomp/acclient-decompiled.annotated.c');

function functionBody(src: string, name: string): string {
  const header = `// ===== ${name} @ `;
  const i = src.indexOf(header);
  if (i < 0) throw new Error(`missing ${name}`);
  const j = src.indexOf('\n// ===== ', i + header.length);
  return src.slice(i, j < 0 ? undefined : j);
}

describe.skipIf(!existsSync(DECOMP))('retail ground truth: combat + speech handlers only print to the chat scroll', () => {
  let src = '';
  beforeAll(() => { src = readFileSync(DECOMP, 'utf8'); });

  const OUTPUT_CALLS = /[A-Za-z_]\w*(?:UI|System|Manager|Maint|Obj|Renderer)::\w+/g;
  const ALLOWED = new Set([
    'ClientSystem::AddTextToScroll',
    'gmCCommunicationSystem::IsSquelched', 'gmCCommunicationSystem::CanHear',
    'gmCCommunicationSystem::HandleRangedTalkEvent', 'gmCCommunicationSystem::SetLastTeller',
    'gmCCommunicationSystem::SetLastTellerName',
    'CombatSystem::InqCombatHitAdjectives', 'AppraisalSystem::DamageTypeToString',
    'CPlayerSystem::GetPlayerSystem', 'CPlayerSystem::IsOlthoi', 'InterfaceSystem::GetInstance',
    'InterfaceSystem::GetClass', 'ClientUISystem::GetUISystem',
    // the evade/defender handlers' own combat-state follow-ups
    'ClientCombatSystem::ToggleCombatMode', 'ClientCombatSystem::SetRequestedAttackHeight',
    'ClientCombatSystem::HandleAttackerNotificationEvent', 'ClientCombatSystem::HandleDefenderNotificationEvent',
    'ClientCombatSystem::HandleEvasionAttackerNotificationEvent', 'ClientCombatSystem::HandleEvasionDefenderNotificationEvent',
    'ClientCommunicationSystem::Handle_Communication__HearSpeech',
    'ClientCommunicationSystem::Handle_Communication__HearEmote',
  ]);

  for (const fn of [
    'ClientCombatSystem::HandleAttackerNotificationEvent',
    'ClientCombatSystem::HandleDefenderNotificationEvent',
    'ClientCombatSystem::HandleEvasionAttackerNotificationEvent',
    'ClientCombatSystem::HandleEvasionDefenderNotificationEvent',
    'ClientCommunicationSystem::Handle_Communication__HearSpeech',
    'ClientCommunicationSystem::Handle_Communication__HearEmote',
    'gmCCommunicationSystem::HandleRangedTalkEvent',
  ]) {
    it(`${fn} -> AddTextToScroll, and no other UI/render output`, () => {
      const body = functionBody(src, fn);
      expect(body).toContain('ClientSystem::AddTextToScroll');
      const others = [...new Set(body.match(OUTPUT_CALLS) ?? [])].filter((c) => !ALLOWED.has(c));
      expect(others).toEqual([]);
    });
  }
});

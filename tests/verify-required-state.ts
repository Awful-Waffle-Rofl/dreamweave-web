/** `--require` for live tools (tools/lib/required-state.ts): the parser, the check, ensure's one `@god`, and the report key. */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { assembleHitchReport, type HitchReportBase } from '../tools/lib/autoplay-probe-lib.js';
import {
  GOD_MIN_MAX_HEALTH, MAIN_HAND_MASK, REQUIRED_STATE_EXIT, checkRequiredState, ensureRequiredState, evaluateRequirements, parseRequirements, type CharacterState,
} from '../tools/lib/required-state.js';

const SWORD_SLOT = 0x00100000; // MeleeWeapon
const SHIELD_SLOT = 0x00200000; // Shield: not a main-hand item
const GOD: CharacterState = { level: 999, maxHealth: 98999, worn: [{ name: 'Long Sword', slot: SWORD_SLOT }] };
const UNGOD: CharacterState = { level: 1, maxHealth: 30, worn: [{ name: 'Long Sword', slot: SWORD_SLOT }] };

/** A fake page: `state` is what the page reports; an `@god` chat line flips it to `afterGod` (or never, when null). */
function fakePage(state: CharacterState | null, afterGod: CharacterState | null = GOD) {
  const log: string[] = [];
  let cur = state;
  return {
    log,
    async evaluate(js: string): Promise<unknown> {
      if (js.includes('sendChat')) { log.push(js); if (js.includes('@god') && afterGod) cur = afterGod; return undefined; }
      log.push('read');
      return cur;
    },
    async waitForTimeout(_ms: number): Promise<void> { /* instant */ },
  };
}
const reqs = (...v: string[]) => parseRequirements(v).ok;

describe('parseRequirements', () => {
  it('parses god, wielded:<name> and level>=N', () => {
    expect(parseRequirements(['god', 'wielded:Long Sword', 'level>=50'])).toEqual({
      ok: [{ kind: 'god', text: 'god' }, { kind: 'wielded', name: 'Long Sword', text: 'wielded:Long Sword' }, { kind: 'level', min: 50, text: 'level>=50' }],
      errors: [],
    });
  });
  it('names every unparseable requirement (the tool exits 2 on any)', () => {
    const r = parseRequirements(['god', 'godmode', 'wielded:', 'level>=x', 'level>5', '']);
    expect(r.ok.map((q) => q.kind)).toEqual(['god']);
    expect(r.errors).toHaveLength(5);
    expect(r.errors[0]).toMatch(/unparseable requirement "godmode"/);
  });
});

describe('evaluateRequirements', () => {
  it('god on passes, with the observed numbers', () => {
    const r = evaluateRequirements(GOD, reqs('god'));
    expect(r.ok).toBe(true);
    expect(r.checks).toEqual([{ name: 'god', want: `level 999 and max health >= ${GOD_MIN_MAX_HEALTH}`, got: 'level 999, max health 98999', ok: true }]);
  });
  it('god off fails (level 1, max health 30)', () => {
    const r = evaluateRequirements(UNGOD, reqs('god'));
    expect(r.ok).toBe(false);
    expect(r.checks[0]).toMatchObject({ ok: false, got: 'level 1, max health 30' });
  });
  it('god needs BOTH level 999 and the health: either alone fails', () => {
    expect(evaluateRequirements({ ...GOD, maxHealth: 30 }, reqs('god')).ok).toBe(false);
    expect(evaluateRequirements({ ...GOD, level: 100 }, reqs('god')).ok).toBe(false);
    expect(evaluateRequirements({ ...GOD, maxHealth: GOD_MIN_MAX_HEALTH }, reqs('god')).ok).toBe(true);
  });
  it('wrong weapon fails and names what is in the main hand; the right one passes case-insensitively', () => {
    const wrong = evaluateRequirements(GOD, reqs('wielded:Mahogany Hammer'));
    expect(wrong.ok).toBe(false);
    expect(wrong.checks[0].got).toBe('main hand: Long Sword');
    expect(evaluateRequirements(GOD, reqs('wielded:long sword')).ok).toBe(true);
  });
  it('a shield or armor is not a main-hand item', () => {
    const s: CharacterState = { level: 999, maxHealth: 98999, worn: [{ name: 'Kite Shield', slot: SHIELD_SLOT }, { name: 'Doublet', slot: 0x200 }] };
    const r = evaluateRequirements(s, reqs('wielded:Kite Shield'));
    expect(r.ok).toBe(false);
    expect(r.checks[0].got).toBe('nothing in the main hand');
    expect(MAIN_HAND_MASK & SHIELD_SLOT).toBe(0);
  });
  it('level>=N: boundary', () => {
    expect(evaluateRequirements({ ...GOD, level: 50 }, reqs('level>=50')).ok).toBe(true);
    expect(evaluateRequirements({ ...GOD, level: 49 }, reqs('level>=50')).ok).toBe(false);
  });
  it('no player state fails every check', () => {
    const r = evaluateRequirements(null, reqs('god', 'level>=1'));
    expect(r.ok).toBe(false);
    expect(r.checks.every((c) => !c.ok && c.got === 'no player state on the page')).toBe(true);
  });
});

describe('checkRequiredState', () => {
  it('reads the page exactly once however many requirements there are', async () => {
    const page = fakePage(GOD);
    const r = await checkRequiredState(page, reqs('god', 'wielded:Long Sword', 'level>=10'));
    expect(r.ok).toBe(true);
    expect(page.log).toEqual(['read']);
  });
  it('a page with no state (evaluate returns null) fails', async () => {
    expect((await checkRequiredState(fakePage(null), reqs('god'))).ok).toBe(false);
  });
});

describe('ensureRequiredState', () => {
  it('god off: sends @god exactly once, never @ungod, and reports before / after / applied', async () => {
    const page = fakePage(UNGOD, GOD);
    const r = await ensureRequiredState(page, reqs('god'), { godWaitMs: 1000, pollMs: 10 });
    const sent = page.log.filter((l) => l.includes('sendChat'));
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('"@god"');
    expect(page.log.join('\n')).not.toMatch(/ungod/);
    expect(r.before.ok).toBe(false);
    expect(r.after.ok).toBe(true);
    expect(r.applied).toEqual(['@god']);
  });
  it('god already on: sends nothing', async () => {
    const page = fakePage(GOD);
    const r = await ensureRequiredState(page, reqs('god'));
    expect(page.log.filter((l) => l.includes('sendChat'))).toHaveLength(0);
    expect(r).toMatchObject({ applied: [] });
    expect(r.after).toBe(r.before);
  });
  it('god that never shows up: one @god, a bounded wait, after still not ok', async () => {
    const page = fakePage(UNGOD, null);
    const r = await ensureRequiredState(page, reqs('god'), { godWaitMs: 100, pollMs: 25 });
    expect(page.log.filter((l) => l.includes('sendChat'))).toHaveLength(1);
    expect(r.after.ok).toBe(false);
  });
  it('wielded and level are check-only: a failure sends nothing', async () => {
    const page = fakePage(GOD);
    const r = await ensureRequiredState(page, reqs('wielded:Mahogany Hammer', 'level>=1000'));
    expect(page.log.filter((l) => l.includes('sendChat'))).toHaveLength(0);
    expect(r.after.ok).toBe(false);
    expect(r.applied).toEqual([]);
  });
  it('god fixed but the weapon wrong: @god once, still not ok', async () => {
    const page = fakePage(UNGOD, GOD);
    const r = await ensureRequiredState(page, reqs('god', 'wielded:Mahogany Hammer'), { godWaitMs: 1000, pollMs: 10 });
    expect(page.log.filter((l) => l.includes('sendChat'))).toHaveLength(1);
    expect(r.after.ok).toBe(false);
    expect(r.after.checks.map((c) => c.ok)).toEqual([true, false]);
  });
});

describe('hitch report carries requiredState', () => {
  const keys = ['startedAt', 'renderer', 'invalid'];
  const base = { ...Object.fromEntries(keys.map((k) => [k, k === 'invalid' ? null : `v-${k}`])) } as unknown as HitchReportBase;
  it('adds { before, after, applied } only when --require was given', () => {
    const rs = { before: evaluateRequirements(UNGOD, reqs('god')), after: evaluateRequirements(GOD, reqs('god')), applied: ['@god'] };
    const withRs = assembleHitchReport(base, null, [], rs) as unknown as Record<string, unknown>;
    expect(withRs.requiredState).toEqual(rs);
    expect(Object.keys(assembleHitchReport(base, null, []) as object)).not.toContain('requiredState');
  });
  it('the exit code is distinct from the probe\'s own (0, 2-7) and the session helper\'s (64, 73, 75, 78)', () => {
    expect([0, 2, 3, 4, 5, 6, 7, 64, 73, 75, 78]).not.toContain(REQUIRED_STATE_EXIT);
    expect(REQUIRED_STATE_EXIT).toBe(8);
  });
});

describe('hitch-probe wiring (source scan: the probe is a script, so its wiring is pinned by text)', () => {
  const src = readFileSync(new URL('../tools/hitch-probe.ts', import.meta.url), 'utf8');
  it('checks after login and before the first teleport or measurement, exits with REQUIRED_STATE_EXIT, and hands the result to the report', () => {
    const at = (needle: string): number => { const i = src.indexOf(needle); expect(i, needle).toBeGreaterThan(-1); return i; };
    const ensure = at('await ensureRequiredState(page, REQUIREMENTS)');
    expect(ensure).toBeGreaterThan(at('await enterWorld('));
    expect(ensure).toBeLessThan(at("if (AUTOPLAY) await requireZone('after login')"));
    expect(ensure).toBeLessThan(at('const measureStartWall'));
    expect(ensure).toBeLessThan(at('await settleTeleport(page'));
    expect(src).toContain('process.exit(REQUIRED_STATE_EXIT)');
    expect(src).toContain('requiredState ? { before: requiredState.before, after: requiredState.after, applied: requiredState.applied } : undefined');
  });
});

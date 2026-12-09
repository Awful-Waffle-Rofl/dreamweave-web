/** `--require` for live tools (tools/lib/required-state.ts): the parser, the check, ensure's one `@god`, and the report key. */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { assembleHitchReport, type HitchReportBase } from '../tools/lib/autoplay-probe-lib.js';
import {
  GOD_MIN_MAX_HEALTH, MAIN_HAND_MASK, READ_STATE_JS, REQUIRED_STATE_EXIT, checkRequiredState, isUnreadState, requiredStateReport, ensureRequiredState, evaluateRequirements, parseRequirements, type CharacterState,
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
    expect(src).toContain('requiredState ? requiredStateReport(requiredState) : undefined');
  });
});

/** A fake page whose reads come from a script (one entry per read, the last repeating); `sendChat` can throw. */
function seqPage(reads: Array<CharacterState | null>, opts: { sendThrows?: boolean; afterGod?: CharacterState } = {}) {
  const log: string[] = [];
  let i = 0;
  let cur: CharacterState | null | undefined;
  return {
    log,
    async evaluate(js: string): Promise<unknown> {
      if (js.includes('sendChat')) { log.push(js); if (opts.sendThrows) throw new Error('window.acDebug is undefined\n    at stack'); if (opts.afterGod) { cur = opts.afterGod; reads = [opts.afterGod]; i = 0; } return undefined; }
      log.push('read');
      cur = reads[Math.min(i++, reads.length - 1)];
      return cur;
    },
    async waitForTimeout(_ms: number): Promise<void> { /* instant */ },
  };
}
const sends = (p: { log: string[] }): number => p.log.filter((l) => l.includes('sendChat')).length;
const NO_WEAPON: CharacterState = { level: 999, maxHealth: 98999, worn: [] };

describe('settle poll (F4)', () => {
  it('a weapon that lands on the 3rd read passes with no @god', async () => {
    const page = seqPage([NO_WEAPON, NO_WEAPON, GOD]);
    const r = await ensureRequiredState(page, reqs('god', 'wielded:Long Sword'), { pollMs: 250 });
    expect(r.after.ok).toBe(true);
    expect(r.before.ok).toBe(false);
    expect(sends(page)).toBe(0);
    expect(r.settleMs).toBe(500);
  });
  it('a weapon that never lands fails after at most 5 s of polling (20 re-reads), still no @god', async () => {
    const page = seqPage([NO_WEAPON]);
    const r = await ensureRequiredState(page, reqs('wielded:Long Sword'));
    expect(r.after.ok).toBe(false);
    expect(r.settleMs).toBe(5000);
    expect(page.log.filter((l) => l === 'read')).toHaveLength(21);
    expect(sends(page)).toBe(0);
  });
  it('a null read never sends @god, however long it lasts; the settle is bounded', async () => {
    const page = seqPage([null]);
    const r = await ensureRequiredState(page, reqs('god'));
    expect(sends(page)).toBe(0);
    expect(r.after.ok).toBe(false);
    expect(r.after.checks[0].got).toBe('no player state on the page');
    expect(r.settleMs).toBe(5000);
  });
  it('a zero read that turns into a real god-off read: settles first, then one @god', async () => {
    const page = seqPage([{ level: 0, maxHealth: 0, worn: [] }, UNGOD], { afterGod: GOD });
    const r = await ensureRequiredState(page, reqs('god'), { pollMs: 250, godWaitMs: 1000 });
    expect(sends(page)).toBe(1);
    expect(r.applied).toEqual(['@god']);
    expect(r.after.ok).toBe(true);
  });
  it('a zero read that never improves sends nothing', async () => {
    const page = seqPage([{ level: 0, maxHealth: 0, worn: [] }]);
    await ensureRequiredState(page, reqs('god'));
    expect(sends(page)).toBe(0);
  });
  it('a real god-off read is NOT polled before the repair (no 5 s tax)', async () => {
    const page = seqPage([UNGOD], { afterGod: GOD });
    const r = await ensureRequiredState(page, reqs('god'), { godWaitMs: 1000 });
    expect(r.settleMs).toBe(0);
    expect(page.log.slice(0, 2)).toEqual(['read', expect.stringContaining('sendChat')]);
  });
  it('isUnreadState: null, zero level and zero health are unread; a real read is not', () => {
    expect(isUnreadState(null)).toBe(true);
    expect(isUnreadState({ level: 0, maxHealth: 30, worn: [] })).toBe(true);
    expect(isUnreadState({ level: 1, maxHealth: 0, worn: [] })).toBe(true);
    expect(isUnreadState({ level: null, maxHealth: 30, worn: [] })).toBe(true);
    expect(isUnreadState(UNGOD)).toBe(false);
  });
});

describe('a failing @god send (F7)', () => {
  it('is recorded in sendError, never thrown; applied is empty and after is not ok', async () => {
    const page = seqPage([UNGOD], { sendThrows: true });
    const r = await ensureRequiredState(page, reqs('god'));
    expect(r.applied).toEqual([]);
    expect(r.after.ok).toBe(false);
    expect(r.sendError).toBe('window.acDebug is undefined');
    expect(requiredStateReport(r)).toMatchObject({ sendError: 'window.acDebug is undefined', applied: [] });
  });
  it('hitch-probe closes the browser and exits 8 with the JSON on a failed state', () => {
    const src = readFileSync(new URL('../tools/hitch-probe.ts', import.meta.url), 'utf8');
    const at = src.indexOf('if (!requiredState.after.ok)');
    const block = src.slice(at, at + 700);
    expect(block.indexOf('requiredStateReport(requiredState)')).toBeGreaterThan(-1);
    expect(block.indexOf('browser.close()')).toBeGreaterThan(block.indexOf('requiredStateReport'));
    expect(block.indexOf('process.exit(REQUIRED_STATE_EXIT)')).toBeGreaterThan(block.indexOf('browser.close()'));
  });
});

describe('READ_STATE_JS executed against a stub page (F10)', () => {
  const run = (win: unknown): unknown => {
    const g = globalThis as unknown as { window?: unknown };
    const had = 'window' in g, old = g.window;
    g.window = win;
    try { return (0, eval)(READ_STATE_JS); } finally { if (had) g.window = old; else delete g.window; }
  };
  const ps = { level: 999, health: { current: 1, max: 98999 }, equipment: { getAll: () => [{ name: 'Long Sword', slot: 0x00100000, extra: 1 }, { name: 'Doublet', slot: 0x200 }] } };
  it('reads level, health.max and the worn items (name, slot) from window.__ac.playerState', () => {
    expect(run({ __ac: { playerState: ps } })).toEqual({ level: 999, maxHealth: 98999, worn: [{ name: 'Long Sword', slot: 1048576 }, { name: 'Doublet', slot: 512 }] });
  });
  it('null without a player state; nulls and an empty list when the getters throw', () => {
    expect(run({})).toBeNull();
    expect(run({ __ac: {} })).toBeNull();
    const boom = { get level(): number { throw new Error('x'); }, get health(): never { throw new Error('x'); }, equipment: { getAll: (): never => { throw new Error('x'); } } };
    expect(run({ __ac: { playerState: boom } })).toEqual({ level: null, maxHealth: null, worn: [] });
  });
});

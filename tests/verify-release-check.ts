// The release check's pure logic (tools/playtest/release/lib.ts, cases/route.ts): status rules, restores, dialog pick, line matching.
// Fakes only: the clock advances itself, so nothing waits.
import { describe, expect, it } from 'vitest';
import { CASES } from '../tools/playtest/release/cases/index.ts';
import { checkRoute, type RouteStep } from '../tools/playtest/release/cases/route.ts';
import {
  Blocked, caseStatus, exitCode, firstMatch, ReleaseClient, runCase, selectCases,
  type CaseResult, type ClientPort, type Clock, type Deadline, type Dialog, type ReleaseCase,
} from '../tools/playtest/release/lib.ts';

function fakeClock(): Clock {
  let t = 0;
  return { now: () => t, sleep: async (ms) => { t += ms; } };
}

function fakePort(role: 'staff' | 'plain', state: { dialogs: Dialog[]; lines: string[]; pressed: string[] } = { dialogs: [], lines: [], pressed: [] }): ClientPort {
  return {
    role, name: role,
    agent: { peace: async () => ({ ok: true, text: '' }) } as unknown as ClientPort['agent'],
    mark: async () => state.lines.length,
    linesSince: async (mark) => state.lines.slice(mark),
    sendRaw: async (text) => { state.lines.push(`echo ${text}`); },
    self: async () => ({ guid: 1, name: role, level: 1, cell: 0, dead: false, combatMode: 'peace' }),
    inventory: async () => [],
    dialogs: async () => [...state.dialogs],
    press: async (button) => { state.pressed.push(button); state.dialogs.pop(); return true; },
    evaluate: async <T,>() => undefined as T,
    screenshot: async () => {},
  };
}

const provider = { open: async (role: 'staff' | 'plain') => fakePort(role), done: async () => {} };
const at: Deadline = (_ms, fn) => fn();
const kase = (run: ReleaseCase['run']): ReleaseCase => ({ id: 'T-1', title: 't', needs: { clients: ['staff'] }, timeLimitS: 1, run });

describe('release check status rules', () => {
  const pass = { label: 'a', state: 'pass' as const, evidence: '' };
  it('fail beats blocked, and nothing checked or skipped is never a pass', () => {
    expect(caseStatus([{ ...pass, state: 'fail' }], 'stopped').status).toBe('fail');
    expect(caseStatus([pass], 'stopped').status).toBe('blocked');
    expect(caseStatus([], null).status).toBe('blocked');
    expect(caseStatus([pass, { ...pass, state: 'blocked' }], null).status).toBe('blocked');
    expect(caseStatus([pass], null).status).toBe('pass');
  });
  it('exit codes', () => {
    const r = (status: CaseResult['status']) => ({ status }) as CaseResult;
    expect(exitCode([r('pass')])).toBe(0);
    expect(exitCode([r('blocked'), r('fail')])).toBe(1);
    expect(exitCode([])).toBe(2);
    expect(exitCode([r('pass'), r('blocked')])).toBe(3);
  });
});

describe('release check runner', () => {
  it('runs restores in reverse order, also after a throw', async () => {
    const order: string[] = [];
    const result = await runCase(kase(async (ctx) => {
      ctx.restore('one', async () => { order.push('one'); });
      ctx.restore('two', async () => { order.push('two'); throw new Error('boom'); });
      ctx.check('start', true, 'x');
      throw new Error('mid-case');
    }), { provider, deadline: at, clock: fakeClock() });
    expect(order).toEqual(['two', 'one']);
    expect(result.status).toBe('blocked');
    expect(result.reason).toContain('mid-case');
    expect(result.restoreErrors).toEqual(['two: boom']);
  });
  it('a case out of time is blocked, its client stops, and the restore still drives the game', async () => {
    let first = true;
    const late: Deadline = async (_ms, fn, onDeadline) => {
      if (!first) return fn();
      first = false;
      await fn();
      return onDeadline();
    };
    let held: ReleaseClient | null = null;
    let restored: string[] = [];
    const result = await runCase(kase(async (ctx) => {
      held = ctx.staff;
      ctx.check('start', true, 'x');
      ctx.restore('say', async (c) => { restored = await c.staff.send('bye', { until: /bye/ }); });
    }), { provider, deadline: late, clock: fakeClock() });
    expect(result.status).toBe('blocked');
    expect(restored).toEqual(['echo bye']);
    expect(() => held!.mark()).toThrow(Blocked);
  });
  it('a role the case did not ask for is blocked', async () => {
    const result = await runCase(kase(async (ctx) => { await ctx.plain.self(); }), { provider, deadline: at, clock: fakeClock() });
    expect(result.status).toBe('blocked');
    expect(result.reason).toContain('plain');
  });
});

describe('release check waiting', () => {
  it('answers the next dialog with its own spelling of the button, and blocks without it', async () => {
    const state = { dialogs: [{ text: 'first?', buttons: ['Yes', 'No'] }], lines: [], pressed: [] as string[] };
    const c = new ReleaseClient(fakePort('plain', state), fakeClock());
    expect(await c.answerDialog('yes')).toBe('first?');
    expect(state.pressed).toEqual(['Yes']);
    state.dialogs.push({ text: 'second?', buttons: ['OK'] });
    await expect(c.answerDialog('Yes', { after: 'first?' })).rejects.toThrow(Blocked);
    state.dialogs.length = 0;
    await expect(c.answerDialog('Yes', { timeoutMs: 500 })).rejects.toThrow('no dialog opened');
  });
  it('matches lines, also with a global regex, and gives up after the limit', async () => {
    const re = /mule/g;
    expect(firstMatch(['a mule', 'a mule'], re)).toBe('a mule');
    expect(firstMatch(['x', 'a mule'], re)).toBe('a mule');
    const c = new ReleaseClient(fakePort('staff'), fakeClock());
    expect((await c.waitLine(/never/, 0, 1000)).line).toBeNull();
    expect(await c.send('hello')).toEqual(['echo hello']);
  });
});

describe('release check cases', () => {
  it('has unique ids, sorted, and every plain case names staff first', () => {
    const ids = CASES.map((c) => c.id);
    const key = (id: string) => id.replace(/-(\d+)$/, (_m, n: string) => `-${n.padStart(3, '0')}`);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.map(key)).toEqual(ids.map(key).sort());
    for (const c of CASES) if (c.needs.clients?.includes('plain')) expect(c.needs.clients[0]).toBe('staff');
    expect(selectCases(CASES, 'q-7,C-2').map((c) => c.id)).toEqual(['C-2', 'Q-7']);
    expect(() => selectCases(CASES, 'Z-9')).toThrow('Z-9');
  });
  it('compares the last outdoor point of a route with the named place', () => {
    // 32.4S, 12.7E as landblock 0x95??: global = (coordinate + 101.95) * 240.
    const gx = (12.7 + 101.95) * 240;
    const gy = (-32.4 + 101.95) * 240;
    const lbx = Math.floor(gx / 192);
    const lby = Math.floor(gy / 192);
    const cell = ((lbx << 24) | (lby << 16) | 1) >>> 0;
    const portal: RouteStep = { cell, x: gx - lbx * 192, y: gy - lby * 192, z: 0, toCell: 0x01590100, toX: 0, toY: 0, toZ: 0, label: 'Take Shops' };
    expect(checkRoute([portal], { at: '32.4S, 12.7E' }).ok).toBe(true);
    expect(checkRoute([portal], { at: '32.4S, 13.7E' }).ok).toBe(false);
    expect(checkRoute([portal], { endsIn: 0x0159 }).ok).toBe(true);
    expect(checkRoute([], { endsIn: 0x0159 }).ok).toBe(false);
  });
});

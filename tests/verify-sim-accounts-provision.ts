/**
 * tools/sim-accounts-provision.ts: the pure parts (plan, local-target refusal, command text, dry-run text). No login, no server.
 * Every password here is an obviously fake value.
 */
import { describe, expect, it } from 'vitest';
import { PROVISION, accountCreateCommand, assertLocalTarget, formatPlan, parseArgs, planProvision } from '../tools/sim-accounts-provision.ts';

const FAKE = (n: number): string => `fakepassword${String(n).padStart(2, '0')}`; // 14 letters and digits
const config = (over: Record<string, unknown> = {}): unknown => ({
  accounts: [
    { name: 'testacjs', level: 'Admin', role: 'batch' },
    ...PROVISION.map(([name], i) => ({ name, level: 'Developer', role: 'batch', password: FAKE(i + 1), ...(over[name] as object | undefined) })),
  ],
});
const urlFor = (bridge: string): string => `http://localhost:3000/?ace&bridge=${bridge}&account=simb01&password=x`;

describe('planProvision', () => {
  it('returns the four entries at level 4 with their character names', () => {
    const plan = planProvision(config());
    expect(plan).toEqual([
      { name: 'simb01', password: FAKE(1), level: 4, character: 'Simb One' },
      { name: 'simb02', password: FAKE(2), level: 4, character: 'Simb Two' },
      { name: 'simb03', password: FAKE(3), level: 4, character: 'Simb Three' },
      { name: 'simb04', password: FAKE(4), level: 4, character: 'Simb Four' },
    ]);
  });

  it.each([
    ['account missing from config', { accounts: [{ name: 'testacjs' }] }, /missing from the config: simb01, simb02, simb03, simb04/],
    ['no password', config({ simb02: { password: undefined } }), /no password: simb02/],
    ['password with a space', config({ simb03: { password: 'abcdef 0123456789' } }), /12-32 letters or digits.*simb03/],
    ['password of 8 chars', config({ simb04: { password: 'abcd0123' } }), /12-32 letters or digits.*simb04/],
  ])('planProvision refuses: %s', (_label, cfg, re) => {
    expect(() => planProvision(cfg)).toThrow(re);
  });

  it('names every problem account at once, and never prints a password', () => {
    const bad = 'bad pw value';
    let msg = '';
    try { planProvision(config({ simb01: { password: undefined }, simb02: { password: bad } })); } catch (e) { msg = (e as Error).message; }
    expect(msg).toContain('simb01');
    expect(msg).toContain('simb02');
    expect(msg).not.toContain(bad);
    expect(msg).not.toContain(FAKE(3));
  });

  it('refuses a config with no accounts list', () => {
    expect(() => planProvision({})).toThrow(/missing from the config/);
    expect(() => planProvision(null)).toThrow(/missing from the config/);
  });
});

describe('assertLocalTarget', () => {
  it.each(['ws://192.168.1.2:9090', 'wss://play.acdreamweave.com'])('refuses a game URL whose bridge is %s', (bridge) => {
    expect(() => assertLocalTarget(urlFor(bridge))).toThrow(/non-local server/);
  });

  it.each(['ws://127.0.0.1:9090', 'ws://localhost:9090'])('accepts a game URL whose bridge is %s', (bridge) => {
    expect(() => assertLocalTarget(urlFor(bridge))).not.toThrow();
  });

  it('refuses a remote page host when the URL has no bridge, and an unparseable URL', () => {
    expect(() => assertLocalTarget('https://play.acdreamweave.com/?ace&account=simb01')).toThrow(/non-local/);
    expect(() => assertLocalTarget('not a url')).toThrow(/non-local/);
  });
});

describe('accountCreateCommand', () => {
  it('is "accountcreate simb01 abcdef012345 4": no leading @ (adminCommand adds it; existing callers pass "@cmd" and adminCommand keeps one)', () => {
    expect(accountCreateCommand('simb01', 'abcdef012345')).toBe('accountcreate simb01 abcdef012345 4');
  });
});

describe('formatPlan (--dry-run output)', () => {
  it('prints the plan with every password shown as ***', () => {
    const plan = planProvision(config());
    const text = formatPlan(plan);
    for (let i = 1; i <= 4; i++) expect(text).not.toContain(FAKE(i));
    expect(text).toContain('accountcreate simb01 *** 4');
    expect(text).toContain('accountcreate simb04 *** 4');
    expect(text.match(/\*\*\*/g)).toHaveLength(4);
    expect(text).toContain('"Simb Three"');
  });
});

describe('parseArgs', () => {
  it('reads --config and --dry-run', () => {
    expect(parseArgs(['--config', '/x/c.json', '--dry-run'])).toEqual({ config: '/x/c.json', dryRun: true });
    expect(parseArgs(['--config', '/x/c.json']).dryRun).toBe(false);
  });
  it('refuses a missing --config and unknown flags (usage)', () => {
    expect(() => parseArgs([])).toThrow(/usage/);
    expect(() => parseArgs(['--config'])).toThrow();
    expect(() => parseArgs(['--config', '/x', '--bogus'])).toThrow(/unknown/);
  });
});

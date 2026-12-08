/**
 * tools/sim-accounts-provision.ts: the pure parts (plan, local-target refusal, command text, dry-run text). No login, no server.
 * Every password here is an obviously fake value.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PROVISION, accountCreateCommand, assertLocalTarget, formatPlan, loginUrl, newAccountStaffProblem, parseArgs, planProvision, run, scrubPasswords } from '../tools/sim-accounts-provision.ts';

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

  it.each([
    ['a remote page host with a local bridge', 'https://evil.example.com/?ace&bridge=ws://localhost:9090&account=a&password=x'],
    ['a protocol-relative bridge to a remote host', 'http://localhost:3000/?ace&bridge=//evil.example.com:9090'],
    ['a garbage bridge', 'http://localhost:3000/?ace&bridge=garbage&account=a'],
    ['a duplicated bridge', 'http://localhost:3000/?ace&bridge=ws://localhost:9090&bridge=ws://localhost:9091'],
    ['a duplicated bridge, second remote', 'http://localhost:3000/?ace&bridge=ws://localhost:9090&bridge=wss://evil.example.com'],
    ['a missing bridge', 'http://localhost:3000/?ace&account=a'],
    ['an empty bridge', 'http://localhost:3000/?ace&bridge='],
    ['an unparseable URL', 'not a url'],
  ])('refuses %s', (_label, url) => {
    expect(() => assertLocalTarget(url)).toThrow(/refusing to provision/);
  });

  it.each([
    'http://127.0.0.1:3000/?ace&bridge=ws://localhost:9090',
    'http://localhost:3000/?ace&bridge=ws://127.0.0.1:9090&account=a&password=x',
  ])('accepts %s', (url) => {
    expect(() => assertLocalTarget(url)).not.toThrow();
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

describe('newAccountStaffProblem', () => {
  it('staff true is fine', () => { expect(newAccountStaffProblem('simb01', true)).toBeNull(); });
  it('a plain Player gets the exact fix text', () => {
    expect(newAccountStaffProblem('simb02', false)).toBe(
      'simb02: accountcreate did not take effect (the account is a plain Player). Fix with: set-accountaccess simb02 4 from an Admin account, then rerun.');
  });
  it('an unreadable staff flag is an error too', () => { expect(newAccountStaffProblem('simb03', null)).toMatch(/simb03: .*could not report staff status/); });
});

describe('scrubPasswords', () => {
  it('replaces every occurrence of every password and nothing else', () => {
    const msg = `boom ${FAKE(1)} and again ${FAKE(1)}; also ${FAKE(2)} (simb01)`;
    const out = scrubPasswords(msg, [FAKE(1), FAKE(2), FAKE(3)]);
    expect(out).toBe('boom *** and again ***; also *** (simb01)');
    expect(scrubPasswords('same', [''])).toBe('same');
  });
});

describe('loginUrl', () => {
  it('ignores a pre-set AC_URL and names the requested account and password', () => {
    const saved = { url: process.env.AC_URL, acc: process.env.AC_ACCOUNT, pw: process.env.AC_PASSWORD };
    process.env.AC_URL = 'https://evil.example.com/?ace&bridge=wss://evil.example.com&account=other&password=other';
    try {
      const url = loginUrl('simb01', FAKE(1));
      expect(url).not.toContain('evil.example.com');
      expect(new URL(url).searchParams.get('account')).toBe('simb01');
      expect(new URL(url).searchParams.get('password')).toBe(FAKE(1));
      expect(() => assertLocalTarget(url)).not.toThrow();
    } finally {
      for (const [k, v] of [['AC_URL', saved.url], ['AC_ACCOUNT', saved.acc], ['AC_PASSWORD', saved.pw]] as const) {
        if (v === undefined) delete process.env[k]; else process.env[k] = v;
      }
    }
  });
});

describe('run: config file errors', () => {
  it('a config that is not valid JSON throws a detail-free message naming the path', async () => {
    const d = mkdtempSync(join(tmpdir(), 'sim-prov-'));
    const f = join(d, 'c.json');
    writeFileSync(f, `{"accounts": [{"name": "simb01", "password": "${FAKE(1)}" oops`);
    try {
      const err = await run(f, true).then(() => null, (e: Error) => e);
      expect(err?.message).toBe(`config file is not valid JSON (${f})`);
      expect(err?.message).not.toContain(FAKE(1));
    } finally { rmSync(d, { recursive: true, force: true }); }
  });
});

/** AC_BROWSER_PROFILE_DIR: live runs reuse one persistent profile; a temp profile is the exception, says so, and is deleted. */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BROWSER_PROFILE_ENV, createRunProfile, envProfileDir, tempProfileNotice } from '../tools/lib/temp-profile.js';
import { launchModeOf, withEnvProfile } from '../tools/lib/game-session.js';

let root: string;
let err: ReturnType<typeof vi.spyOn>;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'bpe-test-')); err = vi.spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(() => { err.mockRestore(); rmSync(root, { recursive: true, force: true }); });
const lines = (): string[] => err.mock.calls.map((c: unknown[]) => String(c[0]));

describe('envProfileDir', () => {
  it('reads AC_BROWSER_PROFILE_DIR; unset or blank is undefined', () => {
    expect(BROWSER_PROFILE_ENV).toBe('AC_BROWSER_PROFILE_DIR');
    expect(envProfileDir({ AC_BROWSER_PROFILE_DIR: '  /p  ' })).toBe('/p');
    expect(envProfileDir({ AC_BROWSER_PROFILE_DIR: '   ' })).toBeUndefined();
    expect(envProfileDir({})).toBeUndefined();
  });
});

describe('createRunProfile', () => {
  it('with the variable set: that directory, created, kept (not temporary), no temp-profile line, no profile made in the parent', async () => {
    const dir = join(root, 'persistent');
    const parent = join(root, 'parent'); // would hold a temp profile; must stay absent
    const p = createRunProfile('bpe-', { env: { AC_BROWSER_PROFILE_DIR: dir }, parent, tool: 't' });
    expect(p).toMatchObject({ dir, temporary: false });
    expect(existsSync(dir)).toBe(true);
    await p.dispose();
    expect(existsSync(dir)).toBe(true);
    expect(existsSync(parent)).toBe(false);
    expect(lines().filter((l) => l.includes('[temp-profile]') && l.includes('TEMPORARY'))).toEqual([]);
  });
  it('an explicit persistDir beats the variable', () => {
    const p = createRunProfile('bpe-', { persistDir: join(root, 'explicit'), env: { AC_BROWSER_PROFILE_DIR: join(root, 'env') } });
    expect(p.dir).toBe(join(root, 'explicit'));
  });
  it('variable unset: a temp profile, one line saying so, deleted on dispose', async () => {
    const p = createRunProfile('bpe-', { env: {}, parent: root, tool: 'some-tool' });
    expect(p.temporary).toBe(true);
    expect(existsSync(p.dir)).toBe(true);
    const said = lines().filter((l) => l.includes('TEMPORARY'));
    expect(said).toHaveLength(1);
    expect(said[0]).toContain('some-tool');
    expect(said[0]).toContain('AC_BROWSER_PROFILE_DIR is not set');
    await p.dispose();
    expect(existsSync(p.dir)).toBe(false);
  });
  it('clean: true ignores the variable, makes a temp profile, says why, and deletes it', async () => {
    const p = createRunProfile('bpe-', { clean: true, env: { AC_BROWSER_PROFILE_DIR: join(root, 'env') }, parent: root });
    expect(p.temporary).toBe(true);
    expect(p.dir.startsWith(join(root, 'bpe-'))).toBe(true);
    expect(existsSync(join(root, 'env'))).toBe(false);
    expect(lines().some((l) => l.includes('needs a cold profile'))).toBe(true);
    await p.dispose();
    expect(existsSync(p.dir)).toBe(false);
  });
  it('the notice names the variable and says the profile is deleted', () => {
    expect(tempProfileNotice('x', 'why')).toMatch(/TEMPORARY.*deleted.*AC_BROWSER_PROFILE_DIR/);
  });
});

describe('withEnvProfile (openSession)', () => {
  it('fills userDataDir from the variable, which makes openSession launch persistent', () => {
    const dir = join(root, 'sess');
    const o = withEnvProfile({ gpu: true }, { AC_BROWSER_PROFILE_DIR: dir });
    expect(o.userDataDir).toBe(dir);
    expect(launchModeOf(o)).toBe('persistent');
    expect(existsSync(dir)).toBe(true);
  });
  it('--attach and an explicit userDataDir win; unset changes nothing (fresh launch)', () => {
    const env = { AC_BROWSER_PROFILE_DIR: join(root, 'sess2') };
    expect(withEnvProfile({ attach: 'http://x' }, env).userDataDir).toBeUndefined();
    expect(withEnvProfile({ userDataDir: 'mine' }, env).userDataDir).toBe('mine');
    const none = withEnvProfile({}, {});
    expect(none.userDataDir).toBeUndefined();
    expect(launchModeOf(none)).toBe('fresh');
  });
});

describe('openSession wiring (source scan: it launches a browser, so the unit test pins the text)', () => {
  it('routes its options through withEnvProfile and says so when it falls back to a temporary profile', () => {
    const src = readFileSync(new URL('../tools/lib/game-session.ts', import.meta.url), 'utf8');
    const open = src.slice(src.indexOf('export async function openSession('));
    expect(open).toContain('const opts = withEnvProfile(optsIn);');
    expect(open).toContain('tempProfileNotice(toolNameOf()');
  });
});

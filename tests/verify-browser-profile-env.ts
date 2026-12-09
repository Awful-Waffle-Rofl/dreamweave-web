/** AC_BROWSER_PROFILE_DIR: live runs reuse one persistent profile; a temp profile is the exception, says so, and is deleted. */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BROWSER_PROFILE_ENV, LOCK_FILE, ProfileBusyError, acquireProfileLock, createRunProfile, envProfileDir, sweepStaleProfiles, tempProfileNotice } from '../tools/lib/temp-profile.js';
import { assembleHitchReport, type HitchReportBase } from '../tools/lib/autoplay-probe-lib.js';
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

describe('clean (F2)', () => {
  it('withEnvProfile leaves userDataDir unset for clean: true, so openSession launches a temp profile', () => {
    const o = withEnvProfile({ clean: true }, { AC_BROWSER_PROFILE_DIR: join(root, 'cl') });
    expect(o.userDataDir).toBeUndefined();
    expect(launchModeOf(o)).toBe('fresh');
    expect(existsSync(join(root, 'cl'))).toBe(false);
  });
  it('an explicit userDataDir still wins over clean', () => {
    expect(withEnvProfile({ clean: true, userDataDir: 'mine' }, { AC_BROWSER_PROFILE_DIR: 'x' }).userDataDir).toBe('mine');
  });
  // Tools whose result depends on a fresh profile (header or check): each call site must say clean.
  const COLD: Record<string, number> = {
    'profile-at.ts': 1, 'probe-era-switch.ts': 1, 'ac1999-playthrough.ts': 1, 'probe-classic-academy-portal.ts': 1,
    'probe-client-suspend.ts': 1, 'probe-sweepb-preworld.ts': 1, 'probe-first-hour.ts': 2, 'probe-sweep1006-tier1.ts': 1, 'probe-chargen-context-loss.ts': 2,
    'probe-beforeunload-chargen.ts': 1, 'probe-chargen-eyes.ts': 2, 'gdle/probe-flow.ts': 1, 'probe-ui-fidelity-2026-10-04.ts': 2,
    'probe-press-sounds-combat-text-sky-fog.ts': 1, 'probe-effects.ts': 1, 'sidebyside.ts': 1, 'probe-allegiance-login.ts': 3,
    'probe-proven-login-retry.ts': 1, 'probe-relog-leak.ts': 1, 'movement-era-check.ts': 1,
    'probe-dat-streaming.ts': 1, 'probe-stream-miss-sweep.ts': 1, 'probe-warm-boot-cache.ts': 1, 'probe-webgl-crash-block.ts': 1, 'probe-world-access.ts': 1, 'probe-era-prod-smoke.ts': 1,
  };
  for (const [file, n] of Object.entries(COLD)) {
    it(`${file} passes clean at ${n} call site(s)`, () => {
      const src = readFileSync(new URL(`../tools/${file}`, import.meta.url), 'utf8');
      expect(src.match(/\bclean: /g)?.length ?? 0).toBeGreaterThanOrEqual(n);
    });
  }
});

describe('profile mode in the hitch report (F3)', () => {
  const base = { startedAt: 's', renderer: {}, invalid: null, profile: { mode: 'persistent' } } as unknown as HitchReportBase;
  it('records { mode } and never a path', () => {
    const r = assembleHitchReport(base, null, []) as unknown as Record<string, unknown>;
    expect(r.profile).toEqual({ mode: 'persistent' });
    expect(JSON.stringify(r.profile)).not.toMatch(/[\\/]/);
  });
  it('is absent when the caller gave none', () => {
    expect(Object.keys(assembleHitchReport({ startedAt: 's', renderer: {}, invalid: null } as unknown as HitchReportBase, null, []))).not.toContain('profile');
  });
  it('openSession reports the mode and hitch-probe writes it', () => {
    const gs = readFileSync(new URL('../tools/lib/game-session.ts', import.meta.url), 'utf8');
    expect(gs).toContain("profileMode: mode === 'attach' ? 'attached' : mode === 'persistent' ? 'persistent' : 'temp'");
    const hp = readFileSync(new URL('../tools/hitch-probe.ts', import.meta.url), 'utf8');
    expect(hp).toContain('profile: { mode: profileMode }');
  });
});

describe('profile lock (F6)', () => {
  const alive = (pids: number[]) => (pid: number) => pids.includes(pid);
  it('writes the lock, and release removes it', () => {
    const dir = join(root, 'lk');
    const release = acquireProfileLock(dir, 'tool-a', alive([]), 111);
    expect(JSON.parse(readFileSync(join(dir, LOCK_FILE), 'utf8'))).toMatchObject({ pid: 111, tool: 'tool-a' });
    release();
    expect(existsSync(join(dir, LOCK_FILE))).toBe(false);
  });
  it('a live holder refuses a second tool, naming the tool and pid and telling it to use its own folder', () => {
    const dir = join(root, 'lk2');
    acquireProfileLock(dir, 'tool-a', alive([111]), 111);
    expect(() => acquireProfileLock(dir, 'tool-b', alive([111]), 222)).toThrow(ProfileBusyError);
    expect(() => acquireProfileLock(dir, 'tool-b', alive([111]), 222)).toThrow(/tool-a \(pid 111\).*different folder/);
  });
  it('a stale lock (dead pid) is taken over', () => {
    const dir = join(root, 'lk3');
    acquireProfileLock(dir, 'tool-a', alive([]), 111);
    acquireProfileLock(dir, 'tool-b', alive([]), 222);
    expect(JSON.parse(readFileSync(join(dir, LOCK_FILE), 'utf8')).pid).toBe(222);
  });
  it('an unreadable lock is stale; a lock of this very pid is taken over', () => {
    const dir = join(root, 'lk4');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, LOCK_FILE), 'not json');
    acquireProfileLock(dir, 'tool-b', alive([999]), 222);
    acquireProfileLock(dir, 'tool-b2', alive([222]), 222);
    expect(JSON.parse(readFileSync(join(dir, LOCK_FILE), 'utf8')).tool).toBe('tool-b2');
  });
  it('release never removes a lock someone else took over', () => {
    const dir = join(root, 'lk5');
    const rel = acquireProfileLock(dir, 'a', alive([]), 111);
    acquireProfileLock(dir, 'b', alive([]), 222);
    rel();
    expect(existsSync(join(dir, LOCK_FILE))).toBe(true);
  });
  it('createRunProfile on a folder held by a live process throws instead of launching', () => {
    const dir = join(root, 'lk6');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, LOCK_FILE), JSON.stringify({ pid: process.ppid, tool: 'other-tool' }));
    expect(() => createRunProfile('bpe-', { env: { AC_BROWSER_PROFILE_DIR: dir } })).toThrow(/other-tool/);
  });
  it('launchPersistentSession takes the lock (source scan)', () => {
    const gs = readFileSync(new URL('../tools/lib/game-session.ts', import.meta.url), 'utf8');
    expect(gs).toContain('acquireProfileLock(opts.userDataDir!, toolNameOf())');
  });
});

describe('the stale sweep never deletes the persistent profile (F8)', () => {
  const OLD = (Date.now() - 7 * 3600_000) / 1000;
  const make = (name: string): string => { const d = join(root, name); mkdirSync(d, { recursive: true }); utimesSync(d, OLD, OLD); return d; };
  it('keeps the folder named by the variable even when it sits in the parent under a tool prefix', () => {
    const keep = make('bpe-persistent');
    const stale = make('bpe-old');
    const p = createRunProfile('bpe-', { clean: true, parent: root, env: { AC_BROWSER_PROFILE_DIR: keep }, quiet: true });
    expect(existsSync(keep)).toBe(true);
    expect(existsSync(stale)).toBe(false); // positive control: an old unowned profile IS swept
    void p.dispose();
  });
  it('keeps a folder that holds the lock file, and a persistDir argument', () => {
    const locked = join(root, 'bpe-locked');
    mkdirSync(locked, { recursive: true });
    writeFileSync(join(locked, LOCK_FILE), '{}');
    utimesSync(locked, OLD, OLD); // written first: adding the file would otherwise refresh the directory's mtime
    const explicit = make('bpe-explicit');
    const removed = sweepStaleProfiles('bpe-', { parent: root, protect: [explicit], env: {} });
    expect(existsSync(locked)).toBe(true);
    expect(existsSync(explicit)).toBe(true);
    expect(removed).toEqual([]);
  });
});

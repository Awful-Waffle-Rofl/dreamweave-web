/** The release realm's pure logic (tools/playtest/realm/lib.ts). */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { checkFanCommand, groupCommand, mergeReports, parsePlan, worstExit } from '../tools/playtest/realm/fan-lib.ts';
import { accountEnv, buildCommit, buildMismatch, childEnv, choosePorts, lastRealmId, mergeSettings, mysqlNetworkArgs, realmOfInstance, viteReady, packHash, parseJsonWithComments, readyKey, renderConfig, RESERVED_PORTS, RUN_LINE, staleRunFolder, settingsSql, staleEntries, type ReadyCharacter } from '../tools/playtest/realm/lib.ts';

/** Stands in for a password: this repository is public, so no literal sits beside the field name. */
const FAKE = 'x';
const files = [{ name: 'a', sha256: '1', size: 1 }, { name: 'b', sha256: '2', size: 2 }];

describe('pack and cache keys', () => {
  it('ignores the order of the files and follows their content', () => {
    expect(packHash({ files })).toBe(packHash({ files: [...files].reverse() }));
    expect(packHash({ files })).not.toBe(packHash({ files: [files[0], { name: 'b', sha256: '3', size: 2 }] }));
  });
  it('changes the ready database when the settings or the cache format change', () => {
    expect(readyKey({ files }, '{}')).not.toBe(readyKey({ files }, '{"a":1}'));
    expect(readyKey({ files }, '{}', 1)).not.toBe(readyKey({ files }, '{}', 2));
  });
  it('keeps the two most recently used entries and never deletes the one in use', () => {
    const entries = [{ name: 'old', usedAt: 1 }, { name: 'mid', usedAt: 2 }, { name: 'new', usedAt: 3 }];
    expect(staleEntries(entries, [])).toEqual(['old']);
    expect(staleEntries(entries, ['old'])).toEqual(['mid']);
    // A folder being built or filled is neither deleted by age nor counted as one of the two kept.
    expect(staleEntries([...entries, { name: 'k.part', usedAt: 0 }, { name: 'j.part', usedAt: 9 }], [])).toEqual(['old']);
  });
});

describe('ports', () => {
  it('takes blocks that are wholly free, not already taken and not the owner\'s', async () => {
    // rng 0 -> 20000: its second port is busy, so the block is refused and the next draw is used.
    const draws = [0, 0.5];
    const got = await choosePorts(1, 2, async (p) => p !== 20001, () => draws.shift() ?? 0.9);
    expect(got).toEqual([20000 + Math.floor(0.5 * 9998)]);
  });
  it('stays in a range that holds none of the owner\'s ports', async () => {
    const lowest = (await choosePorts(1, 1, async () => true, () => 0))[0];
    const highest = (await choosePorts(1, 2, async () => true, () => 0.999999))[0] + 1;
    expect(lowest).toBeGreaterThanOrEqual(20000);
    expect(highest).toBeLessThan(30000);
    for (const port of RESERVED_PORTS) expect(port < lowest || port > highest).toBe(true);
    expect(RESERVED_PORTS).toEqual(expect.arrayContaining([3306, 9000, 9001, 9090, 5090]));
  });
  it('never hands out one port twice', async () => {
    const taken = new Set<number>();
    const draws = [0.1, 0.1, 0.2];
    const rng = (): number => draws.shift() ?? 0.7;
    const a = await choosePorts(1, 1, async () => true, rng, taken);
    const b = await choosePorts(1, 1, async () => true, rng, taken);
    expect(a[0]).not.toBe(b[0]);
  });
});

const EXAMPLE = `{
  // a comment
  "Server": { "WorldName": "ACEmulator", "Network": { "Host": "0.0.0.0", "Port": 9000 }, "Accounts": { "AllowAutoAccountCreation": true },
    "DatFilesDirectory": "c:\\\\ACE\\\\Dats\\\\" /* block */ },
  "MySql": { "Authentication": { "Host": "db.example", "Port": 3306 }, "Shard": { "Host": "db.example", "Port": 3306 }, "World": { "Host": "db.example", "Port": 3306 } },
  "Offline": { "AutoUpdateWorldDatabase": true },
  "Market": { "Enabled": false, "ListenUrl": "http://127.0.0.1:5090" },
}`;

describe('Config.js', () => {
  it('reads comments and trailing commas without breaking a URL inside a string', () => {
    expect((parseJsonWithComments(EXAMPLE) as any).Market.ListenUrl).toBe('http://127.0.0.1:5090');
  });
  it('points every database at the private server and switches the downloads off', () => {
    const c = JSON.parse(renderConfig(EXAMPLE, {
      udpPort: 21000, datDir: '/d', modsDir: '/m', applyDatabase: false,
      db: { port: 22000, user: 'ace', password: FAKE, authDb: 'ace_auth_2', shardDb: 'ace_shard_2', worldDb: 'ace_world' },
      market: { port: 23000, sharedKey: 'k' },
    }));
    expect([c.MySql.Authentication, c.MySql.Shard, c.MySql.World].map((d) => `${d.Port}/${d.Database}`)).toEqual(['22000/ace_auth_2', '22000/ace_shard_2', '22000/ace_world']);
    expect(c.Server.Network.Port).toBe(21000);
    // Loopback only, whatever the example says: a login with a new name creates an account.
    expect(c.Server.Network.Host).toBe('127.0.0.1');
    expect([c.MySql.Authentication, c.MySql.Shard, c.MySql.World].map((d) => d.Host)).toEqual(['127.0.0.1', '127.0.0.1', '127.0.0.1']);
    expect(c.Server.AutoTestCommandsAllowed).toBe(true);
    // A new plain character logs in with an account that does not exist yet.
    expect(c.Server.Accounts.AllowAutoAccountCreation).toBe(true);
    expect(c.Offline).toMatchObject({ AutoUpdateWorldDatabase: false, AutoServerUpdateCheck: false, AutoApplyDatabaseUpdates: false, AutoApplyWorldCustomizations: false });
    expect(c.Market).toMatchObject({ Enabled: true, ListenUrl: 'http://127.0.0.1:23000', SharedKey: 'k' });
  });
});

describe('settings', () => {
  it('lays the overrides over the prod values and writes one upsert each', () => {
    const table = mergeSettings({ prod: { bool: { discord_relay_enabled: true, x: false } }, overrides: { bool: { discord_relay_enabled: false }, string: { content_folder: "it's" } } });
    const sql = settingsSql('ace_shard', table);
    expect(sql).toContain("config_properties_boolean (`key`, `value`) VALUES ('discord_relay_enabled', 0)");
    expect(sql).toContain("config_properties_string (`key`, `value`) VALUES ('content_folder', 'it''s')");
    expect(sql.trim().split('\n')).toHaveLength(3);
  });
  it('refuses a name that is not a setting name', () => {
    expect(() => settingsSql('ace_shard', { bool: { "a'; DROP": true } })).toThrow(/bad setting name/);
  });
});

describe('account environment', () => {
  it('numbers the accounts that exist, in order', () => {
    const c = (key: string): ReadyCharacter => ({ key, account: `${key}acc`, password: FAKE, name: `${key}name`, access: 0, level: 1, mule: false });
    const env = accountEnv([c('plain275'), c('admin1')]);
    expect(env.AC_ACCOUNT).toBe('admin1acc');
    expect(env.AC_ACCOUNT_2).toBe('plain275acc');
    expect(env.AC_ACCOUNT_3).toBeUndefined();
  });
});

describe('fan', () => {
  it('splits the plan into groups and fills the command', () => {
    expect(parsePlan(' C-1, Q-1 ; M-1;')).toEqual(['C-1,Q-1', 'M-1']);
    expect(() => parsePlan(' ; ')).toThrow(/at least one group/);
    expect(groupCommand(['x', '--cases', '{cases}', '--out={out}'], 'A,B', '/o/g1')).toEqual(['x', '--cases', 'A,B', '--out=/o/g1']);
  });
  it('lets a failed case outrank a crash, a setup problem and a blocked case', () => {
    expect(worstExit([0, 3, 2])).toBe(2);
    expect(worstExit([2, 124])).toBe(124);
    expect(worstExit([124, 1, 0])).toBe(1);
    expect(worstExit([0, 0])).toBe(0);
  });
  it('lists a planned case that no report names as blocked', () => {
    const { report, summary } = mergeReports([
      { n: 1, cases: 'A,B', exit: 137, seconds: 5, summary: null, report: { cases: [{ id: 'A', status: 'pass', checks: [{ state: 'pass' }] }] } },
      { n: 2, cases: 'C', exit: 0, seconds: 5, summary: null, report: { cases: [{ id: 'C', status: 'pass' }] } },
    ]);
    expect((report.cases as Array<{ id: string; status: string }>).map((c) => `${c.id}:${c.status}`)).toEqual(['A:pass', 'B:blocked', 'C:pass']);
    expect(report.exitCode).toBe(137);
    expect(summary).toContain('2 pass, 0 fail, 1 blocked');
  });
  it('never exits 0 on a failed case, a missing report or an empty one', () => {
    const group = (report: { cases: Array<{ id: string; status: string }> } | null, cases = 'A') => ({ n: 1, cases, exit: 0, seconds: 1, summary: null, report });
    const code = (...g: Parameters<typeof mergeReports>[0]) => mergeReports(g).exitCode;
    expect(code(group({ cases: [{ id: 'A', status: 'pass' }] }))).toBe(0);
    // No report: the planned cases are blocked and the run is not a pass.
    expect(code(group(null, 'A,B'))).toBe(2);
    expect(code(group(null, 'all'))).toBe(2);
    expect(code(group({ cases: [] }, 'all'))).toBe(2);
    expect(code(group({ cases: [{ id: 'A', status: 'fail' }] }))).toBe(1);
    expect(code(group({ cases: [{ id: 'A', status: 'skipped' }] }))).toBe(3);
    expect(code(group({ cases: [{ id: 'A', status: 'pass' }] }, 'A,B'))).toBe(3);
    // One good group does not cover for a silent one.
    expect(code(group({ cases: [{ id: 'A', status: 'pass' }] }), group(null, 'C'))).toBe(2);
  });
  it('refuses a fan command without {cases} or {out}', () => {
    expect(() => checkFanCommand(['x', '--cases', '{cases}'])).toThrow(/\{out\}/);
    expect(() => checkFanCommand(['x', '--out', '{out}'])).toThrow(/\{cases\}/);
    expect(() => checkFanCommand(['x', '--cases={cases}', '--out={out}'])).not.toThrow();
  });
});

describe('what the realm must never allow', () => {
  it('keeps the shipped settings from reaching outside', () => {
    const table = mergeSettings(JSON.parse(readFileSync(new URL('../tools/playtest/realm/settings.json', import.meta.url), 'utf8')));
    expect(table.bool?.discord_relay_enabled).toBe(false);
  });
  it('keeps MySQL on loopback and root off TCP', () => {
    expect(mysqlNetworkArgs()).toContain('--bind-address=127.0.0.1');
    expect(mysqlNetworkArgs()).toContain('--skip-name-resolve');
  });
  it('drops the variables that would reconfigure the server or the bridge', () => {
    const env = { PATH: '/bin', ACE_CONFIG_DIR: '/x', BRIDGE_HOST: 'h' };
    expect(childEnv(env, 'ACE_')).toEqual({ PATH: '/bin', BRIDGE_HOST: 'h' });
    expect(childEnv(env, 'BRIDGE_')).toEqual({ PATH: '/bin', ACE_CONFIG_DIR: '/x' });
  });
});

describe('the build, the page and the realm', () => {
  const sha = 'aa9d936aed843c9d520e8c95ec09b43f880d0f4b';
  it('reads the commit the assembly was built from and refuses another one', () => {
    expect(buildCommit(`junk/work/ACE/sha-${sha}/Source/ACE.Server/obj/x.pdb`)).toBe(sha);
    expect(buildCommit('565535623dfc032a0e6605ce3ac041bcf7e36c61')).toBeNull();
    expect(buildMismatch(sha, 'aa9d936ae', [])).toBeNull();
    expect(buildMismatch(null, 'aa9d936ae', [])).toMatch(/names no commit/);
    expect(buildMismatch(sha, 'bbbbbbbbb', [])).toMatch(/pack\.json says/);
    expect(buildMismatch(sha, 'aa9d936ae', ['x', '--server-build', 'bbbbbbbbb'])).toMatch(/asks for/);
    expect(buildMismatch(sha, 'aa9d936ae', ['x', '--server-build=aa9d936'])).toBeNull();
    expect(buildMismatch(sha, 'aa9d936ae', ['x', '--server-build', 'last night'])).toBeNull();
  });
  it('takes only its own Vite on its own port', () => {
    const log = '  \u001b[32m\u279c\u001b[39m  Local:   http://127.0.0.1:3311/\n';
    expect(viteReady(log, 3311)).toBe(true);
    expect(viteReady(log, 3310)).toBe(false);
    expect(viteReady('Error: Port 3311 is already in use', 3311)).toBe(false);
  });
  it('reads the realm from the last [REALM] line and from a saved instance', () => {
    expect(lastRealmId(['(broadcast) [REALM] id=0 inst=0 eph=0 name=x', 'hello', '[REALM] id=1 inst=0 eph=0 name=y'])).toBe(1);
    expect(lastRealmId(['hello'])).toBeNull();
    expect(realmOfInstance(0)).toBe(0);
    expect(realmOfInstance(0x00010000)).toBe(1);
    expect(realmOfInstance(0x80020007)).toBe(2);
  });
});

describe('run folders', () => {
  it('lets the watchdog act on whole run folder lines only', () => {
    const line = new RegExp(RUN_LINE);
    expect(line.test('/home/u/.cache/dw-release-realm/run/123-0a1b2c')).toBe(true);
    for (const cut of ['/home/u/.cache/dw-release-realm/run/123-0a1b', '/home/u/.cache/dw-release-realm/run/', '/home/u']) expect(line.test(cut)).toBe(false);
  });
  it('leaves a fresh watch folder to its watchdog', () => {
    expect(staleRunFolder('12-watch-ab', false, 5_000)).toBe(false);
    expect(staleRunFolder('12-watch-ab', false, 90_000)).toBe(true);
    expect(staleRunFolder('12-0a1b2c', false, 0)).toBe(true);
    expect(staleRunFolder('12-0a1b2c', true, 90_000)).toBe(false);
  });
});

describe('the processes stack.ts starts', () => {
  // The rules above are functions; this fails when stack.ts stops calling them.
  const stack = readFileSync(new URL('../tools/playtest/realm/stack.ts', import.meta.url), 'utf8').replace(/^\s*\/\/.*$|\/\*[\s\S]*?\*\//gm, '');
  it('gets the MySQL network arguments and the scrubbed environments from lib.ts', () => {
    expect(stack).toMatch(/\.\.\.mysqlNetworkArgs\(\),/);
    expect(stack).toMatch(/\.\.\.childEnv\(process\.env, 'ACE_'\)/);
    expect(stack).toMatch(/const env = childEnv\(process\.env, 'BRIDGE_'\);/);
    expect(stack).not.toMatch(/--bind-address/);
  });
});

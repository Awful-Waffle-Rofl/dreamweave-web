/**
 * The release realm: a private, throwaway MySQL + ACE server + bridge inside one job on a spare PC, for release tests.
 *
 *   npx tsx tools/playtest/realm/realm.ts run [--realms N] [--characters all|min|mule|none] -- <command...>
 *   npx tsx tools/playtest/realm/realm.ts smoke [--realms N] [--characters all|min]
 *   npx tsx tools/playtest/realm/realm.ts fan --plan "C-1,Q-1;M-1,M-3" [--probe] [--group-timeout <min>] -- <command with {cases} and {out}>
 *   npx tsx tools/playtest/realm/realm.ts restart [server]      (from inside the command)
 *
 * Run it through the queue (docs/agent-play.md, "The release realm"). The command gets AC_BRIDGE, AC_BASE, AC_ACCOUNT /
 * AC_PASSWORD / AC_CHARACTER (and _2.._4) and the AC_REALM_* paths; everything is torn down when it ends.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import { HOLTBURG_BLOCK, login, levelXp, makeAccount, makeMule, moveOut, raiseAndSummon, returnHome, type Player } from './chars.ts';
import { fan } from './fan.ts';
import { checkFanCommand, NAME_SUFFIX, parsePlan } from './fan-lib.ts';
import { accountEnv, buildCommit, buildMismatch, CHARACTERS, realmOfInstance, runAccountName, type CharacterSpec, type ReadyCharacter } from './lib.ts';
import { Ace, assertPack, buildReady, CACHE, datDir, freePort, holdCache, killAllNow, killByEnv, MySql, newRunDir, PACK, packDir, pruneCache, readyDir, REPO, secret, sleep, start, startBridge, startPage, stopAll, tail, Timings, touch, watch } from './stack.ts';

const SELF = join(REPO, 'tools', 'playtest', 'realm', 'realm.ts');
const tsx = (args: string[]): string[] => ['node_modules/.bin/tsx', ...args];

type Charset = 'all' | 'min' | 'mule' | 'none';
const SUBSETS: Record<Exclude<Charset, 'all' | 'none'>, string[]> = { min: ['admin1', 'plain275'], mule: ['admin1', 'mule'] };
const specsFor = (set: Charset): CharacterSpec[] => set === 'none' ? [] : set === 'all' ? [...CHARACTERS] : CHARACTERS.filter((c) => SUBSETS[set].includes(c.key));
/** Bump when the way characters are made changes, so the PCs build them again. */
const CHARS_REVISION = 4;
const charsDir = (set: Charset): string => join(readyDir(), 'chars', createHash('sha256').update(`${CHARS_REVISION}${JSON.stringify(specsFor(set))}`).digest('hex').slice(0, 16));

/** A MySQL on a copy of `from`'s database. */
async function mysqlCopy(from: string, runDir: string): Promise<MySql> {
  const datadir = join(runDir, 'datadir');
  const child = start('cp', ['-a', '--reflink=auto', from, datadir], { log: join(runDir, 'copy.log') });
  await new Promise<void>((resolve, reject) => child.once('exit', (code) => code === 0 ? resolve() : reject(new Error(`copy of ${from} failed: ${tail(join(runDir, 'copy.log'))}`))));
  const mysql = new MySql(datadir, runDir);
  await mysql.start();
  return mysql;
}

async function newServer(mysql: MySql, runDir: string, n: number, dbPassword: string): Promise<Ace> {
  const suffix = n > 1 ? `_${n}` : '';
  const ace = new Ace({ n, dir: join(runDir, `server${n}`), datDir: datDir(), applyDatabase: false,
    db: { port: mysql.port, user: 'ace', password: dbPassword, authDb: `ace_auth${suffix}`, shardDb: `ace_shard${suffix}`, worldDb: 'ace_world' } });
  await ace.prepare(join(readyDir(), 'ledger'));
  return ace;
}

// ---- building the ready-made characters ----

async function buildChars(set: Charset): Promise<void> {
  const final = charsDir(set);
  if (existsSync(join(final, 'ok'))) return;
  const base = process.env.DW_REALM_PAGE;
  if (!base) throw new Error('build-chars needs DW_REALM_PAGE');
  const t = new Timings();
  const runDir = newRunDir();
  let mysql: MySql | null = null;
  let ace: Ace | null = null;
  const open: Player[] = [];
  try {
    mysql = await mysqlCopy(join(readyDir(), 'datadir'), runDir);
    const db = secret();
    mysql.grant('ace', db);
    ace = await newServer(mysql, runDir, 1, db);
    await t.run('chars: server boot', () => ace!.start());
    const bridge = await startBridge(ace.udpPort, join(runDir, 'bridge.log'));
    const xp = levelXp(datDir());
    const made: ReadyCharacter[] = [];
    let helper: Player | null = null;
    for (const spec of specsFor(set)) {
      await t.run(`chars: ${spec.key}`, async () => {
        const password = secret();
        await makeAccount(ace!, spec.account, password, spec.access);
        const p = await login({ base, bridge, account: spec.account, password }, spec.name);
        open.push(p);
        if (!helper) {
          if (spec.access !== 5) throw new Error('the first character must be an Admin');
          helper = p;
          await moveOut(p);
          await raiseAndSummon(p, p, spec, xp).catch((e) => { throw new Error(`helper: ${(e as Error).message}`); });
        } else {
          await raiseAndSummon(helper, p, spec, xp);
          await sleep(2000);
          await p.close();
          open.splice(open.indexOf(p), 1);
          ace!.send(`boot account ${spec.account}`);
        }
        made.push({ key: spec.key, account: spec.account, password, name: spec.name, access: spec.access, level: spec.level, mule: false });
      });
    }
    for (const p of open.splice(0)) await p.close();
    await t.run('chars: save and shut down', () => ace!.shutdown());
    // What is in the database, not what the page said.
    const rows = mysql.exec(`SELECT c.name, COALESCE(i.value, 0), COALESCE(b.value, 0), HEX(COALESCE(p.obj_Cell_Id, 0))
      FROM ace_shard.\`character\` c
      LEFT JOIN ace_shard.biota_properties_int i ON i.object_Id = c.id AND i.type = 25
      LEFT JOIN ace_shard.biota_properties_bool b ON b.object_Id = c.id AND b.type = 9023
      LEFT JOIN ace_shard.biota_properties_position p ON p.object_Id = c.id AND p.position_Type = 1;`).trim().split('\n').map((l) => l.split('\t'));
    console.log(`[realm] characters in the shard (name, level, mule, cell): ${rows.map((r) => r.join(' ')).join('; ')}`);
    for (const c of made) {
      const row = rows.find((r) => r[0].replace(/^\+/, '') === c.name);
      if (!row) throw new Error(`${c.name} was not saved`);
      if (Number(row[1]) < c.level) throw new Error(`${c.name} is level ${row[1]}, wanted ${c.level}`);
    }
    // A character that left the Training Academy by command keeps its recall block until this is gone.
    mysql.exec('DELETE b FROM biota_properties_bool b JOIN `character` c ON c.id = b.object_Id WHERE b.type = 107;', ['ace_shard']);
    // Second pass, now that recalls work: the mule, tried twice. A conversion cannot be half done, so the second try
    // goes on in the same database.
    const mule = specsFor(set).find((s) => s.mule);
    let muleMade = false;
    if (mule) {
      const who = (key: string): ReadyCharacter => made.find((c) => c.key === key)!;
      const count = (): number => Number(mysql!.exec('SELECT COUNT(*) FROM biota_properties_bool WHERE type = 9023 AND value = 1;', ['ace_shard']).trim());
      let home = false;
      for (let attempt = 1; attempt <= 2 && !(muleMade && home); attempt++) {
        home = false;
        await t.run(`chars: mule conversion, try ${attempt}`, async () => {
          await ace!.start();
          const helper = await login({ base, bridge, account: who('admin1').account, password: who('admin1').password });
          open.push(helper);
          const target = await login({ base, bridge, account: who(mule.key).account, password: who(mule.key).password });
          open.push(target);
          // A first try that converted and then failed leaves a mule: do not ask the porter again.
          try { if (count() !== 1) await makeMule(helper, target, mule); }
          finally {
            await returnHome(helper, [{ player: target, name: mule.name }]);
            home = true;
          }
        }).catch((e) => console.warn(`[realm] WARNING: mule try ${attempt}: ${(e as Error).message}`));
        for (const p of open.splice(0)) await p.close();
        await ace!.shutdown();
        muleMade = count() === 1;
        if (!muleMade) console.warn(`[realm] WARNING: mule try ${attempt} left no mule in the database`);
      }
      who(mule.key).mule = muleMade;
      if (!muleMade) console.warn('[realm] WARNING: no mule character for this job; this build is not kept, so the next job builds again');
    }
    // Everyone stands at Holtburg in the base world, whatever the steps above did.
    const where = mysql.exec(`SELECT c.name, HEX(p.obj_Cell_Id), COALESCE(p.instance, 0) FROM ace_shard.\`character\` c
      JOIN ace_shard.biota_properties_position p ON p.object_Id = c.id AND p.position_Type = 1;`).trim().split('\n').map((l) => l.split('\t'));
    const astray = where.filter(([, cell, instance]) => !`0X${cell.padStart(8, '0')}`.startsWith(HOLTBURG_BLOCK) || realmOfInstance(Number(instance)) !== 0);
    if (where.length !== made.length || astray.length) throw new Error(`characters not at Holtburg in realm 0: ${astray.map(([n, c, i]) => `${n} cell ${c} realm ${realmOfInstance(Number(i))}`).join('; ') || `${where.length} positions for ${made.length}`}`);
    console.log(`[realm] all ${where.length} characters at Holtburg, realm 0`);
    await mysql.stop();
    const part = `${final}.part`;
    rmSync(part, { recursive: true, force: true });
    mkdirSync(part, { recursive: true });
    renameSync(join(runDir, 'datadir'), join(part, 'datadir'));
    writeFileSync(join(part, 'characters.json'), JSON.stringify({ characters: made }, null, 1), { mode: 0o600 });
    if (mule && !muleMade) {
      // Not cached as good: it goes where only the job that asked for it looks.
      const only = process.env.DW_REALM_ONLY;
      if (!only) throw new Error('no mule character, and no place for a build that is not kept');
      renameSync(part, only);
      return;
    }
    writeFileSync(join(part, 'ok'), new Date().toISOString());
    rmSync(final, { recursive: true, force: true });
    renameSync(part, final);
  } catch (e) {
    if (ace && existsSync(ace.log)) console.error(`[realm] server log tail:\n${tail(ace.log, 40)}`);
    throw e;
  } finally {
    for (const p of open) await p.close();
    if (ace) { await ace.kill(); ace.close(); }
    await mysql?.stop();
    await stopAll();
    rmSync(runDir, { recursive: true, force: true });
  }
}

/** Run a build step of this file under the PC's cache lock, so two jobs never build the same cache at once. */
async function locked(args: string[], env: NodeJS.ProcessEnv): Promise<void> {
  mkdirSync(CACHE, { recursive: true });
  const code = await new Promise<number>((resolve) => {
    const c = spawn('flock', [join(CACHE, 'build.lock'), 'node', ...tsx([SELF, ...args])], { cwd: REPO, env, stdio: 'inherit', detached: true });
    commandChild = c;
    watch(c.pid); // a build outlives a killed job otherwise, holding this lock
    c.once('exit', (x, sig) => resolve(x ?? (sig ? 1 : 0)));
  });
  commandChild = null;
  if (code !== 0) throw new Error(`${args[0]} failed (exit ${code})`);
}

// ---- the run ----

export interface RealmInfo {
  aceCommit: string;
  page: string;
  characters: string;
  timings: Array<[string, number]>;
  memoryLog: string;
  servers: Array<{ n: number; bridge: string; console: string; log: string; marketUrl: string; marketKeyFile: string; characters: string; mysqlShell: string; shardSchema: string; authSchema: string }>;
}

let commandChild: ChildProcess | null = null;

const rssKb = (pid: number | undefined): number => {
  if (!pid) return 0;
  try { return Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${pid}/status`, 'utf8'))?.[1] ?? 0); } catch { return 0; }
};

export interface Fan { groups: string[]; probe: boolean; groupTimeoutMin: number }

async function run(realms: number, set: Charset, command: string[], plan: Fan | null = null): Promise<number> {
  const t = new Timings();
  const t0 = Date.now();
  const out = join(REPO, 'out', 'realm');
  // First of all: a PC keeps a worktree between jobs, and an earlier run's reports must not come back with this one,
  // not even from a run that stops here.
  rmSync(out, { recursive: true, force: true });
  await holdCache(); // before the checks below, so no other job's prune takes these away
  assertPack();
  const actual = buildCommit(readFileSync(join(packDir(), 'ace-server', 'ACE.Server.dll'), 'latin1'));
  const wrong = buildMismatch(actual, PACK.aceCommit, command);
  if (wrong) throw new Error(wrong);
  console.log(`[realm] server build ${actual!.slice(0, 9)}, as asked`);
  pruneCache();
  const runDir = newRunDir();
  let mysql: MySql | null = null;
  const servers: Ace[] = [];
  let control: Server | null = null;
  let sampler: ReturnType<typeof setInterval> | null = null;
  const groupChildren: ChildProcess[] = [];
  let torndown: Promise<void> | null = null;
  const teardown = (): Promise<void> => torndown ??= (async () => {
    if (sampler) clearInterval(sampler);
    control?.close();
    for (const c of groupChildren) if (c.pid && c.exitCode === null) { try { process.kill(-c.pid, 'SIGKILL'); } catch { /* gone */ } }
    if (commandChild?.pid && commandChild.exitCode === null) {
      try { process.kill(-commandChild.pid, 'SIGTERM'); } catch { /* gone */ }
      await sleep(3000);
      try { process.kill(-commandChild.pid, 'SIGKILL'); } catch { /* gone */ }
    }
    killByEnv(runDir);
    mkdirSync(out, { recursive: true });
    for (const a of servers) {
      await a.kill();
      a.close();
      if (existsSync(a.log)) copyFileSync(a.log, join(out, `ace${a.o.n}.log`));
    }
    await mysql?.stop();
    await stopAll();
    rmSync(runDir, { recursive: true, force: true });
    console.log('[realm] torn down');
  })();
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
    process.on(sig, () => { console.error(`[realm] ${sig}: tearing down`); void teardown().finally(() => process.exit(sig === 'SIGINT' ? 130 : 143)); });
  }
  process.on('exit', killAllNow);

  try {
    if (!existsSync(join(readyDir(), 'ready.ok'))) await t.run('build the ready database (once per PC)', () => locked(['build-ready'], process.env));
    touch(readyDir());
    const page = await t.run('page', () => startPage(join(runDir, 'vite.log')));
    let chars = set === 'none' ? '' : charsDir(set);
    if (chars && !existsSync(join(chars, 'ok'))) {
      const only = join(runDir, 'chars-of-this-job');
      await t.run('build the characters (once per PC)', () => locked(['build-chars', set], { ...process.env, DW_REALM_PAGE: page, DW_REALM_ONLY: only }));
      if (existsSync(only)) chars = only;
    }
    const source = chars ? join(chars, 'datadir') : join(readyDir(), 'datadir');
    mysql = await t.run('database copy', () => mysqlCopy(source, runDir));
    const db = secret();
    mysql.grant('ace', db);
    for (let n = 2; n <= realms; n++) {
      mysql.clone('ace_auth', `ace_auth_${n}`);
      mysql.clone('ace_shard', `ace_shard_${n}`);
    }
    const stored: ReadyCharacter[] = set === 'none' ? [] : (JSON.parse(readFileSync(join(chars, 'characters.json'), 'utf8')) as { characters: ReadyCharacter[] }).characters;
    const characterFiles: string[] = [];
    const characters: ReadyCharacter[][] = [];
    for (let n = 1; n <= realms; n++) {
      // Account names of this run only: two jobs on one PC share the tools' account lock directory.
      const tag = randomBytes(2).toString('hex');
      const suffix = NAME_SUFFIX[n - 1];
      const schema = n > 1 ? `_${n}` : '';
      const mine = stored.map((c) => ({ ...c, account: runAccountName(c.account, tag), name: `${c.name}${suffix}` }));
      // The ac-agent daemon finds its tab by character name, and all servers' tabs are in one browser.
      if (suffix) mysql.exec(`UPDATE biota_properties_string s JOIN \`character\` c ON c.id = s.object_Id SET s.value = CONCAT(s.value, '${suffix}') WHERE s.type = 1; UPDATE \`character\` SET name = CONCAT(name, '${suffix}');`, [`ace_shard${schema}`]);
      for (let i = 0; i < stored.length; i++) mysql.exec(`UPDATE \`ace_auth${n > 1 ? `_${n}` : ''}\`.account SET accountName = '${mine[i].account}' WHERE accountName = '${stored[i].account}';`);
      const file = join(runDir, `characters${n}.json`);
      writeFileSync(file, JSON.stringify({ characters: mine }, null, 1), { mode: 0o600 });
      characterFiles.push(file);
      characters.push(mine);
      servers.push(await newServer(mysql, runDir, n, db));
    }
    await t.run(`${realms} server boot`, () => Promise.all(servers.map((a) => a.start())));
    const bridges: string[] = [];
    for (const a of servers) bridges.push(await startBridge(a.udpPort, join(runDir, `bridge${a.o.n}.log`)));

    const shell = join(runDir, 'mysql.sh');
    writeFileSync(shell, `#!/bin/sh\nexec env LD_LIBRARY_PATH='${mysql.env.LD_LIBRARY_PATH}' '${join(packDir(), 'mysql', 'bin', 'mysql')}' --no-defaults --protocol=SOCKET --socket='${mysql.socket}' -u root "$@"\n`);
    chmodSync(shell, 0o700);
    const memoryLog = join(runDir, 'memory.json');
    const info: RealmInfo = {
      aceCommit: PACK.aceCommit, page, characters: characterFiles[0], timings: t.entries, memoryLog,
      servers: servers.map((a, i) => {
        const keyFile = join(runDir, `market${a.o.n}.key`);
        writeFileSync(keyFile, a.marketKey, { mode: 0o600 });
        return { n: a.o.n, bridge: bridges[i], console: a.fifo, log: a.log, marketUrl: a.marketUrl, marketKeyFile: keyFile, characters: characterFiles[i], mysqlShell: shell, shardSchema: a.o.db.shardDb, authSchema: a.o.db.authDb };
      }),
    };
    const infoFile = join(runDir, 'realm.json');
    writeFileSync(infoFile, JSON.stringify(info, null, 1), { mode: 0o600 });

    const peak = { mysqlMb: 0, aceMb: servers.map(() => 0) };
    sampler = setInterval(() => {
      peak.mysqlMb = Math.max(peak.mysqlMb, Math.round(rssKb(mysql?.pid) / 1024));
      servers.forEach((a, i) => { peak.aceMb[i] = Math.max(peak.aceMb[i], Math.round(rssKb(a.pid) / 1024)); });
      try { writeFileSync(memoryLog, JSON.stringify(peak)); } catch { /* torn down */ }
    }, 2000);

    // Restart on request: the command's own process cannot own the server.
    const controlPort = await freePort();
    control = createServer((req, res) => {
      // `/s/<n>/restart` restarts that server (a fan group's own AC_REALM_CONTROL); `/restart?server=N` does too.
      const url = new URL(req.url ?? '/', 'http://realm');
      const path = /^(?:\/s\/(\d+))?\/restart$/.exec(url.pathname);
      const server = servers.find((a) => a.o.n === Number(url.searchParams.get('server') ?? path?.[1] ?? 1));
      if (req.method !== 'POST' || !path || !server) { res.statusCode = 404; res.end('no\n'); return; }
      void (async () => {
        try {
          await server.shutdown();
          await server.start();
          res.end('restarted\n');
        } catch (e) { res.statusCode = 500; res.end(`${(e as Error).message}\n`); }
      })();
    });
    await new Promise<void>((resolve) => control!.listen(controlPort, '127.0.0.1', resolve));

    const envFor = (i: number, people: ReadyCharacter[], infoPath: string, peopleFile: string): NodeJS.ProcessEnv => {
      const env: NodeJS.ProcessEnv = { ...process.env };
      for (const k of Object.keys(env)) if (/^AC_(URL|ACCOUNT|PASSWORD|CHARACTER)(_\d)?$/.test(k)) delete env[k];
      const own = info.servers[i];
      return Object.assign(env, accountEnv(people), {
        AC_BASE: page,
        AC_BRIDGE: own.bridge,
        AC_REALM: String(own.n),
        AC_REALM_INFO: infoPath,
        AC_REALM_CONSOLE: own.console,
        AC_REALM_LOG: own.log,
        AC_REALM_MARKET_URL: own.marketUrl,
        AC_REALM_MARKET_KEY_FILE: own.marketKeyFile,
        AC_REALM_CHARACTERS: peopleFile,
        AC_REALM_CONTROL: `http://127.0.0.1:${controlPort}/s/${own.n}`,
        AC_REALM_MYSQL: shell,
        AC_REALM_BUILD: actual!,
      });
    };
    if (plan) {
      console.log(`[realm] up in ${Math.round((Date.now() - t0) / 1000)} s: ${realms} server(s), characters ${set}; fan of ${plan.groups.length}`);
      return await fan({
        page, out: join(out, 'fan'), command, groupTimeoutMin: plan.groupTimeoutMin, mysqlPid: () => mysql?.pid, onChild: (c) => { groupChildren.push(c); watch(c.pid); },
        servers: servers.map((ace, i) => {
          // The probe keeps dev2 for itself: the group does not see it.
          const probe = plan.probe ? characters[i]?.find((c) => c.key === 'dev2') ?? null : null;
          const people = (characters[i] ?? []).filter((c) => c !== probe);
          const peopleFile = join(runDir, `group${i + 1}-characters.json`);
          writeFileSync(peopleFile, JSON.stringify({ characters: people }, null, 1), { mode: 0o600 });
          const infoPath = join(runDir, `group${i + 1}-realm.json`);
          writeFileSync(infoPath, JSON.stringify({ ...info, characters: peopleFile, servers: [{ ...info.servers[i], characters: peopleFile }] }, null, 1), { mode: 0o600 });
          return { ace, bridge: info.servers[i].bridge, cases: plan.groups[i], probe, env: envFor(i, people, infoPath, peopleFile) };
        }),
      });
    }
    const env = envFor(0, characters[0] ?? [], infoFile, info.characters);
    console.log(`[realm] up in ${Math.round((Date.now() - t0) / 1000)} s: ${realms} server(s), characters ${set}; running: ${command.join(' ')}`);
    return await new Promise<number>((resolve) => {
      const c = spawn(command[0], command.slice(1), { env, stdio: 'inherit', detached: true });
      commandChild = c;
      watch(c.pid);
      c.once('error', (e) => { console.error(`[realm] ${command[0]}: ${e.message}`); resolve(127); });
      c.once('exit', (code, sig) => resolve(code ?? (sig ? 1 : 0)));
    });
  } catch (e) {
    console.error(`[realm] ${(e as Error).stack ?? e}`);
    for (const a of servers) if (existsSync(a.log)) console.error(`[realm] server ${a.o.n} log tail:\n${tail(a.log, 40)}`);
    return 2;
  } finally {
    await teardown();
  }
}

async function main(argv: string[]): Promise<number> {
  const [verb, ...rest] = argv;
  const dash = rest.indexOf('--');
  const flags = dash < 0 ? rest : rest.slice(0, dash);
  const command = dash < 0 ? [] : rest.slice(dash + 1);
  const flag = (name: string, fallback: string): string => {
    const i = flags.findIndex((f) => f === `--${name}` || f.startsWith(`--${name}=`));
    if (i < 0) return fallback;
    const value = flags[i].includes('=') ? flags[i].slice(flags[i].indexOf('=') + 1) : flags[i + 1];
    if (!value) throw new Error(`--${name} needs a value`);
    return value;
  };
  const realms = Number(flag('realms', '1'));
  const set = flag('characters', 'all') as Charset;
  if (!['all', 'min', 'mule', 'none'].includes(set) || !Number.isInteger(realms) || realms < 1 || realms > 8) throw new Error('bad --characters or --realms');
  if (verb === 'build-ready') {
    const runDir = newRunDir();
    process.on('exit', killAllNow);
    for (const sig of ['SIGTERM', 'SIGINT'] as const) process.on(sig, () => process.exit(143));
    try { await buildReady(runDir, new Timings()); } finally { await stopAll(); rmSync(runDir, { recursive: true, force: true }); }
    return 0;
  }
  if (verb === 'build-chars') {
    process.on('exit', killAllNow);
    for (const sig of ['SIGTERM', 'SIGINT'] as const) process.on(sig, () => process.exit(143));
    await buildChars(flags[0] as Charset);
    return 0;
  }
  if (verb === 'fan') {
    checkFanCommand(command);
    const groups = parsePlan(flag('plan', ''));
    const groupTimeoutMin = Number(flag('group-timeout', '0'));
    if (!Number.isFinite(groupTimeoutMin) || groupTimeoutMin < 0) throw new Error('--group-timeout is a number of minutes');
    return run(groups.length, set, command, { groups, probe: flags.includes('--probe'), groupTimeoutMin });
  }
  if (verb === 'restart') {
    const url = process.env.AC_REALM_CONTROL;
    if (!url) throw new Error('restart runs inside `realm.ts run` (AC_REALM_CONTROL)');
    const r = await fetch(`${url}/restart${flags[0] ? `?server=${flags[0]}` : ''}`, { method: 'POST' });
    console.log((await r.text()).trim());
    return r.ok ? 0 : 1;
  }
  if (verb === 'smoke') return run(realms, set, ['node', ...tsx([join(REPO, 'tools', 'playtest', 'realm', 'smoke.ts')])]);
  if (verb === 'run' && command.length) return run(realms, set, command);
  console.error('usage: realm.ts run [--realms N] [--characters all|min|mule|none] -- <command...> | fan --plan "A,B;C" [--probe] [--group-timeout <min>] -- <command with {cases} {out}> | smoke | restart [server]');
  return 64;
}

main(process.argv.slice(2)).then((code) => process.exit(code), (e) => { console.error(e); killAllNow(); process.exit(2); });

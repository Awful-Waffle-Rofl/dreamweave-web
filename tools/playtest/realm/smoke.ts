/**
 * The realm's proof run (`realm.ts smoke`): in every realm of the job an Admin and a plain character are in the world
 * at the same time, `@test ping` answers and a chat line is heard; then a console command and a restart of server 1.
 * Prints the server build, the quest guide count, the timings and the peak memory.
 */
import { execFileSync } from 'node:child_process';
import { lastRealmId } from './lib.ts';
import { readFileSync, writeFileSync } from 'node:fs';
import { adminCommand, chatLine } from '../../lib/game-session.ts';
import { login, self, type Player } from './chars.ts';
import type { ReadyCharacter } from './lib.ts';
import type { RealmInfo } from './realm.ts';
import { waitUntil } from './stack.ts';

/** Working set of the job's own browser (all its processes, as the browser lists them) on the PC's Windows side, in MB. */
async function browserMb(p: Player): Promise<number | null> {
  try {
    const cdp = await p.browser.newBrowserCDPSession();
    const { processInfo } = await cdp.send('SystemInfo.getProcessInfo');
    await cdp.detach();
    const ids = processInfo.map((x) => x.id).join(',');
    const exe = '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe';
    const ps = `[int]((Get-Process -Id ${ids} -ErrorAction SilentlyContinue | Measure-Object WorkingSet64 -Sum).Sum / 1MB)`;
    const out = Number(execFileSync(exe, ['-NoProfile', '-Command', ps], { encoding: 'utf8', timeout: 60_000 }).trim());
    return out > 0 ? out : null;
  } catch (e) { console.warn(`[smoke] browser memory not read: ${(e as Error).message.slice(0, 200)}`); return null; }
}

async function main(): Promise<void> {
  const info = JSON.parse(readFileSync(process.env.AC_REALM_INFO!, 'utf8')) as RealmInfo;
  let peakBrowser: number | null = null;
  const open: Player[] = [];
  const failures: string[] = [];
  const t0 = Date.now();

  await Promise.all(info.servers.map(async (s) => {
    const characters = (JSON.parse(readFileSync(s.characters, 'utf8')) as { characters: ReadyCharacter[] }).characters;
    const admin = characters.find((c) => c.key === 'admin1')!;
    const plain = characters.find((c) => c.key === 'plain275')!;
    const enter = async (c: ReadyCharacter): Promise<Player> => {
      const t = Date.now();
      const p = await login({ base: info.page, bridge: s.bridge, account: c.account, password: c.password });
      open.push(p);
      console.log(`[smoke] server ${s.n}: ${c.name} in the world after ${Math.round((Date.now() - t) / 1000)} s: ${JSON.stringify(await self(p))}`);
      // The ready characters stand in the base world, by the server's own line.
      await waitUntil('[REALM] id=0', 20_000, () => lastRealmId(p.chat) === 0)
        .catch(() => { failures.push(`server ${s.n}: ${c.name} is not in realm 0 ([REALM] id=${lastRealmId(p.chat)})`); });
      return p;
    };
    const a = await enter(admin);
    const p = await enter(plain);
    await adminCommand(a.page, '@test ping');
    const line = `realm smoke ${s.n}-${Date.now() % 100000}`;
    await chatLine(p.page, line);
    const answered = async (who: Player, re: RegExp, what: string): Promise<void> => {
      try {
        await waitUntil(what, 30_000, () => who.chat.some((l) => re.test(l)));
        console.log(`[smoke] server ${s.n}: ${what}: ${who.chat.find((l) => re.test(l))}`);
      } catch { failures.push(`server ${s.n}: ${what}: not seen; chat: ${who.chat.slice(-6).join(' | ')}`); }
    };
    await answered(a, /ping|pong|\[test/i, 'reply to @test ping');
    await answered(p, new RegExp(line), 'the plain character\'s chat line');
    console.log(`[smoke] server ${s.n}: the admin ${a.chat.some((l) => l.includes(line)) ? 'heard' : 'did not hear'} the line`);
    const log = readFileSync(s.log, 'utf8').split('\n');
    const pick = (re: RegExp, n = 3): string[] => log.filter((l) => re.test(l)).slice(0, n).map((l) => l.trim().slice(0, 200));
    console.log(`[smoke] server ${s.n} build: ACE ${info.aceCommit.slice(0, 9)}; ${pick(/version|ACEmulator - /i).join(' || ')}`);
    console.log(`[smoke] server ${s.n} guides: ${pick(/guide/i).join(' || ') || 'no log line names the guides'}`);
  }));
  if (open[0]) peakBrowser = await browserMb(open[0]);

  // The console, and the restart one case needs: server 1 goes down and comes back on the same database.
  const first = info.servers[0];
  const before = readFileSync(first.log).length;
  writeFileSync(first.console, 'fetchbool autotest_commands_enabled\n');
  await waitUntil('console reply', 30_000, () => /autotest_commands_enabled/.test(readFileSync(first.log).subarray(before).toString('utf8')));
  console.log('[smoke] console command answered in the server log');
  const pages = open.length;
  for (const p of open.splice(0)) await p.close();
  const t1 = Date.now();
  const r = await fetch(`${process.env.AC_REALM_CONTROL}/restart?server=1`, { method: 'POST' });
  if (!r.ok) failures.push(`restart: ${await r.text()}`);
  else {
    const { AC_ACCOUNT: account = '', AC_PASSWORD: password = '' } = process.env;
    const back = await login({ base: info.page, bridge: first.bridge, account, password });
    console.log(`[smoke] server 1 restarted and ${(await self(back))?.name} back in the world after ${Math.round((Date.now() - t1) / 1000)} s`);
    await back.close();
  }

  const memory = JSON.parse(readFileSync(info.memoryLog, 'utf8')) as { mysqlMb: number; aceMb: number[] };
  console.log(`[smoke] timings (s): ${info.timings.map(([k, v]) => `${k}=${v}`).join(', ')}; logins and checks=${Math.round((Date.now() - t0) / 1000)}`);
  console.log(`[smoke] peak memory (MB): mysqld=${memory.mysqlMb} ace=${memory.aceMb.join('+')} browser(${pages} pages)=${peakBrowser ?? 'not measured'}`);
  if (failures.length) { console.error(`[smoke] FAIL\n${failures.join('\n')}`); process.exitCode = 1; return; }
  console.log('[smoke] OK');
}

main().then(() => process.exit(process.exitCode ?? 0), (e) => { console.error(`[smoke] ${(e as Error).stack ?? e}`); process.exit(1); });

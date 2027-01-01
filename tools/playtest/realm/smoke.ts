/**
 * The realm's proof run (`realm.ts smoke`): in every realm of the job an Admin and a plain character are in the world
 * at the same time, `@test ping` answers and a chat line is heard. Prints the server build, the quest guide count,
 * the timings and the peak memory.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { adminCommand, chatLine } from '../../lib/game-session.ts';
import { login, self, type Player } from './chars.ts';
import type { ReadyCharacter } from './lib.ts';
import type { RealmInfo } from './realm.ts';
import { waitUntil } from './stack.ts';

/** Working set of the job's own browser (the Windows Edge it attaches to, or this PC's Chromium), in MB. */
function browserMb(): number | null {
  const port = /:(\d+)/.exec(process.env.AC_ATTACH ?? '')?.[1];
  if (!port) return null;
  const ps = `$all = Get-CimInstance Win32_Process -Filter "Name='msedge.exe'"; $ids = @($all | Where-Object { $_.CommandLine -like '*--remote-debugging-port=${port}*' } | ForEach-Object { $_.ProcessId }); `
    + `do { $more = @($all | Where-Object { $ids -contains $_.ParentProcessId -and $ids -notcontains $_.ProcessId } | ForEach-Object { $_.ProcessId }); $ids += $more } while ($more.Count); `
    + `[int](($all | Where-Object { $ids -contains $_.ProcessId } | Measure-Object WorkingSetSize -Sum).Sum / 1MB)`;
  try {
    const exe = '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe';
    const out = Number(execFileSync(exe, ['-NoProfile', '-Command', ps], { encoding: 'utf8', timeout: 60_000 }).trim());
    return out > 0 ? out : null;
  } catch (e) { console.warn(`[smoke] browser memory not read: ${(e as Error).message.slice(0, 200)}`); return null; }
}

async function main(): Promise<void> {
  const info = JSON.parse(readFileSync(process.env.AC_REALM_INFO!, 'utf8')) as RealmInfo;
  let peakBrowser = 0;
  const sample = (): void => { const mb = browserMb(); if (mb) peakBrowser = Math.max(peakBrowser, mb); };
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
  sample();

  const memory = JSON.parse(readFileSync(info.memoryLog, 'utf8')) as { mysqlMb: number; aceMb: number[] };
  console.log(`[smoke] timings (s): ${info.timings.map(([k, v]) => `${k}=${v}`).join(', ')}; logins and checks=${Math.round((Date.now() - t0) / 1000)}`);
  console.log(`[smoke] peak memory (MB): mysqld=${memory.mysqlMb} ace=${memory.aceMb.join('+')} browser(${open.length} pages)=${peakBrowser || 'not measured'}`);
  for (const p of open) await p.close();
  if (failures.length) { console.error(`[smoke] FAIL\n${failures.join('\n')}`); process.exitCode = 1; return; }
  console.log('[smoke] OK');
}

main().then(() => process.exit(process.exitCode ?? 0), (e) => { console.error(`[smoke] ${(e as Error).stack ?? e}`); process.exit(1); });

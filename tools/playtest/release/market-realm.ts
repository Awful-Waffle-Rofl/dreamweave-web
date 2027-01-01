/**
 * Release check, market cases: the hold on the PRIVATE server they run on, from the environment `tools/playtest/realm/realm.ts run`
 * gives its command (AC_REALM_*). Restart, the throwaway shard database and the server log. Null outside a realm.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

export interface RealmControl {
  apiUrl: string;
  apiKey: string;
  /** Shut the server down and boot it again. The game clients are dropped. */
  restart(): Promise<void>;
  /** One statement on the realm's own throwaway shard database; rows as columns. */
  sql(statement: string): string[][];
  /** The whole server log so far. */
  log(): string;
}

export function realmControl(env: NodeJS.ProcessEnv = process.env): RealmControl | null {
  const { AC_REALM_MARKET_URL: apiUrl, AC_REALM_MARKET_KEY_FILE: keyFile, AC_REALM_CONTROL: control, AC_REALM_MYSQL: mysql, AC_REALM_INFO: info, AC_REALM_LOG: log } = env;
  if (!apiUrl || !keyFile || !control || !mysql || !info || !log) return null;
  const schema = (JSON.parse(readFileSync(info, 'utf8')) as { servers: Array<{ shardSchema: string }> }).servers[0]!.shardSchema;
  return {
    apiUrl,
    apiKey: readFileSync(keyFile, 'utf8').trim(),
    async restart() {
      const r = await fetch(`${control}/restart?server=1`, { method: 'POST', signal: AbortSignal.timeout(600_000) });
      if (!r.ok) throw new Error(`the realm did not restart its server: ${(await r.text()).trim().slice(0, 300)}`);
    },
    sql: (statement) => execFileSync(mysql, ['-N', '-B', schema, '-e', statement], { encoding: 'utf8', timeout: 60_000 }).split('\n').filter(Boolean).map((l) => l.split('\t')),
    log: () => readFileSync(log, 'utf8'),
  };
}

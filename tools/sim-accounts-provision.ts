/**
 * One-off provisioning of the sim manager's four batch accounts (simb01..simb04) on the LOCAL game server, through the
 * game's own admin command (`@accountcreate <name> <password> 4`, ACE AccountCommands.cs: Admin only). No database write,
 * no server restart. Passwords come from the sim config file and are never printed, logged or put in an error text.
 *
 *   npx tsx tools/sim-accounts-provision.ts --config <sim config.json> [--dry-run]
 *
 * Run under a lease on `testacjs` (AC_ACCOUNT=testacjs). Exit 0 done, 64 usage, 78 the login account is not staff, 2 anything else.
 * The server's reply to accountcreate cannot be read from the page, so a rerun is safe because every new account is then logged in
 * once with a character: an account that does not exist fails that login (and says which).
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { serverTargetOf } from './lib/account-lock.ts';
import { adminCommand, enterWorld, gameUrl, redactSecrets } from './lib/game-session.ts';

/** [account, character]. Character names are letters only. */
export const PROVISION: ReadonlyArray<readonly [string, string]> = [
  ['simb01', 'Simb One'], ['simb02', 'Simb Two'], ['simb03', 'Simb Three'], ['simb04', 'Simb Four'],
];
export const ADMIN_ACCOUNT = 'testacjs';
/** ACE access level 4 = Developer. */
export const PROVISION_LEVEL = 4 as const;
const PASSWORD_RE = /^[A-Za-z0-9]{12,32}$/;

export interface ProvisionEntry { name: string; password: string; level: 4; character: string }

/** The accounts to create, with their passwords from the sim config. Throws naming every problem account (never a password). */
export function planProvision(simConfig: unknown): ProvisionEntry[] {
  const list = (simConfig as { accounts?: unknown } | null)?.accounts;
  const accounts: Array<{ name?: unknown; password?: unknown }> = Array.isArray(list) ? list : [];
  const missing: string[] = [], noPassword: string[] = [], badPassword: string[] = [];
  const out: ProvisionEntry[] = [];
  for (const [name, character] of PROVISION) {
    const a = accounts.find((x) => x && x.name === name);
    if (!a) { missing.push(name); continue; }
    if (typeof a.password !== 'string' || a.password === '') { noPassword.push(name); continue; }
    if (!PASSWORD_RE.test(a.password)) { badPassword.push(name); continue; }
    out.push({ name, password: a.password, level: PROVISION_LEVEL, character });
  }
  const problems: string[] = [];
  if (missing.length) problems.push(`missing from the config: ${missing.join(', ')}`);
  if (noPassword.length) problems.push(`no password: ${noPassword.join(', ')}`);
  if (badPassword.length) problems.push(`password must be 12-32 letters or digits (the server command splits on spaces): ${badPassword.join(', ')}`);
  if (problems.length) throw new Error(`sim accounts config: ${problems.join('; ')}`);
  return out;
}

/** Refuses any game URL whose server is not the local one. Call before anything is opened. */
export function assertLocalTarget(gameUrlText: string): void {
  const target = serverTargetOf(gameUrlText);
  if (target !== 'local') throw new Error(`refusing to provision accounts on a non-local server (target: ${target})`);
}

/** The ACE console form of the command (adminCommand adds the leading "@" itself). */
export function accountCreateCommand(name: string, password: string): string {
  return `accountcreate ${name} ${password} ${PROVISION_LEVEL}`;
}

/** The dry-run text: one line per account, every password as ***. */
export function formatPlan(plan: ReadonlyArray<ProvisionEntry>): string {
  return [
    `sim-accounts-provision: ${plan.length} accounts to create at level ${PROVISION_LEVEL} (Developer)`,
    ...plan.map((p) => `  ${accountCreateCommand(p.name, '***')}  character "${p.character}"`),
  ].join('\n');
}

const log = (s: string): void => console.log(redactSecrets(`sim-accounts-provision: ${s}`));
function loginUrl(account: string, password: string | undefined): string {
  const env: NodeJS.ProcessEnv = { ...process.env, AC_ACCOUNT: account };
  delete env.AC_URL; // a prebuilt URL would name another account
  if (password !== undefined) env.AC_PASSWORD = password; // undefined (testacjs): the environment's AC_PASSWORD, else gameUrl's account-name default
  return gameUrl({ cb: 'sim-accounts', env, params: [] });
}

export async function run(configPath: string, dryRun: boolean): Promise<void> {
  const plan = planProvision(JSON.parse(readFileSync(configPath, 'utf8')));
  if (dryRun) { console.log(formatPlan(plan)); return; }
  const account = (process.env.AC_ACCOUNT ?? '').toLowerCase();
  if (account !== ADMIN_ACCOUNT) throw new UsageError(`AC_ACCOUNT must be ${ADMIN_ACCOUNT} (got ${account || 'nothing'}); run under a lease on it`);
  const adminUrl = loginUrl(ADMIN_ACCOUNT, process.env.AC_PASSWORD);
  assertLocalTarget(adminUrl); // before any login
  log(`logging in as ${ADMIN_ACCOUNT}`);
  const admin = await enterWorld({ url: adminUrl, needsStaff: true, settleMs: 2000 });
  try {
    for (const p of plan) {
      log(`@${accountCreateCommand(p.name, '***')}`);
      await adminCommand(admin.page, `@${accountCreateCommand(p.name, p.password)}`);
      await admin.page.waitForTimeout(1500);
    }
  } finally { await admin.browser.close().catch(() => {}); }
  for (const p of plan) {
    const url = loginUrl(p.name, p.password);
    assertLocalTarget(url);
    log(`logging in ${p.name} (character "${p.character}")`);
    const s = await enterWorld({ url, createCharacter: p.character, settleMs: 2000 });
    log(`${p.name} in world`);
    await s.browser.close().catch(() => {});
  }
  log('done');
}

class UsageError extends Error {}

export function parseArgs(argv: string[]): { config: string; dryRun: boolean } {
  let config: string | undefined, dryRun = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--dry-run') dryRun = true;
    else if (argv[i] === '--config' && argv[i + 1] && !argv[i + 1].startsWith('--')) config = argv[++i];
    else throw new UsageError(`unknown or incomplete argument: ${argv[i]}`);
  }
  if (!config) throw new UsageError('usage: tools/sim-accounts-provision.ts --config <sim config.json> [--dry-run]');
  return { config: resolve(config), dryRun };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  (async () => {
    const a = parseArgs(process.argv.slice(2));
    await run(a.config, a.dryRun);
  })().catch((e: unknown) => {
    const msg = redactSecrets(e instanceof Error ? e.message : String(e));
    if (e instanceof UsageError) { console.error(msg); process.exit(64); }
    console.error(`sim-accounts-provision: ${msg}`);
    process.exit(2);
  });
}

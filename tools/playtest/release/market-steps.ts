/**
 * Release check, market cases: the game-side steps (money, the mule's vault, listing) and the start of the site for one case.
 * A staff character makes the items and hands out money; the other player is the plain character. All of it wants a PRIVATE server.
 */
import { recall } from './cases/common.ts';
import type { CaseContext, ReleaseClient } from './lib.ts';
import { lossLines, MMD, parseBank, parseListed, parseVault, splitLines, vaultCount, type VaultEntry } from './market.ts';
import { realmControl, type RealmControl } from './market-realm.ts';
import { MarketSite, type SiteOptions, type SitePlayer } from './market-site.ts';

export const TRADE_NOTE = 20630;
export const TAPER = 20631;
export const MARKETPLACE = 0x01f5; // ACE Realms/MarketplaceRecall.cs FallbackDrop
export const BAG_NAME = 'Salvage (100)';

/** The private server this case runs on; blocked when there is none. */
export function needRealm(ctx: CaseContext): RealmControl {
  const realm = realmControl();
  ctx.require(realm, 'this case needs a private server (release realm): no AC_REALM_MARKET_URL and control in the environment');
  return realm;
}

/** The site beside the realm, stopped after the case. */
export async function openSite(ctx: CaseContext, realm: RealmControl, o: Partial<SiteOptions> = {}): Promise<MarketSite> {
  const site = await MarketSite.start({ apiUrl: realm.apiUrl, key: realm.apiKey, log: ctx.log, ...o });
  ctx.restore('stop the market site', () => site.stop());
  ctx.check('the market site under test', true, `dreamweave-market ${site.build}`);
  return site;
}

/** No loss line in the server log. A log with no [MARKET] line at all was not read, and proves nothing. */
export function checkNoLoss(ctx: CaseContext, realm: RealmControl, note = ''): void {
  const label = 'no CREDIT LOST, REFUND LOST or LOST ITEM line in the server log';
  const log = realm.log();
  const seen = log.split('\n').filter((l) => l.includes('[MARKET]')).length;
  if (seen === 0) return ctx.skip(label, 'the server log holds no [MARKET] line');
  const lost = lossLines(log);
  ctx.check(label, lost.length === 0, `${lost.length > 0 ? lost.slice(0, 3).join(' | ') : `none in ${log.split('\n').length} log lines, of which ${seen} carry [MARKET]`}${note}`);
}

/** The account and password this client's page signed in with (its login URL). Never log them. */
export async function credentials(c: ReleaseClient): Promise<{ account: string; password: string }> {
  const got = await c.evaluate<{ account: string | null; password: string | null }>('(() => { const q = new URLSearchParams(location.search); return { account: q.get("account"), password: q.get("password") }; })()');
  const account = got.account ?? (c.role === 'staff' ? process.env.AC_ACCOUNT : undefined);
  const password = got.password ?? (c.role === 'staff' ? process.env.AC_PASSWORD : undefined);
  if (!account || !password) throw new Error(`no login is known for ${c.name}`);
  return { account, password };
}

export async function sitePlayer(site: MarketSite, c: ReleaseClient): Promise<SitePlayer> {
  const { account, password } = await credentials(c);
  return site.player(account, password);
}

/** Banked pyreals by `/bank b`. */
export async function bank(ctx: CaseContext, c: ReleaseClient): Promise<number> {
  // A bare /bank only prints the command help (ACE PlayerCommands.cs); the balances are on /bank b.
  const lines = await c.send('/bank b', { until: /\[BANK\] Pyreals/, timeoutMs: 10_000 });
  const n = parseBank(lines);
  ctx.require(n !== null, `${c.name}: /bank gave no balance: ${lines.slice(-4).join(' | ')}`);
  return n;
}

/** Banked money in MMD, for evidence text. */
export const mmd = (pyreals: number): string => `${(pyreals / MMD).toLocaleString('en-US')} MMD`;

/** Staff creates `n` Trade Notes, banks them and sends `n` MMD to the other player. */
export async function fund(ctx: CaseContext, staff: ReleaseClient, to: ReleaseClient, n: number): Promise<void> {
  const before = await bank(ctx, to);
  await staff.send(`@ci ${TRADE_NOTE} ${n}`, { timeoutMs: 3000, quietMs: 500 });
  await staff.sleep(1200);
  await staff.send('/bank d n', { timeoutMs: 6000, quietMs: 1200 });
  await staff.sleep(1200);
  const sent = await staff.send(`/bank t p ${n * MMD} ${to.name}`, { timeoutMs: 8000, quietMs: 1500 });
  const got = await to.waitFor(async () => (await bank(ctx, to)) !== before, 10_000);
  const after = await bank(ctx, to);
  ctx.require(got && after - before === n * MMD, `${to.name} was sent ${n} MMD and the bank went ${mmd(before)} -> ${mmd(after)}: ${sent.join(' | ')}`);
}

/** Every `[MARKET]` command shares one 1 s cooldown with the bank. */
export async function market(c: ReleaseClient, command: string, until: RegExp): Promise<string[]> {
  await c.sleep(1100);
  return splitLines(await c.send(command, { until, timeoutMs: 10_000 }));
}

export async function vault(ctx: CaseContext, c: ReleaseClient): Promise<VaultEntry[]> {
  let lines: string[] = [];
  // The first read of a vault nobody has opened only starts its load: ask again.
  for (let i = 0; i < 6; i++) {
    lines = await market(c, '/market vault', /\[MARKET\]/);
    if (lines.some((l) => /Your vault:|Your vault is empty/.test(l))) return parseVault(lines);
    await c.sleep(3000);
  }
  return ctx.blocked(`${c.name}: /market vault never listed the vault: ${lines.slice(-3).join(' | ') || 'no answer'}`);
}

/** How many of `name` this player's vault holds. */
export const held = async (ctx: CaseContext, c: ReleaseClient, name: string): Promise<number> => vaultCount(await vault(ctx, c), name);

/** Read `probe` again until `ok` says yes or the time is up (the site's feed is some seconds behind); gives the last reading. */
export async function settled<T>(c: ReleaseClient, probe: () => Promise<T>, ok: (v: T) => boolean, ms = 30_000): Promise<T> {
  let v = await probe();
  for (let waited = 0; !ok(v) && waited < ms; waited += 3000) { await c.sleep(3000); v = await probe(); }
  return v;
}

/** In the Marketplace, `/mule`, then sell the pack items `guids` to the vendor that appears: that is a deposit. */
export async function deposit(ctx: CaseContext, c: ReleaseClient, guids: readonly number[]): Promise<void> {
  ctx.require(guids.length > 0, `${c.name}: nothing to put in the vault`);
  const vendorName = `${c.name.replace(/^\+/, '')}'s Vault`;
  await c.sleep(2000);
  const lines = await c.send('/mule', { timeoutMs: 5000, quietMs: 1500 });
  let last = lines.join(' | ');
  const sold = await c.waitFor(async () => {
    // Only what is still carried: one item's answer must not stop the others, and a sold item cannot be named again.
    const left = (await c.inventory()).filter((i) => guids.includes(i.guid)).map((i) => i.guid);
    if (left.length === 0) return true;
    // The page takes a NUMBER as an id and any text as a name.
    last = await c.evaluate<string>(`(async () => { const a = window.__acAgent; const said = []; for (const id of ${JSON.stringify(left)}) { let r = await a.sell(id, null, ${JSON.stringify(`+${vendorName}`)}); if (!r.ok) r = await a.sell(id, null, ${JSON.stringify(vendorName)}); said.push(r.message); } return said.join(' / '); })()`);
    await c.sleep(1500);
    return (await c.inventory()).every((i) => !guids.includes(i.guid));
  }, 40_000);
  ctx.require(sold, `${c.name}: the items did not go into the vault: ${last}`);
}

/** `@ci <wcid>` and give back the guid of the new pack item. */
export async function create(ctx: CaseContext, staff: ReleaseClient, command: string): Promise<number> {
  const had = new Set((await staff.inventory()).map((i) => i.guid));
  let lines: string[] = [];
  // The exact thing asked for, not any new item: the wcid of `@ci <wcid>`, a salvage bag of `@cisalvage`.
  const wcid = Number(/^@ci (\d+)/.exec(command)?.[1] ?? NaN);
  const wanted = (i: { name: string; wcid?: number }): boolean => (Number.isNaN(wcid) ? i.name.startsWith('Salvage') : i.wcid === wcid);
  let made: { guid: number } | null = null;
  // A command sent while the character is still busy is dropped without an answer: ask again. An extra item only stays in the pack.
  for (let i = 0; !made && i < 3; i++) {
    lines = await staff.send(command, { timeoutMs: 2000, quietMs: 300 });
    made = await staff.waitFor(async () => (await staff.inventory()).find((x) => !had.has(x.guid) && wanted(x)), 5000);
  }
  ctx.require(made, `${command} put no such item in the pack: ${lines.join(' | ') || 'no answer'}`);
  return made.guid;
}

/** After a restart: load the game page again (its URL signs in and enters) and wait until the character is in the world. */
export async function rejoin(ctx: CaseContext, c: ReleaseClient): Promise<void> {
  await c.evaluate('setTimeout(() => location.reload(), 0)').catch(() => undefined);
  await c.sleep(5000);
  const back = await c.waitFor(() => c.evaluate<boolean>('!!(window.__acAgent && window.__acAgent.self() && window.__acAgent.self().cell)').catch(() => false), 150_000);
  ctx.require(back, `${c.name} did not get back into the world after the restart`);
  await c.sleep(5000);
}

/** Go to the Marketplace (the vault vendor is only there). */
export async function toMarketplace(ctx: CaseContext, c: ReleaseClient): Promise<void> {
  // A recall from inside the Marketplace would still be running when the case goes on, and would move the character away from the vendor.
  if ((await c.self()).cell >>> 16 !== MARKETPLACE) await recall(ctx, c, '/mp', MARKETPLACE);
}

/** Make each item and put it in the staff's vault. */
export async function stock(ctx: CaseContext, staff: ReleaseClient, commands: readonly string[]): Promise<void> {
  await toMarketplace(ctx, staff);
  const guids: number[] = [];
  for (const cmd of commands) guids.push(await create(ctx, staff, cmd));
  await deposit(ctx, staff, guids);
}

/** `/market list` of the unlisted vault entry `name`. Gives the listing number. */
export async function list(ctx: CaseContext, c: ReleaseClient, name: string, price: number, count = 0): Promise<number> {
  const entries = await vault(ctx, c);
  const e = entries.find((x) => x.listing === null && x.name === name);
  ctx.require(e, `${c.name}: no unlisted "${name}" in the vault: ${entries.map((x) => `${x.entry}. ${x.count} x ${x.name}${x.listing ? ` [#${x.listing}]` : ''}`).join(', ') || 'empty'}`);
  const lines = await market(c, `/market list ${e.entry} ${price}${count ? ` ${count}` : ''}`, /\[MARKET\]/);
  const id = parseListed(lines);
  ctx.require(id !== null, `/market list ${name} was not accepted: ${lines.join(' | ')}`);
  return id;
}

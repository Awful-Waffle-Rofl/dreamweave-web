/**
 * Release check, market cases: the game-side steps (money, the mule's vault, listing) and the start of the site for one case.
 * A staff character makes the items and hands out money; the other player is the plain character. All of it wants a PRIVATE server.
 */
import { recall } from './cases/common.ts';
import type { CaseContext, ReleaseClient } from './lib.ts';
import { MMD, parseBank, parseListed, parseVault, splitLines, type VaultEntry } from './market.ts';
import { realmControl, type RealmControl } from './market-realm.ts';
import { MarketSite, type SiteOptions, type SitePlayer } from './market-site.ts';

export const TRADE_NOTE = 20630;
export const TAPER = 20631;
export const MARKETPLACE = 0x01f5; // ACE Realms/MarketplaceRecall.cs FallbackDrop
export const BAG_NAME = 'Salvage (100)';

/** The private server this case runs on; blocked when there is none. */
export function needRealm(ctx: CaseContext): RealmControl {
  const realm = realmControl();
  ctx.require(realm, 'this case needs a private server (release realm): no MARKET_API_URL and control in the environment');
  return realm;
}

/** The site beside the realm, stopped after the case. */
export async function openSite(ctx: CaseContext, realm: RealmControl, o: Partial<SiteOptions> = {}): Promise<MarketSite> {
  const site = await MarketSite.start({ apiUrl: realm.apiUrl, key: realm.apiKey, log: ctx.log, ...o });
  ctx.restore('stop the market site', () => site.stop());
  return site;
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
  const got = await to.waitFor(async () => (await bank(ctx, to)) >= before + n * MMD, 10_000);
  ctx.require(got, `${to.name} did not get ${n} MMD: ${sent.join(' | ')}`);
}

/** Every `[MARKET]` command shares one 1 s cooldown with the bank. */
export async function market(c: ReleaseClient, command: string, until: RegExp): Promise<string[]> {
  await c.sleep(1100);
  return splitLines(await c.send(command, { until, timeoutMs: 10_000 }));
}

export async function vault(c: ReleaseClient): Promise<VaultEntry[]> {
  return parseVault(await market(c, '/market vault', /\[MARKET\]/));
}

/** In the Marketplace, `/mule`, then sell the pack items `guids` to the vendor that appears: that is a deposit. */
export async function deposit(ctx: CaseContext, c: ReleaseClient, guids: readonly number[]): Promise<void> {
  ctx.require(guids.length > 0, `${c.name}: nothing to put in the vault`);
  const vendorName = `${c.name.replace(/^\+/, '')}'s Vault`;
  await c.sleep(2000);
  const lines = await c.send('/mule', { timeoutMs: 5000, quietMs: 1500 });
  const ids = guids.map((g) => `#${g.toString(16)}`);
  let last = lines.join(' | ');
  const sold = await c.waitFor(async () => {
    const left = (await c.inventory()).filter((i) => guids.includes(i.guid));
    if (left.length === 0) return true;
    const r = await c.evaluate<{ ok: boolean; message: string }>(`(async () => { const a = window.__acAgent; const names = [${JSON.stringify(`+${vendorName}`)}, ${JSON.stringify(vendorName)}]; let last = { ok: false, message: 'no vault vendor' }; for (const n of names) { last = await a.sell(${JSON.stringify(ids[0])}, null, n); if (last.ok) break; } for (const id of ${JSON.stringify(ids.slice(1))}) { if (!last.ok) break; last = await a.sell(id, null, null); } return { ok: last.ok, message: last.message }; })()`);
    last = r.message;
    await c.sleep(1500);
    return (await c.inventory()).every((i) => !guids.includes(i.guid));
  }, 40_000);
  ctx.require(sold, `${c.name}: the items did not go into the vault: ${last}`);
}

/** `@ci <wcid>` and give back the guid of the new pack item. */
export async function create(ctx: CaseContext, staff: ReleaseClient, command: string): Promise<number> {
  const held = new Set((await staff.inventory()).map((i) => i.guid));
  const lines = await staff.send(command, { timeoutMs: 2000, quietMs: 300 });
  const made = await staff.waitFor(async () => (await staff.inventory()).find((i) => !held.has(i.guid)), 6000);
  ctx.require(made, `${command} put nothing new in the pack: ${lines.join(' | ') || 'no answer'}`);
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
  const entries = await vault(c);
  const e = entries.find((x) => x.listing === null && x.name === name);
  ctx.require(e, `${c.name}: no unlisted "${name}" in the vault: ${entries.map((x) => `${x.entry}. ${x.count} x ${x.name}${x.listing ? ` [#${x.listing}]` : ''}`).join(', ') || 'empty'}`);
  const lines = await market(c, `/market list ${e.entry} ${price}${count ? ` ${count}` : ''}`, /\[MARKET\]/);
  const id = parseListed(lines);
  ctx.require(id !== null, `/market list ${name} was not accepted: ${lines.join(' | ')}`);
  return id;
}

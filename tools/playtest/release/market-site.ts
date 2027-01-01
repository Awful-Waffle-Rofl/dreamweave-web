/**
 * Release check, market cases: the market web site (repo dreamweave-market), started beside a PRIVATE server and driven by clicks.
 *
 * Start: `startSite({ apiUrl, key })` runs the published app (`MARKET_SITE_DIR`, default `<repo>/.market-site`; publish it with
 * `dotnet publish Source/ACE.Market -c Release -o <dir> -p:SourceRevisionId=<commit>`, docs/agent-play.md) on a free loopback port. ASPNETCORE_ENVIRONMENT=Development is what lets its
 * session cookie work over plain http. A player signs in with the game account (`SitePlayer.login`). `stop()` kills the process.
 * `window` sets Market__MaxResultWindow, the page size of Browse (the released value is the default, 200).
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { launchBrowser, REPO } from '../../lib/game-session.ts';
import { Blocked } from './lib.ts';
import { siteBuild } from './market.ts';

export interface SiteOptions { apiUrl: string; key: string; window?: number; dir?: string; log?: (line: string) => void }

export interface Flash { success: string | null; error: string | null }
export interface OrderRow { material: string; price: string; remaining: string; escrow: string; expires: string }
export interface MyListingRow { id: number; name: string; qty: string; price: string; listed: string; closes: string | null }
export interface BrowseRow { id: number; name: string; price: string; seller: string }

const freePort = (): Promise<number> => new Promise((ok, no) => {
  const s = createServer();
  s.once('error', no);
  s.listen(0, '127.0.0.1', () => { const port = (s.address() as { port: number }).port; s.close(() => ok(port)); });
});

/** The site may write a material with or without the space. */
const materialRe = (material: string): RegExp => new RegExp(`\\b${material.split(' ').join('\\s*')}\\b`, 'i');

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export class MarketSite {
  private readonly contexts: BrowserContext[] = [];
  private constructor(readonly url: string, readonly build: string, private readonly child: ChildProcess, private readonly browser: Browser, private readonly tail: string[]) {}

  static async start(o: SiteOptions): Promise<MarketSite> {
    const dir = o.dir ?? process.env.MARKET_SITE_DIR ?? join(REPO, '.market-site');
    if (!existsSync(join(dir, 'ACE.Market.dll'))) throw new Blocked(`no published market site in ${dir} (set MARKET_SITE_DIR)`);
    const build = siteBuild(readFileSync(join(dir, 'ACE.Market.dll'), 'latin1'));
    if (!build) throw new Blocked(`the market site in ${dir} does not say which commit it was built from: publish it with -p:SourceRevisionId=<commit>`);
    const root = process.env.DOTNET_ROOT ?? join(homedir(), '.dotnet');
    const dotnet = existsSync(join(root, 'dotnet')) ? join(root, 'dotnet') : 'dotnet';
    const port = await freePort();
    const url = `http://127.0.0.1:${port}`;
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      DOTNET_ROOT: root,
      // As in the site's container. ACE sends a listing it loaded from the database with its UTC time but without a zone, and .NET reads that as
      // the local time: on a PC in another zone older listings would look hours newer and sort above the newest.
      TZ: 'UTC',
      ASPNETCORE_ENVIRONMENT: 'Development',
      Kestrel__Endpoints__Http__Url: url,
      Market__ApiBaseUrl: o.apiUrl,
      Market__SharedKey: o.key,
      ...(o.window === undefined ? {} : { Market__MaxResultWindow: String(o.window) }),
    };
    const child = spawn(dotnet, ['ACE.Market.dll'], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
    const tail: string[] = [];
    const keep = (b: Buffer): void => { tail.push(...b.toString().split('\n').filter(Boolean)); tail.splice(0, Math.max(0, tail.length - 200)); };
    child.stdout!.on('data', keep);
    child.stderr!.on('data', keep);
    const kill = (): void => { child.kill('SIGKILL'); };
    process.once('exit', kill);
    for (let i = 0; i < 120; i++) {
      if (child.exitCode !== null) throw new Blocked(`the market site exited with ${child.exitCode}: ${tail.slice(-8).join(' | ')}`);
      const up = await fetch(`${url}/healthz`, { signal: AbortSignal.timeout(2000) }).then((r) => r.ok).catch(() => false);
      if (up) {
        o.log?.(`market site ${build} up on ${url}${o.window === undefined ? '' : ` (page size ${o.window})`}`);
        // A queue job's browser is the one AC_ATTACH names (a spare PC has no Chromium of its own); a context there is ours alone.
        try {
          const browser = process.env.AC_ATTACH ? await chromium.connectOverCDP(process.env.AC_ATTACH) : await launchBrowser({});
          return new MarketSite(url, build, child, browser, tail);
        } catch (e) { kill(); throw e; }
      }
      await wait(500);
    }
    kill();
    throw new Blocked(`the market site did not answer /healthz in 60 s: ${tail.slice(-8).join(' | ')}`);
  }

  /** A new browser context of its own (its own cookies), signed in with the game account. */
  async player(account: string, password: string): Promise<SitePlayer> {
    const context = await this.browser.newContext({ viewport: { width: 1400, height: 1000 } });
    this.contexts.push(context);
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    const player = new SitePlayer(page, this.url);
    await player.login(account, password);
    return player;
  }

  get logTail(): string[] { return this.tail.slice(-20); }

  async stop(): Promise<void> {
    for (const c of this.contexts) await c.close().catch(() => undefined);
    await this.browser.close().catch(() => undefined);
    this.child.kill('SIGTERM');
    for (let i = 0; i < 20 && this.child.exitCode === null && this.child.signalCode === null; i++) await wait(250);
    this.child.kill('SIGKILL');
  }
}

/** One signed-in player on the site. Every action is a click or a form post on the page, never a call of the API. */
export class SitePlayer {
  constructor(readonly page: Page, private readonly base: string) {}

  private async open(path: string): Promise<void> {
    const r = await this.page.goto(`${this.base}${path}`, { waitUntil: 'load' });
    if (!r || r.status() >= 400) throw new Blocked(`${path} answered ${r?.status() ?? 'nothing'}`);
    if (new URL(this.page.url()).pathname === '/Login' && !path.startsWith('/Login')) throw new Blocked(`${path} sent the player to the sign-in page`);
  }

  async login(account: string, password: string): Promise<void> {
    await this.open('/Login');
    await this.page.fill('#account', account);
    await this.page.fill('#password', password);
    await this.page.click('form button[type=submit]:has-text("Sign in")');
    await this.page.waitForLoadState('load');
    await this.page.waitForURL((u) => u.pathname !== '/Login', { timeout: 15_000 }).catch(() => undefined);
    if (new URL(this.page.url()).pathname === '/Login') throw new Blocked(`the site sign-in failed: ${(await this.flash()).error ?? 'no message'}`);
  }

  /** The success and error lines of the page as it stands. */
  async flash(): Promise<Flash> {
    const text = (sel: string): Promise<string | null> => this.page.$$eval(sel, (els) => els.map((e) => (e.textContent ?? '').trim()).filter(Boolean).join(' ') || null);
    return { success: await text('p.success .msg-text'), error: await text('p.error .msg-text') };
  }

  /** Press the confirm button of the question the page asked, when it asked one. Gives its title and body. */
  private async confirm(): Promise<string | null> {
    const box = this.page.locator('.confirm-action');
    if ((await box.count()) === 0) return null;
    const asked = ((await box.first().innerText()) ?? '').replace(/\s+/g, ' ').trim();
    // A player reads the question first. Wanted's Sell also counts the asking click against the 1 s write cooldown.
    await wait(1500);
    await Promise.all([this.page.waitForLoadState('load'), box.first().locator('button[type=submit]').click()]);
    await this.page.waitForFunction(() => !document.querySelector('.confirm-action') || !!document.querySelector('p.success, p.error'), undefined, { timeout: 15_000 });
    return asked;
  }

  private async submit(button: string): Promise<void> {
    await Promise.all([this.page.waitForLoadState('load'), this.page.locator(button).first().click()]);
    await this.page.waitForSelector('.confirm-action, p.success, p.error', { timeout: 15_000 });
  }

  async orders(): Promise<OrderRow[]> {
    await this.open('/MyListings');
    return this.ordersHere();
  }

  private ordersHere(): Promise<OrderRow[]> {
    return this.page.$$eval('table.my-orders tbody tr', (rows) => rows.map((tr) => {
      const td = Array.from(tr.querySelectorAll('td'), (c) => (c.textContent ?? '').replace(/\s+/g, ' ').trim());
      const material = (tr.querySelector('td')?.childNodes[0]?.textContent ?? '').trim();
      return { material, price: td[1] ?? '', remaining: td[2] ?? '', escrow: td[3] ?? '', expires: td[4] ?? '' };
    }));
  }

  async postOrder(material: string, count: number, price: number): Promise<Flash & { asked: string | null }> {
    await this.open('/MyListings');
    await this.chooseMaterial(material);
    await this.page.fill('#order-count', String(count));
    await this.page.fill('#order-price', String(price));
    await this.submit('form.place-order-form button[type=submit]');
    const asked = await this.confirm();
    return { asked, ...(await this.flash()) };
  }

  private orderRow(material: string) { return this.page.locator('table.my-orders tbody tr', { hasText: materialRe(material) }).first(); }

  private async chooseMaterial(material: string): Promise<void> {
    const options = await this.page.$$eval('#order-material option', (els) => els.map((e) => [e.getAttribute('value') ?? '', (e.textContent ?? '').trim()]));
    const hit = options.find((o) => materialRe(material).test(o[1]!));
    if (!hit) throw new Blocked(`the order form offers no ${material}: ${options.length} options (${options.slice(0, 8).map((o) => o[1]).join(', ')}); page: ${(await this.flash()).error ?? 'no error line'}`);
    await this.page.selectOption('#order-material', hit[0]!);
  }

  async addToOrder(material: string, count: number): Promise<Flash & { asked: string | null }> {
    await this.open('/MyListings');
    const row = this.orderRow(material);
    await row.locator('input[name=AddCount]').fill(String(count));
    await Promise.all([this.page.waitForLoadState('load'), row.locator('button:has-text("Add more")').click()]);
    await this.page.waitForSelector('.confirm-action, p.success, p.error');
    const asked = await this.confirm();
    return { asked, ...(await this.flash()) };
  }

  async cancelOrder(material: string): Promise<Flash & { asked: string | null }> {
    await this.open('/MyListings');
    await Promise.all([this.page.waitForLoadState('load'), this.orderRow(material).locator('button:has-text("Cancel")').click()]);
    await this.page.waitForSelector('.confirm-action, p.success, p.error');
    const asked = await this.confirm();
    return { asked, ...(await this.flash()) };
  }

  /** Wanted: sell `count` into the order of `buyer`. Reloads until the order and the seller's stock show (the feed is 5 s behind). */
  async sellInto(buyer: string, material: string, count: number): Promise<Flash & { asked: string | null }> {
    let seen = '';
    for (let i = 0; i < 12; i++) {
      await this.open('/Wanted');
      const row = this.page.locator('table.wanted tbody tr', { hasText: buyer }).filter({ hasText: materialRe(material) }).first();
      if ((await row.count()) > 0) {
        seen = (await row.innerText()).replace(/\s+/g, ' ');
        if ((await row.locator('input[name=Count]').count()) > 0 && Number(await row.locator('input[name=Count]').getAttribute('max')) >= count) {
          await row.locator('input[name=Count]').fill(String(count));
          await Promise.all([this.page.waitForLoadState('load'), row.locator('button:has-text("Sell")').click()]);
          await this.page.waitForSelector('.confirm-action, p.success, p.error');
          const asked = await this.confirm();
          return { asked, ...(await this.flash()) };
        }
      }
      await wait(2500);
    }
    throw new Blocked(`Wanted never offered to sell ${count} ${material} to ${buyer}: ${seen || 'no such order row'}`);
  }

  async myListings(): Promise<MyListingRow[]> {
    await this.open('/MyListings');
    // No named function inside a page callback: tsx adds a `__name` helper to one, which the page does not have.
    const rows = await this.page.$$eval('table.my-listings tbody tr', (trs) => trs.map((tr) => {
      const td = Array.from(tr.querySelectorAll('td'));
      const closes = tr.querySelector('td.history-when .row-sub');
      return [
        tr.id.replace('listing-', ''), tr.querySelector('a.row-name')?.textContent ?? '', td[2]?.textContent ?? '', td[3]?.textContent ?? '',
        td[4]?.childNodes[0]?.textContent ?? '', closes?.textContent ?? '',
      ].map((t) => t.replace(/\s+/g, ' ').trim());
    }));
    return rows.map((r) => ({ id: Number(r[0]), name: r[1]!, qty: r[2]!, price: r[3]!, listed: r[4]!, closes: r[5] || null }));
  }

  private browseRows(): Promise<BrowseRow[]> {
    return this.page.$$eval('#browse-results tbody tr', (rows) => rows.map((tr) => {
      const a = tr.querySelector('a.row-name') as HTMLAnchorElement | null;
      const td = Array.from(tr.querySelectorAll('td'), (c) => (c.textContent ?? '').replace(/\s+/g, ' ').trim());
      return { id: Number(new URL(a?.href ?? 'http://x/?id=0').searchParams.get('id')), name: (a?.textContent ?? '').trim(), price: td[td.length - 2] ?? '', seller: td[td.length - 1] ?? '' };
    }));
  }

  /** The site allows 6 searches back to back, the type-ahead included, then about one every 1.6 s: go slower than that. */
  private static readonly SEARCH_GAP_MS = 3500;

  private async view(): Promise<{ count: string; rows: BrowseRow[] }> {
    const { error } = await this.flash();
    return { count: `${(await this.page.locator('#browse-count').innerText()).trim()}${error ? ` (page error: ${error})` : ''}`, rows: await this.browseRows() };
  }

  async browse(): Promise<{ count: string; rows: BrowseRow[] }> {
    await wait(SitePlayer.SEARCH_GAP_MS);
    await this.open('/Browse');
    return this.view();
  }

  /** The page replaces its results by script: act, wait for the answer of /Browse, then read. */
  private async after(act: () => Promise<unknown>): Promise<{ count: string; rows: BrowseRow[] }> {
    await wait(SitePlayer.SEARCH_GAP_MS);
    const answered = this.page.waitForResponse((r) => new URL(r.url()).pathname === '/Browse' && r.request().method() === 'GET', { timeout: 15_000 });
    await act();
    await answered;
    await this.page.waitForLoadState('load');
    await this.page.waitForTimeout(800);
    return this.view();
  }

  /** Type into the search box of the Browse page that is open and press Search. */
  search(text: string): Promise<{ count: string; rows: BrowseRow[] }> {
    return this.after(async () => { await this.page.fill('#q', text); await this.page.click('#browse-filters button[type=submit]'); });
  }

  clear(): Promise<{ count: string; rows: BrowseRow[] }> { return this.after(() => this.page.click('#browse-filters a:has-text("Clear")')); }
  next(): Promise<{ count: string; rows: BrowseRow[] }> { return this.after(() => this.page.click('nav.pager a[rel=next]')); }

  /** Open a listing and fill the amount; the returned function presses Buy. Reloads until the listing is in the feed. */
  async armBuy(id: number, count: number): Promise<() => Promise<Flash>> {
    for (let i = 0; i < 10; i++) {
      const r = await this.page.goto(`${this.base}/Listing?id=${id}`, { waitUntil: 'load' });
      if (r && r.status() < 400 && (await this.page.locator('form.buy-form').count()) > 0) {
        await this.page.fill('#count', String(count));
        return async () => {
          await this.page.locator('form.buy-form button[type=submit]').click({ noWaitAfter: true });
          await this.page.waitForSelector('p.success, p.error', { timeout: 20_000 });
          return this.flash();
        };
      }
      await wait(1500);
    }
    throw new Blocked(`listing ${id} never showed a Buy button`);
  }
}

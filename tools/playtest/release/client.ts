/**
 * Release check: the live side. One browser, one Vite dev server (the agent TEST build of this worktree, no-draw mode) and one tab per
 * character, built from the playtest session pieces (openBrowserHost, openPlaytestSession, bootPage, makeAgentPort).
 * The staff character is the queue's account (AC_ACCOUNT). A plain character is a NEW account and character each time: the local server
 * creates an account on its first login, the password is made here and never printed or written down.
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from 'playwright';
import { startDaemon } from '../../ac-agent/client.ts';
import { drawOneFrame } from '../../lib/draw-one-frame.ts';
import { AT_CHAR_SELECT_JS, createCharacterIfNeeded, IN_CHARGEN_JS, gameUrl, importDreamWeaveFilesIfRequested, IN_WORLD_JS, isTrue, ownFilesBootParams, redactSecrets, REPO } from '../../lib/game-session.ts';
import { bootPage, neverInWorld, shardTargetProblem, waitForHttp } from '../phase0-gate-lib.ts';
import { openBrowserHost, openPlaytestSession, playtestUrlParams, SessionResources, type BrowserHost } from '../session.ts';
import { ReleaseClient, type ClientPort, type ClientProvider, type Dialog, type Item, type ResolvedSpec, type Role, type Self } from './lib.ts';
import { CRASHED, openWithRetry, type PageState } from './open.ts';
import { LOCAL_PORT, refuseBusyPort, slotVitePort } from './port.ts';
import { pickReady, readReady, READY_ENV, type ReadyCharacter } from './ready.ts';

const secrets: string[] = [];

/** Daemon profiles are found by name in the PC's temp folder, and two jobs can run on one PC: every name carries the job. */
const RUN = `${process.env.SIM_JOB?.slice(-6) ?? ''}${process.pid}`;

/** Text with every password this run knows of masked. */
export const redact = (text: string): string => secrets.reduce((t, s) => t.split(s).join('***'), redactSecrets(text));

const letters = (n: number): string => Array.from(randomBytes(n), (b) => String.fromCharCode(97 + (b % 26))).join('');

/** No-draw agent pages; a queue job's browser imports the game files from disk, so it must not take the fast boot that reads a served dat/. */
const urlParams = (): Array<[string, string]> => [...playtestUrlParams(2, null), ...ownFilesBootParams()];

interface Live { port: ClientPort; page: Page; resources: SessionResources; profile: string }

function portOver(role: Role, name: string, page: Page, agent: ClientPort['agent']): ClientPort {
  const js = <T,>(code: string): Promise<T> => page.evaluate(code) as Promise<T>;
  return {
    role, name, agent,
    mark: () => js<number>('(() => { const e = window.__acAgent.events(); return e.length ? e[e.length - 1].seq : 0; })()'),
    linesSince: (mark) => js<string[]>(`window.__acAgent.events(${Number(mark)}).filter((e) => e.type === 'chat').map((e) => e.text)`),
    sendRaw: (text) => page.evaluate((t) => (window as unknown as { acDebug: { sendChat(s: string): void } }).acDebug.sendChat(t), text),
    self: () => js<Self>(`(() => { const me = window.__acAgent.self(); return { guid: me.guid, name: me.name, level: me.level, cell: parseInt(me.cell, 16) >>> 0, dead: !!me.dead, combatMode: me.serverMode || me.combatMode }; })()`),
    inventory: () => js<Item[]>('window.__acAgent.inventory().map((i) => ({ guid: i.guid, name: i.name, wcid: i.wcid, stack: i.stack, where: i.where }))'),
    dialogs: () => js<Dialog[]>('window.__acAgent.observe({ radius: 1, max: 1 }).dialogs.map((d) => ({ text: d.text, buttons: d.buttons }))'),
    press: (button) => js<boolean>(`(async () => { const r = await window.__acAgent.dialog(${JSON.stringify(button)}); return !!r.ok; })()`),
    evaluate: js,
    screenshot: async (path) => { await drawOneFrame(page).catch(() => undefined); await page.screenshot({ path, timeout: 20_000 }); },
  };
}

/** What the page shows when the wait for the world has run out. */
const PAGE_STATE_JS = `(() => {
  const ui = window.__ac && window.__ac.gameUI;
  const shown = document.getElementById('disconnected-text');
  let dialogs = []; try { dialogs = window.__acAgent.observe({ radius: 1, max: 1 }).dialogs.map((d) => ({ text: d.text, buttons: d.buttons })); } catch { /* not up */ }
  return { screen: String(ui && ui.uiManager && ui.uiManager.currentScreen), visibility: document.visibilityState, connecting: !!(ui && ui.connectingScreenShown === true),
    characters: ${AT_CHAR_SELECT_JS}, chargen: ${IN_CHARGEN_JS}, disconnected: shown ? (shown.textContent || '').trim().slice(0, 300) : '', dialogs };
})()`;

/** The tab's console, page errors, failed requests and sockets, for a try that never reaches the world. */
function watch(page: Page, note: (line: string) => void): void {
  page.on('console', (m) => note(`console.${m.type()}: ${m.text()}`));
  page.on('pageerror', (e) => note(`pageerror: ${e.message}`));
  page.on('crash', () => note(CRASHED));
  page.on('requestfailed', (r) => note(`request failed: ${r.url()} ${r.failure()?.errorText ?? ''}`));
  page.on('websocket', (ws) => {
    note(`websocket opened: ${ws.url()}`);
    ws.on('close', () => note(`websocket closed: ${ws.url()}`));
    ws.on('socketerror', (e) => note(`websocket error: ${e}`));
  });
}

export class LiveProvider implements ClientProvider {
  private readonly root = new SessionResources();
  private host: BrowserHost | null = null;
  private readonly staff = new Map<string, Live>();
  private ready: ReadyCharacter[] | null = null;
  private readonly open_ = new Set<Live>();
  private seq = 0;

  /** `openDir`: where the screenshot of a try that never reached the world goes. */
  constructor(private readonly log: (line: string) => void, private readonly openDir?: string) {}

  /**
   * One client into the world, with a second try when the first never gets there (open.ts). `attempt` answers null when the page opened but
   * the character never was in the world; it throws for anything else, which is not retried.
   */
  private async intoWorld(who: string, profile: string, attempt: (resources: SessionResources, worldMs: number, onPage: (page: Page) => void) => Promise<Omit<Live, 'resources' | 'profile'> | null>): Promise<Live> {
    const opened = await openWithRetry<Live>(who, async (n, worldMs) => {
      const resources = new SessionResources();
      const entry = { resources, profile } as Live;
      this.open_.add(entry);
      let page: Page | null = null;
      const lines: string[] = [];
      const note = (line: string): void => { lines.push(redact(line.replace(/password=[^&\s]*/g, 'password=***')).slice(0, 300)); if (lines.length > 80) lines.shift(); };
      const value = await attempt(resources, worldMs, (p) => { page = p; watch(p, note); });
      if (value) {
        this.open_.delete(entry);
        return { ok: true, value: { ...value, resources, profile } };
      }
      const seen = page as Page | null;
      const state = seen ? await seen.evaluate<PageState>(PAGE_STATE_JS).catch(() => null) : null;
      const files: string[] = [];
      if (seen && this.openDir) {
        mkdirSync(this.openDir, { recursive: true });
        const shot = join(this.openDir, `${who.replace(/[^\w-]+/g, '-')}-try${n}.png`);
        await seen.screenshot({ path: shot, timeout: 20_000 }).then(() => files.push(shot)).catch(() => undefined);
      }
      return { ok: false, state, console: lines, files, close: async () => { this.open_.delete(entry); await resources.close(profile); } };
    });
    const live = opened.value;
    if (opened.notes.length > 0) {
      for (const n of opened.notes) this.log(n.text);
      live.port.openNotes = opened.notes;
    }
    return live;
  }

  /**
   * Serve this worktree as the agent TEST build and set AC_BASE, unless a page is already served. On 127.0.0.1, the origin the queue's own
   * page uses on that port, so a slot that has imported the game files once does not import them again.
   */
  private async serve(): Promise<void> {
    if (process.env.AC_BASE) return;
    const port = slotVitePort(process.env.AC_ATTACH);
    await refuseBusyPort(port);
    const vite = spawn('node', ['node_modules/.bin/vite', '--host', '127.0.0.1', '--port', String(port), '--strictPort'], {
      cwd: REPO, stdio: ['ignore', 'inherit', 'inherit'],
      env: { ...process.env, ACJS_VITE_NO_RELOAD: '1', ACJS_AGENT_TEST_BUILD: '1', VITE_ACJS_EDITION: 'dreamweave', NODE_OPTIONS: '--max-old-space-size=2048' },
    });
    this.root.children.push(vite);
    const base = `http://127.0.0.1:${port}/`;
    const up = await waitForHttp({ probe: () => fetch(base, { signal: AbortSignal.timeout(2000) }).then((r) => r.ok).catch(() => false), ms: 120_000, died: () => vite.exitCode !== null || vite.signalCode !== null });
    if (up !== 'up') throw new Error(`vite ${up === 'died' ? `exited (code ${vite.exitCode}) before answering` : 'did not answer in 120 s'} on ${base} (is the port busy, or node_modules missing?)`);
    process.env.AC_BASE = base;
    this.log(`serving this worktree as the agent TEST build on ${base}`);
  }

  private async browser(): Promise<BrowserHost> {
    this.host ??= await openBrowserHost({ attach: process.env.AC_ATTACH || undefined, resources: this.root, viewport: { width: 1280, height: 720 } });
    return this.host;
  }

  async open(spec: ResolvedSpec): Promise<ClientPort> {
    const kept = this.staff.get(spec.as);
    if (spec.role === 'staff' && kept) return kept.port;
    await this.serve();
    this.ready ??= readReady(process.env[READY_ENV], (p) => readFileSync(p, 'utf8'));
    const ready = pickReady(this.ready, spec);
    if (ready) {
      this.ready.splice(this.ready.indexOf(ready), 1);
      secrets.push(ready.password);
    }
    const live = spec.role === 'staff' ? await this.openStaff(spec.as, ready) : ready ? await this.openReady(ready) : await this.openPlain();
    this.open_.add(live);
    if (spec.role === 'staff') this.staff.set(spec.as, live);
    return live.port;
  }

  /** The login of a staff client: a ready-made one, else the queue's first (AC_ACCOUNT) or, for a second staff, AC_ACCOUNT_2. */
  private staffLogin(ready: ReadyCharacter | null): { account: string; password: string } | undefined {
    if (ready) return { account: ready.account, password: ready.password };
    // Latent: `done` takes a logged-out client out of `staff`, so with three staff roles, closing the second would give the next one
    // an account number still in use. No case asks for a third today; one that does needs the number remembered per `as`.
    const n = this.staff.size + 1;
    if (n === 1) return undefined;
    const account = process.env[`AC_ACCOUNT_${n}`];
    if (!account) throw new Error(`the case needs ${n} staff accounts: submit the job with --accounts ${n}`);
    const password = process.env[`AC_PASSWORD_${n}`] ?? account;
    secrets.push(password);
    return { account, password };
  }

  private async openStaff(as: string, ready: ReadyCharacter | null): Promise<Live> {
    const profile = `release-${RUN}-${as}`;
    const login = this.staffLogin(ready);
    return this.intoWorld(`the ${as} client`, profile, async (resources, worldMs, onPage) => {
      const opened = await openPlaytestSession({ port: LOCAL_PORT, attach: process.env.AC_ATTACH || undefined, host: await this.browser(), profile, character: null, chatSource: 'page', command: '@test', resources, worldMs, onPage, ...(login ? { login } : {}), urlParams: urlParams(), log: this.log });
      if (!opened.ok) {
        if (opened.noWorld) return null;
        throw new Error(`the ${as} client did not open (exit ${opened.exit})`);
      }
      const { page, agent, character } = opened.session;
      await page.waitForFunction('!!(window.__acAgent && window.__acAgent.self())', undefined, { timeout: 90_000 });
      // Developer and Admin characters carry a leading '+'. A plain staff account would make every setup command silently do nothing.
      if (!character.startsWith('+')) throw new Error(`the ${as} account entered as "${character}", which is not a staff character`);
      this.log(`${as} client in world as ${character}`);
      const port = portOver('staff', character, page, agent);
      await new ReleaseClient(port).dismissPopups();
      return { port, page };
    });
  }

  private async openReady(c: ReadyCharacter): Promise<Live> {
    const profile = `release-${RUN}-ready-${++this.seq}`;
    return this.intoWorld(`the ready-made client ${c.key}`, profile, async (resources, worldMs, onPage) => {
      const opened = await openPlaytestSession({ port: LOCAL_PORT, attach: process.env.AC_ATTACH || undefined, host: await this.browser(), profile, character: null, chatSource: 'page', command: '@test', resources, worldMs, onPage, login: { account: c.account, password: c.password }, urlParams: urlParams(), log: this.log });
      if (!opened.ok) {
        if (opened.noWorld) return null;
        throw new Error(`the ready-made client ${c.key} did not open (exit ${opened.exit})`);
      }
      const { page, agent, character } = opened.session;
      await page.waitForFunction('!!(window.__acAgent && window.__acAgent.self())', undefined, { timeout: 90_000 });
      this.log(`plain client in world as ${character} (ready-made ${c.key}, level ${c.level}${c.mule ? ', mule' : ''})`);
      const port: ClientPort = { ...portOver('plain', character, page, agent), ready: { level: c.level, mule: !!c.mule } };
      await new ReleaseClient(port).dismissPopups();
      return { port, page };
    });
  }

  /** A new account, a new character, then the daemon on that tab. */
  private async openPlain(): Promise<Live> {
    const n = ++this.seq;
    const account = `rc${letters(8)}`;
    const password = `p${randomBytes(12).toString('hex')}`;
    secrets.push(password);
    const word = letters(7);
    const name = `Relcheck ${word[0]!.toUpperCase()}${word.slice(1)}`;
    const profile = `release-${RUN}-plain-${n}`;
    return this.intoWorld(`the new plain client ${account}`, profile, async (resources, worldMs, onPage) => {
      const opened = await openPlaytestSession({ port: LOCAL_PORT, attach: process.env.AC_ATTACH || undefined, host: await this.browser(), profile, character: null, chatSource: 'page', command: '@test', resources, pageOnly: true, onPage, log: this.log });
      if (!opened.ok) throw new Error(`the plain client did not open (exit ${opened.exit})`);
      const { page, agent, readIdentity } = opened.session;
      const url = gameUrl({ params: urlParams(), env: { ...process.env, AC_ACCOUNT: account, AC_PASSWORD: password, AC_URL: undefined } });
      const refused = shardTargetProblem([{ label: 'login URL', value: url }]);
      if (refused) throw new Error(refused);
      // An account with no character opens character creation by itself (URL login); the wait fills it in.
      const make = createCharacterIfNeeded(name);
      const boot = await bootPage({
        goto: async () => { await page.goto(url, { waitUntil: 'domcontentloaded' }); },
        readIdentity,
        importFiles: () => importDreamWeaveFilesIfRequested(page, { attached: !!process.env.AC_ATTACH }),
        inWorld: async () => {
          if (await isTrue(page, IN_WORLD_JS)) return true;
          await make(page);
          return false;
        },
        log: this.log,
      }, worldMs);
      if (boot) {
        if (neverInWorld(boot.message)) return null;
        throw new Error(`a new plain character never entered the world: ${redact(boot.message)}`);
      }
      await page.waitForFunction('!!(window.__acAgent && window.__acAgent.self())', undefined, { timeout: 60_000 });
      const self = await page.evaluate<string>('window.__acAgent.self().name');
      await startDaemon({ profile, attach: (await this.browser()).cdp, attachCharacter: self, timeoutMs: 120_000 });
      const port = portOver('plain', self, page, agent);
      // A new character starts in the Training Academy with a welcome popup, which would be taken for the next dialog.
      await page.waitForTimeout(3000);
      await new ReleaseClient(port).dismissPopups();
      this.log(`plain client in world as ${self} (new account ${account})`);
      return { port, page };
    });
  }

  async done(port: ClientPort): Promise<void> {
    // A staff tab serves the next case too, unless its character was logged out.
    if (port.role === 'staff' && !port.gone) return;
    for (const [as, l] of this.staff) if (l.port === port) this.staff.delete(as);
    for (const l of this.open_) {
      if (l.port !== port) continue;
      // Log out before the tab goes, so the character is not left in the world.
      await l.page.evaluate('window.__acAgent.logout()').catch(() => undefined);
      await l.resources.close(l.profile);
      this.open_.delete(l);
    }
  }

  async close(): Promise<void> {
    // The first opened session holds the Vite server, so it goes last.
    for (const l of [...this.open_].reverse()) await l.resources.close(l.profile);
    this.open_.clear();
    await this.root.closeShared();
  }

  /** A screenshot and the chat tail of every client of a case that did not pass. */
  async evidence(dir: string, ports: ClientPort[]): Promise<string[]> {
    const files: string[] = [];
    for (const [i, p] of ports.entries()) {
      const shot = join(dir, `${i}-${p.role}.png`);
      await p.screenshot(shot).then(() => files.push(shot)).catch(() => undefined);
      const chat = join(dir, `${i}-${p.role}-chat.txt`);
      await p.linesSince(0).then((lines) => { writeFileSync(chat, `${redact(lines.slice(-80).join('\n'))}\n`); files.push(chat); }).catch(() => undefined);
    }
    return files;
  }
}

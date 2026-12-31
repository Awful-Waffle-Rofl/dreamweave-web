/**
 * Release check: the live side. One browser, one Vite dev server (the agent TEST build of this worktree, no-draw mode) and one tab per
 * character, built from the playtest session pieces (openBrowserHost, openPlaytestSession, bootPage, makeAgentPort).
 * The staff character is the queue's account (AC_ACCOUNT). A plain character is a NEW account and character each time: the local server
 * creates an account on its first login, the password is made here and never printed or written down.
 */
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from 'playwright';
import { startDaemon } from '../../ac-agent/client.ts';
import { drawOneFrame } from '../../lib/draw-one-frame.ts';
import { createCharacterIfNeeded, gameUrl, importDreamWeaveFilesIfRequested, IN_WORLD_JS, isTrue, redactSecrets, withParams } from '../../lib/game-session.ts';
import { bootPage, shardTargetProblem } from '../phase0-gate-lib.ts';
import { openBrowserHost, openPlaytestSession, playtestUrlParams, SessionResources, type BrowserHost } from '../session.ts';
import type { ClientPort, ClientProvider, Dialog, Item, Role, Self } from './lib.ts';

const VITE_PORT = 3251;
const secrets: string[] = [];

/** Text with every password this run knows of masked. */
export const redact = (text: string): string => secrets.reduce((t, s) => t.split(s).join('***'), redactSecrets(text));

const letters = (n: number): string => Array.from(randomBytes(n), (b) => String.fromCharCode(97 + (b % 26))).join('');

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

export class LiveProvider implements ClientProvider {
  private readonly root = new SessionResources();
  private host: BrowserHost | null = null;
  private staff: Live | null = null;
  private readonly open_ = new Set<Live>();
  private seq = 0;

  constructor(private readonly log: (line: string) => void) {}

  private async browser(): Promise<BrowserHost> {
    this.host ??= await openBrowserHost({ attach: process.env.AC_ATTACH || undefined, resources: this.root, viewport: { width: 1280, height: 720 } });
    return this.host;
  }

  async open(role: Role): Promise<ClientPort> {
    if (role === 'staff' && this.staff) return this.staff.port;
    const live = role === 'staff' ? await this.openStaff() : await this.openPlain();
    this.open_.add(live);
    if (role === 'staff') this.staff = live;
    return live.port;
  }

  private async openStaff(): Promise<Live> {
    const profile = 'release-staff';
    const resources = new SessionResources();
    this.open_.add({ resources, profile } as Live);
    const opened = await openPlaytestSession({ port: VITE_PORT, attach: process.env.AC_ATTACH || undefined, host: await this.browser(), profile, character: null, chatSource: 'page', command: '@test', resources, urlParams: playtestUrlParams(2, null), log: this.log });
    if (!opened.ok) throw new Error(`the staff client did not open (exit ${opened.exit})`);
    const { page, agent, character } = opened.session;
    await page.waitForFunction('!!(window.__acAgent && window.__acAgent.self())', undefined, { timeout: 90_000 });
    // Developer and Admin characters carry a leading '+'. A plain staff account would make every setup command silently do nothing.
    if (!character.startsWith('+')) throw new Error(`the staff account entered as "${character}", which is not a staff character`);
    this.log(`staff client in world as ${character}`);
    return { port: portOver('staff', character, page, agent), page, resources, profile };
  }

  /** A new account, a new character, then the daemon on that tab. */
  private async openPlain(): Promise<Live> {
    // Vite is served by the first open: a plain client therefore needs the staff one first (every case with a plain client also has staff).
    if (!process.env.AC_BASE) await this.open('staff');
    const n = ++this.seq;
    const account = `rc${letters(8)}`;
    const password = `p${randomBytes(12).toString('hex')}`;
    secrets.push(password);
    const word = letters(7);
    const name = `Relcheck ${word[0]!.toUpperCase()}${word.slice(1)}`;
    const profile = `release-plain-${n}`;
    const resources = new SessionResources();
    this.open_.add({ resources, profile } as Live);
    const opened = await openPlaytestSession({ port: VITE_PORT, attach: process.env.AC_ATTACH || undefined, host: await this.browser(), profile, character: null, chatSource: 'page', command: '@test', resources, pageOnly: true, log: this.log });
    if (!opened.ok) throw new Error(`the plain client did not open (exit ${opened.exit})`);
    const { page, agent, readIdentity } = opened.session;
    const url = withParams(gameUrl({ params: playtestUrlParams(2, null), env: { ...process.env, AC_ACCOUNT: account, AC_PASSWORD: password, AC_URL: undefined } }), [['autoenter', 'false']]);
    const refused = shardTargetProblem([{ label: 'login URL', value: url }]);
    if (refused) throw new Error(refused);
    const make = createCharacterIfNeeded(name);
    let asked = false;
    const boot = await bootPage({
      goto: async () => { await page.goto(url, { waitUntil: 'domcontentloaded' }); },
      readIdentity,
      importFiles: () => importDreamWeaveFilesIfRequested(page, { attached: !!process.env.AC_ATTACH }),
      inWorld: async () => {
        if (await isTrue(page, IN_WORLD_JS)) return true;
        if (!asked && await isTrue(page, '!!(window.__ac && window.__ac.gameUI)')) {
          await page.waitForTimeout(5000);
          await page.evaluate('window.__ac.gameUI.showCharacterCreate()').catch(() => undefined);
          asked = true;
        }
        await make(page);
        return false;
      },
      log: this.log,
    }, 150_000);
    if (boot) throw new Error(`a new plain character never entered the world: ${redact(boot.message)}`);
    await page.waitForFunction('!!(window.__acAgent && window.__acAgent.self())', undefined, { timeout: 60_000 });
    const self = await page.evaluate<string>('window.__acAgent.self().name');
    await startDaemon({ profile, attach: (await this.browser()).cdp, attachCharacter: self, timeoutMs: 120_000 });
    this.log(`plain client in world as ${self} (new account ${account})`);
    return { port: portOver('plain', self, page, agent), page, resources, profile };
  }

  async done(port: ClientPort): Promise<void> {
    if (port.role === 'staff') return;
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

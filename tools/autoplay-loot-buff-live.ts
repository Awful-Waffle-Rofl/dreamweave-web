/**
 * Live check of auto-play's Buff and Loot switches (docs/superpowers/specs/2026-12-26-autoplay-loot-buff-design.md,
 * "Verification: Live check"). For each case it puts a staff character in the needed state with server commands, sets the
 * panel by clicking its DOM, runs auto-play, records the page twice a second as JSON lines and judges the recording
 * (tools/lib/autoplay-loot-buff-live-lib.ts). LOCAL and SIM shards only.
 *
 * Usage: npx tsx tools/autoplay-loot-buff-live.ts --case <1..7|<n>-<variant>, comma separated|all|prove> [--character <name>] [--timeout-s <n per case>] [--out <dir>] [--port <vite port>] [--spot "<cell> <x> <y> <z>"] [--fresh] [--dry-run]
 *        npx tsx tools/autoplay-loot-buff-live.ts --judge <recording.jsonl or folder>: judge saved recordings again; no page, no server.
 *   Under the queue: sim submit --class batch --no-page --pull verification/autoplay-loot-buff ... -- npx tsx tools/autoplay-loot-buff-live.ts --case all
 *   --case prove: a weapon / wand swap and a loot, both done by hand, recorded and computed the same way (checks the recorder itself).
 *   --spot: another place for every case, so two runs at once do not smite each other's monsters.
 *   --fresh: make a level 1 character on the granted account, run on it, delete it again.
 *   --dry-run: print each case's setup; no page, no server.
 * Env: AC_ACCOUNT / AC_PASSWORD / AC_BRIDGE, AC_ATTACH (the grant's browser), AC_DW_FILES_DIR (tools/lib/game-session.ts).
 * Exit: 0 every case passed | 1 a case failed | 2 usage or setup | 3 not the agent TEST build | 4 no FAIL, some INVALID.
 *
 * The character is left as the last case set it (level 275, god mode off, a test spellbook and pack): each run sets up its own.
 */
import { randomBytes } from 'node:crypto';
import { appendFileSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ConsoleMessage, Page } from 'playwright';
import { HOVER_MARK, newLines, PAID_BUFFS, parseRecording, poolCharacter, SHORT_BUFF, utlText, verdict, type Header } from './lib/autoplay-loot-buff-live-lib.ts';
import { AT_CHAR_SELECT_JS, createCharacterIfNeeded, gameUrl, importDreamWeaveFilesIfRequested, IN_WORLD_JS, isTrue, REPO, withParams } from './lib/game-session.ts';
import { runLive } from './lib/perf-preflight.ts';
import { bootPage, shardTargetProblem } from './playtest/phase0-gate-lib.ts';
import { utcStamp } from './playtest/runner-core.ts';
import { openPlaytestSession, SessionResources } from './playtest/session.ts';

// Work spots away from players: a portal destination on an island with no placed objects and no encounters, and an apartment hall (no monsters).
const OUTDOOR = '0x1048001D 85.3 108.1 12.0';
const DUNGEON = '0x56500140 40 -70 0';

const WCID = {
  mace: 331, buckler: 44, trainingWand: 12748, voidStaff: 46397, bow: 307, arrow: 300, pyreal: 273, ring: 297, lugianAxe: 540,
  leadScarab: 691, taper: 20631, fociCreature: 15268, fociLife: 15270, fociWar: 15271, drudge: 7, drudgeStill: 19257,
  /** Level 50, 94 health: lives through a few blows and hits a level 275 character without killing it. */
  drudgeStalker: 1609,
} as const;

/** Level 1 self buffs of the three schools (SpellId names). Enough to show a round; the planner takes what is known. */
const BUFFS = ['StrengthSelf1', 'EnduranceSelf1', 'CoordinationSelf1', 'FocusSelf1', 'WillpowerSelf1', 'ArmorSelf1', 'InvulnerabilitySelf1',
  'BladeProtectionSelf1', 'BloodDrinkerSelf1', 'HeartSeekerSelf1', 'Impenetrability1', 'CreatureEnchantmentMasterySelf1', 'LifeMagicMasterySelf1'];

interface Gear { wcid: number; n?: number; wield?: boolean }
interface CaseSpec {
  case: number; variant: string; what: string;
  gear: Gear[]; spells: string[]; components: boolean; spot: string;
  panel: { attack: boolean; nav: boolean; buff: boolean; loot: boolean };
  filter: Header['filter']; reach: 'range' | 'area' | 'walk';
  /** Monsters made just before the run starts. */
  spawn: number;
  /** Heal Self VI's id: a healing spell the client lists and the server no longer knows, with health low enough to want it. */
  forgotten?: number;
}

const base = { spells: [] as string[], components: false, spot: OUTDOOR, filter: 'starter' as const, reach: 'range' as const, spawn: 0 };
const melee: Gear[] = [{ wcid: WCID.mace, wield: true }, { wcid: WCID.buckler, wield: true }, { wcid: WCID.trainingWand }];
const lootOnly = { attack: true, nav: false, buff: false, loot: true };
const buffOn = { attack: true, nav: false, buff: true, loot: true };

export const CASES: CaseSpec[] = [
  { ...base, case: 1, variant: 'clean', what: 'melee, wand in the pack, shield, no buffs', gear: melee, spells: BUFFS, panel: buffOn },
  { ...base, case: 1, variant: 'attacked', what: 'the same, a monster made to attack in the middle of the round', gear: melee, spells: BUFFS, panel: buffOn },
  { ...base, case: 1, variant: 'forgotten', what: 'the same, health low, and the client lists a heal the server has forgotten', gear: melee, spells: BUFFS, panel: buffOn, forgotten: 1161 },
  { ...base, case: 2, variant: 'patrol', what: 'archer on an outdoor patrol; five drudges inside the radius, one kill 60 m out', gear: [{ wcid: WCID.bow, wield: true }, { wcid: WCID.arrow, n: 250, wield: true }], panel: { attack: true, nav: true, buff: false, loot: true }, reach: 'area', spawn: 5 },
  { ...base, case: 3, variant: 'dungeon', what: 'caster in a dungeon, Attack and Nav', gear: [{ wcid: WCID.trainingWand, wield: true }, { wcid: WCID.fociWar }, { wcid: WCID.leadScarab, n: 50 }, { wcid: WCID.taper, n: 100 }], spells: ['FlameBolt1', 'ForceBolt1'], components: true, spot: DUNGEON, panel: { attack: true, nav: true, buff: false, loot: true }, reach: 'walk', spawn: 3 },
  { ...base, case: 4, variant: 'short-components', what: 'three low buffs known, no life focus: Armor is short of components whatever burns', gear: [{ wcid: WCID.mace, wield: true }, { wcid: WCID.trainingWand }, { wcid: WCID.fociCreature }, { wcid: WCID.leadScarab, n: 10 }, { wcid: WCID.taper, n: 20 }], spells: ['StrengthSelf1', 'ArmorSelf1', 'InvulnerabilitySelf1'], components: true, panel: buffOn },
  { ...base, case: 5, variant: 'no-wand', what: 'no wand at all', gear: [{ wcid: WCID.mace, wield: true }], spells: BUFFS, panel: buffOn, spawn: 3 },
  { ...base, case: 5, variant: 'unwieldable', what: 'only a wand that needs Void Magic, which is untrained', gear: [{ wcid: WCID.mace, wield: true }, { wcid: WCID.voidStaff }], spells: BUFFS, panel: buffOn, spawn: 3 },
  { ...base, case: 6, variant: 'pack', what: 'three free pack slots, then room made', gear: [{ wcid: WCID.mace, wield: true }], panel: lootOnly, spawn: 4 },
  { ...base, case: 6, variant: 'burden', what: 'over 100% burden, then lightened', gear: [{ wcid: WCID.mace, wield: true }], panel: lootOnly, spawn: 3 },
  { ...base, case: 7, variant: 'utl', what: 'a loaded .utl: an item-id rule and a buffed-weapon rule', gear: [{ wcid: WCID.mace, wield: true }], panel: lootOnly, filter: 'utl', spawn: 10 },
];

export function describeCase(c: CaseSpec): string {
  return [`case ${c.case} (${c.variant}): ${c.what}`,
    `  spot @teleloc ${c.spot}; components ${c.components ? 'required' : 'not required'}`,
    `  pack: ${c.gear.map((g) => `@ci ${g.wcid}${g.n ? ` ${g.n}` : ''}${g.wield ? ' (wielded)' : ''}`).join(', ')}`,
    `  spells: ${c.spells.join(', ') || 'none'}; monsters made: ${c.spawn}`,
    `  panel: Attack ${c.panel.attack}, Nav ${c.panel.nav}, Buff ${c.panel.buff}, Loot ${c.panel.loot}, filter ${c.filter}`].join('\n');
}

// -- page side --

/** One sample, the chat since `since` and the pack's stacks. Reads only; observe consumes the agent's chat, which nobody else reads here. */
const SAMPLE_JS = `(since) => {
  const a = window.__acAgent, o = a.observe({ radius: 80, max: 80 }), me = o.me, inv = a.inventory();
  if (!me) return null;
  const kind = (i) => (i.itemType & 0x8000) ? 'wand' : (i.itemType & 0x1) ? 'melee' : (i.itemType & 0x100) ? 'missile' : 'other';
  const worn = inv.filter((i) => i.where === 'equipped');
  const main = worn.find((i) => /MeleeWeapon|MissileWeapon|Held|TwoHanded/.test(i.slot || ''));
  const off = worn.find((i) => /(^|\\+)Shield/.test(i.slot || ''));
  const burden = /^(\\d+)%/.exec(me.burden || '');
  const rad = (d) => d * Math.PI / 180;
  const events = a.events(since), status = a.dwAutoplayStatus(), eng = a.routineStatus(), cur = window.acDebug.cursorState();
  return {
    // The engine's own word: what it is doing, its log, the client's mode beside the server's, what the client still waits for.
    eng: { acting: eng.acting, running: eng.running, paused: eng.paused, held: eng.heldFor || null, client: me.combatMode, server: me.serverMode || null, busy: cur.busy, teleport: cur.teleport },
    log: eng.last,
    other: events.filter((e) => e.type !== 'chat' && e.type !== 'effects').map((e) => e.type + ': ' + e.text),
    s: {
      main: main ? { guid: main.guid, name: main.name, kind: kind(main) } : null,
      off: off ? { guid: off.guid, name: off.name, kind: 'shield' } : null,
      mode: me.serverMode || me.combatMode,
      hp: [me.health.cur, me.health.max], st: [me.stamina.cur, me.stamina.max], mp: [me.mana.cur, me.mana.max],
      pos: [me.pos.x, me.pos.y, me.pos.z], cell: me.cell,
      open: a.dwOpenContainer(),
      casters: inv.filter((i) => i.itemType & 0x8000).map((i) => i.guid),
      dead: !!me.dead,
      buffs: (o.buffs || []).map((b) => [b.name, Math.round(b.remaining)]),
      free: me.packSlots ? me.packSlots.free : -1, burden: burden ? Number(burden[1]) : -1,
      status: status.length ? status : ['Auto-play is off.'],
      mon: o.nearby.filter((x) => x.kind === 'monster' && !x.dying).map((x) => ({ guid: x.guid, name: x.name, d: Math.round(x.dist * 10) / 10, attacking: !!(x.attackingYou > 0 || (x.comingAtYou && !x.comingAtYouStuck)) })),
      cor: o.nearby.filter((x) => x.kind === 'corpse').map((x) => ({ guid: x.guid, name: x.name, d: Math.round(x.dist * 10) / 10, x: me.pos.x + x.dist * Math.sin(rad(x.bearing)), y: me.pos.y + x.dist * Math.cos(rad(x.bearing)) })),
    },
    inv: inv.map((i) => [i.guid, i.wcid || 0, i.name, i.stack || 1]),
    chat: events.filter((e) => e.type === 'chat').map((e) => e.text),
    seq: events.length ? events[events.length - 1].seq : since,
  };
}`;

interface Raw { eng: Record<string, unknown>; log: string[]; other: string[]; s: Record<string, any>; inv: Array<[number, number, string, number]>; chat: string[]; seq: number }

class Recorder {
  private seq = 0;
  private held = new Map<number, number>();
  private t0 = Date.now();
  last: Record<string, any> | null = null;
  private logged: string[] = [];
  private eng = '';
  constructor(private readonly page: Page, readonly file: string) {
    writeFileSync(file, '');
    // What the samples cannot show of a run that stands still: a cast the client did not send, an error, a frame that threw.
    page.on('console', this.onConsole);
    page.on('pageerror', this.onPageError);
  }
  private readonly onConsole = (m: ConsoleMessage): void => { const text = m.text(); if (/^\[AC\] Cast/.test(text) || m.type() === 'error') this.write({ k: 'r', t: this.now(), text: text.slice(0, 600) }); };
  private readonly onPageError = (e: Error): void => this.write({ k: 'r', t: this.now(), text: `pageerror ${String(e.stack ?? e).slice(0, 900)}` });
  /** Stops listening: the next case records into its own file. */
  close(): void { this.page.off('console', this.onConsole); this.page.off('pageerror', this.onPageError); }
  private write(o: unknown): void { appendFileSync(this.file, `${JSON.stringify(o)}\n`); }
  now(): number { return Date.now() - this.t0; }
  async start(header: Header): Promise<void> {
    this.write(header);
    const r = await this.page.evaluate(`(${SAMPLE_JS})(0)`) as Raw;
    this.seq = r.seq;
    this.held = new Map(r.inv.map((i) => [i[0], i[3]]));
    this.logged = r.log;
    this.t0 = Date.now();
  }
  mark(what: string): void { this.write({ k: 'm', t: this.now(), what }); console.log(`  [mark] ${what} at ${Math.round(this.now() / 1000)} s`); }
  async take(): Promise<Record<string, any> | null> {
    const r = await this.page.evaluate(`(${SAMPLE_JS})(${this.seq})`) as Raw | null;
    if (!r) return null;
    const t = this.now();
    this.seq = r.seq;
    for (const text of r.chat) this.write({ k: 'c', t, text });
    for (const text of r.other) this.write({ k: 'r', t, text: `event ${text}`.slice(0, 300) });
    // The engine's log, each line once (its last 12 lines overlap from sample to sample), and its state whenever that changes.
    for (const text of newLines(this.logged, r.log)) this.write({ k: 'r', t, text: `engine ${text}`.slice(0, 600) });
    this.logged = r.log;
    const eng = JSON.stringify(r.eng);
    if (eng !== this.eng) { this.eng = eng; this.write({ k: 'r', t, text: `state ${eng}` }); }
    for (const [guid, wcid, name, stack] of r.inv) {
      const had = this.held.get(guid);
      if (had === undefined || stack > had) this.write({ k: 'g', t, guid, wcid, name, n: stack - (had ?? 0) });
      this.held.set(guid, stack);
    }
    this.write({ k: 's', t, ...r.s });
    this.last = r.s;
    return r.s;
  }
  /** Sample every 400 ms until `ms` passes or `done` says so; `each` may script the case. */
  async run(ms: number, each?: (s: Record<string, any>, t: number) => Promise<boolean | void>): Promise<void> {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const began = Date.now();
      const s = await this.take();
      if (s && each && await each(s, this.now()) === true) return;
      await this.page.waitForTimeout(Math.max(0, 400 - (Date.now() - began)));
    }
  }
}

/** Server commands and hand actions. */
class Hands {
  /** Class id to guid of what `pack` made: a worn item's row carries no class id. */
  made = new Map<number, number>();
  constructor(private readonly page: Page) {}
  js<T>(code: string): Promise<T> { return this.page.evaluate(code) as Promise<T>; }
  async say(line: string, ms = 600): Promise<void> {
    await this.page.evaluate((t) => (window as unknown as { acDebug: { sendChat(s: string): void } }).acDebug.sendChat(t), line);
    await this.page.waitForTimeout(ms);
  }
  /** Selects `guid` and smites it in one page task, so auto-play cannot retarget between the two (ACE smites the health-queried object). */
  async smite(guid: number): Promise<void> {
    await this.page.evaluate((g) => {
      const w = window as unknown as { __acAgent: { select(g: number): unknown }; acDebug: { sendChat(s: string): void } };
      w.__acAgent.select(g); w.acDebug.sendChat('@smite');
    }, guid);
    await this.wait(300);
  }
  wait(ms: number): Promise<void> { return this.page.waitForTimeout(ms); }
  inventory(): Promise<Array<{ guid: number; name: string; wcid?: number; where: string; slot?: string; itemType?: number; stack?: number }>> { return this.js('window.__acAgent.inventory()'); }
  level(): Promise<number> { return this.js('window.__acAgent.self().level'); }
  free(): Promise<number> { return this.js('window.__acAgent.self().packSlots.free'); }
  burden(): Promise<number> { return this.js("Number((/^(\\d+)%/.exec(window.__acAgent.self().burden || '') || [0, -1])[1])"); }
  async act(method: string, ...args: unknown[]): Promise<{ ok?: boolean; message?: string }> {
    return this.page.evaluate(([m, a]) => (window as any).__acAgent[m as string](...(a as unknown[])), [method, args] as const);
  }
  /**
   * Appraise, then @delete (ACE deletes the last appraised object). Both in one page task: a running auto-play appraises
   * loot, and an appraisal of its own in between would have @delete take that item instead.
   */
  async destroy(guid: number): Promise<void> {
    await this.js(`(() => { window.__acAgent.appraise(${guid}).catch(() => {}); window.acDebug.sendChat('@delete'); return true; })()`);
    await this.wait(300);
  }

  /**
   * A new login shows the client what two commands change only on the server: the vitals `character` has just raised, and
   * the spells `spellbook` removed (@removespell sends the client nothing, and it would go on casting them).
   */
  async relog(force = false): Promise<void> {
    if (!force && await this.js<number>('window.__acAgent.self().health.max') >= 100) return;
    await this.page.reload({ waitUntil: 'domcontentloaded' });
    await this.page.waitForFunction(`${IN_WORLD_JS} && !!(window.__acAgent && window.__acAgent.self() && document.querySelector('.dwap-more'))`, undefined, { timeout: 90_000 });
    await this.wait(4000);
  }

  /** Mortal, level 275, the three buff schools and War trained, XP spent, no enchantments. */
  async character(): Promise<void> {
    const from = await this.js<number>('window.__acAgent.events().length ? window.__acAgent.events().at(-1).seq : 0');
    await this.say('@ungod', 2500);
    if (await this.level() < 275) await this.say('@grantxp 191226310247', 2500);
    for (const skill of ['Life Magic', 'Creature Enchantment', 'Item Enchantment', 'War Magic']) await this.act('trainSkill', skill).catch(() => undefined);
    await this.say('@spendallxp', 3000);
    await this.say('@dispel', 800);
    const said = await this.js<string[]>(`window.__acAgent.events(${from}).filter((e) => e.type === 'chat' && !/Audit|Portal/.test(e.text)).map((e) => e.text).slice(0, 14)`);
    const me = await this.js<string>("(() => { const m = window.__acAgent.self(); return `level ${m.level}, health ${m.health.max}, mana ${m.mana.max}, unassigned XP ${m.xp ? m.xp.unassigned : '?'}`; })()");
    console.log(`  character: ${me}; server said: ${said.join(' | ').slice(0, 900)}`);
  }

  async spellbook(names: string[]): Promise<void> {
    const known = await this.js<Array<{ id: number }>>('window.__acAgent.spells()');
    for (const s of known.slice(0, 400)) await this.say(`@removespell ${s.id}`, 60);
    for (const n of names) await this.say(`@addspell ${n}`, 120);
    await this.wait(800);
    if (known.length) await this.relog(true);
  }

  /** Unwield the hands, delete every carried item that is not worn clothing, create and wield `gear`. */
  async pack(gear: Gear[]): Promise<void> {
    await this.say('@ungod', 200);
    for (const i of await this.inventory()) if (i.where === 'equipped' && /Weapon|Held|Shield|TwoHanded|Ammo/.test(i.slot ?? '')) { await this.act('unequip', i.guid).catch(() => undefined); await this.wait(900); }
    for (const i of await this.inventory()) if (i.where !== 'equipped') await this.destroy(i.guid);
    this.made.clear();
    for (const g of gear) await this.say(`@ci ${g.wcid}${g.n ? ` ${g.n}` : ''}`, 700);
    for (const i of await this.inventory()) if (i.wcid && i.where !== 'equipped') this.made.set(i.wcid, i.guid);
    for (const g of gear.filter((x) => x.wield)) {
      const item = this.made.get(g.wcid);
      if (item !== undefined) { const r = await this.act('equip', item).catch((e) => ({ ok: false, message: String(e) })); await this.wait(1500); if (!r.ok) console.log(`  equip ${g.wcid}: ${r.message}`); }
    }
  }

  // -- the panel, clicked as a player clicks it --

  /** Staff characters are not attackable; `on` lets monsters go for the character. True when the server said so. */
  async attackable(on: boolean): Promise<boolean> {
    const from = await this.js<number>('window.__acAgent.events().length ? window.__acAgent.events().at(-1).seq : 0');
    await this.say(`@attackable ${on ? 'on' : 'off'}`, 1000);
    const want = on ? 'Monsters will attack you normally' : 'only attack you if provoked';
    return this.js<boolean>(`window.__acAgent.events(${from}).some((e) => e.type === 'chat' && e.text.includes(${JSON.stringify(want)}))`);
  }

  async running(): Promise<boolean> { return this.page.evaluate(() => document.querySelector('.dwap-auto')?.parentElement?.parentElement?.classList.contains('dwap-on') === true || document.querySelector('.dwap-auto')?.getAttribute('aria-pressed') === 'true'); }
  async openTray(): Promise<void> {
    if (await this.page.getAttribute('.dwap-more', 'aria-expanded') !== 'true') await this.page.click('.dwap-more');
  }
  async panel(p: CaseSpec['panel']): Promise<boolean> {
    await this.openTray();
    let ok = true;
    for (const [cls, want] of [['dwap-fight', p.attack], ['dwap-patrol', p.nav], ['dwap-buff', p.buff], ['dwap-loot', p.loot]] as const) {
      if ((await this.page.getAttribute(`.${cls}`, 'aria-checked') === 'true') !== want) await this.page.click(`.${cls}`);
      ok &&= (await this.page.getAttribute(`.${cls}`, 'aria-checked') === 'true') === want;
    }
    return ok;
  }
  /** Picks Starter, or loads `utl` through the panel's "Load a file..." entry. Returns the filter in force and the list's text. */
  async filter(utl: string | null): Promise<string> {
    await this.openTray();
    if (await this.page.getAttribute('.dwap-filter-btn', 'aria-expanded') !== 'true') await this.page.click('.dwap-filter-btn');
    if (utl === null) await this.page.click('.dwap-filter-opt >> text=Starter');
    else {
      const chooser = this.page.waitForEvent('filechooser', { timeout: 15_000 });
      await this.page.click('.dwap-filter-load');
      await (await chooser).setFiles({ name: 'live-check.utl', mimeType: 'text/plain', buffer: Buffer.from(utl, 'latin1') });
    }
    await this.wait(1000);
    // The list closed again: it stays open after a pick.
    const row = `${await this.page.getAttribute('.dwap-filter-btn', 'aria-label')} | ${await this.page.textContent('.dwap-filter')}`;
    await this.page.click('.dwap-filter-btn');
    return row;
  }
  /** The Loot icon's hover text with the real pointer on it, and a picture of the panel; the pointer is taken away again. */
  async lootHover(png: string): Promise<string> {
    await this.openTray();
    await this.page.hover('.dwap-loot');
    const title = await this.page.getAttribute('.dwap-loot', 'title') ?? '';
    const box = await this.page.locator('#dw-autoplay-hud').boundingBox();
    if (box) await this.page.screenshot({ path: png, clip: { x: Math.max(0, box.x - 10), y: Math.max(0, box.y - 10), width: 420, height: 240 } });
    await this.page.mouse.move(640, 400);
    return title;
  }
  async master(on: boolean): Promise<void> {
    if (await this.running() !== on) await this.page.click('.dwap-auto');
  }
}

async function spawn(h: Hands, wcid: number, n: number): Promise<void> {
  for (let i = 0; i < n; i++) await h.say(`@create ${wcid}`, 500);
}

async function runCase(page: Page, c: CaseSpec, outDir: string, timeoutMs: number): Promise<{ file: string; verdict: string; why: string[] }> {
  const h = new Hands(page);
  console.log(describeCase(c));
  const holds: Record<string, boolean> = {};

  await h.master(false);
  await h.say(`@teleloc ${c.spot}`, 7000);
  await h.say('@smite all', 800);
  await h.character();
  await h.relog();
  await h.spellbook(c.spells);
  await h.pack(c.gear);
  await h.say(`@requirecomps ${c.components ? 'on' : 'off'}`, 800);

  if (c.case === 6 && c.variant === 'pack') {
    for (let i = 0; i < 140 && await h.free() > 3; i++) await h.say(`@ci ${WCID.ring}`, 120);
    await h.wait(1000);
    holds['three free pack slots'] = await h.free() <= 3;
  }
  if (c.case === 6 && c.variant === 'burden') {
    for (let i = 0; i < 100 && await h.burden() < 100; i++) await h.say(`@ci ${WCID.lugianAxe}`, 350);
    holds['burden at 100% or more'] = await h.burden() >= 100;
  }
  await h.say('@dispel', 1000);
  // Full vitals: an earlier run leaves the character short of the mana a buff round takes. @heal heals the last appraised
  // creature, and `destroy` leaves a deleted item as that, so appraise yourself first.
  await h.js('window.__acAgent.appraise(window.__acAgent.self().guid)').catch(() => undefined);
  await h.wait(500);
  await h.say('@heal', 800);
  if (c.forgotten) {
    // @addspell tells the client, @removespell does not: the client still lists a heal the server no longer knows.
    await h.say(`@addspell ${c.forgotten}`, 1000);
    await h.say(`@removespell ${c.forgotten}`, 800);
    await h.say('@setvital health 30', 1000);
    holds['the client still lists the forgotten spell'] = await h.js<boolean>(`window.__acAgent.spells('', 1000).some((s) => s.id === ${c.forgotten})`);
  }

  if (c.variant === 'short-components') {
    // The client's own cast pre-check, after @requirecomps on has reached it.
    const short = (name: string): Promise<boolean | null> => h.js(`(() => { const s = window.__acAgent.spells('', 1000).find((x) => x.name === ${JSON.stringify(name)}); return s ? window.__acAgent.dwSpellShort(s.id) : null; })()`);
    holds[`the client counts ${SHORT_BUFF} short of components`] = await short(SHORT_BUFF) === true;
    for (const name of PAID_BUFFS) holds[`the client can pay for ${name}`] = await short(name) === false;
  }

  holds['monsters can attack (@attackable on)'] = await h.attackable(true);
  holds['the panel switches took'] = await h.panel(c.panel);
  if (c.filter === 'utl') {
    const row = await h.filter(utlText());
    console.log(`  filter row: ${row}`);
    holds['the .utl filter loaded'] = row.includes('live-check') && !/can't|not a|damaged|no loot rules/i.test(row);
  } else if (c.panel.loot) await h.filter(null);

  const inv = await h.inventory();
  for (const g of c.gear) holds[`${g.wcid} ${g.wield ? 'wielded' : 'carried'}`] = inv.some((i) => i.guid === h.made.get(g.wcid) && (!g.wield || i.where === 'equipped'));
  const hp = await h.js<number>('window.__acAgent.self().health.max');
  holds['god mode off'] = hp < 20_000;
  holds['the character is raised'] = hp >= 100;
  holds['the spellbook is the case\'s own'] = (await h.js<unknown[]>('window.__acAgent.spells()')).length === c.spells.length + (c.forgotten ? 1 : 0);
  holds['no enchantments up'] = (await h.js<number>('(window.__acAgent.observe({radius:1,max:1}).buffs || []).length')) === 0;

  const pos = await h.js<{ x: number; y: number }>('window.__acAgent.self().pos');
  const reach: Header['reach'] = c.reach === 'area' ? { kind: 'area', meters: 40, x: pos.x, y: pos.y } : { kind: c.reach, meters: c.reach === 'walk' ? 25 : 9.1 };
  // Case 2: a still drudge 60 m out, to be killed during the run (its corpse must be left alone).
  let farGuid = 0;
  if (c.case === 2) {
    await h.say('@teledist 60', 4000);
    await spawn(h, WCID.drudgeStill, 1);
    farGuid = await h.js<number>("(window.__acAgent.observe({radius:15,max:40,filter:'monster'}).nearby[0] || {guid:0}).guid");
    await h.say(`@teleloc ${c.spot}`, 7000);
    holds['far monster made'] = farGuid !== 0;
  }
  const file = join(outDir, `case${c.case}-${c.variant}.jsonl`);
  const rec = new Recorder(page, file);
  const kits = (await h.inventory()).filter((i) => /healing kit/i.test(i.name)).length;
  const unusable = c.variant === 'unwieldable' ? [h.made.get(WCID.voidStaff) ?? 0] : [];
  await rec.start({ k: 'h', case: c.case, variant: c.variant, holds, reach, filter: c.panel.loot ? c.filter : 'none', kits, unusable, ...(c.case === 1 ? { buffs: c.spells.length } : {}) });
  await rec.take();
  await spawn(h, WCID.drudge, c.spawn);
  await h.master(true);
  rec.mark('run-start');
  const started = rec.now();

  let sent = false, hovered = false, room = 0, quietSince = 0, madeAt = 0, waves = c.spawn > 0 ? 1 : 0;
  await rec.run(timeoutMs, async (s, now) => {
    const t = now - started;
    if (c.case === 1 && c.variant === 'attacked' && !sent && s.main?.kind === 'wand') { sent = true; rec.mark('attack-sent'); await spawn(h, WCID.drudgeStalker, 2); }
    // The hall's walls can stand between the character and what was made: make one more in front of it while nothing is near.
    if (c.case === 3 && t - madeAt > 15_000 && !s.open && !s.cor.length && !s.mon.some((m: { d: number }) => m.d < 6)) { madeAt = t; await spawn(h, WCID.drudge, 1); }
    if (farGuid && !sent && t > 8000) { sent = true; rec.mark('far-kill'); await h.smite(farGuid); }
    // Cases that fight need something to fight after the buffs: one wave once the first round is over.
    if ((c.case === 1 || c.case === 4) && waves === 0 && t > 45_000) { waves = 1; await spawn(h, WCID.drudge, 2); }
    if (c.case === 6 && !room && !hovered && s.status.some((l: string) => l.startsWith('Not looting'))) {
      hovered = true;
      rec.mark(`${HOVER_MARK}${await h.lootHover(file.replace(/\.jsonl$/, '.png'))}`);
    }
    if (c.case === 6 && !room && t > 60_000) {
      room = t;
      const spare = (await h.inventory()).filter((i) => i.where !== 'equipped' && i.wcid === (c.variant === 'pack' ? WCID.ring : WCID.lugianAxe)).slice(0, c.variant === 'pack' ? 12 : 100);
      // Sampled all the way: auto-play loots as soon as there is room, and an open the recording skips reads as a missed corpse.
      for (const i of spare) { await h.destroy(i.guid); await rec.take(); }
      rec.mark('room-made');
      await spawn(h, WCID.drudge, 3);
    }
    // Over: nothing alive in view, nothing opened, nothing casting for 30 s, and the scripted steps done.
    const calm = s.mon.length === 0 && !s.open && !s.status.includes('Buffing') && (c.case !== 6 || room > 0) && ((c.case !== 1 && c.case !== 4) || waves === 1);
    quietSince = calm ? quietSince || t : 0;
    if (c.case === 2 && farGuid && !sent) quietSince = 0;
    return quietSince > 0 && t - quietSince > 30_000;
  });

  await h.master(false);
  rec.mark('run-end');
  rec.close();
  await h.say('@smite all', 800);
  await h.say('@requirecomps on', 500);
  if (!await h.attackable(false)) console.log('  clean-up: the server did not confirm @attackable off');
  const v = verdict(parseRecording(readFileSync(file, 'utf8')));
  writeFileSync(file.replace(/\.jsonl$/, '.verdict.json'), `${JSON.stringify(v, null, 2)}\n`);
  return { file, verdict: v.verdict, why: v.why };
}

/** A swap with a cast and one without, and a loot, all by hand: the recorder and the computed numbers checked against the raw log. */
async function prove(page: Page, outDir: string): Promise<string> {
  const h = new Hands(page);
  await h.master(false);
  await h.say(`@teleloc ${OUTDOOR}`, 7000);
  await h.say('@smite all', 800);
  await h.character();
  await h.relog();
  await h.spellbook(['StrengthSelf1']);
  await h.pack(melee);
  await h.say('@requirecomps off', 800);
  console.log(`  attackable: ${await h.attackable(true)}`);
  const panelOk = await h.panel(buffOn);
  console.log(`  panel switches took: ${panelOk}; filter row: ${await h.filter(null)}`);
  await h.master(true);
  await h.wait(3000);
  console.log(`  master on: ${await h.running()}`);
  await h.master(false);
  console.log(`  master off again: ${!(await h.running())}`);
  await h.say('@dispel', 1000);
  await h.pack(melee);
  const file = join(outDir, 'prove.jsonl');
  const rec = new Recorder(page, file);
  await rec.start({ k: 'h', case: 0, variant: 'prove', holds: {}, reach: { kind: 'range', meters: 9.1 }, filter: 'starter' });
  const sample = (ms: number) => rec.run(ms);
  const wand = h.made.get(WCID.trainingWand)!, mace = h.made.get(WCID.mace)!, shield = h.made.get(WCID.buckler)!;
  const swap = async (cast: boolean) => {
    await h.act('equip', wand); await sample(2500);
    if (cast) { await h.act('combatMode', 'magic'); await sample(1500); void h.act('cast', 'Strength Self I').catch(() => undefined); await sample(5000); await h.act('combatMode', 'peace'); await sample(1500); }
    await h.act('equip', mace); await sample(2000);
    await h.act('equip', shield); await sample(1500);
  };
  await sample(1500);
  await swap(true);
  await swap(false);
  rec.mark('swaps-done');
  await spawn(h, WCID.drudge, 1);
  await sample(1500);
  await h.say('@smite all', 100);
  await sample(4000);
  const corpse = (rec.last?.cor as Array<{ guid: number; name: string; d: number }> | undefined)?.sort((a, b) => a.d - b.d)[0];
  if (corpse) {
    const looting = h.act('loot', corpse.guid, null).then((r) => console.log(`  hand loot answered: ${JSON.stringify(r).slice(0, 600)}`), (e) => console.log(`  hand loot failed: ${String(e).slice(0, 300)}`));
    await sample(12_000);
    await looting;
  }
  await sample(1500);
  rec.close();
  await h.say('@requirecomps on', 500);
  await h.attackable(false);
  const v = verdict(parseRecording(readFileSync(file, 'utf8')));
  writeFileSync(file.replace(/\.jsonl$/, '.verdict.json'), `${JSON.stringify(v, null, 2)}\n`);
  console.log(`[prove] numbers ${JSON.stringify(v.numbers)}`);
  return file;
}

/** Character select on this account, never the world. */
async function toCharSelect(page: Page, url: string): Promise<void> {
  await page.goto(withParams(url, [['autoenter', 'false']]), { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(`${AT_CHAR_SELECT_JS} && Array.isArray(window.__ac.gameUI.lastCharacterSlots) && window.__ac.gameUI.lastCharacterSlots.length > 0`, undefined, { timeout: 90_000 });
  await page.waitForTimeout(1500);
}

/**
 * --fresh: a level 1 character made on the granted account and entered by name. It is the one character outside the pool a run
 * may touch: the caller compares the entered name with this one. `dropFresh` deletes it again.
 */
async function enterFresh(page: Page, url: string): Promise<string | null> {
  const name = `Albtest ${Array.from(randomBytes(6), (b, i) => String.fromCharCode((i ? 97 : 65) + (b % 26))).join('')}`;
  await toCharSelect(page, url);
  await page.evaluate('window.__ac.gameUI.showCharacterCreate()');
  const make = createCharacterIfNeeded(name);
  const inWorld = `${IN_WORLD_JS} && !!(window.__acAgent && window.__acAgent.self())`;
  for (const end = Date.now() + 90_000; !(await isTrue(page, inWorld)); await page.waitForTimeout(1000)) {
    if (Date.now() > end) { console.error('--fresh: the new character never entered the world'); return null; }
    await make(page);
  }
  // Again by name, so a reload in the run (relog) comes back as this character and not as the account's first.
  await page.waitForTimeout(3000);
  await page.goto(withParams(url, [['character', name]]), { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(`${inWorld} && !!document.querySelector('.dwap-more')`, undefined, { timeout: 90_000 });
  await page.waitForTimeout(3000);
  return name;
}

/** Deletes the character `enterFresh` made (the server keeps it for an hour, not enterable, then drops it). */
async function dropFresh(page: Page, url: string, name: string): Promise<void> {
  await toCharSelect(page, url);
  const sent = await page.evaluate((n) => {
    const ui = (window as any).__ac.gameUI;
    const slot = ui.lastCharacterSlots.find((c: { name: string }) => c.name.replace(/^\+/, '') === n);
    return slot ? ui.callbacks.onDeleteCharacter(slot) === true : false;
  }, name);
  await page.waitForTimeout(3000);
  console.log(`--fresh: ${name} ${sent ? 'deleted' : 'NOT deleted: delete it by hand'}`);
}

/** Judges saved recordings again, from the files alone. */
function judgeSaved(path: string): number {
  const files = statSync(path).isDirectory()
    ? (readdirSync(path, { recursive: true }) as string[]).filter((f) => f.endsWith('.jsonl')).sort().map((f) => join(path, f))
    : [path];
  if (files.length === 0) { console.error(`no .jsonl recording in ${path}`); return 2; }
  let failed = 0, invalid = 0;
  for (const file of files) {
    const v = verdict(parseRecording(readFileSync(file, 'utf8')));
    if (v.verdict === 'FAIL') failed++;
    if (v.verdict === 'INVALID') invalid++;
    const n = v.numbers;
    console.log(`${file}\n  ${v.verdict} ${JSON.stringify(v.why)}`);
    console.log(`  kills ${n.kills}, opened ${n.opened}, missed ${n.missed.length}, buffs landed ${n.buffsLanded}, unmatched ${JSON.stringify(n.unmatched)}, page errors ${n.pageErrors}`);
    for (const e of n.consoleErrors) console.log(`  console error: ${e.slice(0, 200)}`);
  }
  return failed ? 1 : invalid ? 4 : 0;
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const get = (k: string): string | undefined => { const i = argv.indexOf(`--${k}`); const v = i > -1 ? argv[i + 1] : undefined; return v === undefined || v.startsWith('--') ? undefined : v; };
  if (argv.includes('--judge')) {
    const path = get('judge');
    if (path === undefined) { console.error('--judge takes a recording or a folder of recordings'); return 2; }
    return judgeSaved(path);
  }
  const which = get('case');
  const timeoutS = Number(get('timeout-s') ?? 300);
  const port = Number(get('port') ?? 3231);
  const picks = (which ?? '').split(',');
  const wanted = which === 'all' ? CASES : CASES.filter((c) => picks.includes(String(c.case)) || picks.includes(`${c.case}-${c.variant}`));
  if (!which || (which !== 'prove' && wanted.length === 0) || !(timeoutS >= 30)) {
    console.error('usage: npx tsx tools/autoplay-loot-buff-live.ts --case <1..7|<n>-<variant>|all|prove> [--character <name>] [--timeout-s <n>] [--out <dir>] [--port <n>] [--spot "<cell> <x> <y> <z>"] [--fresh] [--dry-run] | --judge <recording or folder>');
    return 2;
  }
  if (argv.includes('--dry-run')) { console.log(wanted.map(describeCase).join('\n\n')); return 0; }
  const spot = get('spot');
  if (spot !== undefined && !/^0x[0-9A-Fa-f]{8}( -?[\d.]+){3}$/.test(spot)) { console.error('--spot takes a @teleloc place: "0x56500140 40 -70 0"'); return 2; }
  const refused = shardTargetProblem([{ label: 'AC_URL', value: process.env.AC_URL }, { label: 'AC_BASE', value: process.env.AC_BASE }, { label: 'AC_BRIDGE', value: process.env.AC_BRIDGE }]);
  if (refused) { console.error(refused); return 2; }
  const outDir = get('out') ?? join(REPO, 'verification', 'autoplay-loot-buff', utcStamp());
  mkdirSync(outDir, { recursive: true });

  return runLive(async () => {
    const resources = new SessionResources();
    const attach = process.env.AC_ATTACH || undefined;
    try {
      const opened = await openPlaytestSession({ port, attach, profile: 'alb-live', character: null, chatSource: 'page', command: '@test', pageOnly: true, resources });
      if (!opened.ok) return opened.exit;
      const { page, readIdentity } = opened.session;
      // fastboot=0: with own game files a dev page must stop at the first-run screen, not try to download them.
      const url = gameUrl({ params: [['agent', '1'], ['debug', '1'], ['diag', '1'], ['norender', '1'], ['portalworker', '0'], ['fastboot', '0']] });
      const loginRefused = shardTargetProblem([{ label: 'login URL', value: url }]);
      if (loginRefused) { console.error(loginRefused); return 2; }
      const boot = await bootPage({
        goto: async () => { await page.goto(url, { waitUntil: 'domcontentloaded' }); }, readIdentity,
        importFiles: () => importDreamWeaveFilesIfRequested(page, { attached: !!attach }), inWorld: () => isTrue(page, IN_WORLD_JS), log: (l) => console.log(l),
      });
      if (boot) { console.error(boot.message); return boot.exit; }
      await page.waitForFunction("!!(window.__acAgent && window.__acAgent.self() && document.querySelector('.dwap-more'))", undefined, { timeout: 90_000 });
      await page.waitForTimeout(3000);
      const name = await page.evaluate<string>('window.__acAgent.self().name');
      let fresh: string | null = null;
      if (poolCharacter(name) && argv.includes('--fresh')) {
        const made = await enterFresh(page, url);
        if (made === null) return 2;
        const entered = await page.evaluate<string>('window.__acAgent.self().name');
        if (entered.replace(/^\+/, '') !== made) { console.error('--fresh: the page entered another character than the one just made: nothing was changed'); return 2; }
        fresh = made;
        console.log(`--fresh: playing ${made}`);
      } else if (!poolCharacter(name)) { console.error('the grant gave a character that is not one of the sim pool (+Simb ...): nothing was changed. Submit again, or pin a pool account.'); return 2; }
      const asked = get('character');
      if (asked && name.replace(/^\+/, '') !== asked.replace(/^\+/, '')) { console.error('the page entered another character than --character names'); return 2; }

      if (which === 'prove') { console.log(`[prove] recording: ${await prove(page, outDir)}`); return 0; }
      const results: string[] = [];
      let failed = 0, invalid = 0;
      for (const c of wanted.map((x) => (spot === undefined ? x : { ...x, spot }))) {
        try {
          const r = await runCase(page, c, outDir, timeoutS * 1000);
          if (r.verdict === 'FAIL') failed++;
          if (r.verdict === 'INVALID') invalid++;
          results.push(`case ${c.case} (${c.variant}): ${r.verdict}${r.why.length ? ` - ${r.why.join('; ')}` : ''}`);
          console.log(results[results.length - 1]);
          console.log(`  numbers ${JSON.stringify(JSON.parse(readFileSync(r.file.replace(/\.jsonl$/, '.verdict.json'), 'utf8')).numbers)}`);
        } catch (e) {
          await new Hands(page).attackable(false).catch(() => false);
          invalid++;
          results.push(`case ${c.case} (${c.variant}): INVALID - the tool failed: ${(e as Error).message.slice(0, 300)}`);
          console.log(results[results.length - 1]);
        }
      }
      if (fresh) await dropFresh(page, url, fresh).catch((e) => console.log(`--fresh: ${fresh} NOT deleted: ${(e as Error).message.slice(0, 200)}`));
      console.log(`[live check]\n${results.join('\n')}\nrecordings: ${outDir}`);
      return failed ? 1 : invalid ? 4 : 0;
    } finally {
      await resources.close('alb-live');
    }
  });
}

if (process.argv[1] && /autoplay-loot-buff-live\.ts$/.test(process.argv[1])) {
  main().then((code) => process.exit(code), (e) => { console.error(e); process.exit(2); });
}

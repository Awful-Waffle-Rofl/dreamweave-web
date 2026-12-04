/**
 * The client's spell keys no longer switch to magic mode for you (retail casts only in magic mode,
 * ClientCombatSystem::OnAction @ 0056d890; tests/verify-spell-keys-magic-mode-only.ts), and the host's cast
 * refuses outside it. The automation (ac_cast, a routine's buffs and heals, Auto Fight's caster fights) is an
 * agent, not a key press, so AgentApi.castOnce asks for magic mode itself and sends the cast only once the server
 * has taken it (the mode the server last reported, AgentSelf.serverMode), never after a fixed timer.
 *
 * The real AgentApi / RoutineEngine / AutoPlayController on the FakeHost.
 */
import { existsSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import type { AgentResult } from '../packages/renderer/src/agent/types.ts';
import { FakeHost, run } from './_harness/agentFake.ts';
import { castRoute, isMagicMode } from '../packages/renderer/src/controllers/CombatModeChange.ts';
import { agentHostCast } from '../packages/renderer/src/agent/agentHostCast.ts';
import { CombatMode } from '../packages/shared/src/index.ts';
import { buildAutoProfile } from '../packages/renderer/src/dreamweave/autoplay/profile.ts';
import type { MonsterTableRow } from '../packages/renderer/src/agent/macro/combatPlan.ts';
import EOL from '../packages/renderer/src/agent/macro/monsters/eol.ts';
import { DAT_PATHS, openDat } from './_harness/dat.ts';

const SKULKER = 0x80000080;
const WAND = 0x50000304;
const SPELL_TABLE = {
  spells: new Map([
    [27, { name: 'Flame Bolt I', desc: '', category: 120, school: 1, bitfield: 0, power: 1, baseMana: 10 }],
    [6, { name: 'Heal Self I', desc: "Restores 10-20 points of the caster's Health.", category: 900, school: 2, bitfield: 0x8 | 0x4, power: 1, baseMana: 10 }],
  ]),
};

/**
 * A server that answers a ChangeCombatMode `delayMs` of HOST time later with the stance (AgentSelf.serverMode), or
 * refuses it (the client goes back to the mode the server kept). Host time, not timers: RoutineEngine tests advance
 * host.t and the fake timers at different rates.
 */
function serverStance(host: FakeHost, o: { delayMs?: number; refuse?: boolean } = {}): { modeAt: number[]; castAt: number[] } {
  const rec = { modeAt: [] as number[], castAt: [] as number[] };
  let answer: { at: number; mode: string } | null = null;
  host.me.serverMode = 'peace';
  host.setCombatMode = (m: string) => {
    host.sent.push(`mode ${m}`);
    rec.modeAt.push(host.now());
    host.me.combatMode = m as typeof host.me.combatMode;
    answer = { at: host.now() + (o.delayMs ?? 700), mode: m };
  };
  host.self = () => {
    if (answer && host.now() >= answer.at) {
      if (o.refuse) host.me.combatMode = 'peace';
      else host.me.serverMode = answer.mode as typeof host.me.serverMode;
      answer = null;
    }
    return host.me;
  };
  // The agent host's cast as main.ts builds it (agent/agentHostCast.ts): retail casts only in magic mode, so a cast from
  // outside it is refused and nothing is sent. Only the deps are the fake's.
  const send = host.cast;
  let target: number | null = null;
  const gated = agentHostCast({
    knownSpell: () => true,
    mode: () => (host.me.combatMode === 'magic' ? CombatMode.Magic : CombatMode.NonCombat),
    selfGuid: () => host.me.guid,
    select: (g) => { host.select(g); },
    selectedId: () => host.target ?? 0,
    prime: () => {},
    press: (id) => { rec.castAt.push(host.now()); send(id, target); },
  });
  host.cast = (id, t) => { target = t; return gated(id, t); };
  return rec;
}

describe('a cast from outside magic mode (AgentApi.enterMagicForCast)', () => {
  let host: FakeHost;
  let api: AgentApi;
  beforeEach(() => {
    vi.useFakeTimers();
    host = new FakeHost();
    const t0 = Date.now();
    host.now = () => Date.now() - t0;
    host.t = 0;
    api = new AgentApi(host);
    (host as unknown as { spellTableData: () => unknown }).spellTableData = () => SPELL_TABLE;
    host.spells = () => [{ id: 27, name: 'Flame Bolt I', school: 'War', level: 1, projectile: true, range: 20 }, { id: 6, name: 'Heal Self I', school: 'Life', level: 1, self: true }];
    host.me.mana = { current: 60, max: 60 };
  });
  afterEach(() => vi.useRealTimers());

  async function settle(p: Promise<AgentResult>, ms = 20_000): Promise<AgentResult> {
    let out: AgentResult | undefined;
    void p.then((r) => { out = r; });
    for (let t = 0; t < ms && out === undefined; t += 100) await vi.advanceTimersByTimeAsync(100);
    if (!out) throw new Error('cast never answered');
    return out;
  }
  const idx = (s: string) => host.sent.findIndex((x) => x.startsWith(s));

  it('from peace: asks for magic mode, and casts only after the server reports the stance (not at a fixed 500 ms)', async () => {
    const rec = serverStance(host, { delayMs: 900 });
    const p = api.cast('Heal Self I', 'self');
    await vi.advanceTimersByTimeAsync(600); // past the old fixed timer, before the server's answer
    expect(host.sent).toEqual(['mode magic']);
    const r = await settle(p);
    expect(idx('mode magic')).toBeGreaterThanOrEqual(0);
    expect(idx('cast 6 self')).toBeGreaterThan(idx('mode magic'));
    const cast = rec.castAt[0] - rec.modeAt[0];
    expect(cast).toBeGreaterThanOrEqual(900);
    expect(r.message).toMatch(/Heal Self I/);
  });

  it('from melee likewise', async () => {
    host.me.combatMode = 'melee';
    host.me.serverMode = 'melee';
    serverStance(host);
    host.me.serverMode = 'melee';
    await settle(api.cast('Heal Self I', 'self'));
    expect(host.sent.slice(0, 2)).toEqual(['mode magic', 'cast 6 self']);
  });

  it('already in magic mode: no mode request, the cast goes straight out', async () => {
    host.me.combatMode = 'magic';
    host.me.serverMode = 'magic';
    await settle(api.cast('Heal Self I', 'self'));
    expect(host.sent).toEqual(['cast 6 self']);
  });

  it('a host with no server stance (the plain FakeHost) takes the mode request as done: the cast goes out in the same tick, as before the mode step', () => {
    void api.cast('Heal Self I', 'self'); // no await, no timers: nothing between the call and the send may yield
    expect(host.sent).toEqual(['mode magic', 'cast 6 self']);
  });

  it('a mode the client refuses (no caster): no request, no cast', async () => {
    (host as unknown as { combatModeRefusal: (m: string) => string | null }).combatModeRefusal = () => 'no caster';
    const r = await settle(api.cast('Heal Self I', 'self'));
    expect(r.ok).toBe(false);
    expect(host.sent).toEqual([]);
  });

  it('a mode the server refuses (the client goes back out of magic): no cast', async () => {
    serverStance(host, { refuse: true, delayMs: 300 });
    const r = await settle(api.cast('Heal Self I', 'self'));
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/server refused magic mode/);
    expect(host.sent.filter((x) => x.startsWith('cast '))).toEqual([]);
  });

  it('a self() that is null for a few polls after the mode request is no refusal: it keeps waiting, then casts', async () => {
    const rec = serverStance(host, { delayMs: 60_000 }); // its own answer never comes; the stance below is this test's
    const real = host.self.bind(host);
    let requestedAt = -1;
    const request = host.setCombatMode;
    host.setCombatMode = (m: string) => { requestedAt = host.now(); request(m); };
    // Client mode is magic from the request; from 300 ms to 700 ms after it self() has no value (a frame with no position
    // yet); then the server's stance arrives. The client mode was seen as magic before the gap, so reading the null as
    // "left magic" would be a refusal.
    (host as unknown as { self: () => unknown }).self = () => {
      const dt = requestedAt < 0 ? -1 : host.now() - requestedAt;
      if (dt >= 300 && dt < 700) return null;
      if (dt >= 700) { host.me.serverMode = 'magic'; return host.me; }
      return real();
    };
    const r = await settle(api.cast('Heal Self I', 'self'));
    expect(r.message).not.toMatch(/server refused magic mode/);
    expect(host.sent.filter((x) => x.startsWith('cast '))).toEqual(['cast 6 self']);
    expect(rec.castAt[0] - rec.modeAt[0]).toBeGreaterThanOrEqual(700);
  });

  it('a server that never answers: no cast after MAGIC_MODE_WAIT_MS, saying so', async () => {
    serverStance(host, { delayMs: 10 * AgentApi.MAGIC_MODE_WAIT_MS });
    const r = await settle(api.cast('Heal Self I', 'self'), AgentApi.MAGIC_MODE_WAIT_MS + 5000);
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/didn't put you in magic mode in 5 s/);
    expect(host.sent.filter((x) => x.startsWith('cast '))).toEqual([]);
  });
});

type Table = { spells: Map<number, { name: string; desc: string; category: number; school: number; bitfield: number; power: number; duration?: number; nonComponentTargetType?: number }> };
const SCHOOLS: Record<number, string> = { 1: 'War', 2: 'Life', 3: 'Item', 4: 'Creature', 5: 'Void' };

// The real end-of-retail spell table, as tests/verify-routine-live-2026-10-18.ts drives the macro on it. Auto-play's
// own casts go through VtMacro, which has its own mode gate (VtMacro.switchMode: asks for the mode and waits on the
// server's stance); these pin that the whole run still casts from peace now that the host refuses a cast outside magic
// mode (the host's cast above is strict, as main.ts's is).
describe.skipIf(!existsSync(DAT_PATHS.portal))('Auto Fight still casts from a non-magic stance (needs DAT files)', () => {
  let table: Table;
  let host: FakeHost;
  let api: AgentApi;
  const id = (name: string): number => { const e = [...table.spells].find(([, sp]) => sp.name === name); if (!e) throw new Error(`no spell ${name}`); return e[0]; };
  beforeAll(async () => {
    const { SpellTable } = await import('../packages/dat-parser/src/file-types/SpellTable.js');
    const { DatReader } = await import('../packages/dat-parser/src/DatReader.js');
    table = new SpellTable(new DatReader(openDat(DAT_PATHS.portal).getFileData(0x0e00000e)!)) as unknown as Table;
  });
  const know = (names: string[]) => {
    const ids = names.map(id);
    host.spells = () => ids.map((k) => {
      const sp = table.spells.get(k)!;
      return { id: k, name: sp.name, school: SCHOOLS[sp.school] ?? '', level: 1, category: sp.category, power: sp.power, duration: sp.duration ?? 0, ...(sp.nonComponentTargetType !== undefined ? { targetType: sp.nonComponentTargetType >>> 0 } : {}), ...((sp.bitfield & 0x8) ? { self: true } : {}) };
    });
  };
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    host = new FakeHost();
    (host as unknown as { spellTableData: () => Table }).spellTableData = () => table;
    (host as unknown as { skillList: () => unknown[] }).skillList = () => [
      { id: 33, name: 'Life Magic', training: 'specialized', base: 216, buffed: 216 },
      { id: 34, name: 'War Magic', training: 'specialized', base: 230, buffed: 230 },
    ];
    (host as unknown as { monsterTable: () => Promise<MonsterTableRow[]> }).monsterTable = async () => JSON.parse(EOL) as MonsterTableRow[];
    host.lineOfFire = () => ({ dist: 6, blockedAt: null });
    host.me.combatMode = 'peace'; // the stance a run starts in: the keys would not enter magic mode for it
    host.me.health = { current: 173, max: 173 };
    host.me.mana = { current: 300, max: 311 };
    host.inv = [{ guid: 0x50000093, name: 'Fire Wand', where: 'equipped', type: 'Caster', slot: 'Held', itemType: 0x8000 }] as never;
    api = new AgentApi(host);
  });
  afterEach(() => { api.routine.stop(); vi.useRealTimers(); vi.restoreAllMocks(); });
  afterAll(() => undefined);

  const step = async (ms: number) => { for (let t = 0; t < ms; t += 100) { run(api, host, 100); await vi.advanceTimersByTimeAsync(100); } };
  const DREAD = 0x80004266;

  it('the DreamWeave Auto profile heals with Heal Self from peace, the same way (a recharge cast, no monster, no fight)', async () => {
    know(['Heal Self I', 'Flame Bolt I']);
    const rec = serverStance(host, { delayMs: 900 });
    host.me.health = { current: 60, max: 173 };
    api.routine.start(buildAutoProfile({ items: [], consumables: [], unexamined: [] }, undefined, { maxEngageM: 20 }));
    await step(8000);
    const heals = host.sent.filter((x) => x === `cast ${id('Heal Self I')} self`);
    expect(heals.length, `${host.sent.join('\n')}\n${api.routine.history().join('\n')}`).toBeGreaterThan(0);
    expect(host.sent[0]).toBe('mode magic');
    expect(rec.castAt[0]).toBeGreaterThanOrEqual(rec.modeAt[0] + 900); // not before the server's stance
  });

  it('the DreamWeave Auto profile on a war mage in peace: asks for magic mode, waits for the server\'s stance, then bolts the monster', async () => {
    know(['Flame Bolt V', 'Flame Bolt I', 'Heal Self I']);
    const rec = serverStance(host, { delayMs: 900 });
    host.add({ guid: DREAD, name: 'Dread Mu-miyah', itemType: 0x10, objectDescFlags: 0x10, x: 80, y: 28, seeks: { guid: host.me.guid, kind: 'move' } });
    api.routine.start(buildAutoProfile({ items: [], consumables: [], unexamined: [] }, undefined, { maxEngageM: 20 }));
    await step(8000);
    const casts = host.sent.filter((x) => x.startsWith('cast ') && x.endsWith(DREAD.toString(16)));
    expect(casts.length, `${host.sent.join('\n')}\n${api.routine.history().join('\n')}`).toBeGreaterThan(0);
    expect(rec.modeAt.length).toBeGreaterThanOrEqual(1);
    expect(host.sent.indexOf('mode magic')).toBeGreaterThanOrEqual(0);
    expect(host.sent.indexOf('mode magic')).toBeLessThan(host.sent.findIndex((x) => x.startsWith('cast ')));
    expect(rec.castAt[0]).toBeGreaterThanOrEqual(rec.modeAt[0] + 900); // not before the server's stance
  });
});

// The agent host's cast and the send's route, as main.ts uses them (agent/agentHostCast.ts, castRoute / isMagicMode).

describe('the cast gate main.ts shares with these tests', () => {
  const modes = [CombatMode.NonCombat, CombatMode.Melee, CombatMode.Missile, CombatMode.Magic];
  it('only Magic is magic mode', () => {
    expect(modes.map(isMagicMode)).toEqual([false, false, false, true]);
  });
  it('sendCastSpellAction routes: magic sends; outside it ignores, unless a dev probe asks to enter magic mode', () => {
    expect(modes.map((m) => castRoute(m, false))).toEqual(['ignore', 'ignore', 'ignore', 'send']);
    expect(modes.map((m) => castRoute(m, true))).toEqual(['enter-magic', 'enter-magic', 'enter-magic', 'send']);
  });
  const deps = (mode: CombatMode, sel = { v: 0 }, log: string[] = []) => ({
    knownSpell: (id: number) => id === 6,
    mode: () => mode,
    selfGuid: () => 0x50000001,
    select: (g: number) => { sel.v = g; log.push(`select ${g.toString(16)}`); },
    selectedId: () => sel.v,
    prime: () => { log.push('prime'); },
    press: (id: number) => { log.push(`press ${id}`); },
  });
  it('the agent host cast outside magic mode sends nothing, selects nothing, primes nothing', () => {
    for (const m of [CombatMode.NonCombat, CombatMode.Melee, CombatMode.Missile]) {
      const log: string[] = [];
      expect(agentHostCast(deps(m, { v: 0 }, log))(6, null)).toBe(false);
      expect(log).toEqual([]);
    }
  });
  it('in magic mode it selects, primes and presses; an unknown spell or an unselectable target is no cast', () => {
    const log: string[] = [];
    expect(agentHostCast(deps(CombatMode.Magic, { v: 0 }, log))(6, null)).toBe(true);
    expect(log).toEqual(['select 50000001', 'prime', 'press 6']);
    expect(agentHostCast(deps(CombatMode.Magic))(7, null)).toBe(false);
    const gone = deps(CombatMode.Magic);
    gone.select = () => {}; // the client could not select it
    expect(agentHostCast(gone)(6, 0x80000001)).toBe(false);
  });
});

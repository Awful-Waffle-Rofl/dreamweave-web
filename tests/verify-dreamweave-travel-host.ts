/**
 * DreamWeave auto-travel host (dreamweave/autoplay/travelHost.ts): the navFollow actions over a FAKE agent API. Only the surface the
 * host and routeNodes read is faked; the point is what each action asks of the API and how its answer maps to a result.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseNavRoute, type NavStep } from '../packages/renderer/src/dreamweave/nav/navWire.js';
import { stepPoint } from '../packages/renderer/src/dreamweave/nav/navFollow.js';
import { AgentApi, parseMapCoords } from '../packages/renderer/src/agent/AgentApi.js';
import { ENTER_PORTAL_MS, GEM_COOLDOWN_MARGIN_MS, GEM_COOLDOWN_SEEN_MS, HOP_MAX, HOP_MIN_LEFT_MS, HOPPABLE, NOT_HOPPABLE, NO_PROGRESS_M, NO_PROGRESS_EXTRA_MAX_MS, NO_PROGRESS_MS, NO_PROGRESS_TIER_RESETS, createAgentTravelHost, hopStaysInGoalLandblock } from '../packages/renderer/src/dreamweave/autoplay/travelHost.js';
import { mapCoordsText } from '../packages/renderer/src/dreamweave/autoplay/mapCoords.js';
import type { GemAction, PortalAction, RecallAction, TalkAction, WalkAction } from '../packages/renderer/src/dreamweave/autoplay/travelController.js';

const fromHex = (h: string): Uint8Array => Uint8Array.from(h.match(/../g) ?? [], (b) => parseInt(b, 16));
const goldenSnapshot = ((): NavStep[] => {
  for (const line of readFileSync(resolve(__dirname, 'fixtures/dreamweave-nav-route-v1-golden.hex'), 'utf8').split('\n')) {
    const m = /^snapshot: ([0-9a-f]+)$/.exec(line.trim());
    if (m) { const r = parseNavRoute(fromHex(m[1]!)); if (r.ok) return r.msg.steps; }
  }
  throw new Error('golden snapshot missing');
})();
const [, G_PORTAL, G_WALK] = goldenSnapshot as [NavStep, NavStep, NavStep];

const ALIVE = { alive: () => true };
const land = { cell: 0xa9b4001c, x: 96, y: 48, z: 12 };
const here = { x: 1000, y: 2000, z: 5 };

interface FakeOpts {
  pos?: { x: number; y: number; z: number };
  nearby?: Array<Record<string, unknown>>;
  inventory?: Array<{ guid: number; name: string }>;
  walk?: { ok: boolean; message: string; attacked?: boolean; elevated?: boolean };
  /** The terrain's height the fake api's groundZAt answers (default: unknown). */
  ground?: number | null;
  /** Answers to successive walkTo calls (the last repeats); wins over `walk`. */
  walks?: Array<{ ok: boolean; message: string; attacked?: boolean }>;
  /** Where the character stands now, read on every `self()`. */
  posNow?: () => { x: number; y: number; z: number };
  /** The cell the character stands in now, read on every `self()` (default one fixed cell). */
  cellNow?: () => string;
  /** Runs when `use` is called (a test moves the character through its own portal). */
  onUse?: () => void;
  /** How far a portal moves the character along x (default 5000 m: another landblock). */
  portalShift?: number;
  /** Chat lines and portal events appear after this many calls to `say` / `use`. */
  portalOnSay?: boolean;
  portalOnUse?: boolean;
  /** Answers a walkTo call by its index (0 first); wins over `walks` and `walk`. */
  walkImpl?: (n: number, opts: Record<string, unknown>) => Promise<{ ok: boolean; message: string; attacked?: boolean }>;
  /** The character's cell as the agent reports it (default 0x00000000). */
  cell?: string;
  /** The page's screen (default world). */
  screen?: string;
}

function fakeApi(o: FakeOpts = {}) {
  const calls: string[] = [];
  let pos = o.pos ?? here;
  let seq = 0;
  const events: Array<{ seq: number; type: string; text: string }> = [];
  const portal = (): void => { events.push({ seq: ++seq, type: 'portal', text: 'entered portal space' }, { seq: ++seq, type: 'portal', text: 'arrived' }); pos = { x: pos.x + (o.portalShift ?? 5000), y: pos.y, z: pos.z }; };
  const walkArgs: Array<{ target: string; opts: Record<string, unknown> }> = [];
  const api = {
    self: () => ({ pos: o.posNow ? o.posNow() : pos, cell: o.cellNow ? o.cellNow() : (o.cell ?? '0x00000000'), combatMode: 'peace' }),
    nearby: () => o.nearby ?? [],
    inventory: () => o.inventory ?? [],
    status: () => ({ screen: o.screen ?? 'world' }),
    currentSeq: () => seq,
    eventsSince: (mark: number) => events.filter((e) => e.seq > mark),
    stopMoving: () => { calls.push('stop'); return { ok: true, message: '' }; },
    say: (t: string) => { calls.push(`say ${t}`); if (o.portalOnSay) portal(); return { ok: true, message: `sent: ${t}` }; },
    use: async (t: number | string) => { calls.push(`use ${String(t)}`); o.onUse?.(); if (o.portalOnUse) portal(); return { ok: true, message: 'used' }; },
    walkTo: async (target: string | number, opts: Record<string, unknown>) => { walkArgs.push({ target: String(target), opts }); if (o.walkImpl) return o.walkImpl(walkArgs.length - 1, opts); if (o.walks) return o.walks[Math.min(walkArgs.length - 1, o.walks.length - 1)]!; return o.walk ?? { ok: true, message: 'arrived' }; },
    vendorOpen: () => false,
    sharedCooldownId: () => 0,
    cooldownRemaining: () => 0,
    groundZAt: () => o.ground ?? null,
  };
  return { api: api as unknown as AgentApi, calls, walkArgs };
}

const host = (o: FakeOpts = {}, hostOpts: Parameters<typeof createAgentTravelHost>[1] = {}) => {
  const f = fakeApi(o);
  return { ...f, host: createAgentTravelHost(f.api, { sleep: () => Promise.resolve(), now: (() => { let t = 0; return () => (t += 50); })(), ...hostOpts }) };
};

const walkAction = (over: Partial<WalkAction> = {}): WalkAction => ({ kind: 'walk', step: 2, label: 'Walk to Pin 2', point: { x: 9000, y: 11000, z: 12 }, within: 3, indoor: false, distanceM: 500, ...over });
const portalAction = (point = { x: here.x, y: here.y + 2, z: here.z }): PortalAction => ({ kind: 'usePortal', step: 1, label: 'Take Portal to Holtburg', name: 'Portal to Holtburg', point, indoor: false, to: land, locked: false, distanceM: 2 });

describe('travel host: where the character is', () => {
  it('position is the agent\'s own, with no realm', () => {
    expect(host().host.position()).toEqual({ ...here, realm: null });
  });

  it('landblock is null in portal space even when the cell is already the arrival\'s: an arriveIn trip is not done before the world is up', () => {
    expect(host({ cell: '0x01E20103', screen: 'portal-space' }).host.landblock!()).toBeNull();
    expect(host({ cell: '0x01E20103', screen: 'world' }).host.landblock!()).toBe(0x01e2);
  });

  it('landblock is the top 16 bits of the agent\'s cell (a dungeon cell and an outdoor cell alike); null when the agent has no usable cell', () => {
    expect(host({ cell: '0x01E20103' }).host.landblock!()).toBe(0x01e2);
    expect(host({ cell: '0xA9B40021' }).host.landblock!()).toBe(0xa9b4);
    expect(host({ cell: '0xa9b40021' }).host.landblock!()).toBe(0xa9b4); // lower case
    expect(host({ cell: '0x01E2' }).host.landblock!()).toBeNull(); // fewer than 8 digits is not a cell
    expect(host({ cell: '0x00000000' }).host.landblock!()).toBe(0); // the fake's default cell: landblock 0 (a real position never has it; self() is null then)
    expect(host({ cell: 'nonsense' }).host.landblock!()).toBeNull();
  });
});

describe('travel host: walk', () => {
  it('walks to the step\'s place by precise map coordinates and maps the answers', async () => {
    const ok = host();
    expect(await ok.host.walk(walkAction(), ALIVE)).toMatchObject({ result: 'ok' });
    const call = ok.walkArgs[0]!;
    expect(call.target).toBe(mapCoordsText({ x: 9000, y: 11000 }));
    const back = parseMapCoords(call.target)!;
    expect(Math.hypot(back.x - 9000, back.y - 11000)).toBeLessThan(0.1);
    expect(call.opts).toMatchObject({ within: 3, stopOnAggro: true });
    expect(call.opts).not.toHaveProperty('z'); // outdoors: no storey

    const indoor = host();
    await indoor.host.walk(walkAction({ indoor: true }), ALIVE);
    expect(indoor.walkArgs[0]!.opts).toMatchObject({ z: 12 });

    expect(await host({ walk: { ok: false, message: 'timed out 12.0 m short after 90 s' } }).host.walk(walkAction(), ALIVE)).toMatchObject({ result: 'timeout' });
    expect(await host({ walk: { ok: false, message: 'stuck 12.0 m short' } }).host.walk(walkAction(), ALIVE)).toMatchObject({ result: 'stuck' });
    expect(await host({ walk: { ok: false, message: 'a Drudge attacked', attacked: true } }).host.walk(walkAction(), ALIVE)).toMatchObject({ result: 'attacked' });
  });

  it('a walk to a step at a height of its own (elevated) carries z, though it is not indoor; one that is not does not', async () => {
    const roof = host();
    await roof.host.walk(walkAction({ elevated: true }), ALIVE);
    expect(roof.walkArgs[0]!.opts).toMatchObject({ z: 12, elevated: true });
    const upstairs = host();
    await upstairs.host.walk(walkAction({ indoor: true, elevated: true }), ALIVE);
    expect(upstairs.walkArgs[0]!.opts).toMatchObject({ z: 12 });
    expect(upstairs.walkArgs[0]!.opts).not.toHaveProperty('elevated'); // an indoor step's height is its room's, never a roof's
    const ground = host();
    await ground.host.walk(walkAction({ elevated: false }), ALIVE);
    expect(ground.walkArgs[0]!.opts).not.toHaveProperty('z');
  });

  it('a walk that did not arrive because its goal is at a height it found no way to answers elevated, not stuck; attacked still wins', async () => {
    const climb = { ok: false, message: 'stopped 15.0 m short [elevated goal: it is 15 m above you, and no way to that height was found]', elevated: true };
    expect(await host({ walk: climb }).host.walk(walkAction({ elevated: true }), ALIVE)).toMatchObject({ result: 'elevated' });
    expect(await host({ walk: { ...climb, attacked: true } }).host.walk(walkAction({ elevated: true }), ALIVE)).toMatchObject({ result: 'attacked' });
  });

  it('the host gives the controller the terrain height under a point (the agent\'s groundZAt), null when it cannot say', () => {
    expect(host({ ground: 31.5 }).host.groundZ!(1000, 2000)).toBe(31.5);
    expect(host().host.groundZ!(1000, 2000)).toBeNull();
  });

  it('a dungeon-frame step (the golden portal, cell 0x00070145, local 60,-80): precise text, the storey passed as z', async () => {
    const p = stepPoint(G_PORTAL);
    const h = host();
    await h.host.walk(walkAction({ point: p, indoor: true }), ALIVE);
    expect(h.walkArgs[0]!.target).toBe(mapCoordsText(p));
    expect(h.walkArgs[0]!.opts).toMatchObject({ z: 0 });
  });

  it('every golden step\'s place survives the map-coordinate text within 5 cm', () => {
    for (const s of [G_PORTAL, G_WALK]) {
      const p = stepPoint(s);
      const back = parseMapCoords(mapCoordsText(p))!;
      expect(Math.hypot(back.x - p.x, back.y - p.y)).toBeLessThan(0.05);
    }
  });

  it('a step in landblock column or row 0 with negative local metres is refused without asking walkTo', async () => {
    const h = host();
    const r = await h.host.walk(walkAction({ point: { x: -10, y: 1264, z: 0 }, indoor: true }), ALIVE);
    expect(r).toMatchObject({ result: 'stuck', message: 'step lies outside the map-coordinate range' });
    expect(h.walkArgs).toHaveLength(0);
    const far = await h.host.usePortal({ ...portalAction({ x: -10, y: 1264, z: 0 }), indoor: true, distanceM: 1000 }, ALIVE);
    expect(far).toMatchObject({ result: 'stuck' });
    expect(h.walkArgs).toHaveLength(0);
  });

  it('the walker is told to give up once the controller says the step is over', async () => {
    const h = host();
    let alive = true;
    await h.host.walk(walkAction(), { alive: () => alive });
    const giveUp = h.walkArgs[0]!.opts.giveUp as () => string | null;
    expect(giveUp()).toBeNull();
    alive = false;
    expect(giveUp()).toBe('the route moved on');
  });
});

describe('travel host: recall and gem', () => {
  const recall = (command: string | null, spell: string | null): RecallAction => ({ kind: 'recall', step: 0, label: 'Recall', command, spell, to: land });
  const gem = (item: string): GemAction => ({ kind: 'useGem', step: 0, label: `Use ${item}`, item, to: land });

  it('a recall command is said, and the trip waited out', async () => {
    const h = host({ portalOnSay: true });
    expect(await h.host.recall(recall('/dn', null), ALIVE)).toMatchObject({ result: 'ok' });
    expect(h.calls).toContain('say /dn');
  });

  it('a recall command that takes nowhere is refused after its wait', async () => {
    expect(await host().host.recall(recall('/dn', null), ALIVE)).toMatchObject({ result: 'refused' });
  });

  it('a gem is used by its name; one not carried is missing', async () => {
    const h = host({ inventory: [{ guid: 77, name: 'Stamped Mines Gem' }], portalOnUse: true });
    expect(await h.host.useGem(gem('stamped mines gem'), ALIVE)).toMatchObject({ result: 'ok' });
    expect(h.calls).toContain('use 77');
    const none = host({ inventory: [{ guid: 5, name: 'Pea' }] });
    expect(await none.host.useGem(gem('Stamped Mines Gem'), ALIVE)).toMatchObject({ result: 'missing' });
    expect(none.calls.filter((c) => c.startsWith('use'))).toEqual([]);
  });

  it('a gem used that opens no portal space is refused', async () => {
    const h = host({ inventory: [{ guid: 77, name: 'Stamped Mines Gem' }] });
    expect(await h.host.useGem(gem('Stamped Mines Gem'), ALIVE)).toMatchObject({ result: 'refused' });
  });
});

/**
 * The gem step against a gem the server can refuse, on a simulated clock (every sleep advances it). The fake server is ACE Gem.OnActivate's: a busy player
 * is told "You're too busy!" and the gem's cooldown is started if none runs, its enchantment reaching the client `enchantLagMs` later; a use during the
 * cooldown is told "You have used this item too recently"; any other use opens portal space.
 */
function gemWorld(w: { busyUntil?: number; cooldownLeftMs?: number; enchantLagMs?: number; refuse?: string; cooldownMs?: number; unrelatedBusy?: boolean; stopAt?: number; haltAt?: number; noCooldown?: boolean;
  /** Something that is not the gem moves the character at this time (a recall; with `death`, a death first). */
  movedAt?: number; movedTo?: string; death?: boolean; remainingMs?: number; throwAt?: number; idOf?: (guid: number) => number } = {}) {
  let t = 0;
  let seq = 0;
  const COOLDOWN = w.cooldownMs ?? 30_000;
  const events: Array<{ seq: number; type: string; text: string }> = [];
  const uses: number[] = [];
  const idles: number[] = [];
  let cdEnd = w.cooldownLeftMs ?? 0;
  let cdSeenFrom = 0;
  let portalAt: number | null = null;
  let halted = false;
  let cell = '0x00000000';
  let movedDone = false;
  const notes: string[] = [];
  const say = (text: string): void => { events.push({ seq: ++seq, type: 'chat', text }); };
  const portal = (to = '0xA9B4001C'): void => { cell = to; events.push({ seq: ++seq, type: 'portal', text: 'entered portal space' }, { seq: ++seq, type: 'portal', text: 'arrived' }); };
  const api = {
    self: () => ({ pos: here, cell }),
    inventory: () => [{ guid: 7, name: 'Stamped Mines Gem' }],
    status: () => ({ screen: 'world' }),
    currentSeq: () => seq,
    eventsSince: (mark: number) => { if (portalAt !== null && t >= portalAt) { portalAt = null; portal(); } return events.filter((e) => e.seq > mark); },
    stopMoving: () => ({ ok: true, message: '' }),
    sharedCooldownId: (guid: number) => (w.idOf ? w.idOf(guid) : w.noCooldown ? 0 : 221),
    cooldownRemaining: (id: number) => {
      if (w.throwAt !== undefined && t >= w.throwAt) throw new Error('boom');
      return id === 221 && t >= cdSeenFrom ? Math.max(0, cdEnd - t) / 1000 : 0;
    },
    use: async () => {
      uses.push(t);
      const answer = (line: string): { ok: boolean; message: string } => { say(line); return { ok: true, message: `used Stamped Mines Gem:\n  ${line}` }; };
      if (w.refuse) return answer(w.refuse);
      if (t < (w.busyUntil ?? 0)) {
        if (!w.noCooldown && cdEnd <= t) { cdEnd = t + COOLDOWN; cdSeenFrom = t + (w.enchantLagMs ?? 0); }
        return answer("You're too busy!");
      }
      if (cdEnd > t) return answer('You have used this item too recently');
      // Another request's busy line, with this use working: the cooldown starts, portal space follows 3 s later.
      if (w.unrelatedBusy) { cdEnd = t + COOLDOWN; portalAt = t + 3000; return answer("You're too busy!"); }
      portal();
      return { ok: true, message: 'used Stamped Mines Gem' };
    },
  };
  const h = createAgentTravelHost(api as unknown as AgentApi, {
    now: () => t,
    sleep: (ms: number) => {
      t += ms;
      if (w.haltAt !== undefined && t >= w.haltAt && !halted) { halted = true; h.halt!(); }
      if (w.movedAt !== undefined && t >= w.movedAt && !movedDone) { movedDone = true; if (w.death) events.push({ seq: ++seq, type: 'death', text: 'you died' }); portal(w.movedTo ?? '0x11110001'); }
      return Promise.resolve();
    },
  });
  const ctl = {
    alive: () => w.stopAt === undefined || t < w.stopAt,
    expectIdle: (ms: number) => { idles.push(ms); },
    note: (text: string) => { notes.push(text); },
    ...(w.remainingMs !== undefined ? { remainingMs: () => w.remainingMs! - t } : {}),
  };
  const run = () => h.useGem({ kind: 'useGem', step: 0, label: 'Use Stamped Mines Gem', item: 'Stamped Mines Gem', to: land }, ctl);
  return { run, uses, idles, notes, now: () => t };
}

describe('travel host: a gem the server refuses for a while', () => {
  it('too busy (which starts a 30 s cooldown): waits the cooldown out and the second use works, 2 uses', async () => {
    const g = gemWorld({ busyUntil: 100, enchantLagMs: 500 });
    const r = await g.run();
    expect(r.result).toBe('ok');
    expect(r.message).toContain("You're too busy!");
    expect(r.message).toMatch(/after waiting 3[12] s/);
    expect(g.uses).toHaveLength(2);
    expect(g.uses[1]! - g.uses[0]!).toBeGreaterThanOrEqual(30_000 + GEM_COOLDOWN_MARGIN_MS);
    expect(g.uses[1]! - g.uses[0]!).toBeLessThanOrEqual(30_000 + GEM_COOLDOWN_MARGIN_MS + 500);
    expect(Math.max(...g.idles)).toBeGreaterThanOrEqual(29_000); // the controller is told of the wait
  });

  it('a cooldown already running: waits it out before the first use, 1 use', async () => {
    const g = gemWorld({ cooldownLeftMs: 20_000 });
    const r = await g.run();
    expect(r).toEqual({ result: 'ok', message: 'used Stamped Mines Gem (after waiting 21 s for its cooldown)' });
    expect(g.uses).toEqual([20_000 + GEM_COOLDOWN_MARGIN_MS]);
  });

  it('refused twice: ends refused in the server\'s words, final, 2 uses', async () => {
    const g = gemWorld({ busyUntil: 1e9 });
    const r = await g.run();
    expect(r).toMatchObject({ result: 'refused', final: true });
    expect(r.message).toContain("You're too busy!");
    expect(r.message).toMatch(/waited 3[12] s/);
    expect(r.message).not.toMatch(/used Stamped/);
    expect(g.uses).toHaveLength(2);
  });

  it('another refusal: no cooldown wait and no retry, 1 use, the usual portal wait and the server\'s words', async () => {
    const g = gemWorld({ refuse: 'You are not powerful enough to use this item' });
    const r = await g.run();
    expect(r).toEqual({ result: 'refused', message: 'Stamped Mines Gem: "You are not powerful enough to use this item"; no portal space' });
    expect(g.uses).toHaveLength(1);
    expect(g.now()).toBe(ENTER_PORTAL_MS);
    expect(g.idles).toEqual([]);
  });

  it.each([['Stop', { stopAt: 10_000 }], ['halt()', { haltAt: 10_000 }]])('stopped during the wait by %s: ends at once, no further use', async (_n, stop) => {
    const g = gemWorld({ busyUntil: 100, ...stop });
    const r = await g.run();
    expect(r.result).toBe('refused');
    expect(r.message).toContain('stopped');
    expect(g.uses).toHaveLength(1);
    expect(g.now()).toBeLessThanOrEqual(10_500);
  });

  it('too busy with no cooldown data: looks for it, then uses the gem once more', async () => {
    const g = gemWorld({ busyUntil: 100, noCooldown: true });
    expect((await g.run()).result).toBe('ok');
    expect(g.uses).toEqual([0, GEM_COOLDOWN_SEEN_MS]);
  });

  it('a busy line of some other request, the use itself working: portal space during the wait is the step done, no second use', async () => {
    const g = gemWorld({ unrelatedBusy: true });
    expect((await g.run()).result).toBe('ok');
    expect(g.uses).toHaveLength(1);
    expect(g.now()).toBeLessThan(4000);
  });

  it('a clean use: one use, no wait and the same message as before', async () => {
    const g = gemWorld();
    expect(await g.run()).toEqual({ result: 'ok', message: 'used Stamped Mines Gem' });
    expect(g.uses).toEqual([0]);
    expect(g.now()).toBe(0);
    expect(g.idles).toEqual([]);
  });
});

describe('travel host: a gem step answers ok only for its own trip', () => {
  it.each([
    ['a portal 20 s into the wait', { movedAt: 20_000 }, 'moved by something else'],
    ['a recall inside the use\'s own window, landing elsewhere', { movedAt: 5000 }, 'moved by something else'],
    ['a death inside the use\'s own window', { movedAt: 5000, death: true }, 'the character died while waiting'],
    ['a death that lands in the gem\'s own landblock', { movedAt: 5000, death: true, movedTo: '0xA9B40001' }, 'the character died while waiting'],
    ['a move past the use\'s window into the gem\'s own landblock', { movedAt: 20_000, movedTo: '0xA9B40001' }, 'moved by something else'],
  ])('refused, then %s: moved, no second use, never "used"', async (_n, move, what) => {
    const g = gemWorld({ busyUntil: 100, ...move });
    const r = await g.run();
    expect(r.result).toBe('moved');
    expect(r.message).toContain(what);
    expect(r.message).not.toMatch(/used Stamped/);
    expect(r).not.toHaveProperty('final');
    expect(g.uses).toHaveLength(1);
  });

  it('a death during the portal wait of a use that drew no busy or cooldown refusal: moved, not "used"', async () => {
    const g = gemWorld({ refuse: 'You are not powerful enough to use this item', movedAt: 5000, death: true });
    const r = await g.run();
    expect(r).toEqual({ result: 'moved', message: 'Stamped Mines Gem: the character died during the use; where it stands now is not the gem\'s doing' });
    expect(g.uses).toHaveLength(1);
  });

  it('moved during the wait before the first use: moved, the gem is not sent from there', async () => {
    const g = gemWorld({ cooldownLeftMs: 20_000, movedAt: 5000 });
    const r = await g.run();
    expect(r.result).toBe('moved');
    expect(r.message).not.toMatch(/used Stamped/);
    expect(g.uses).toEqual([]);
    expect(g.now()).toBeLessThan(6000);
  });
});

describe('travel host: only the two refusals of a use are waited out', () => {
  it.each([
    'You are too busy to receive items from your vault right now. Try again in a moment.',
    'You are too busy for that right now.',
    "You're too busy! Try the refire station again later.",
    "Your pet says You're too busy!",
  ])('"%s": one use, no wait, not final', async (line) => {
    const g = gemWorld({ refuse: line });
    const r = await g.run();
    expect(r.result).toBe('refused');
    expect(r).not.toHaveProperty('final');
    expect(g.uses).toHaveLength(1);
    expect(g.idles).toEqual([]);
  });

  it.each([
    "You're too busy!",
    'You have used this item too recently',
    "You're too busy! (YoureTooBusy)",
    "You're too busy! (an attack request, refused while a use or cast of yours ran: that use goes on)",
  ])('"%s" is waited out and retried once', async (line) => {
    const g = gemWorld({ refuse: line });
    expect(await g.run()).toMatchObject({ result: 'refused', final: true });
    expect(g.uses).toHaveLength(2);
  });
});

describe('travel host: a gem\'s wait is bounded, declared and said', () => {
  it('a cooldown that cannot end inside the step\'s deadline is not waited for: no use, at once, the seconds left', async () => {
    const g = gemWorld({ cooldownLeftMs: 200_000, remainingMs: 100_000 });
    expect(await g.run()).toEqual({ result: 'refused', final: true, message: 'Stamped Mines Gem: 200 s of cooldown left, longer than this step has; not waited for' });
    expect(g.uses).toEqual([]);
    expect(g.now()).toBe(0);
  });

  it('the same after a refusal started such a cooldown', async () => {
    const g = gemWorld({ busyUntil: 100, cooldownMs: 900_000, remainingMs: 360_000 });
    const r = await g.run();
    expect(r).toMatchObject({ result: 'refused', final: true });
    expect(r.message).toMatch(/900 s of cooldown left/);
    expect(g.uses).toHaveLength(1);
    expect(g.now()).toBeLessThanOrEqual(GEM_COOLDOWN_SEEN_MS);
  });

  it('says it is waiting, and for how long', async () => {
    const g = gemWorld({ cooldownLeftMs: 20_000 });
    await g.run();
    expect(g.notes).toEqual(['waiting 20 s: Stamped Mines Gem is on cooldown']);
  });

  it.each([
    ['ends early (portal space)', { busyUntil: 100, movedAt: 3000 }],
    ['is stopped', { busyUntil: 100, stopAt: 10_000 }],
    ['throws', { cooldownLeftMs: 20_000, throwAt: 5000 }],
  ])('a declared stand that %s is ended', async (_n, world) => {
    const g = gemWorld(world);
    await g.run().catch(() => {});
    expect(g.idles.filter((ms) => ms > 0).length).toBeGreaterThan(0);
    expect(g.idles.filter((ms) => ms === 0)).toHaveLength(g.idles.filter((ms) => ms > 0).length);
    expect(g.idles.at(-1)).toBe(0);
  });
});

describe('travel host: where the gem\'s cooldown id comes from', () => {
  it('a gem never examined: the id of its public description reaches the step, which waits its cooldown out', async () => {
    // The real AgentApi accessor over a host with no appraisal record.
    const agentHost = { appraisalData: () => null, sharedCooldownId: (guid: number) => (guid === 7 ? 221 : 0) };
    const real = Object.assign(Object.create(AgentApi.prototype) as object, { host: agentHost }) as unknown as AgentApi;
    const g = gemWorld({ cooldownLeftMs: 20_000, idOf: (guid) => real.sharedCooldownId(guid) });
    expect((await g.run()).result).toBe('ok');
    expect(g.uses).toEqual([20_000 + GEM_COOLDOWN_MARGIN_MS]);
  });
});

describe('travel host: portal and talk', () => {
  const portalObj = { guid: 0x5000_0001, name: 'Portal to Holtburg', kind: 'portal', dist: 2, bearing: 0, relBearing: 0, dz: 0 };

  it('no portal at the step\'s place: the object of the step\'s own name there is used, a being or another name never', async () => {
    const door = { ...portalObj, name: 'Trap Door', kind: 'other' };
    const h = host({ nearby: [door], portalOnUse: true });
    expect(await h.host.usePortal({ ...portalAction(), name: 'Trap Door', label: 'Take Trap Door' }, ALIVE)).toMatchObject({ result: 'ok' });
    for (const wrong of [{ ...door, name: 'Old Sign' }, { ...door, kind: 'monster' }]) {
      const w = host({ nearby: [wrong], portalOnUse: true });
      expect(await w.host.usePortal({ ...portalAction(), name: 'Trap Door', label: 'Take Trap Door' }, ALIVE)).toMatchObject({ result: 'missing' });
    }
  });

  it('a portal at the step\'s place is found by position and used until the character is through', async () => {
    const h = host({ nearby: [portalObj], portalOnUse: true });
    const r = await h.host.usePortal(portalAction(), ALIVE);
    expect(r).toMatchObject({ result: 'ok' });
    expect(h.calls).toContain(`use ${0x5000_0001}`);
    expect(h.walkArgs).toHaveLength(0); // already within reach: no approach walk
  });

  it('far from the portal it walks there first, and a failed approach is that walk\'s result', async () => {
    const far = portalAction({ x: here.x + 3000, y: here.y, z: here.z });
    const h = host({ walk: { ok: false, message: 'stuck 40.0 m short' } });
    expect(await h.host.usePortal({ ...far, distanceM: 3000 }, ALIVE)).toMatchObject({ result: 'stuck' });
    expect(h.walkArgs[0]!.opts).toMatchObject({ within: 8 });
  });

  it('a portal 18 m off in x/y and 36 m above the body is on another storey: the host walks to it first, not straight to the use', async () => {
    // BelligTowerBase, 2026-12-20: 18.9 m in x/y was inside NEAR_USE_M (20), the walk was skipped, and the use found nothing within reach.
    const above = portalAction({ x: here.x + 18, y: here.y, z: here.z + 36 });
    const h = host({ nearby: [{ ...portalObj, dist: 18, bearing: 90, dz: 36 }], portalOnUse: true });
    await h.host.usePortal({ ...above, distanceM: 18 }, ALIVE);
    // the host's own approach walk goes by map coordinates (text) to within APPROACH_WITHIN_M; the use step's walk to the portal goes by guid
    const approachWalks = (w: Array<{ target: string; opts: Record<string, unknown> }>) => w.filter((x) => x.opts.within === 8);
    expect(approachWalks(h.walkArgs)).toHaveLength(1);
    // the control: the same 18 m with no height between is within use range, no approach walk
    const level = host({ nearby: [{ ...portalObj, dist: 18, bearing: 90, dz: 0 }], portalOnUse: true });
    await level.host.usePortal({ ...portalAction({ x: here.x + 18, y: here.y, z: here.z }), distanceM: 18 }, ALIVE);
    expect(approachWalks(level.walkArgs)).toHaveLength(0);
  });

  it('no portal near the place is missing', async () => {
    const h = host({ nearby: [] });
    expect(await h.host.usePortal(portalAction(), ALIVE)).toMatchObject({ result: 'missing' }); // the host's clock runs on: 30 s pass
  });

  it('talk: no such NPC near the place is missing; the right one is used and its teleport waited out', async () => {
    const act: TalkAction = { kind: 'talk', step: 0, label: 'Talk to Marae Lassel', name: 'Marae Lassel', point: { x: here.x, y: here.y + 3, z: here.z }, indoor: false, to: land, distanceM: 3 };
    const none = host({ nearby: [] });
    expect(await none.host.talk(act, ALIVE)).toMatchObject({ result: 'missing' });

    const npc = { guid: 0x7000_0002, name: 'Marae Lassel', kind: 'npc', dist: 3, bearing: 0, relBearing: 0, dz: 0 };
    const h = host({ nearby: [npc], portalOnUse: true });
    expect(await h.host.talk(act, ALIVE)).toMatchObject({ result: 'ok' });
    expect(h.calls).toContain(`use ${0x7000_0002}`);
  });
});

describe('travel host: a walk that cannot finish fails fast, and hops a portal when the rooms are joined only by one', () => {
  // The goal and the body share a landblock (192 m squares): x 5000 / 192 = 26, y 9000 / 192 = 46.
  const goal = { x: 5000, y: 9000, z: 0 };
  const near = { x: 5010, y: 9010, z: 0 };
  const indoorWalk = (over: Partial<WalkAction> = {}): WalkAction => walkAction({ indoor: true, point: goal, distanceM: 71, ...over });
  const portalAt = (guid: number, name: string, dist = 10, dz = 0) => ({ guid, name, kind: 'portal', dist, bearing: 90, relBearing: 0, dz });
  const central = portalAt(0x5000_0002, 'Central Courtyard');
  const second = portalAt(0x5000_0004, 'Inner Hall', 12);
  const exit = portalAt(0x5000_0003, 'Exit to Sanamar', 5);
  const NO_ROUTE = { ok: false, message: 'stopped 71.0 m short: no way on foot to there' };
  const OK = { ok: true, message: 'arrived' };
  const uses = (h: { calls: string[] }): string[] => h.calls.filter((c) => c.startsWith('use '));
  const hostAt = (o: FakeOpts) => host({ pos: near, portalShift: 40, ...o });
  // A portal is judged by where it leads. The nav names the landing cell of the portals on its route; the goal is in landblock (26, 46).
  const GOAL_CELL = ((26 << 24) | (46 << 16) | 0x0100) >>> 0;
  const OUTSIDE_CELL = ((7 << 24) | (7 << 16) | 0x0001) >>> 0;
  const landing = (m: Record<number, number>) => ({ portalLanding: (p: { guid: number }) => m[p.guid] ?? null });

  it('the progress watch gives up after NO_PROGRESS_MS without the body coming nearer, and a nearer step resets it', async () => {
    let t = 0;
    let x = 1000;
    const f = fakeApi({ posNow: () => ({ x, y: 2000, z: 0 }) });
    const h = createAgentTravelHost(f.api, { sleep: () => Promise.resolve(), now: () => t });
    await h.walk(indoorWalk({ point: { x: 1100, y: 2000, z: 0 } }), ALIVE);
    const giveUp = f.walkArgs[0]!.opts.giveUp as () => string | null;
    expect(giveUp()).toBeNull();
    t = NO_PROGRESS_MS - 1000;
    expect(giveUp()).toBeNull();
    x += 10; // 10 m nearer: the clock restarts
    expect(giveUp()).toBeNull();
    t += NO_PROGRESS_MS - 1000;
    expect(giveUp()).toBeNull();
    t += 2000;
    expect(giveUp()).toMatch(/no nearer the goal in 21 s/);
  });

  it('the threshold is NO_PROGRESS_M: creeping 0.2 m nearer every 10 s never resets the clock, 2 m does', async () => {
    const run = async (stepM: number): Promise<string | null> => {
      let t = 0;
      let x = 1000;
      const f = fakeApi({ posNow: () => ({ x, y: 2000, z: 0 }) });
      const h = createAgentTravelHost(f.api, { sleep: () => Promise.resolve(), now: () => t });
      await h.walk(indoorWalk({ point: { x: 1200, y: 2000, z: 0 } }), ALIVE);
      const giveUp = f.walkArgs[0]!.opts.giveUp as () => string | null;
      let why: string | null = null;
      for (let i = 0; i < 12 && why === null; i++) { t += 10_000; x += stepM; why = giveUp(); }
      return why;
    };
    expect(NO_PROGRESS_M).toBe(1.5);
    expect(await run(0.2)).toMatch(/no nearer/);
    expect(await run(2.0)).toBeNull();
  });

  // Straight-line distance is not the only progress: a doorway route can lead away from the goal, and a search tier is work.
  describe('other progress: new cells, a shorter route, a new search tier', () => {
    type Progress = { tierStarts: number; routeLeftM: number | null; routeEpoch: number };
    const setup = async (indoor: boolean) => {
      const clock = { t: 0 };
      const body = { x: 1000, cell: 0x01230100 };
      const f = fakeApi({ posNow: () => ({ x: body.x, y: 2000, z: 0 }), cellNow: () => `0x${body.cell.toString(16).padStart(8, '0')}` });
      const h = createAgentTravelHost(f.api, { sleep: () => Promise.resolve(), now: () => clock.t });
      await h.walk(indoor ? indoorWalk({ point: { x: 1100, y: 2000, z: 0 } }) : walkAction({ indoor: false, point: { x: 9000, y: 11000, z: 0 } }), ALIVE);
      const o = f.walkArgs[0]!.opts;
      return { clock, body, giveUp: o.giveUp as () => string | null, progress: o.progress as Progress };
    };

    it('hands walkTo the progress object it reads, starting empty', async () => {
      const { progress } = await setup(true);
      expect(progress).toEqual({ tierStarts: 0, routeLeftM: null, routeEpoch: 0 });
    });

    it('a corridor leading away from the goal for 30 s, entering a new cell every 5 s, does not give up; standing still afterwards does', async () => {
      const { clock, body, giveUp } = await setup(true);
      expect(giveUp()).toBeNull();
      for (let i = 0; i < 6; i++) { clock.t += 5000; body.x -= 4; body.cell += 1; expect(giveUp(), `at ${clock.t} ms`).toBeNull(); }
      // 30 s of walking away, never nearer: the same cell from here on is the stall the watch is for.
      clock.t += NO_PROGRESS_MS - 1000;
      expect(giveUp()).toBeNull();
      clock.t += 2000;
      expect(giveUp()).toMatch(/no nearer the goal in 51 s \(window 20 s \+ 30 s forgiven for 6 cell;/);
    });

    it('new cells forgive only up to NO_PROGRESS_EXTRA_MAX_MS in all: a walk that enters a new cell every second is given up by 20 s + the ceiling + one poll', async () => {
      const { clock, body, giveUp } = await setup(true);
      let at: number | null = null;
      for (let i = 0; i < 120 && at === null; i++) { clock.t += 1000; body.x -= 1; body.cell += 1; if (giveUp() !== null) at = clock.t; }
      expect(NO_PROGRESS_EXTRA_MAX_MS).toBe(40_000);
      expect(at).not.toBeNull();
      // The clock starts at the walk's first poll (1 s in); the walk is cut one poll after the window and the ceiling are spent.
      expect(at!).toBeGreaterThan(1000 + NO_PROGRESS_MS + NO_PROGRESS_EXTRA_MAX_MS);
      expect(at!).toBeLessThanOrEqual(1000 + NO_PROGRESS_MS + NO_PROGRESS_EXTRA_MAX_MS + 1000);
    });

    it('a body standing in one cell for NO_PROGRESS_MS gives up, and pacing between two cells earns nothing past the first visit', async () => {
      const still = await setup(true);
      expect(still.giveUp()).toBeNull();
      still.clock.t += NO_PROGRESS_MS + 1000;
      expect(still.giveUp()).toMatch(/^no nearer the goal in 21 s \(window 20 s; /);
      const pace = await setup(true);
      let why: string | null = null;
      for (let i = 0; i < 12 && why === null; i++) { pace.clock.t += 5000; pace.body.cell = 0x01230100 + (i % 2); why = pace.giveUp(); }
      expect(why).toMatch(/no nearer/);
      // One new cell was entered (the other of the two) and forgiven once.
      expect(why).toMatch(/forgiven for 1 cell/);
    });

    it('a doorway route that gets shorter is progress even while the straight line grows; creeping 0.2 m a poll is not', async () => {
      const run = async (stepM: number): Promise<string | null> => {
        const { clock, body, giveUp, progress } = await setup(true);
        let why: string | null = null;
        progress.routeLeftM = 200;
        for (let i = 0; i < 4 && why === null; i++) { clock.t += 10_000; body.x -= 5; progress.routeLeftM -= stepM; why = giveUp(); }
        return why;
      };
      expect(await run(3)).toBeNull();
      expect(await run(0.2)).toMatch(/no nearer/);
    });

    it('a route put in place of the old one is measured against itself: a re-plan onto a longer route still earns credit as it shortens', async () => {
      const { clock, giveUp, progress } = await setup(true);
      progress.routeLeftM = 100;
      expect(giveUp()).toBeNull();
      clock.t = 10_000; progress.routeLeftM = 95; expect(giveUp()).toBeNull(); // shorter: credit
      // A re-plan: another route, longer than the best of the first (95).
      clock.t = 20_000; progress.routeEpoch = 1; progress.routeLeftM = 200; expect(giveUp()).toBeNull();
      clock.t = 28_000; progress.routeLeftM = 190; expect(giveUp()).toBeNull(); // shorter than its own best: credit
      clock.t = 31_000; expect(giveUp()).toBeNull(); // 3 s after the credit; without it the clock (last credit at 10 s) would be 21 s old
      // The same walk with no re-plan seen (epoch unchanged): 190 is not under 95, so it earns nothing and the walk is cut at 31 s.
      const same = await setup(true);
      same.progress.routeLeftM = 100;
      same.giveUp();
      same.clock.t = 10_000; same.progress.routeLeftM = 95; same.giveUp();
      same.clock.t = 20_000; same.progress.routeLeftM = 200; same.giveUp();
      same.clock.t = 28_000; same.progress.routeLeftM = 190; same.giveUp();
      same.clock.t = 31_000;
      expect(same.giveUp()).toMatch(/no nearer/);
    });

    it('a re-plan (the walk routing round a doorway its search found no way into) forgives the time spent finding that out; the same walk with no re-plan is cut', async () => {
      const { clock, giveUp, progress } = await setup(true);
      progress.routeLeftM = 100;
      expect(giveUp()).toBeNull();
      clock.t = 15_000; progress.routeEpoch = 1; progress.routeLeftM = 100;
      expect(giveUp()).toBeNull();
      clock.t = 34_000; expect(giveUp()).toBeNull(); // 19 s after the turn to the new route
      clock.t = 36_000; expect(giveUp()).toMatch(/no nearer the goal in 36 s \(window 20 s \+ 15 s forgiven for 1 route;/);
      const same = await setup(true);
      same.progress.routeLeftM = 100;
      same.giveUp();
      same.clock.t = 15_000; same.giveUp();
      same.clock.t = 34_000;
      expect(same.giveUp()).toMatch(/no nearer/);
    });

    it('a new search tier restarts the clock once; the same count again earns nothing more', async () => {
      const { clock, giveUp, progress } = await setup(true);
      giveUp();
      clock.t += 15_000; progress.tierStarts = 1; expect(giveUp()).toBeNull();
      clock.t += 15_000; expect(giveUp()).toBeNull();
      clock.t += 6000;
      expect(giveUp()).toMatch(/no nearer the goal in 36 s \(window 20 s \+ 15 s forgiven for 1 tier;/);
    });

    it('only NO_PROGRESS_TIER_RESETS tiers per walk are credited', async () => {
      const { clock, giveUp, progress } = await setup(true);
      expect(NO_PROGRESS_TIER_RESETS).toBe(6);
      giveUp();
      // A new tier every second: the first six are forgiven (1 s each), the rest are not.
      for (let i = 1; i <= 9; i++) { clock.t = i * 1000; progress.tierStarts = i; expect(giveUp()).toBeNull(); }
      clock.t = 26_000; expect(giveUp()).toBeNull(); // the clock stands at 6 s: 20 s old
      clock.t = 27_000; expect(giveUp()).toMatch(/forgiven for 6 tier/);
    });

    it('all credits share one ceiling: cells, re-plans and tiers together forgive at most NO_PROGRESS_EXTRA_MAX_MS', async () => {
      const { clock, body, giveUp, progress } = await setup(true);
      progress.routeLeftM = 500;
      let at: number | null = null;
      for (let i = 1; i <= 200 && at === null; i++) {
        clock.t = i * 1000;
        body.x -= 1; body.cell += i % 3 === 0 ? 1 : 0; progress.routeEpoch += i % 3 === 1 ? 1 : 0; progress.tierStarts = Math.min(6, Math.floor(i / 7));
        if (giveUp() !== null) at = clock.t;
      }
      expect(at).not.toBeNull();
      expect(at!).toBeLessThanOrEqual(1000 + NO_PROGRESS_MS + NO_PROGRESS_EXTRA_MAX_MS + 1000);
    });

    it('a real straight-line gain refills the ceiling: after one, a corridor of new cells survives about 60 s again; with no gain the walk is cut at about 60 s', async () => {
      // Phase 1: 50 s of corridor away from the goal, a new cell every second (spends the whole 40 s ceiling). Phase 2: a real gain on the goal.
      // Phase 3: a corridor away again, a new cell every second.
      const run = async (gain: boolean): Promise<{ gainAt: number; cutAt: number | null }> => {
        const { clock, body, giveUp } = await setup(true);
        giveUp(); // first poll, t = 0, 100 m off
        let t = 0;
        const tick = (): string | null => { t += 1000; clock.t = t; body.x -= 1; body.cell += 1; return giveUp(); };
        for (let i = 0; i < 50; i++) expect(tick(), `phase 1 at ${t} ms`).toBeNull();
        let gainAt = t;
        if (gain) { gainAt = t += 1000; clock.t = t; body.x = 1020; body.cell += 1; expect(giveUp()).toBeNull(); } // 100 m -> 80 m off
        let cutAt: number | null = null;
        for (let i = 0; i < 100 && cutAt === null; i++) if (tick() !== null) cutAt = t;
        return { gainAt, cutAt };
      };
      const withGain = await run(true);
      expect(withGain.cutAt).not.toBeNull();
      expect(withGain.cutAt! - withGain.gainAt).toBeGreaterThan(NO_PROGRESS_MS + NO_PROGRESS_EXTRA_MAX_MS);
      expect(withGain.cutAt! - withGain.gainAt).toBeLessThanOrEqual(NO_PROGRESS_MS + NO_PROGRESS_EXTRA_MAX_MS + 2000);
      // No gain: the same walk, 50 s of corridor and on, is cut about 60 s after its first poll (the ceiling was spent in phase 1).
      const without = await run(false);
      expect(without.cutAt).not.toBeNull();
      expect(without.cutAt!).toBeLessThanOrEqual(NO_PROGRESS_MS + NO_PROGRESS_EXTRA_MAX_MS + 2000);
    });

    it('a tier whose credit forgives nothing does not spend the cap', async () => {
      const { clock, giveUp, progress } = await setup(true);
      giveUp();
      // Tiers one after another at one instant: the first forgives the idle time (here 1 s), the other five find none to forgive, so only one cap slot is used.
      clock.t = 1000;
      for (let i = 1; i <= 6; i++) { progress.tierStarts = i; expect(giveUp()).toBeNull(); }
      // The cap has five slots left: a tier every second for five more seconds is forgiven each time, so the clock stands at 6 s.
      for (let i = 7; i <= 11; i++) { clock.t = (i - 5) * 1000; progress.tierStarts = i; expect(giveUp()).toBeNull(); }
      clock.t = 26_000; expect(giveUp()).toBeNull();
      clock.t = 27_000; expect(giveUp()).toMatch(/forgiven for 6 tier/);
    });

    it('outdoors the watch stays off, whatever the cells, route and tiers say (as before)', async () => {
      const { clock, body, giveUp, progress } = await setup(false);
      expect(giveUp()).toBeNull();
      clock.t += 10 * NO_PROGRESS_MS;
      expect(giveUp()).toBeNull();
      body.cell += 1; progress.tierStarts = 3; progress.routeLeftM = 10;
      clock.t += 10 * NO_PROGRESS_MS;
      expect(giveUp()).toBeNull();
    });

    it('the give-up text still matches HOPPABLE and not NOT_HOPPABLE, with and without credits', async () => {
      const plain = await setup(true);
      plain.giveUp();
      plain.clock.t += 25_000;
      const a = plain.giveUp()!;
      const credited = await setup(true);
      credited.giveUp();
      credited.clock.t = 10_000; credited.body.cell += 1; credited.progress.tierStarts = 1; credited.progress.routeLeftM = 90; credited.giveUp();
      credited.clock.t = 90_000;
      const b = credited.giveUp()!;
      for (const why of [a, b]) {
        expect(why).toMatch(/no nearer the goal/);
        expect(`stopped 40.0 m short: ${why}`).toMatch(HOPPABLE);
        expect(why).not.toMatch(NOT_HOPPABLE);
      }
      expect(b).toMatch(/forgiven for/);
    });

    it('a portal-only walk (no route, every sign of life going) is given up well inside the controller\'s window and the walk\'s deadline, and the host hops', async () => {
      const clock = { t: 0 };
      let cell = 0x01230100;
      let giveUpAt: number | null = null;
      let gaveUpWith = '';
      let timeoutMs = 0;
      let walking = false;
      let tick = 0;
      const portal = { guid: 0x5000_0002, name: 'Central Courtyard', kind: 'portal', dist: 10, bearing: 90, relBearing: 0, dz: 0 };
      const f = fakeApi({
        pos: { x: 5010, y: 9010, z: 0 }, nearby: [portal], portalOnUse: true, portalShift: 40,
        cellNow: () => `0x${cell.toString(16).padStart(8, '0')}`,
        // The first walk is the stuck one: a cell, a re-plan and (for a while) a search tier every second, never nearer the goal by line or by route.
        walkImpl: async (n, opts) => {
          if (n > 0) return { ok: true, message: 'arrived' };
          timeoutMs = opts.timeoutMs as number;
          const giveUp = opts.giveUp as () => string | null;
          const progress = opts.progress as { tierStarts: number; routeLeftM: number | null; routeEpoch: number };
          progress.routeLeftM = 400;
          walking = true;
          for (let i = 0; i < 300; i++) {
            clock.t += 1000; cell += 1; progress.routeEpoch++; progress.tierStarts = Math.min(6, i);
            const why = giveUp();
            if (why) { walking = false; giveUpAt = clock.t; gaveUpWith = why; return { ok: false, message: `stopped 70.0 m short: ${why}` }; }
          }
          return { ok: false, message: 'timed out 70.0 m short after 95 s' };
        },
      });
      // Inside the stuck walk the clock is exactly the simulated seconds; outside it ticks a little per read, so a use step's own waits end.
      const h = createAgentTravelHost(f.api, { sleep: () => Promise.resolve(), now: () => (walking ? clock.t : clock.t + tick++) });
      const r = await h.walk(indoorWalk(), { alive: () => true, remainingMs: () => 200_000 });
      expect(giveUpAt).not.toBeNull();
      expect(gaveUpWith).toMatch(HOPPABLE);
      expect(giveUpAt!).toBeLessThan(Math.min(timeoutMs, 90_000));
      expect(giveUpAt!).toBeLessThanOrEqual(1000 + NO_PROGRESS_MS + NO_PROGRESS_EXTRA_MAX_MS + 1000); // the first poll is 1 s in
      // The answer was one a hop reads: the portal was used and the walk after it arrived.
      expect(r).toMatchObject({ result: 'ok' });
      expect(r.message).toContain('through Central Courtyard');
    });
  });

  it('the watch is for indoor walks only, and every walk starts a fresh one', async () => {
    let t = 0;
    const f = fakeApi({ posNow: () => near });
    const h = createAgentTravelHost(f.api, { sleep: () => Promise.resolve(), now: () => t });
    await h.walk(walkAction({ indoor: false, point: { x: 9000, y: 11000, z: 0 } }), ALIVE);
    const outdoor = f.walkArgs[0]!.opts.giveUp as () => string | null;
    outdoor();
    t = 10 * NO_PROGRESS_MS;
    expect(outdoor()).toBeNull();
    await h.walk(indoorWalk(), ALIVE);
    const indoor = f.walkArgs[1]!.opts.giveUp as () => string | null;
    expect(indoor()).toBeNull(); // first look at this walk: its own clock starts here, not at t = 0
  });

  it('indoors, a no-route walk uses the nearest portal that is not the way out, then walks again', async () => {
    const h = host({ pos: near, portalShift: 40, nearby: [exit, central], portalOnUse: true, walks: [NO_ROUTE, OK] }, landing({ [exit.guid]: OUTSIDE_CELL }));
    const r = await h.host.walk(indoorWalk(), ALIVE);
    expect(r).toMatchObject({ result: 'ok' });
    expect(r.message).toContain('through Central Courtyard');
    // the failed walk, the use step's own walk to the portal, the walk after it
    expect(h.walkArgs).toHaveLength(3);
    expect(uses(h)).toEqual([`use ${central.guid}`]);
  });

  it('the hop count is HOP_MAX: two untried portals, every walk failing, exactly HOP_MAX uses', async () => {
    const h = hostAt({ nearby: [central, second, portalAt(0x5000_0005, 'Third', 14)], portalOnUse: true, walks: [NO_ROUTE, OK, NO_ROUTE, OK, NO_ROUTE] });
    const r = await h.host.walk(indoorWalk(), ALIVE);
    expect(HOP_MAX).toBe(2);
    expect(uses(h)).toHaveLength(HOP_MAX);
    expect(r).toMatchObject({ result: 'stuck' });
    expect(r.message).toMatch(/after 2 portal hops/);
  });

  it('a use that fails is not a hop: the next portal is tried, and only successes count', async () => {
    // walks: the failed walk; the use step's walk to portal 1 fails (refused); to portal 2 succeeds; the walk after it succeeds.
    const h = hostAt({ nearby: [central, second], portalOnUse: true, walks: [NO_ROUTE, NO_ROUTE, OK] });
    const r = await h.host.walk(indoorWalk(), ALIVE);
    expect(r).toMatchObject({ result: 'ok' });
    expect(r.message).toContain('through Inner Hall');
  });

  it('after the hop the walk is run again under its own answer: attacked stays attacked, a timeout stays a timeout', async () => {
    const hit = hostAt({ nearby: [central, second], portalOnUse: true, walks: [NO_ROUTE, OK, { ok: false, message: 'a Drudge attacked', attacked: true }] });
    expect(await hit.host.walk(indoorWalk(), ALIVE)).toMatchObject({ result: 'attacked' });
    expect(uses(hit)).toHaveLength(1);
    const slow = hostAt({ nearby: [central, second], portalOnUse: true, walks: [NO_ROUTE, OK, { ok: false, message: 'timed out 12.0 m short after 90 s' }] });
    expect(await slow.host.walk(indoorWalk(), ALIVE)).toMatchObject({ result: 'timeout' });
    expect(uses(slow)).toHaveLength(1);
  });

  it('a hop is not started without HOP_MIN_LEFT_MS of the step left, and the second hop needs it too', async () => {
    const short = hostAt({ nearby: [central, second], portalOnUse: true, walks: [NO_ROUTE] });
    const r = await short.host.walk(indoorWalk(), { alive: () => true, remainingMs: () => HOP_MIN_LEFT_MS - 1 });
    expect(r).toMatchObject({ result: 'stuck' });
    expect(uses(short)).toEqual([]);
    expect(r.message).toContain('too little of the step');
    let left = HOP_MIN_LEFT_MS + 5000;
    const late = hostAt({ nearby: [central, second], portalOnUse: true, onUse: () => { left = HOP_MIN_LEFT_MS - 1; }, walks: [NO_ROUTE, OK, NO_ROUTE] });
    await late.host.walk(indoorWalk(), { alive: () => true, remainingMs: () => left });
    expect(uses(late)).toHaveLength(1);
  });

  it('the trip\'s time counts: no hop with 44 s left, a hop with 46 s', async () => {
    expect(HOP_MIN_LEFT_MS).toBe(45_000);
    const no = hostAt({ nearby: [central], portalOnUse: true, walks: [NO_ROUTE, OK] });
    expect(await no.host.walk(indoorWalk(), { alive: () => true, remainingMs: () => 44_000 })).toMatchObject({ result: 'stuck' });
    expect(uses(no)).toEqual([]);
    const yes = hostAt({ nearby: [central], portalOnUse: true, walks: [NO_ROUTE, OK] });
    expect(await yes.host.walk(indoorWalk(), { alive: () => true, remainingMs: () => 46_000 })).toMatchObject({ result: 'ok' });
    expect(uses(yes)).toHaveLength(1);
  });

  // The real texts walkTo gives (AgentApi.ts line numbers at the time of writing).
  const REAL: Array<[string, string, boolean]> = [
    ['13226 no way out of here on foot', 'stuck 12.0 m short: no way out of here on foot, nor by any jump or drop your health can take. The ground you can reach is closed in (about 30 m²). Go back the way you came (ac_trace), or /lifestone if you are trapped.', true],
    ['12774 went round in circles', 'stuck 12.0 m short: the walk went round in circles (back where it was 40 s ago, no nearer), so no walkable way', true],
    ['14541 cut off', 'stopped 71.0 m short: no way on foot to there: no doorway, stair or ramp joins the two parts either way (the openings overhead are 6+ m up, past your 1.1 m jump)', true],
    ['11556 a body stands in the doorway', 'stuck 9.0 m short (Drudge #7a1 stands in the doorway at 12 N (cell 0x720201F2), and its body blocks the opening: the doorway route there goes only through that doorway, no other doorway leads there, and it is not a door a walk opens). ac_appraise or ac_look at it', false],
    ['11417 locked door, a key lies about', 'stuck 5.0 m short (the only doorway route goes through Door #701d2021, found locked). A Iron Key lies 8 m away: pick it up (ac_pick_up) and walk again, and the walk uses it on the locked door.', false],
    ['a door that will not open', 'stopped 3.0 m short: a door that will not open', false],
    ['stuck for another cause', 'stuck 4.0 m short (Door #12 would not open: it needs a lever)', false],
  ];
  it.each(REAL)('the real walkTo text %s is hoppable: %s', (_n, text, hop) => {
    expect(HOPPABLE.test(text) && !NOT_HOPPABLE.test(text)).toBe(hop);
  });

  it('a body standing in the only doorway, or a key lying about, does not hop even when the cut-off note is appended to the same message', async () => {
    const note = ' no way on foot to there: no doorway, stair or ramp joins the two parts either way';
    for (const i of [3, 4]) {
      const h = hostAt({ nearby: [central], portalOnUse: true, walks: [{ ok: false, message: REAL[i]![1] + note }, OK] });
      expect(await h.host.walk(indoorWalk(), ALIVE)).toMatchObject({ result: 'stuck' });
      expect(h.calls).toEqual([]);
    }
  });

  it('a chain: a portal that stays in the landblock the walk set off in is a link, one that leaves both stops', async () => {
    // set off in landblock x 25 (4800..4991), goal in 26 (4992..5183): +40 twice stays in the origin landblock (links of a chain), +5000 leaves both
    const chain = host({ pos: { x: 4800, y: 9010, z: 0 }, nearby: [central, second], portalOnUse: true, portalShift: 40, walks: [NO_ROUTE, OK, NO_ROUTE, OK, OK] });
    expect(await chain.host.walk(indoorWalk(), ALIVE)).toMatchObject({ result: 'ok' });
    expect(uses(chain)).toHaveLength(2);
    const away = host({ pos: { x: 4800, y: 9010, z: 0 }, nearby: [central, second], portalOnUse: true, portalShift: 5000, walks: [NO_ROUTE, OK, OK] });
    const r = await away.host.walk(indoorWalk(), ALIVE);
    expect(r).toMatchObject({ result: 'stuck' });
    expect(r.message).toContain("left the goal's landblock");
    expect(uses(away)).toHaveLength(2); // the hop, and the one try back by the portal at the arrival point
  });

  it('a failure a portal cannot fix never hops: a point out of range, a door', async () => {
    const neg = hostAt({ nearby: [central], portalOnUse: true });
    expect(await neg.host.walk(indoorWalk({ point: { x: -10, y: 1264, z: 0 } }), ALIVE)).toMatchObject({ result: 'stuck' });
    expect(neg.calls).toEqual([]);
    const door = hostAt({ nearby: [central], portalOnUse: true, walks: [{ ok: false, message: 'stopped 3.0 m short: a door that will not open' }] });
    expect(await door.host.walk(indoorWalk(), ALIVE)).toMatchObject({ result: 'stuck' });
    expect(door.calls).toEqual([]);
  });

  it('a hop that leaves the goal\'s landblock stops there: stuck, no walk from the new place (the way back is tried once, then stuck)', async () => {
    const h = hostAt({ portalShift: 4000, nearby: [portalAt(0x5000_0006, 'Holtburg')], portalOnUse: true, walks: [NO_ROUTE, OK, OK] });
    const r = await h.host.walk(indoorWalk(), ALIVE);
    expect(r).toMatchObject({ result: 'stuck' });
    expect(r.message).toContain("left the goal's landblock through Holtburg");
    expect(uses(h)).toHaveLength(2); // the hop, and the one try to go back by the portal at the arrival point (which led still further)
    expect(h.walkArgs.filter((w) => w.target === mapCoordsText(goal))).toHaveLength(1); // the failed walk only: none to the goal after the hop
  });

  describe('a portal whose landing is unknown', () => {
    const NAMES_OUT = ['Exit to Sanamar', 'Leave the Hall', 'Return to Town', 'Recall Point', 'Town Network', 'Surface'];
    it.each(NAMES_OUT)('with the generic exit word in its name (%s) is not hopped', async (name) => {
      const h = host({ pos: near, portalShift: 40, nearby: [portalAt(0x5000_0030, name)], portalOnUse: true, walks: [NO_ROUTE, OK, OK] }, landing({}));
      expect(await h.host.walk(indoorWalk(), ALIVE)).toMatchObject({ result: 'stuck' });
      expect(uses(h)).toEqual([]);
    });
    it('and a neutral name is hopped; the exit words are only a fallback: a KNOWN landing inside the goal\'s landblock wins over the name', async () => {
      const neutral = host({ pos: near, portalShift: 40, nearby: [portalAt(0x5000_0031, 'Returning Hall')], portalOnUse: true, walks: [NO_ROUTE, OK, OK] }, landing({}));
      await neutral.host.walk(indoorWalk(), ALIVE);
      expect(uses(neutral)).toEqual([`use ${0x5000_0031}`]);
      const known = host({ pos: near, portalShift: 40, nearby: [portalAt(0x5000_0032, 'Surface')], portalOnUse: true, walks: [NO_ROUTE, OK, OK] }, landing({ 0x5000_0032: GOAL_CELL }));
      await known.host.walk(indoorWalk(), ALIVE);
      expect(uses(known)).toEqual([`use ${0x5000_0032}`]);
    });

    // A neutral name that leads out: the hop is made (nothing says otherwise), the body lands in another landblock, goes back by the portal at the arrival point,
    // and the portal is not tried again in this trip.
    const LEADS_OUT = 0x5000_0040;
    const BACK = 0x5000_0041;
    const outRig = (backWorks: boolean, arrival: Array<ReturnType<typeof portalAt>> = [portalAt(BACK, 'Hall Door', 3)], landings: Record<number, number> = {}) => {
      let x = near.x;
      let n = 0;
      const o: FakeOpts = {
        pos: near, posNow: () => ({ x, y: near.y, z: 0 }), nearby: [portalAt(LEADS_OUT, 'Quiet Pool')], portalOnUse: true, walkImpl: async (_n, wo) => (wo.giveUp !== undefined && wo.within === 3 ? NO_ROUTE : OK),
        onUse: () => { n++; if (n === 1) { x = near.x + 5000; o.nearby = arrival; } else if (backWorks) { x = near.x; o.nearby = [portalAt(LEADS_OUT, 'Quiet Pool')]; } },
      };
      let epoch = 0;
      const h = host(o, { ...landing(landings), tripEpoch: () => epoch });
      return { h, o, nextTrip: () => { epoch++; } };
    };

    it('leads out: recovery uses the nearest portal at the arrival point, then stuck is NOT returned for the way back; the portal is remembered and not tried again in the trip', async () => {
      const { h, o, nextTrip } = outRig(true);
      const r = await h.host.walk(indoorWalk(), ALIVE);
      expect(uses(h)).toEqual([`use ${LEADS_OUT}`, `use ${BACK}`]);
      expect(r.message).not.toContain('no way back');
      expect(r.message).toMatch(/after 1 portal hop/);
      // the same trip, another walk step: the portal that led out is passed over
      o.nearby = [portalAt(LEADS_OUT, 'Quiet Pool')];
      await h.host.walk(indoorWalk(), ALIVE);
      expect(uses(h)).toEqual([`use ${LEADS_OUT}`, `use ${BACK}`]);
      // a new trip forgets it
      nextTrip();
      o.nearby = [portalAt(LEADS_OUT, 'Quiet Pool')];
      await h.host.walk(indoorWalk(), ALIVE);
      expect(uses(h).filter((u) => u === `use ${LEADS_OUT}`).length).toBeGreaterThan(1); // tried again: the memory ended with the trip
    });

    const HUB = 0x5000_0042;
    it('the way back prefers a portal whose landing is KNOWN to return, over a nearer hub portal that is only the nearest', async () => {
      const { h } = outRig(true, [portalAt(HUB, 'Hall Door', 5), portalAt(BACK, 'Side Door', 8)], { [BACK]: GOAL_CELL });
      await h.host.walk(indoorWalk(), ALIVE);
      expect(uses(h)).toEqual([`use ${LEADS_OUT}`, `use ${BACK}`]);
    });

    it('a portal known to lead further out is never the way back, even when it is the nearest', async () => {
      const { h } = outRig(true, [portalAt(HUB, 'Hall Door', 2), portalAt(BACK, 'Side Door', 8)], { [HUB]: OUTSIDE_CELL });
      await h.host.walk(indoorWalk(), ALIVE);
      expect(uses(h)).toEqual([`use ${LEADS_OUT}`, `use ${BACK}`]);
    });

    it('with no known landing the paired portal (within 3 m of the arrival) is used; a portal only found by being nearest is called a guess in the failure', async () => {
      const paired = outRig(true, [portalAt(HUB, 'Hall Door', 6), portalAt(BACK, 'Side Door', 2.5)]);
      await paired.h.host.walk(indoorWalk(), ALIVE);
      expect(uses(paired.h)).toEqual([`use ${LEADS_OUT}`, `use ${BACK}`]);
      const guessed = outRig(false, [portalAt(HUB, 'Hall Door', 6)]);
      const r = await guessed.h.host.walk(indoorWalk(), ALIVE);
      expect(r.message).toContain('no way back');
      expect(r.message).toContain('a guess');
      const pairedFail = outRig(false, [portalAt(BACK, 'Side Door', 2.5)]);
      expect((await pairedFail.h.host.walk(indoorWalk(), ALIVE)).message).not.toContain('a guess');
    });

    it('leads out and no portal brings the body back: stuck, naming the portal and the failed way back', async () => {
      const { h } = outRig(false);
      const r = await h.host.walk(indoorWalk(), ALIVE);
      expect(r).toMatchObject({ result: 'stuck' });
      expect(r.message).toContain("left the goal's landblock through Quiet Pool");
      expect(r.message).toContain('no way back');
    });
  });

  it('an attack or a timeout on the walk to the portal ends the step with that answer, with no use', async () => {
    const far = portalAt(0x5000_0008, 'Far Portal', 30); // beyond NEAR_USE_M: the host walks to it first
    const hit = hostAt({ nearby: [far, second], portalOnUse: true, walks: [NO_ROUTE, { ok: false, message: 'a Drudge attacked', attacked: true }] });
    expect(await hit.host.walk(indoorWalk(), ALIVE)).toMatchObject({ result: 'attacked' });
    expect(uses(hit)).toEqual([]);
    const slow = hostAt({ nearby: [far, second], portalOnUse: true, walks: [NO_ROUTE, { ok: false, message: 'timed out 12.0 m short after 90 s' }] });
    expect(await slow.host.walk(indoorWalk(), ALIVE)).toMatchObject({ result: 'timeout' });
    expect(uses(slow)).toEqual([]);
  });

  it('a portal on another storey is not the way on, and a nearer one on this floor wins', async () => {
    const below = portalAt(0x5000_0007, 'Pit Portal', 4, -8);
    const h = hostAt({ nearby: [below, central], portalOnUse: true, walks: [NO_ROUTE, OK, OK] });
    await h.host.walk(indoorWalk(), ALIVE);
    expect(uses(h)).toEqual([`use ${central.guid}`]);
  });

  it('the dungeon\'s way out (its destination outside the goal\'s landblock) is never a hop, with no other portal the walk fails as before', async () => {
    const h = host({ pos: near, portalShift: 40, nearby: [exit], portalOnUse: true, walks: [NO_ROUTE] }, landing({ [exit.guid]: OUTSIDE_CELL }));
    expect(await h.host.walk(indoorWalk(), ALIVE)).toMatchObject({ result: 'stuck' });
    expect(uses(h)).toEqual([]);
    expect(h.walkArgs).toHaveLength(1);
  });

  it('a portal whose destination lies outside the goal\'s landblock is not hopped, whatever it is called; with the same name and a destination inside it is', async () => {
    for (const name of ['Surface', 'Exit to Sanamar', 'Quiet Pool']) {
      const out = host({ pos: near, portalShift: 40, nearby: [portalAt(0x5000_0020, name)], portalOnUse: true, walks: [NO_ROUTE, OK, OK] }, landing({ 0x5000_0020: OUTSIDE_CELL }));
      expect(await out.host.walk(indoorWalk(), ALIVE)).toMatchObject({ result: 'stuck' });
      expect(uses(out)).toEqual([]);
      expect(out.walkArgs).toHaveLength(1);
      const inside = host({ pos: near, portalShift: 40, nearby: [portalAt(0x5000_0020, name)], portalOnUse: true, walks: [NO_ROUTE, OK, OK] }, landing({ 0x5000_0020: GOAL_CELL }));
      expect(await inside.host.walk(indoorWalk(), ALIVE)).toMatchObject({ result: 'ok' });
      expect(uses(inside)).toEqual([`use ${0x5000_0020}`]);
    }
  });

  it('the nearer portal that leaves the landblock is passed over for a farther one that stays; a portal the nav does not place is still tried (the check after the hop ends a wrong one)', async () => {
    const leaves = portalAt(0x5000_0021, 'Hall A', 4);
    const stays = portalAt(0x5000_0022, 'Hall B', 9);
    const h = host({ pos: near, portalShift: 40, nearby: [leaves, stays], portalOnUse: true, walks: [NO_ROUTE, OK, OK] }, landing({ 0x5000_0021: OUTSIDE_CELL, 0x5000_0022: GOAL_CELL }));
    await h.host.walk(indoorWalk(), ALIVE);
    expect(uses(h)).toEqual([`use ${0x5000_0022}`]);
    const unknown = host({ pos: near, portalShift: 40, nearby: [portalAt(0x5000_0023, 'Hall C')], portalOnUse: true, walks: [NO_ROUTE, OK, OK] }, landing({}));
    await unknown.host.walk(indoorWalk(), ALIVE);
    expect(uses(unknown)).toEqual([`use ${0x5000_0023}`]);
  });

  it.each([['Surface', null, false], ['Exit to Sanamar', null, false], ['Quiet Pool', null, true], ['Surface', GOAL_CELL, true], ['Quiet Pool', OUTSIDE_CELL, false]])('hopStaysInGoalLandblock by name %s, landing %s is %s', (name, cell, stays) => {
    expect(hopStaysInGoalLandblock(cell, '26,46', name)).toBe(stays);
  });

  it.each([[null, true], [GOAL_CELL, true], [OUTSIDE_CELL, false], [((26 << 24) | (47 << 16) | 0x0100) >>> 0, false], [((25 << 24) | (46 << 16) | 0x0100) >>> 0, false]])('hopStaysInGoalLandblock(%s) is %s', (cell, stays) => {
    expect(hopStaysInGoalLandblock(cell, '26,46')).toBe(stays);
  });

  it('an outdoor walk, or one stopped by an attack, never hops, and a walk under attack that is interrupted is not hopped', async () => {
    const out = hostAt({ nearby: [central], portalOnUse: true, walks: [NO_ROUTE] });
    await out.host.walk(walkAction({ indoor: false }), ALIVE);
    expect(out.calls).toEqual([]);
    const hit = hostAt({ nearby: [central], portalOnUse: true, walks: [{ ok: false, message: 'a Drudge attacked', attacked: true }] });
    expect(await hit.host.walk(indoorWalk(), ALIVE)).toMatchObject({ result: 'attacked' });
    expect(hit.calls).toEqual([]);
  });
});

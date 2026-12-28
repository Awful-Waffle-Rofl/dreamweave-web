/**
 * RynthLink actions (dreamweave/rynthlink/actions.ts): what each SEND_ACTION does and the one outcome Rynth gets.
 * "Accepted" means something was sent or is pending; Rynth counts on it to know whether the character is busy.
 *
 * Payloads are written here as bytes from the protocol's "Action types" table, not with the client's builders, so a
 * shared mistake shows. The attack and cast rows that depend on host behaviour run the real createHostAttack,
 * AttackRequestController and agentHostCast, wired as main.ts wires them.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { CombatMode } from '@ac/shared';
import { createActions, type ActionDeps } from '../packages/renderer/src/dreamweave/rynthlink/actions.ts';
import { ERR_TOO_BUSY, RESULT, type ActionOutcome, type GateState } from '../packages/renderer/src/dreamweave/rynthlink/contracts.ts';
import { agentHostCast } from '../packages/renderer/src/agent/agentHostCast.ts';
import { AUTO_ENTER_DELAY_MS, createHostAttack } from '../packages/renderer/src/agent/hostAttack.ts';
import { AttackRequestController, type AttackHeightName } from '../packages/renderer/src/controllers/AttackRequest.ts';
import type { PlacementResult } from '../packages/renderer/src/inventory/ItemHolderPlacement.ts';
import { FakeHost } from './_harness/agentFake.ts';

const ME = 0x50000001; // FakeHost's own guid
const RAT = 0x80001175;
const BAT = 0x80001176;
const CHEST = 0x80002000;
const LOOT = 0x80002001; // lies in the open chest
const VENDOR = 0x80003000;
const WARE = 0x80003001; // on the vendor's list
const SWORD = 0x80000101;
const ARROWS = 0x80000102;
const PACK = 0x80000103;
const UST = 0x80000104;
const FRIEND = 0x50000002;
const GONE = 0x80009999; // no such object

const OK: ActionOutcome = { status: RESULT.accepted, code: 0 };
const BUSY: ActionOutcome = { status: RESULT.busy, code: ERR_TOO_BUSY };
const NO: ActionOutcome = { status: RESULT.refused, code: 0 };
const FAILED: ActionOutcome = { status: RESULT.failed, code: 0 };
const NO_OBJECT: ActionOutcome = { status: RESULT.refused, code: 0x0038 }; // WeenieError.NoObject
const NOT_IN_PEACE: ActionOutcome = { status: RESULT.refused, code: 0x0455 }; // WeenieError.TradeNonCombatMode

// Payload bytes: little-endian, as the protocol table lays them out.
function bytes(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}
function word(fill: (v: DataView) => void): Uint8Array { const b = new Uint8Array(4); fill(new DataView(b.buffer)); return b; }
const u32 = (n: number): Uint8Array => word((v) => v.setUint32(0, n, true));
const i32 = (n: number): Uint8Array => word((v) => v.setInt32(0, n, true));
const f32 = (n: number): Uint8Array => word((v) => v.setFloat32(0, n, true));
/** The game's string: u16 length, the Latin-1 bytes, zero bytes to a multiple of 4. */
function str(text: string): Uint8Array {
  const out = new Uint8Array((2 + text.length + 3) & ~3);
  out[0] = text.length & 0xff;
  out[1] = text.length >> 8;
  for (let i = 0; i < text.length; i++) out[2 + i] = text.charCodeAt(i);
  return out;
}
const NONE = new Uint8Array(0);

interface Send { type: number; inside: boolean }
interface Dialog { type: number; context: number; answer(yes: boolean): void }

/** The fake host, with every operation recording its call and putting on the wire what the real one sends. */
class Rig {
  host = new FakeHost();
  calls: unknown[][] = [];
  wire: Send[] = [];
  private inside = false;
  gate: GateState = 'open';
  t = 0;
  inventoryBusy = false;
  attackCharging = false;
  attackKeyHeld = false;
  playerActed = false;
  vendorGuid = VENDOR;
  dialog: Dialog | null = null;
  logs: string[] = [];
  deps: ActionDeps;

  send(type: number): boolean { this.wire.push({ type, inside: this.inside }); return true; }
  private call(name: string, ...args: unknown[]): void { this.calls.push([name, ...args]); }

  constructor() {
    const h = this.host;
    h.add({ guid: RAT, name: 'Rat', itemType: 0x10, objectDescFlags: 0x10 });
    h.add({ guid: BAT, name: 'Bat', itemType: 0x10, objectDescFlags: 0x10 });
    h.add({ guid: CHEST, name: 'Chest' });
    h.add({ guid: VENDOR, name: 'Shopkeeper' });
    h.add({ guid: FRIEND, name: 'Friend' });
    h.inv = [SWORD, ARROWS, PACK, UST].map((guid) => ({ guid, name: `item ${guid.toString(16)}`, where: 'main pack' }));
    h.container = { guid: CHEST, items: [{ guid: LOOT, name: 'Coins' }] };
    h.vendorOpen = { name: 'Shopkeeper', guid: VENDOR, currency: 'Pyreals', items: [{ guid: WARE, name: 'Bread', price: 1 }] };
    h.tradeOpen = { partner: 'Friend', yours: [], theirs: [], youAccepted: false, theyAccepted: false };
    h.attack = (g, p, height) => { this.call('attack', g, p, height); this.send(0x0008); h.pending = true; };
    h.cancelAttack = () => { this.call('cancelAttack'); this.send(0x01b7); h.pending = false; };
    h.cast = (id, target) => { this.call('cast', id, target); this.send(target === null ? 0x0048 : 0x004a); return true; };
    h.useWithTarget = (s, t) => { this.call('useWithTarget', s, t); return this.send(0x0035); };
    h.setCombatMode = (m) => { this.call('setCombatMode', m); this.send(0x0053); };
    h.appraise = (g, quiet) => { this.call('appraise', g, quiet); this.send(0x00c8); };
    h.give = (t, i, n) => { this.call('give', t, i, n); return this.send(0x00cd); };
    h.drop = (g) => { this.call('drop', g); return this.send(0x001b); };
    h.tradeAction = (a, g) => {
      this.call('tradeAction', a, g);
      if (!h.tradeOpen) return false;
      const types: Record<string, number> = { add: 0x01f8, accept: 0x01fa, decline: 0x01fb, reset: 0x0204, close: 0x01f7 };
      return this.send(types[a]);
    };
    const host: ActionDeps['host'] = Object.assign(h, {
      combatModeRefusal: (_m: string): string | null => null,
      wieldAt: (g: number, mask: number): boolean => { this.call('wieldAt', g, mask); return this.send(0x001a); },
      salvage: (tool: number, items: number[]): boolean => { this.call('salvage', tool, items); return this.send(0x027d); },
    });
    this.deps = {
      gate: () => this.gate,
      asRynth: <T,>(fn: () => T) => {
        const from = this.wire.length;
        this.inside = true;
        try {
          const value = fn();
          return { value, sent: this.wire.slice(from).map((s) => s.type) };
        } finally { this.inside = false; }
      },
      host,
      sendGameAction: (type, payload) => { this.call('send', type, [...payload]); return this.send(type); },
      prime: () => { this.call('prime'); },
      inventoryBusy: () => this.inventoryBusy,
      attackCharging: () => this.attackCharging,
      attackKeyHeld: () => this.attackKeyHeld,
      stopSwing: () => { this.call('stopSwing'); },
      place: (item, r) => { this.call('place', item, r); return this.send(r.kind === 'merge' ? 0x0054 : r.kind === 'split' ? 0x0055 : 0x0019); },
      releaseGroundObject: () => { this.call('releaseGroundObject'); this.send(0x0195); },
      playerActed: () => this.playerActed,
      openVendor: () => this.vendorGuid,
      confirmation: () => this.dialog,
      now: () => this.t,
      log: (line) => { this.logs.push(line); },
    };
  }
}

interface Row { type: number; what: string; payload: Uint8Array; calls: unknown[][]; setup?: (r: Rig) => void }

const raw = (type: number, what: string, payload: Uint8Array, setup?: (r: Rig) => void): Row =>
  ({ type, what, payload, setup, calls: [['send', type, [...payload]]] });
const placed = (type: number, what: string, item: number, payload: Uint8Array, r: PlacementResult): Row =>
  ({ type, what, payload, calls: [['prime'], ['place', item, r]] });
const dialog = (rig: Rig, type: number, context: number): void => {
  rig.dialog = { type, context, answer: (yes) => { rig.calls.push(['answer', yes]); rig.send(0x0275); } };
};

/** One row per type on the list: the call it makes and the arguments, each accepted. */
const TABLE: Row[] = [
  { type: 0x0008, what: 'melee attack', payload: bytes(u32(RAT), u32(1), f32(0.5)), calls: [['attack', RAT, 0.5, 'high']] },
  { type: 0x000a, what: 'missile attack', payload: bytes(u32(RAT), u32(3), f32(1)), calls: [['attack', RAT, 1, 'low']] },
  raw(0x0015, 'talk', str('@help me')),
  placed(0x0019, 'put in container', LOOT, bytes(u32(LOOT), u32(PACK), i32(3)), { kind: 'put', containerId: PACK, placement: 3 }),
  { type: 0x001a, what: 'wield', payload: bytes(u32(SWORD), u32(0x100000)), calls: [['wieldAt', SWORD, 0x100000]] },
  { type: 0x0035, what: 'use with target', payload: bytes(u32(UST), u32(SWORD)), calls: [['useWithTarget', UST, SWORD]] },
  { type: 0x0036, what: 'use', payload: u32(CHEST), calls: [['prime'], ['send', 0x0036, [...u32(CHEST)]]] },
  { type: 0x0048, what: 'cast untargeted', payload: u32(2000), calls: [['cast', 2000, null]] },
  { type: 0x004a, what: 'cast targeted', payload: bytes(u32(RAT), u32(27)), calls: [['cast', 27, RAT]] },
  { type: 0x0053, what: 'combat mode', payload: u32(8), calls: [['setCombatMode', 'magic']] },
  placed(0x0054, 'merge stacks', ARROWS, bytes(u32(ARROWS), u32(SWORD), i32(40)), { kind: 'merge', targetId: SWORD, amount: 40 }),
  placed(0x0055, 'split stack', ARROWS, bytes(u32(ARROWS), u32(ME), i32(2), i32(10)), { kind: 'split', containerId: ME, placement: 2, amount: 10 }),
  raw(0x005d, 'tell', bytes(str('hi there'), str('Friend'))),
  raw(0x005f, 'buy', bytes(u32(VENDOR), u32(1), i32(5), u32(WARE))),
  raw(0x0063, 'teleport to lifestone', NONE),
  raw(0x0060, 'sell', bytes(u32(VENDOR), u32(1), i32(1), u32(SWORD))),
  { type: 0x00c8, what: 'identify', payload: u32(RAT), calls: [['appraise', RAT, true]] },
  { type: 0x00cd, what: 'give', payload: bytes(u32(FRIEND), u32(ARROWS), i32(7)), calls: [['give', FRIEND, ARROWS, 7]] },
  { type: 0x001b, what: 'drop', payload: u32(SWORD), calls: [['drop', SWORD]] },
  { type: 0x0195, what: 'stop viewing the open container', payload: u32(CHEST), calls: [['releaseGroundObject']] },
  { type: 0x01b7, what: 'cancel attack', payload: NONE, calls: [['stopSwing'], ['cancelAttack']] },
  raw(0x01bf, 'query health', u32(RAT)),
  raw(0x01df, 'emote', str('waves')),
  raw(0x01e1, 'soul emote', str('bows')),
  { type: 0x0275, what: 'answer a confirmation', payload: bytes(u32(5), u32(0x77), u32(1)), calls: [['answer', true]], setup: (r) => dialog(r, 5, 0x77) },
  { type: 0x027d, what: 'salvage', payload: bytes(u32(UST), u32(2), u32(SWORD), u32(ARROWS)), calls: [['salvage', UST, [SWORD, ARROWS]]] },
  raw(0x01f6, 'open trade', u32(FRIEND)),
  { type: 0x01f7, what: 'close trade', payload: NONE, calls: [['tradeAction', 'close', undefined]] },
  { type: 0x01f8, what: 'add to trade', payload: bytes(u32(SWORD), u32(0)), calls: [['tradeAction', 'add', SWORD]] },
  { type: 0x01fa, what: 'accept trade', payload: NONE, calls: [['tradeAction', 'accept', undefined]] },
  { type: 0x01fb, what: 'decline trade', payload: NONE, calls: [['tradeAction', 'decline', undefined]] },
  { type: 0x0204, what: 'reset trade', payload: NONE, calls: [['tradeAction', 'reset', undefined]] },
];

let rig: Rig;
let run: (type: number, payload: Uint8Array) => ActionOutcome;
beforeEach(() => {
  rig = new Rig();
  const actions = createActions(rig.deps);
  run = (type, payload) => actions.run(type, payload);
});

describe('the action table', () => {
  it('holds 32 types', () => {
    expect(new Set(TABLE.map((r) => r.type)).size).toBe(32);
  });

  for (const row of TABLE) {
    it(`0x${row.type.toString(16).padStart(4, '0')} ${row.what}`, () => {
      row.setup?.(rig);
      expect(run(row.type, row.payload)).toEqual(OK);
      expect(rig.calls).toEqual(row.calls);
      expect(rig.wire.length).toBeGreaterThan(0);
      expect(rig.wire.every((s) => s.inside)).toBe(true);
    });
  }

  it('reads a payload that is a view into a larger buffer', () => {
    const frame = bytes(u32(0xffffffff), u32(RAT));
    expect(run(0x00c8, frame.subarray(4))).toEqual(OK);
    expect(rig.calls).toEqual([['appraise', RAT, true]]);
  });
});

describe('order of checks: the first that applies wins', () => {
  const attack = bytes(u32(RAT), u32(2), f32(0.5));

  it.each([
    ['offline', BUSY], ['wait', BUSY], ['thread', NO],
  ] as const)('gate %s', (gate, outcome) => {
    rig.gate = gate;
    expect(run(0x0008, attack)).toEqual(outcome);
    expect(rig.calls).toEqual([]);
  });

  it('the gate wins over an unknown type', () => {
    rig.gate = 'wait';
    expect(run(0x0044, NONE)).toEqual(BUSY);
  });

  it('a type not on the list is refused', () => {
    for (const type of [0x0044, 0x0045, 0x0046, 0x0047, 0xf61c, 0x0000]) expect(run(type, u32(1))).toEqual(NO);
    expect(rig.calls).toEqual([]);
  });

  it.each([
    ['short attack', 0x0008, bytes(u32(RAT), u32(2))],
    ['non-finite power', 0x0008, bytes(u32(RAT), u32(2), f32(Number.NaN))],
    ['infinite accuracy', 0x000a, bytes(u32(RAT), u32(2), f32(Number.POSITIVE_INFINITY))],
    ['attack height 0', 0x0008, bytes(u32(RAT), u32(0), f32(0.5))],
    ['attack height 4', 0x000a, bytes(u32(RAT), u32(4), f32(0.5))],
    ['talk length past the bytes', 0x0015, new Uint8Array([9, 0, 0x68, 0x69])],
    ['emote with no length', 0x01df, new Uint8Array([1])],
    ['soul emote length past the bytes', 0x01e1, new Uint8Array([3, 0])],
    ['tell without a name', 0x005d, str('hi')],
    ['tell name past the bytes', 0x005d, bytes(str('hi'), new Uint8Array([200, 0]))],
    ['salvage count past the bytes', 0x027d, bytes(u32(UST), u32(2), u32(SWORD))],
    ['buy count past the bytes', 0x005f, bytes(u32(VENDOR), u32(2), i32(1), u32(WARE))],
    ['sell count far past the bytes', 0x0060, bytes(u32(VENDOR), u32(0xffffffff))],
    ['combat mode 3', 0x0053, u32(3)],
    ['combat mode 0', 0x0053, u32(0)],
    ['short put', 0x0019, bytes(u32(LOOT), u32(PACK))],
    ['short split', 0x0055, bytes(u32(ARROWS), u32(ME), i32(0))],
    ['short confirmation', 0x0275, bytes(u32(5), u32(0x77))],
    ['short targeted cast', 0x004a, u32(RAT)],
    ['empty add to trade', 0x01f8, NONE],
  ])('malformed (%s) is refused and nothing is called', (_what, type, payload) => {
    expect(run(type, payload)).toEqual(NO);
    expect(rig.calls).toEqual([]);
  });

  it('a malformed payload wins over a pending inventory request', () => {
    rig.inventoryBusy = true;
    expect(run(0x0036, new Uint8Array(2))).toEqual(NO);
  });

  const GATED = [0x0019, 0x001a, 0x001b, 0x0035, 0x0036, 0x0054, 0x0055, 0x00cd];
  it('a pending inventory request answers the types that wait on it busy, with nothing called', () => {
    rig.inventoryBusy = true;
    for (const row of TABLE.filter((r) => GATED.includes(r.type))) expect(run(row.type, row.payload), row.what).toEqual(BUSY);
    expect(rig.calls).toEqual([]);
    expect(rig.wire).toEqual([]);
  });

  it('the other types run while an inventory request is pending', () => {
    rig.inventoryBusy = true;
    for (const row of TABLE.filter((r) => !GATED.includes(r.type))) {
      row.setup?.(rig);
      expect(run(row.type, row.payload), row.what).toEqual(OK);
    }
  });

  it('50 runs in a second go through, the 51st is busy, and the window slides', () => {
    for (let i = 0; i < 50; i++) { rig.t = i; expect(run(0x00c8, u32(RAT))).toEqual(OK); }
    rig.t = 999;
    expect(run(0x00c8, u32(RAT))).toEqual(BUSY);
    expect(rig.calls).toHaveLength(50);
    rig.t = 1000; // the run at 0 is a second old
    expect(run(0x00c8, u32(RAT))).toEqual(OK);
    expect(run(0x00c8, u32(RAT))).toEqual(BUSY);
  });

  it('a run turned away before the rate check does not use up the second', () => {
    rig.inventoryBusy = true;
    for (let i = 0; i < 60; i++) run(0x0036, u32(CHEST));
    for (let i = 0; i < 60; i++) run(0x0044, NONE);
    for (let i = 0; i < 50; i++) expect(run(0x00c8, u32(RAT))).toEqual(OK);
  });

  it('a pending inventory request wins over the rate limit', () => {
    for (let i = 0; i < 50; i++) run(0x00c8, u32(RAT));
    rig.inventoryBusy = true;
    expect(run(0x0036, u32(CHEST))).toEqual(BUSY);
  });

  it('the rate limit wins over a missing object', () => {
    for (let i = 0; i < 50; i++) run(0x00c8, u32(RAT));
    expect(run(0x00c8, u32(GONE))).toEqual(BUSY);
  });

  it('a throw is failed and logged', () => {
    rig.host.appraise = () => { throw new Error('link lost'); };
    expect(run(0x00c8, u32(RAT))).toEqual(FAILED);
    expect(rig.logs).toHaveLength(1);
    expect(rig.logs[0]).toContain('0x00c8');
    expect(rig.logs[0]).toContain('link lost');
  });

  it('a throw after a send is still failed', () => {
    rig.host.appraise = () => { rig.send(0x00c8); throw new Error('after'); };
    expect(run(0x00c8, u32(RAT))).toEqual(FAILED);
  });

  it('nothing sent is refused, or busy when the client is busy', () => {
    rig.host.give = () => false;
    expect(run(0x00cd, bytes(u32(FRIEND), u32(ARROWS), i32(1)))).toEqual(NO);
    rig.host.busy = () => true;
    expect(run(0x00cd, bytes(u32(FRIEND), u32(ARROWS), i32(1)))).toEqual(BUSY);
  });

  it('a send of another type does not count: movement, health queries', () => {
    rig.host.give = () => { rig.send(0xf61c); rig.send(0x01bf); return false; };
    expect(run(0x00cd, bytes(u32(FRIEND), u32(ARROWS), i32(1)))).toEqual(NO);
  });

  // asRynth lists every game action sent inside it, movement and ping included: only the request's own types count.
  it.each([['idle', false, NO], ['busy', true, BUSY]] as const)('only a movement message goes out for a cast (%s): not accepted', (_what, busy, outcome) => {
    rig.host.busy = () => busy;
    rig.host.cast = () => { rig.send(0xf61c); return true; };
    expect(run(0x0048, u32(2000))).toEqual(outcome);
    expect(run(0x004a, bytes(u32(RAT), u32(27)))).toEqual(outcome);
    expect(rig.wire.map((w) => w.type)).toEqual([0xf61c, 0xf61c]);
  });

  it.each([['idle', false, NO], ['busy', true, BUSY]] as const)('only a movement message goes out for a use (%s): not accepted', (_what, busy, outcome) => {
    rig.host.busy = () => busy;
    rig.deps.prime = () => { rig.send(0xf61c); };
    rig.deps.sendGameAction = () => false;
    expect(run(0x0036, u32(CHEST))).toEqual(outcome);
    expect(rig.wire.map((w) => w.type)).toEqual([0xf61c]);
  });

  it('a raw send the client refuses is not accepted', () => {
    rig.deps.sendGameAction = () => false;
    expect(run(0x0015, str('hello'))).toEqual(NO);
  });
});

describe('objects that do not exist', () => {
  it.each([
    ['melee attack', 0x0008, bytes(u32(GONE), u32(2), f32(0.5))],
    ['put a missing item', 0x0019, bytes(u32(GONE), u32(PACK), i32(0))],
    ['put into a missing container', 0x0019, bytes(u32(LOOT), u32(GONE), i32(0))],
    ['merge onto a missing stack', 0x0054, bytes(u32(ARROWS), u32(GONE), i32(1))],
    ['split a missing stack', 0x0055, bytes(u32(GONE), u32(ME), i32(0), i32(1))],
    ['wield', 0x001a, bytes(u32(GONE), u32(0x100000))],
    ['use with: missing source', 0x0035, bytes(u32(GONE), u32(SWORD))],
    ['use with: missing target', 0x0035, bytes(u32(UST), u32(GONE))],
    ['use', 0x0036, u32(GONE)],
    ['use object 0', 0x0036, u32(0)],
    ['cast at', 0x004a, bytes(u32(GONE), u32(27))],
    ['identify', 0x00c8, u32(GONE)],
    ['give to a missing target', 0x00cd, bytes(u32(GONE), u32(ARROWS), i32(1))],
    ['give a missing item', 0x00cd, bytes(u32(FRIEND), u32(GONE), i32(1))],
    ['drop', 0x001b, u32(GONE)],
    ['salvage with a missing tool', 0x027d, bytes(u32(GONE), u32(1), u32(SWORD))],
    ['salvage a missing item', 0x027d, bytes(u32(UST), u32(2), u32(SWORD), u32(GONE))],
    ['open trade', 0x01f6, u32(GONE)],
    ['add to trade', 0x01f8, bytes(u32(GONE), u32(0))],
  ])('%s: refused with NoObject, nothing called', (_what, type, payload) => {
    rig.host.busy = () => true; // a missing object is not something to retry
    expect(run(type, payload)).toEqual(NO_OBJECT);
    expect(rig.calls).toEqual([]);
  });

  it('yourself, the open container, what lies in it, the pack and the shop wares all exist', () => {
    for (const guid of [ME, CHEST, LOOT, SWORD, WARE, RAT]) expect(run(0x00c8, u32(guid)), guid.toString(16)).toEqual(OK);
  });

  it('before the host knows who you are, no object is called missing', () => {
    rig.host.self = () => null as never;
    expect(run(0x0019, bytes(u32(LOOT), u32(ME), i32(0)))).toEqual(OK);
  });
});

describe('attack', () => {
  const at = (target: number, power = 0.5): Uint8Array => bytes(u32(target), u32(2), f32(power));

  it('clamps the power', () => {
    run(0x0008, at(RAT, 7));
    run(0x0008, at(BAT, -3));
    expect(rig.calls).toEqual([['attack', RAT, 1, 'medium'], ['attack', BAT, 0, 'medium']]);
  });

  it('asked again while the swing is pending on the same target: accepted, nothing sent', () => {
    expect(run(0x0008, at(RAT))).toEqual(OK);
    for (let i = 0; i < 5; i++) expect(run(0x0008, at(RAT))).toEqual(OK);
    expect(rig.calls).toHaveLength(1);
    expect(rig.wire).toHaveLength(1);
  });

  it('another target is asked for even while a swing is pending', () => {
    run(0x0008, at(RAT));
    expect(run(0x0008, at(BAT))).toEqual(OK);
    expect(rig.calls.map((c) => c[1])).toEqual([RAT, BAT]);
  });

  it('asks again once nothing is pending', () => {
    run(0x0008, at(RAT));
    rig.host.pending = false;
    run(0x0008, at(RAT));
    expect(rig.calls).toHaveLength(2);
  });

  it('a cancel forgets the swing, so the next request goes out', () => {
    run(0x0008, at(RAT));
    run(0x01b7, NONE);
    rig.host.pending = true; // the client still counts an unanswered request
    run(0x0008, at(RAT));
    expect(rig.calls.map((c) => c[0])).toEqual(['attack', 'stopSwing', 'cancelAttack', 'attack']);
  });

  it.each([0x0008, 0x000a])('answers attack 0x%s busy while the player holds an attack key, and swings nothing', (type) => {
    rig.attackKeyHeld = true;
    rig.attackCharging = true;
    expect(run(type, at(RAT))).toEqual(BUSY);
    expect(rig.calls.filter((c) => c[0] === 'attack')).toEqual([]);
  });

  it('a swing still charging on the power bar is pending though nothing went out', () => {
    rig.host.attack = (g) => { rig.calls.push(['attack', g]); rig.attackCharging = true; };
    expect(run(0x0008, at(RAT))).toEqual(OK);
    expect(run(0x0008, at(RAT))).toEqual(OK);
    expect(rig.calls).toHaveLength(1);
    expect(rig.wire).toEqual([]);
  });

  it('a stance change that goes out counts while the swing is pending behind it', () => {
    rig.host.attack = () => { rig.send(0x0053); rig.host.pending = true; };
    expect(run(0x0008, at(RAT))).toEqual(OK);
  });

  it('a stance change with no swing pending behind it is not an accepted attack', () => {
    rig.host.attack = () => { rig.send(0x0053); };
    expect(run(0x0008, at(RAT))).toEqual(NO);
  });

  it('an earlier pending swing does not accept a request at something that cannot be attacked', () => {
    run(0x0008, at(RAT));
    rig.host.attack = () => {};
    expect(run(0x0008, at(CHEST))).toEqual(NO);
    rig.host.dying.add(BAT);
    expect(run(0x0008, at(BAT))).toEqual(NO);
    // the refused request did not replace the remembered target
    expect(run(0x0008, at(RAT))).toEqual(OK);
  });

  it('a host that does nothing is refused, and asked again next time', () => {
    let asked = 0;
    rig.host.attack = () => { asked++; };
    expect(run(0x0008, at(RAT))).toEqual(NO);
    expect(run(0x0008, at(RAT))).toEqual(NO);
    expect(asked).toBe(2);
  });
});

/** createHostAttack and AttackRequestController composed as main.ts composes them (stance, slider, swing, pending). */
describe('attack through the real host attack and attack request controller', () => {
  let stance: CombatMode;
  let slider: number;
  let selected: number;
  let timers: Array<{ at: number; fn: () => void }>;
  let controller: AttackRequestController;

  const advance = (ms: number): void => {
    rig.t += ms;
    for (const due of timers.filter((x) => x.at <= rig.t)) { timers.splice(timers.indexOf(due), 1); due.fn(); }
    controller.useTime();
  };

  beforeEach(() => {
    stance = CombatMode.Melee;
    slider = 1;
    selected = 0;
    timers = [];
    controller = new AttackRequestController({
      now: () => rig.t / 1000,
      getTarget: () => selected,
      isAttackable: (g) => !!rig.host.isAttackable(g),
      inReadyPosition: () => true,
      combatMode: () => (stance === CombatMode.Melee ? 'melee' : null),
      currentStyle: () => 0,
      sliderPower: () => slider,
      autoRepeat: () => true,
      sendAttack: () => { rig.send(0x0008); },
      setPowerBarLevel: () => {},
      showError: () => {},
      sendCancelAttack: () => { rig.send(0x01b7); },
      autoTarget: () => false,
      lastAttacker: () => 0,
      objectPresent: () => true,
      selectObject: () => {},
      selectNextCompassItem: () => {},
    });
    const hostAttack = createHostAttack({
      inAttackStance: () => stance === CombatMode.Melee,
      autoEnterPlan: () => ({ sendAttack: true, mode: CombatMode.Melee }),
      changeCombatMode: (m) => { stance = m; rig.send(0x0053); },
      swing: (guid, power, height: AttackHeightName) => {
        if (selected !== guid) { selected = guid; rig.send(0x01bf); } // selectGuid asks the target's health
        controller.setRequestedAttackHeight(height);
        controller.startAttackRequest();
        controller.endAttackRequest(height, power);
      },
      setSliderPower: (p) => { slider = p; },
      requestPending: () => controller.attackChainPending(),
      now: () => rig.t,
      schedule: (fn, ms) => { timers.push({ at: rig.t + ms, fn }); },
    });
    rig.host.attack = (g, p, h) => hostAttack.attack(g, p, h as AttackHeightName);
    rig.host.attackPending = () => hostAttack.pending();
    // What main.ts is to pass: a manual power bar build, which attackChainPending does not cover.
    rig.deps.attackCharging = () => controller.buildInProgress && !controller.currentBuildIsAutomatic;
    rig.deps.stopSwing = () => { controller.dropUnsent(); hostAttack.cancel(); };
  });

  const attacks = (): number => rig.wire.filter((s) => s.type === 0x0008).length;
  const ask = (): ActionOutcome => run(0x0008, bytes(u32(RAT), u32(2), f32(0.8)));

  it('in the attack stance: accepted while the bar charges, one request sent however often Rynth asks', () => {
    expect(ask()).toEqual(OK);
    expect(attacks()).toBe(0); // still charging: the host's own attackPending does not see it
    expect(rig.host.attackPending()).toBe(false);
    for (let i = 0; i < 20; i++) { advance(100); expect(ask(), `tick ${i}`).toEqual(OK); }
    expect(attacks()).toBe(1);
  });

  it('a cancel while the bar charges: no swing follows it', () => {
    expect(ask()).toEqual(OK);
    expect(run(0x01b7, NONE)).toEqual(OK);
    for (let i = 0; i < 20; i++) advance(100);
    expect(attacks()).toBe(0);
    expect(rig.wire.filter((s) => s.type === 0x01b7)).toHaveLength(1);
  });

  it.each([
    ['peace', 'cannot be attacked', CombatMode.NonCombat, CHEST], ['peace', 'is dying', CombatMode.NonCombat, BAT],
    ['melee', 'cannot be attacked', CombatMode.Melee, CHEST], ['melee', 'is dying', CombatMode.Melee, BAT],
  ] as const)('from %s at a target that %s: not accepted, and nothing is touched', (_from, _what, from, target) => {
    stance = from;
    slider = 0.3;
    rig.host.dying.add(BAT);
    let asked = 0;
    const attack = rig.host.attack;
    rig.host.attack = (g, p, h) => { asked++; attack(g, p, h); };
    const at = bytes(u32(target), u32(2), f32(0.8));
    expect(run(0x0008, at)).toEqual(NO);
    rig.host.busy = () => true;
    expect(run(0x000a, at)).toEqual(BUSY);
    for (let i = 0; i < 20; i++) advance(100);
    expect(asked).toBe(0);
    expect(rig.wire).toEqual([]);
    expect([selected, slider, stance]).toEqual([0, 0.3, from]);
  });

  it('from peace: the stance change, the delayed swing and the charge are one accepted attack', () => {
    stance = CombatMode.NonCombat;
    expect(ask()).toEqual(OK);
    for (let t = 0; t < AUTO_ENTER_DELAY_MS + 2500; t += 100) { advance(100); expect(ask(), `${t} ms`).toEqual(OK); }
    expect(rig.wire.filter((s) => s.type === 0x0053)).toHaveLength(1);
    expect(attacks()).toBe(1);
  });
});

describe('cast through the real agent host cast', () => {
  let magic: boolean;
  let componentsOwned: boolean;
  beforeEach(() => {
    magic = true;
    componentsOwned = true;
    let selected = 0;
    let pressedTarget: number | null = null;
    const cast = agentHostCast({
      knownSpell: (id) => id === 27,
      mode: () => (magic ? CombatMode.Magic : CombatMode.Melee),
      selfGuid: () => ME,
      select: (g) => { selected = g; rig.send(0x01bf); },
      selectedId: () => selected,
      prime: () => { rig.send(0xf61c); },
      // The spell bar: a component miss says so on screen and sends nothing.
      press: () => { if (componentsOwned) rig.send(pressedTarget === null ? 0x0048 : 0x004a); },
    });
    rig.host.cast = (id, target) => { pressedTarget = target; return cast(id, target); };
  });

  it('0x0048 sends inside asRynth before the answer', () => {
    expect(run(0x0048, u32(27))).toEqual(OK);
    expect(rig.wire.filter((s) => s.type === 0x0048)).toEqual([{ type: 0x0048, inside: true }]);
  });

  it('0x004A sends inside asRynth before the answer', () => {
    expect(run(0x004a, bytes(u32(RAT), u32(27)))).toEqual(OK);
    expect(rig.wire.filter((s) => s.type === 0x004a)).toEqual([{ type: 0x004a, inside: true }]);
  });

  it('missing components: the host says true, nothing was cast, so it is not accepted', () => {
    componentsOwned = false;
    expect(run(0x004a, bytes(u32(RAT), u32(27)))).toEqual(NO);
    expect(run(0x0048, u32(27))).toEqual(NO);
    rig.host.busy = () => true;
    expect(run(0x0048, u32(27))).toEqual(BUSY);
  });

  it('outside magic mode: refused', () => {
    magic = false;
    expect(run(0x004a, bytes(u32(RAT), u32(27)))).toEqual(NO);
  });
});

describe('use and use with target send synchronously inside asRynth', () => {
  it('0x0036', () => {
    expect(run(0x0036, u32(CHEST))).toEqual(OK);
    expect(rig.wire).toEqual([{ type: 0x0036, inside: true }]);
  });

  it('0x0035', () => {
    expect(run(0x0035, bytes(u32(UST), u32(SWORD)))).toEqual(OK);
    expect(rig.wire).toEqual([{ type: 0x0035, inside: true }]);
  });

  it('a use with target the client gates is not accepted', () => {
    rig.host.useWithTarget = () => false;
    expect(run(0x0035, bytes(u32(UST), u32(SWORD)))).toEqual(NO);
  });
});

describe('use of yourself', () => {
  // The client never sends one (input/UseSubjectFor.ts): no server answers it, so both sides would stay busy.
  it.each([false, true])('is refused with nothing sent (client busy: %s)', (busy) => {
    rig.host.busy = () => busy;
    expect(run(0x0036, u32(ME))).toEqual(NO);
    expect(rig.calls).toEqual([]);
    expect(rig.wire).toEqual([]);
  });
});

describe('a long list of objects', () => {
  it('reads who you are, your things and the open container once a run', () => {
    const reads = { self: 0, carriedGuids: 0, openContainer: 0, vendor: 0 };
    for (const name of Object.keys(reads) as Array<keyof typeof reads>) {
      const read = rig.host[name] as () => unknown;
      Object.assign(rig.host, { [name]: () => { reads[name]++; return read(); } });
    }
    const items = Array.from({ length: 200 }, (_, i) => u32(i % 2 ? SWORD : LOOT));
    expect(run(0x027d, bytes(u32(UST), u32(items.length), ...items))).toEqual(OK);
    expect(reads).toEqual({ self: 1, carriedGuids: 1, openContainer: 1, vendor: 1 });
  });
});

describe('placement', () => {
  it('keeps a negative slot and amount as sent', () => {
    run(0x0019, bytes(u32(LOOT), u32(PACK), new Uint8Array([0xff, 0xff, 0xff, 0xff])));
    run(0x0055, bytes(u32(ARROWS), u32(PACK), i32(-1), i32(-2)));
    run(0x0054, bytes(u32(ARROWS), u32(SWORD), i32(-3)));
    expect(rig.calls.filter((c) => c[0] === 'place').map((c) => c[2])).toEqual([
      { kind: 'put', containerId: PACK, placement: -1 },
      { kind: 'split', containerId: PACK, placement: -1, amount: -2 },
      { kind: 'merge', targetId: SWORD, amount: -3 },
    ]);
  });
});

describe('wield', () => {
  const wield = (guid: number): Uint8Array => bytes(u32(guid), u32(0x100000));

  it('an item not carried is refused', () => {
    expect(run(0x001a, wield(LOOT))).toEqual(NO);
    expect(rig.calls).toEqual([]);
  });

  it('a covering piece coming off first is accepted', () => {
    Object.assign(rig.host, { wieldAt: () => rig.send(0x0019) });
    expect(run(0x001a, wield(SWORD))).toEqual(OK);
  });

  it('a split of ammunition onto the slot is accepted', () => {
    Object.assign(rig.host, { wieldAt: () => rig.send(0x019b) });
    expect(run(0x001a, wield(ARROWS))).toEqual(OK);
  });

  it('a host with no paperdoll is refused', () => {
    Object.assign(rig.host, { wieldAt: undefined });
    expect(run(0x001a, wield(SWORD))).toEqual(NO);
  });
});

describe('combat mode', () => {
  it.each([[1, 'peace'], [2, 'melee'], [4, 'missile'], [8, 'magic']] as const)('%i is %s', (mode, name) => {
    rig.host.me.combatMode = name === 'peace' ? 'melee' : 'peace';
    expect(run(0x0053, u32(mode))).toEqual(OK);
    expect(rig.calls).toEqual([['setCombatMode', name]]);
  });

  it('already in it: accepted, nothing sent', () => {
    expect(run(0x0053, u32(1))).toEqual(OK);
    expect(rig.calls).toEqual([]);
    expect(rig.wire).toEqual([]);
  });

  it('a refusal from the client is refused, nothing set', () => {
    Object.assign(rig.host, { combatModeRefusal: () => 'magic mode needs a wand' });
    expect(run(0x0053, u32(8))).toEqual(NO);
    expect(rig.calls).toEqual([]);
  });

  it('a change the client holds until the body is ready is pending: accepted', () => {
    rig.host.setCombatMode = () => { rig.send(0xf61c); };
    expect(run(0x0053, u32(8))).toEqual(OK);
  });

  it('a host that cannot say whether it would refuse does not get the benefit of the doubt', () => {
    Object.assign(rig.host, { combatModeRefusal: undefined });
    rig.host.setCombatMode = () => {};
    expect(run(0x0053, u32(8))).toEqual(NO);
  });
});

describe('stop viewing, confirmations, vendor, trade, salvage', () => {
  it('stop viewing a container that is not the open one goes out as sent', () => {
    expect(run(0x0195, u32(BAT))).toEqual(OK);
    expect(rig.calls).toEqual([['send', 0x0195, [...u32(BAT)]]]);
  });

  it('accept 0 answers no', () => {
    dialog(rig, 5, 0x77);
    run(0x0275, bytes(u32(5), u32(0x77), u32(0)));
    expect(rig.calls).toEqual([['answer', false]]);
  });

  it.each([['type', 4, 0x77], ['context', 5, 0x78]])('a confirmation with another %s is refused', (_what, type, context) => {
    dialog(rig, 5, 0x77);
    expect(run(0x0275, bytes(u32(type), u32(context), u32(1)))).toEqual(NO);
    expect(rig.calls).toEqual([]);
  });

  it('a confirmation with no dialog open is refused', () => {
    expect(run(0x0275, bytes(u32(5), u32(0x77), u32(1)))).toEqual(NO);
  });

  it.each([0x005f, 0x0060])('0x%s only for the open vendor', (type) => {
    const payload = bytes(u32(VENDOR), u32(0));
    rig.vendorGuid = CHEST;
    expect(run(type, payload)).toEqual(NO);
    rig.vendorGuid = 0;
    expect(run(type, payload)).toEqual(NO);
    expect(run(type, bytes(u32(0), u32(0)))).toEqual(NO);
    expect(rig.calls).toEqual([]);
  });

  it.each(['melee', 'missile', 'magic'] as const)('opening a trade in %s mode is refused', (mode) => {
    rig.host.me.combatMode = mode;
    expect(run(0x01f6, u32(FRIEND))).toEqual(NOT_IN_PEACE);
    expect(rig.calls).toEqual([]);
  });

  it.each([0x01f7, 0x01f8, 0x01fa, 0x01fb, 0x0204])('0x%s with no trade open is refused even when busy', (type) => {
    rig.host.tradeOpen = null;
    rig.host.busy = () => true;
    expect(run(type, bytes(u32(SWORD), u32(0)))).toEqual(NO);
    expect(rig.wire).toEqual([]);
  });

  it('salvage where the era has none is refused', () => {
    Object.assign(rig.host, { salvage: undefined });
    expect(run(0x027d, bytes(u32(UST), u32(1), u32(SWORD)))).toEqual(NO);
  });
});

/**
 * CombatOverlayWiring: the session glue between toggles, the debuff feed/store, combat events, the chat parser and
 * the name resolver, and CombatOverlay. Real modules throughout; only the host and the wire are faked.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { loadDomWindow } from './_harness/dom.js';
import { CombatOverlayWiring, type CombatOverlayWiringDeps } from '../packages/renderer/src/dreamweave/combat/CombatOverlayWiring.js';
import { listenerCount, setCombatTextEnabled, setDebuffIconsEnabled } from '../packages/renderer/src/dreamweave/combat/combatOverlaySettings.js';
import { DebuffStore } from '../packages/renderer/src/dreamweave/combat/debuffStore.js';
import { DEBUFF_SUBSCRIBE, DEBUFF_UPDATE } from '../packages/renderer/src/dreamweave/combat/debuffWire.js';
import type { NamedObject, Vec3Like } from '../packages/renderer/src/dreamweave/combat/types.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let win: any;
beforeAll(async () => { win = await loadDomWindow({ innerWidth: 1000, innerHeight: 800 }); });

const SELF = 100;
const CREATURE = 0x10;
const VIEWPORT = { left: 0, top: 0, width: 1000, height: 800 };

interface Harness {
  deps: CombatOverlayWiringDeps;
  wiring: CombatOverlayWiring;
  sent: Uint8Array[];
  logs: string[];
  pos: Map<number, Vec3Like>;
  objects: NamedObject[];
  namedCalls: { n: number };
  state: { selected: number; hidden: boolean; now: number };
}

function make(): Harness {
  const cam = new THREE.PerspectiveCamera(60, 1.25, 0.1, 1000);
  cam.updateMatrixWorld(true);
  const sent: Uint8Array[] = [];
  const logs: string[] = [];
  const pos = new Map<number, Vec3Like>([[1, { x: 0, y: 0, z: -10 }], [2, { x: 3, y: 0, z: -10 }], [SELF, { x: 0, y: 0, z: -5 }]]);
  const objects: NamedObject[] = [
    { guid: 1, name: 'Drudge', itemType: CREATURE, x: 0, y: 0, z: -10 },
    { guid: 2, name: 'Drudge', itemType: CREATURE, x: 3, y: 0, z: -10 },
  ];
  const namedCalls = { n: 0 };
  const state = { selected: 0, hidden: false, now: 0 };
  const deps: CombatOverlayWiringDeps = {
    document: win.document as Document,
    camera: () => cam,
    viewport: () => VIEWPORT,
    selfGuid: () => SELF,
    selectedGuid: () => state.selected,
    isFirstPerson: () => false,
    selfPos: (out) => { out.x = 0; out.y = 0; out.z = 0; return true; },
    anchorOf: (guid, out) => { const p = pos.get(guid); if (!p) return false; out.x = p.x; out.y = p.y; out.z = p.z; return true; },
    originOf: (guid, out) => { const p = pos.get(guid); if (!p) return false; out.x = p.x; out.y = p.y; out.z = p.z; return true; },
    iconUrl: (id) => `icon-${id}.png`,
    send: (b) => { sent.push(b); },
    log: (t) => { logs.push(t); },
    now: () => state.now,
    namedObjects: () => { namedCalls.n++; return objects; },
    worldHidden: () => state.hidden,
  };
  return { deps, wiring: new CombatOverlayWiring(deps), sent, logs, pos, objects, namedCalls, state };
}

function updateEvent(kind: 0 | 1 | 2, entries: Array<{ guid: number; spells: Array<[number, number]> }>) {
  let size = 12;
  for (const e of entries) size += 6 + e.spells.length * 8;
  const buf = new Uint8Array(size);
  const dv = new DataView(buf.buffer);
  dv.setUint32(0, 1, true); dv.setUint8(4, kind); dv.setUint32(8, entries.length, true);
  let o = 12;
  for (const e of entries) {
    dv.setUint32(o, e.guid, true); dv.setUint16(o + 4, e.spells.length, true); o += 6;
    for (const [id, rem] of e.spells) { dv.setUint32(o, id, true); dv.setFloat32(o + 4, rem, true); o += 8; }
  }
  return { type: 'message', data: { type: 'direct', opcode: DEBUFF_UPDATE, payload: buf } };
}

const numbers = (): HTMLElement[] => Array.from(win.document.querySelectorAll('[data-dw-ct]')) as HTMLElement[];
const rows = (): HTMLElement[] => Array.from(win.document.querySelectorAll('[data-dw-row]')) as HTMLElement[];
const opcodeOf = (b: Uint8Array): number => new DataView(b.buffer, b.byteOffset, b.byteLength).getUint32(0, true);

let h: Harness;

beforeEach(() => {
  win.document.body.innerHTML = '';
  (globalThis as { localStorage?: unknown }).localStorage = win.localStorage;
  win.localStorage?.clear?.();
  setDebuffIconsEnabled(true);
  setCombatTextEnabled(true);
  h = make();
});
afterEach(() => { h.wiring.dispose(); vi.restoreAllMocks(); });

describe('CombatOverlayWiring', () => {
  it('debuff off at login: no subscribe; turned on later: exactly one subscribe', () => {
    h.wiring.dispose();
    setDebuffIconsEnabled(false);
    h = make();
    h.wiring.onLoginComplete();
    expect(h.sent).toHaveLength(0);
    setDebuffIconsEnabled(true);
    expect(h.sent).toHaveLength(1);
    expect(opcodeOf(h.sent[0])).toBe(DEBUFF_SUBSCRIBE);
    setDebuffIconsEnabled(false);
    setDebuffIconsEnabled(true);
    expect(h.sent).toHaveLength(1);
  });

  it('turning icons on before login does not subscribe until login', () => {
    h.wiring.dispose();
    setDebuffIconsEnabled(false);
    h = make();
    setDebuffIconsEnabled(true);
    expect(h.sent).toHaveLength(0);
    h.wiring.onLoginComplete();
    expect(h.sent).toHaveLength(1);
  });

  it('teardown re-arms subscribe', () => {
    h.wiring.onLoginComplete();
    h.wiring.teardown();
    h.wiring.onLoginComplete();
    expect(h.sent).toHaveLength(2);
  });

  it('teardown ends the live session: a later toggle does not subscribe', () => {
    h.wiring.dispose();
    setDebuffIconsEnabled(false);
    h = make();
    h.wiring.onLoginComplete();
    h.wiring.teardown();
    setDebuffIconsEnabled(true);
    expect(h.sent).toHaveLength(0);
  });

  it('server never answers: 600 frames over 10 s give no rows, no log, no throw', () => {
    h.wiring.onLoginComplete();
    for (let i = 0; i < 600; i++) h.wiring.frame((i * 10000) / 600);
    expect(rows()).toHaveLength(0);
    expect(h.logs).toHaveLength(0);
  });

  it('text off: no parse, no resolve', () => {
    h.wiring.dispose();
    setCombatTextEnabled(false);
    h = make();
    h.wiring.onLoginComplete();
    h.wiring.onAttacker({ defenderName: 'Drudge', damage: 5, critical: false });
    h.wiring.onServerLine('You hit Drudge for 7 points with Flame Bolt.', 7);
    h.wiring.onEvasionAttacker('Drudge');
    expect(h.namedCalls.n).toBe(0);
    expect(numbers()).toHaveLength(0);
  });

  it('attacker hit resolves the named creature and spawns there', () => {
    h.state.selected = 2;
    h.wiring.onAttacker({ defenderName: 'Drudge', damage: 12, critical: false });
    h.wiring.frame(0);
    const n = numbers();
    expect(n).toHaveLength(1);
    expect(n[0].textContent).toBe('12');
    // guid 2 is 3 m to the right of guid 1, so its number sits right of the viewport centre (500)
    expect(Number(/translate\((-?[\d.]+)px/.exec(n[0].style.transform)![1])).toBeGreaterThan(500);
  });

  it('an unresolved name draws no number', () => {
    h.wiring.onAttacker({ defenderName: 'Nobody', damage: 12, critical: false });
    h.wiring.frame(0);
    expect(numbers()).toHaveLength(0);
  });

  it('defender and chat-self go over the player', () => {
    h.wiring.onDefender({ damage: 9, critical: false });
    h.wiring.onServerLine('Drudge casts Flame Bolt and drains 4 points of your health.', 7);
    h.wiring.onEvasionDefender();
    h.wiring.frame(0);
    expect(numbers().map((e) => e.textContent).sort()).toEqual(['4', '9', 'Evade']);
  });

  it('one hit never produces two numbers: onAttacker spawns one, and the client-built melee line spawns none', () => {
    h.state.selected = 1;
    h.wiring.onAttacker({ defenderName: 'Drudge', damage: 8, critical: false });
    // main.ts renders attackerNotificationLine through addTextToScroll (local scroll), not the ServerMessage path
    // that would call onServerLine, so this text never arrives here; if it ever did, it must not parse.
    h.wiring.onServerLine('You slash Drudge for 8 points of damage!', 0x16);
    h.wiring.onServerLine('You hit Drudge for 8 points of damage.', 6);
    h.wiring.onServerLine('Critical hit! You slash Drudge for 8 points of damage!', 0x16);
    h.wiring.frame(0);
    expect(numbers()).toHaveLength(1);
  });

  it('a spell hit arrives only as a server line and spawns one number', () => {
    h.state.selected = 1;
    h.wiring.onServerLine('You hit Drudge for 20 points with Flame Bolt.', 7);
    h.wiring.frame(0);
    expect(numbers().map((e) => e.textContent)).toEqual(['20']);
  });

  it('a chat type outside COMBAT_CHAT_TYPES returns at once without resolving', () => {
    h.wiring.onServerLine('You hit Drudge for 20 points with Flame Bolt.', 3);
    expect(h.namedCalls.n).toBe(0);
  });

  it('DeleteObject drops that guid\'s row and numbers', () => {
    h.state.selected = 1;
    h.wiring.onLoginComplete();
    h.wiring.onConnectionEvent(updateEvent(0, [{ guid: 1, spells: [[5, -1]] }]));
    h.wiring.onAttacker({ defenderName: 'Drudge', damage: 3, critical: false });
    h.wiring.frame(0);
    expect(rows().length).toBeGreaterThan(0);
    expect(numbers()).toHaveLength(1);
    h.wiring.onObjectDeleted(1);
    h.wiring.frame(300);
    expect(rows().filter((r) => r.style.display !== 'none')).toHaveLength(0);
    expect(numbers().filter((r) => r.style.display !== 'none')).toHaveLength(0);
  });

  it('DeleteObject with a signed guid drops the unsigned creature\'s numbers', () => {
    h.objects.push({ guid: 0x80000001, name: 'Wisp', itemType: CREATURE, x: 0, y: 0, z: -8 });
    h.pos.set(0x80000001, { x: 0, y: 0, z: -8 });
    h.state.selected = 0x80000001;
    h.wiring.onAttacker({ defenderName: 'Wisp', damage: 3, critical: false });
    h.wiring.frame(0);
    expect(numbers().filter((r) => r.style.display !== 'none')).toHaveLength(1);
    h.wiring.onObjectDeleted(0x80000001 | 0);
    h.wiring.frame(300);
    expect(numbers().filter((r) => r.style.display !== 'none')).toHaveLength(0);
  });

  it('active is false only with both toggles off', () => {
    expect(h.wiring.active).toBe(true);
    h.wiring.dispose();
    setDebuffIconsEnabled(false);
    h = make();
    expect(h.wiring.active).toBe(true);
    setCombatTextEnabled(false);
    expect(h.wiring.active).toBe(false);
    setDebuffIconsEnabled(true);
    expect(h.wiring.active).toBe(true);
  });

  it('Disabled clears rows; a later Snapshot shows them again', () => {
    h.state.selected = 1;
    h.wiring.onLoginComplete();
    h.wiring.onConnectionEvent(updateEvent(0, [{ guid: 1, spells: [[5, -1]] }]));
    h.wiring.frame(0);
    const shown = (): number => rows().filter((r) => r.style.display !== 'none').length;
    expect(shown()).toBe(1);
    h.wiring.onConnectionEvent(updateEvent(2, []));
    h.wiring.frame(300);
    expect(shown()).toBe(0);
    h.wiring.onConnectionEvent(updateEvent(0, [{ guid: 1, spells: [[5, -1]] }]));
    h.wiring.frame(600);
    expect(shown()).toBe(1);
  });

  it('prunes the STORE at 4 Hz: an expired guid is gone, and prune runs once per 250 ms', () => {
    const spy = vi.spyOn(DebuffStore.prototype, 'prune');
    h.state.selected = 1;
    h.wiring.onLoginComplete();
    h.wiring.onConnectionEvent(updateEvent(0, [{ guid: 1, spells: [[5, 1]] }]));
    h.wiring.frame(0);
    expect(spy).toHaveBeenCalledTimes(1);
    h.wiring.frame(100); h.wiring.frame(249);
    expect(spy).toHaveBeenCalledTimes(1);
    h.wiring.frame(250);
    expect(spy).toHaveBeenCalledTimes(2);
    h.wiring.frame(1500);
    expect(spy).toHaveBeenCalledTimes(3);
    // the store itself no longer holds the guid
    const probe = spy.mock.instances[0] as unknown as DebuffStore;
    expect(probe.size).toBe(0);
    expect(probe.entriesOf(1)).toHaveLength(0);
  });

  it('no prune while both toggles are off', () => {
    h.wiring.dispose();
    setDebuffIconsEnabled(false); setCombatTextEnabled(false);
    h = make();
    const spy = vi.spyOn(DebuffStore.prototype, 'prune');
    h.wiring.frame(0); h.wiring.frame(1000);
    expect(spy).not.toHaveBeenCalled();
  });

  it('disconnected ends the live session: a toggle flipped before teardown does not subscribe; the next login subscribes once', () => {
    h.wiring.dispose();
    setDebuffIconsEnabled(false);
    h = make();
    h.wiring.onLoginComplete();
    h.wiring.onConnectionEvent({ type: 'disconnected' });
    setDebuffIconsEnabled(true);
    expect(h.sent).toHaveLength(0);
    h.wiring.onLoginComplete();
    expect(h.sent).toHaveLength(1);
  });

  it('dispose unsubscribes the toggle listener and later calls send nothing', () => {
    h.wiring.dispose();
    const base = listenerCount();
    const h2 = make();
    expect(listenerCount()).toBe(base + 1);
    h2.wiring.dispose();
    expect(listenerCount()).toBe(base);
    setDebuffIconsEnabled(false); setDebuffIconsEnabled(true);
    h2.wiring.onLoginComplete();
    expect(h2.sent).toHaveLength(0);
  });

  it('debuff icons toggled off mid-session hide rows, the store keeps applying, and on shows them without a new subscribe', () => {
    h.state.selected = 1;
    h.wiring.onLoginComplete();
    h.wiring.onConnectionEvent(updateEvent(0, [{ guid: 1, spells: [[5, -1]] }]));
    h.wiring.frame(0);
    const shown = (): number => rows().filter((r) => r.style.display !== 'none').length;
    expect(shown()).toBe(1);
    setDebuffIconsEnabled(false);
    h.wiring.frame(300);
    expect(shown()).toBe(0);
    h.wiring.onConnectionEvent(updateEvent(1, [{ guid: 1, spells: [[5, -1], [6, -1]] }]));
    setDebuffIconsEnabled(true);
    h.wiring.frame(600);
    expect(shown()).toBe(1);
    expect(h.sent).toHaveLength(1);
  });

  it('combat text toggled off mid-session removes live numbers and later events spawn none', () => {
    h.wiring.onDefender({ damage: 9, critical: false });
    h.wiring.frame(0);
    expect(numbers().filter((e) => e.style.display !== 'none')).toHaveLength(1);
    setCombatTextEnabled(false);
    h.wiring.frame(10);
    h.wiring.onDefender({ damage: 9, critical: false });
    h.wiring.frame(20);
    expect(numbers().filter((e) => e.style.display !== 'none')).toHaveLength(0);
  });

  it('disconnect resets the feed and re-arms subscribe', () => {
    h.wiring.onLoginComplete();
    h.wiring.onConnectionEvent({ type: 'disconnected' });
    h.wiring.onLoginComplete();
    expect(h.sent).toHaveLength(2);
  });
});

/** CombatOverlayWiring, health bars: when the subscribe goes out, what ends the feed, and the fellow vitals request. */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { testCamera } from './_harness/worldCameraMatrices.js';
import { loadDomWindow } from './_harness/dom.js';
import { CombatOverlayWiring, type CombatOverlayWiringDeps } from '../packages/renderer/src/dreamweave/combat/CombatOverlayWiring.js';
import { setCombatTextEnabled, setDebuffIconsEnabled, setHealthBarsEnabled } from '../packages/renderer/src/dreamweave/combat/combatOverlaySettings.js';
import { HEALTH_SUBSCRIBE, HEALTH_UPDATE } from '../packages/renderer/src/dreamweave/combat/healthWire.js';
import type { Vec3Like } from '../packages/renderer/src/dreamweave/combat/types.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let win: any;
beforeAll(async () => { win = await loadDomWindow({ innerWidth: 1000, innerHeight: 800 }); });

let sent: number[];
let wants: boolean[];
let wiring: CombatOverlayWiring;

function make(): CombatOverlayWiring {
  const cam = testCamera({ fovDeg: 60, aspect: 1.25 });
  const pos = new Map<number, Vec3Like>([[1, { x: 0, y: 0, z: -10 }], [2, { x: 3, y: 0, z: -10 }]]);
  const at = (g: number, out: Vec3Like): boolean => { const p = pos.get(g); if (!p) return false; out.x = p.x; out.y = p.y; out.z = p.z; return true; };
  const deps: CombatOverlayWiringDeps = {
    document: win.document as Document,
    camera: () => cam,
    viewport: () => ({ left: 0, top: 0, width: 1000, height: 800 }),
    selfGuid: () => 100,
    selectedGuid: () => 0,
    isFirstPerson: () => false,
    selfPos: (out) => { out.x = 0; out.y = 0; out.z = 0; return true; },
    anchorOf: at,
    originOf: at,
    iconUrl: () => null,
    send: (b) => { sent.push(new DataView(b.buffer, b.byteOffset, b.byteLength).getUint32(0, true)); },
    log: () => {},
    now: () => 0,
    namedObjects: () => [],
    worldHidden: () => false,
    health: {
      selectionHealth: () => undefined,
      fellows: () => null,
      isPet: () => false,
      feedCovers: () => true,
      wantFellowVitals: (on) => { wants.push(on); },
    },
  };
  return new CombatOverlayWiring(deps);
}

function snapshot(...entries: Array<[number, number]>) {
  const b = new Uint8Array(12 + entries.length * 5);
  const dv = new DataView(b.buffer);
  dv.setUint32(0, 1, true); dv.setUint32(8, entries.length, true);
  entries.forEach(([guid, percent], i) => { dv.setUint32(12 + i * 5, guid, true); dv.setUint8(16 + i * 5, percent); });
  return { type: 'message', data: { type: 'direct', opcode: HEALTH_UPDATE, payload: b } };
}
const subscribes = (): number => sent.filter((o) => o === HEALTH_SUBSCRIBE).length;
const bars = (): number => Array.from(win.document.querySelectorAll('[data-dw-hp]') as ArrayLike<HTMLElement>).filter((b) => b.style.display !== 'none').length;

beforeEach(() => {
  win.document.body.innerHTML = '';
  (globalThis as { localStorage?: unknown }).localStorage = win.localStorage;
  win.localStorage?.clear?.();
  setDebuffIconsEnabled(false);
  setCombatTextEnabled(false);
  setHealthBarsEnabled(false);
  sent = []; wants = [];
});
afterEach(() => { wiring.dispose(); setHealthBarsEnabled(false); });

describe('CombatOverlayWiring health bars', () => {
  it('off: no subscribe, no vitals request, not active, updates ignored', () => {
    wiring = make();
    wiring.onLoginComplete();
    wiring.onConnectionEvent(snapshot([1, 40]));
    wiring.frame(0);
    expect([subscribes(), wants, wiring.active, bars()]).toEqual([0, [], false, 0]);
  });
  it('on at login: subscribes once at LoginComplete, not before, and draws the bars', () => {
    setHealthBarsEnabled(true);
    wiring = make();
    expect(wants).toEqual([true]);
    expect(subscribes()).toBe(0);
    wiring.onLoginComplete();
    wiring.onLoginComplete();
    expect(subscribes()).toBe(1);
    expect(wiring.active).toBe(true);
    wiring.onConnectionEvent(snapshot([1, 40], [2, 70]));
    wiring.frame(0);
    expect(bars()).toBe(2);
    wiring.onObjectDeleted(1);
    wiring.frame(16);
    expect(bars()).toBe(1);
  });
  it('turned on in the world subscribes at once; off removes the bars and lets the request go; on again needs no subscribe', () => {
    wiring = make();
    setHealthBarsEnabled(true); // not in the world yet
    expect(subscribes()).toBe(0);
    setHealthBarsEnabled(false);
    wiring.onLoginComplete();
    setHealthBarsEnabled(true);
    expect(subscribes()).toBe(1);
    expect(wants.at(-1)).toBe(true);
    wiring.onConnectionEvent(snapshot([1, 40]));
    wiring.frame(0);
    setHealthBarsEnabled(false);
    expect(wants.at(-1)).toBe(false);
    expect(win.document.querySelectorAll('[data-dw-hp]')).toHaveLength(0);
    setHealthBarsEnabled(true);
    wiring.frame(16);
    expect([subscribes(), bars()]).toEqual([1, 1]);
  });
  it('a disconnect forgets the values and re-arms; a toggle in the gap sends nothing', () => {
    setHealthBarsEnabled(true);
    wiring = make();
    wiring.onLoginComplete();
    wiring.onConnectionEvent(snapshot([1, 40]));
    wiring.frame(0);
    expect(bars()).toBe(1);
    // The disconnect alone, well before the host's teardown(): the values go and a toggle must not subscribe.
    wiring.onConnectionEvent({ type: 'disconnected' });
    wiring.frame(16);
    expect(bars()).toBe(0);
    setHealthBarsEnabled(false);
    setHealthBarsEnabled(true);
    expect(subscribes()).toBe(1);
    wiring.teardown();
    setHealthBarsEnabled(false);
    setHealthBarsEnabled(true);
    expect(subscribes()).toBe(1);
    wiring.onLoginComplete();
    expect(subscribes()).toBe(2);
    wiring.frame(1000);
    expect(bars()).toBe(0);
  });
  it('storage blocked: a wiring built after the switch was turned on starts with it on', () => {
    const blocked = vi.spyOn(globalThis.localStorage, 'setItem').mockImplementation(() => { throw new Error('blocked'); });
    try {
      setHealthBarsEnabled(true);
      wiring = make();
      wiring.onLoginComplete();
      expect([wiring.active, subscribes()]).toEqual([true, 1]);
    } finally {
      blocked.mockRestore();
    }
  });
  it('dispose lets the vitals request go', () => {
    setHealthBarsEnabled(true);
    wiring = make();
    wiring.dispose();
    expect(wants.at(-1)).toBe(false);
  });
  it('probeHealth shows bars with no server feed; null takes them away and asks for a fresh snapshot', () => {
    setHealthBarsEnabled(true);
    wiring = make();
    wiring.onLoginComplete();
    wiring.probeHealth(null); // nothing was probed: no resubscribe
    expect(subscribes()).toBe(1);
    wiring.probeHealth([1, 2]);
    wiring.frame(0);
    expect(bars()).toBe(2);
    wiring.probeHealth(null);
    wiring.frame(16);
    expect([bars(), subscribes()]).toEqual([0, 2]);
  });
});

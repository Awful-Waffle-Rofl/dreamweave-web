import { describe, expect, it } from 'vitest';
import {
  atSelectVerdict, findPolicyMessages, freshPageVerdict, offVerdict, onAgainVerdict, parsePopulation, parseSwitch, stillOffVerdict,
  switchRefusal, switchUnavailable, SWITCH_LINES,
} from '../tools/lib/rynthlink-switch-lib.js';
import { buildZoneSubscribeMessage } from '../packages/renderer/src/dreamweave/autoplay/threadZone.js';
import { buildPolicySubscribeMessage, parsePolicyUpdate, RYNTH_POLICY_UPDATE } from '../packages/renderer/src/dreamweave/rynthlink/policy.js';
import { RYNTH_COPY } from '../packages/renderer/src/dreamweave/rynthlink/copy.js';

function eachBreaks<T>(rule: (v: T) => string, good: T, breaks: Array<Partial<T>>): void {
  expect(rule(good)).toBe('PASS');
  for (const b of breaks) expect([b, rule({ ...good, ...b })]).toEqual([b, 'FAIL']);
}

/** [u32 opcode][u32 version][u32 flags], as contract rynth-policy-v1 lays both messages out. */
function wire(opcode: number, version: number, flags: number): Uint8Array {
  const b = new Uint8Array(12);
  const v = new DataView(b.buffer);
  v.setUint32(0, opcode, true);
  v.setUint32(4, version, true);
  v.setUint32(8, flags, true);
  return b;
}
const inPacket = (...messages: Uint8Array[]): Uint8Array => new Uint8Array(messages.flatMap((m) => [1, 2, 3, 4, 5, ...m, 9]));

const still = { samples: 10, attacks: 0, hits: 0, movedM: 0 };
const busy = { samples: 10, attacks: 2, hits: 2, movedM: 0 };

describe('the server switch step', () => {
  it('finds the switch\'s messages and the zone\'s inside a packet', () => {
    expect(findPolicyMessages(inPacket(wire(0x44570016, 1, 0), wire(0x44570017, 1, 0), wire(0x44570017, 1, 1)))).toEqual([
      { kind: 'subscribe' }, { kind: 'update', allowed: false }, { kind: 'update', allowed: true },
    ]);
    // The zone message the client itself builds has the same layout, which is what makes it a control for the reading.
    const zone = buildZoneSubscribeMessage();
    new DataView(zone.buffer, zone.byteOffset).setUint32(0, 0x44570006, true);
    expect(findPolicyMessages(inPacket(zone))).toEqual([{ kind: 'zone' }]);
    expect(findPolicyMessages(inPacket(wire(0x44570017, 2, 1), wire(0x44570018, 1, 1)))).toEqual([]);
    expect(findPolicyMessages(wire(0x44570017, 1, 1).subarray(0, 11))).toEqual([]);
  });

  it('reads what the client itself writes and reads', () => {
    expect(findPolicyMessages(inPacket(buildPolicySubscribeMessage()))).toEqual([{ kind: 'subscribe' }]);
    for (const flags of [0, 1]) {
      const update = wire(RYNTH_POLICY_UPDATE, 1, flags);
      // The client parses the body, after the opcode: both must say the same of one message.
      expect(findPolicyMessages(update)).toEqual([{ kind: 'update', allowed: parsePolicyUpdate(update.subarray(4))!.allowed }]);
    }
    expect(SWITCH_LINES).toEqual({ off: RYNTH_COPY.serverOff, onAgain: RYNTH_COPY.serverOnAgain });
  });

  it('says why the switch cannot be tried, and only then', () => {
    const seen = { subscribes: 1, zoneAnswers: 1, policyAnswers: 1 };
    expect(switchUnavailable(seen)).toBeNull();
    expect(switchUnavailable({ ...seen, subscribes: 0 })).toMatch(/sent no subscribe/);
    expect(switchUnavailable({ ...seen, zoneAnswers: 0 })).toMatch(/could not be read/);
    expect(switchUnavailable({ ...seen, policyAnswers: 0 })).toMatch(/did not answer/);
  });

  it('touches the switch only when it was read, was on, and nobody else is in the world', () => {
    expect(parseSwitch(['other: True', 'web_rynth_enabled - Allows Rynth: the web client: True'])).toBe(true);
    expect(parseSwitch(['web_rynth_enabled - No Description: False'])).toBe(false);
    expect(parseSwitch(['Unknown command: fetchbool'])).toBeNull();
    expect(parsePopulation(['Current world population: 1,204'])).toBe(1204);
    expect(parsePopulation([])).toBeNull();
    const ok = { value: true as boolean | null, population: 1 as number | null, othersOk: false };
    expect(switchRefusal(ok)).toBeNull();
    expect(switchRefusal({ ...ok, population: 3, othersOk: true })).toBeNull();
    expect(switchRefusal({ ...ok, value: null })).toMatch(/Admin/);
    expect(switchRefusal({ ...ok, value: false })).toMatch(/already off/);
    expect(switchRefusal({ ...ok, population: null })).toMatch(/did not say/);
    expect(switchRefusal({ ...ok, population: 3 })).toMatch(/2 other/);
  });

  it('judges each part of the step', () => {
    eachBreaks(offVerdict, {
      fought: true, closedMs: 800 as number | null, after: still, aliveAfter: 2, row: 'off', offRow: 'off', offLines: 1, lostLines: 0, ticked: true,
      autoStarted: true, autoStopped: true,
    }, [
      { fought: false }, { closedMs: null }, { closedMs: 2001 }, { after: busy }, { after: { ...still, samples: 5 } }, { aliveAfter: 0 }, { row: 'Connected.' },
      { offLines: 0 }, { offLines: 2 }, { lostLines: 1 }, { ticked: false }, { autoStarted: false }, { autoStopped: false },
    ]);
    eachBreaks(stillOffVerdict, { socketsMade: 0, open: 0, after: still }, [{ socketsMade: 1 }, { open: 1 }, { after: busy }]);
    eachBreaks(onAgainVerdict, { onLines: 1, socketsInWorld: 0, openAtSelect: 1, row: 'Connected.', foughtAgain: true }, [
      { onLines: 0 }, { socketsInWorld: 1 }, { openAtSelect: 0 }, { row: 'Off.' }, { foughtAgain: false },
    ]);
    eachBreaks(atSelectVerdict, { openBefore: 1, closedMs: 900 as number | null, reopened: true, row: 'Connected.' }, [
      { openBefore: 0 }, { closedMs: null }, { closedMs: 2500 }, { reopened: false }, { row: 'Off.' },
    ]);
    eachBreaks(freshPageVerdict, { after: still, openAtEnd: 0, attacksSinceEntry: 0 }, [{ after: busy }, { openAtEnd: 1 }, { attacksSinceEntry: 1 }]);
  });
});

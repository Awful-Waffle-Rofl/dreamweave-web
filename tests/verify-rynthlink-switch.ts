import { describe, expect, it } from 'vitest';
import {
  atSelectVerdict, findPolicyMessages, freshPageVerdict, offVerdict, onAgainVerdict, othersRefusal, flipInAFight, offStop, parseChange, parseKnown, parsePopulation, parseSwitch, sameServer,
  stillOffVerdict, switchRefusal, switchUnavailable, SWITCH_LINES, wOnlyNotGreen, untilAlone,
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
    const ok = { value: true as boolean | null, population: 1 as number | null, own: 1, othersOk: false };
    expect(switchRefusal(ok)).toBeNull();
    expect(switchRefusal({ ...ok, population: 3, othersOk: true })).toBeNull();
    expect(switchRefusal({ ...ok, value: null })).toMatch(/Admin/);
    expect(switchRefusal({ ...ok, value: false })).toMatch(/already off/);
    expect(switchRefusal({ ...ok, population: null })).toMatch(/did not say/);
    expect(switchRefusal({ ...ok, population: 3 })).toMatch(/2 other/);
  });

  it('tells a change the server made from a value it already had', () => {
    expect(parseChange(['noise', 'Bool property successfully updated!'])).toBe('changed');
    expect(parseChange(['Bool property is already False for web_rynth_enabled!'])).toBe('already');
    expect(parseChange(['Bool property is already False for another_switch!', 'Long property successfully updated!'])).toBeNull();
  });

  it('tells a server that has the setting from one that only answers for its name', () => {
    expect(parseKnown(['web_rynth_enabled - DreamWeave web client only: if FALSE ...: False'])).toBe(true);
    expect(parseKnown(['web_rynth_enabled - No Description: False'])).toBe(false);
    expect(parseKnown(['web_rynth_enabled - : False'])).toBe(false);
    expect(parseKnown(['Unknown command: fetchbool'])).toBeNull();
  });

  it('waits for others to leave, and gives up with the reason', async () => {
    let t = 0;
    const clock = { ms: 600_000, every: 20_000, sleep: async (ms: number) => { t += ms; }, now: () => t };
    const answers = ['1 other', '1 other', null];
    expect(await untilAlone(async () => answers.shift() ?? null, clock)).toBeNull();
    expect(t).toBe(40_000);
    t = 0;
    let looks = 0;
    expect(await untilAlone(async () => { looks++; return '1 other'; }, clock)).toBe('1 other (waited 10 minutes)');
    expect([t, looks]).toEqual([600_000, 31]);
  });

  it('does an off only where the switch reads on, and says whose off it is where it does not', () => {
    expect([offStop(true, false), offStop(true, true)]).toEqual([null, null]);
    expect(offStop(null, false)).toMatch(/could not be read/);
    expect(offStop(false, false)).toMatch(/somebody else has turned the switch off: it is left/);
    expect(offStop(false, true)).toMatch(/still off from this run/);
  });

  it('flips only while a hit still lands, fighting again where a wait outlasted the fight', async () => {
    const run = async (rises: boolean[], others: Array<string | null> = []) => {
      const order: string[] = [];
      const r = await flipInAFight({
        others: async () => { order.push('others'); return others.shift() ?? null; },
        rose: async () => { order.push('hit'); return rises.shift() ?? false; },
        fight: async () => { order.push('fight'); },
      });
      return [r, order.join(' ')];
    };
    expect(await run([true])).toEqual([{ why: null, rising: true }, 'others hit']);
    // Stale after the wait: fought again, then everything is asked again before the flip.
    expect(await run([false, true])).toEqual([{ why: null, rising: true }, 'others hit fight others hit']);
    expect(await run([false, false])).toEqual([{ why: null, rising: false }, 'others hit fight others hit']);
    expect(await run([true], ['1 other'])).toEqual([{ why: '1 other', rising: false }, 'others']);
  });

  it('judges each part of the step', () => {
    eachBreaks(offVerdict, {
      fought: true, rising: true, autoHit: true, openAtFlip: 1, closedMs: 800 as number | null, after: still, aliveAfter: 2, row: 'off', offRow: 'off', offLines: 1, lostLines: 0, ticked: true,
      autoStarted: true, autoStopped: true,
    }, [
      { fought: false }, { rising: false }, { autoHit: false }, { openAtFlip: 0 }, { closedMs: null }, { closedMs: 2001 }, { after: busy }, { after: { ...still, samples: 5 } }, { aliveAfter: 0 }, { row: 'Connected.' },
      { offLines: 0 }, { offLines: 2 }, { lostLines: 1 }, { ticked: false }, { autoStarted: false }, { autoStopped: false },
    ]);
    eachBreaks(stillOffVerdict, { socketsMade: 0, open: 0, after: still }, [{ socketsMade: 1 }, { open: 1 }, { after: busy }]);
    eachBreaks(onAgainVerdict, { onLines: 1, socketsInWorld: 0, openAtSelect: 1, row: 'Connected.', foughtAgain: true }, [
      { onLines: 0 }, { socketsInWorld: 1 }, { openAtSelect: 0 }, { row: 'Not connected.' }, { foughtAgain: false },
    ]);
    eachBreaks(atSelectVerdict, { openBefore: 1, closedMs: 900 as number | null, reopened: true, row: 'Connected.' }, [
      { openBefore: 0 }, { closedMs: null }, { closedMs: 2500 }, { reopened: false }, { row: 'Not connected.' },
    ]);
    eachBreaks(freshPageVerdict, {
      fought: true, socketsMade: 1, newAnswers: 1, row: 'off', offRow: 'off', rynthRunning: true, after: still, openAtEnd: 0, attacksSinceEntry: 0,
    }, [
      { fought: false }, { socketsMade: 0 }, { newAnswers: 0 }, { row: 'Connected.' }, { rynthRunning: false }, { after: busy }, { openAtEnd: 1 },
      { attacksSinceEntry: 1 },
    ]);
  });

  it('does not count this run\'s own two characters as others, and counts everybody else', () => {
    expect(othersRefusal({ population: 2, own: 2, othersOk: false })).toBeNull();
    expect(othersRefusal({ population: 3, own: 2, othersOk: false })).toMatch(/1 other/);
    expect(othersRefusal({ population: 3, own: 2, othersOk: true })).toBeNull();
    expect(othersRefusal({ population: null, own: 2, othersOk: true })).toMatch(/did not say/);
  });

  it('is not green when a run of W alone skipped a part of W', () => {
    const ran = [{ id: 'W0', verdict: 'PASS' }, { id: 'W1', verdict: 'PASS' }];
    const skipped = [...ran, { id: 'W4', verdict: 'SKIPPED' }];
    expect(wOnlyNotGreen(['W'], ran, '')).toBe(false);
    expect(wOnlyNotGreen(['W'], skipped, '')).toBe(true);
    expect(wOnlyNotGreen(['W'], [], 'the server has no switch')).toBe(true);
    // In a longer run a skipped part of W is reported and the run is judged by the rest.
    expect(wOnlyNotGreen(['W', 'R1'], skipped, '')).toBe(false);
    expect(wOnlyNotGreen(null, skipped, 'why')).toBe(false);
  });

  it('takes a second session for the same server only when the first saw it arrive', () => {
    expect([sameServer(1, 2), sameServer(1, 1), sameServer(1, 3), sameServer(null, 2), sameServer(1, null)]).toEqual([true, false, false, false, false]);
  });
});

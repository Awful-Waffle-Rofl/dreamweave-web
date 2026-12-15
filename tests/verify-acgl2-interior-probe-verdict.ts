/**
 * The interior probe's verdict (tools/acgl2-live-interior-probe.ts `interiorVerdict`) fails for the player's own reason, not only for a flat frame.
 *
 * Real readings: the parent's Drift 0x0007021e run (player declined for CellNotHeld, drawnFrame -1, a flat frame of 1 colour and 3 byte values) and the fixed run
 * (player posed every frame, the room and the player lit: 256 byte values, 80754 colours). A third reading is an NPC drawing with the player still declined: only the player checks catch it.
 *
 * No `three` import: the verdict is a pure function of the numbers.
 */
import { describe, expect, it } from 'vitest';
import { interiorVerdict, type InteriorReading } from '../tools/acgl2-live-interior-probe.ts';

const CELL = 0x7021e;
const LIT = { byteValues: 256, colours: 80754, nonBackground: 911556 };
const FLAT = { byteValues: 3, colours: 1, nonBackground: 0 };

function reading(over: Partial<InteriorReading> = {}, self: Record<string, unknown> | null = {}): InteriorReading {
  return {
    enabled: true, declined: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    state: { self: self === null ? null : { cellId: CELL, drawnFrame: 2529, ...self }, held: { '0x7021e': true } },
    selfFrameLater: 2560, frame: LIT, ...over,
  };
}

describe('interiorVerdict', () => {
  it('passes the fixed run: player posed and advancing, cell held, nothing declined, a lit frame', () => {
    expect(interiorVerdict(reading())).toEqual([]);
  });

  it('fails the parent\'s run for the player reasons AND the frame reasons', () => {
    const why = interiorVerdict(reading({ declined: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0], frame: FLAT, selfFrameLater: -1, state: { self: { cellId: CELL, drawnFrame: -1 }, held: { '0x7021e': false } } }));
    expect(why.join('|')).toContain('not posed by the object feed');
    expect(why.join('|')).toContain('declined for CellNotHeld');
    expect(why.join('|')).toContain('does not hold the player');
    expect(why.join('|')).toContain('byte values');
  });

  it('a lit frame alone does not pass: an NPC drew, the player was left out (drawnFrame unset)', () => {
    const why = interiorVerdict(reading({}, { drawnFrame: -1 }));
    expect(why).toEqual(['the player record was not posed by the object feed (drawnFrame unset)']);
  });

  it('a player record that stopped being posed (its stamp does not advance) fails', () => {
    expect(interiorVerdict(reading({ selfFrameLater: 2529 }))).toEqual(['the player record is no longer posed (drawnFrame did not advance)']);
  });

  it('a decline for CellUnknown, a missing player record, a missing page state and a swallowed page error each fail', () => {
    expect(interiorVerdict(reading({ declined: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 0, 0, 0] }))).toEqual(['an object was declined for CellUnknown']);
    expect(interiorVerdict(reading({}, null))).toEqual(['no player record']);
    expect(interiorVerdict(reading({ state: null }))).toContain('the page state was not read');
    expect(interiorVerdict(reading({ state: { self: { cellId: CELL, drawnFrame: 5 }, held: { '0x7021e': true }, coll: 'TypeError: x' } }))).toContain('the page state read reported an error');
  });

  it('the frame floors: the flat frame (3 byte values), a frame with a 4th value, and a frame with no capture all fail; acgl2 off fails', () => {
    expect(interiorVerdict(reading({ frame: FLAT })).length).toBe(3);
    expect(interiorVerdict(reading({ frame: { byteValues: 4, colours: 2, nonBackground: 10 } })).length).toBe(3);
    expect(interiorVerdict(reading({ frame: null }))).toEqual(['no frame was captured']);
    expect(interiorVerdict(reading({ enabled: false }))).toEqual(['acgl2 is not enabled']);
  });
});

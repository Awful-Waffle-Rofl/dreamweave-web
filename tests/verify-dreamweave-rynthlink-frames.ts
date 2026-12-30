/**
 * RynthLink frame codecs, against bytes written out by hand from the protocol table.
 * Everything is little-endian; 1.0f is 00 00 80 3f and 1.0 (f64) is 00 00 00 00 00 00 f0 3f.
 */
import { describe, expect, it } from 'vitest';
import { ERR_TOO_BUSY, FRAME, MAX_FRAME_BYTES, RESULT } from '../packages/renderer/src/dreamweave/rynthlink/contracts.js';
import {
  decodeRynthFrame, encodeActionResult, encodeCommand, encodeHello, encodeOwnAction, encodePose, encodeSelection, encodeServerTime,
} from '../packages/renderer/src/dreamweave/rynthlink/frames.js';

const bytes = (hex: string): Uint8Array => Uint8Array.from(hex.split(/\s+/).filter(Boolean).map((h) => parseInt(h, 16)));
/** The body inside a larger buffer, so a decoder that ignores byteOffset reads the wrong bytes. */
const offset = (b: Uint8Array): Uint8Array => { const wide = new Uint8Array(b.length + 6).fill(0xee); wide.set(b, 3); return wide.subarray(3, 3 + b.length); };
const NAN = '00 00 c0 7f';
const INF = '00 00 80 7f';
const ONE = '00 00 80 3f';

describe('contracts', () => {
  it('frame type numbers, result codes and limits', () => {
    expect(FRAME).toEqual({
      hello: 0x01, serverMessage: 0x02, pose: 0x03, serverTime: 0x04, command: 0x05, ownAction: 0x06, selection: 0x07,
      actionResult: 0x0c, helloAck: 0x81, sendAction: 0x82, print: 0x83, sendActionTracked: 0x84, key: 0x90, autorun: 0x91,
      stop: 0x92, face: 0x93, jump: 0x94, select: 0xa0, uiTexture: 0xb0, uiFrame: 0xb1,
      draw3d: 0xc0,
    });
    expect(RESULT).toEqual({ accepted: 0, busy: 1, refused: 2, failed: 3 });
    expect(MAX_FRAME_BYTES).toBe(16777216);
    expect(ERR_TOO_BUSY).toBe(29);
  });
});

describe('encoders', () => {
  it('HELLO is UTF-8 JSON with no datDir and no plugins', () => {
    const token = 'REDACTED';
    const body = encodeHello({ token, client: 'Client 1', account: 'acct\u00e9', capabilities: ['move', 'jump'] });
    const text = new TextDecoder('utf-8', { fatal: true }).decode(body);
    expect(JSON.parse(text)).toEqual({ protocol: 1, token, client: 'Client 1', account: 'acct\u00e9', capabilities: ['move', 'jump'] });
  });

  it('POSE is 33 bytes: cell, position, quaternion, ground flag', () => {
    const body = encodePose({ cell: 0xa9b40019, x: 1, y: 2, z: -2, qw: 1, qx: 0, qy: 0.5, qz: -1, onGround: true });
    expect(body).toEqual(bytes(`19 00 b4 a9  ${ONE}  00 00 00 40  00 00 00 c0  ${ONE}  00 00 00 00  00 00 00 3f  00 00 80 bf  01`));
    expect(body.length).toBe(33);
    expect(encodePose({ cell: 0, x: 0, y: 0, z: 0, qw: 0, qx: 0, qy: 0, qz: 0, onGround: false })[32]).toBe(0);
  });

  it('SERVER_TIME is one f64', () => {
    expect(encodeServerTime(1)).toEqual(bytes('00 00 00 00 00 00 f0 3f'));
  });

  it('COMMAND is the UTF-8 line', () => {
    expect(encodeCommand('/ra \u00e9')).toEqual(bytes('2f 72 61 20 c3 a9'));
  });

  it('OWN_ACTION is the action type then the payload', () => {
    expect(encodeOwnAction(0x36, bytes('01 02'))).toEqual(bytes('36 00 00 00 01 02'));
    expect(encodeOwnAction(0x1b7, new Uint8Array(0))).toEqual(bytes('b7 01 00 00'));
  });

  it('SELECTION is one u32', () => {
    expect(encodeSelection(0x80000001)).toEqual(bytes('01 00 00 80'));
    expect(encodeSelection(0)).toEqual(bytes('00 00 00 00'));
  });

  it('ACTION_RESULT is 9 bytes: id, status, code', () => {
    const body = encodeActionResult(0x01020304, { status: RESULT.busy, code: ERR_TOO_BUSY });
    expect(body).toEqual(bytes('04 03 02 01 01 1d 00 00 00'));
  });
});

describe('decodeRynthFrame', () => {
  const dec = (type: number, b: Uint8Array) => decodeRynthFrame(type, offset(b));
  const bad = (type: number, id: number | null = null) => ({ kind: 'malformed', type, id });
  const json = (v: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(v));

  it('HELLO_ACK', () => {
    expect(dec(0x81, json({ protocol: 1, commandPrefixes: ['/ra'], features: ['action_results'], plugins: ['X'] })))
      .toEqual({ kind: 'helloAck', protocol: 1, commandPrefixes: ['/ra'], features: ['action_results'] });
    // features is a later addition to the protocol: absent means none.
    expect(dec(0x81, json({ protocol: 2, commandPrefixes: [] }))).toEqual({ kind: 'helloAck', protocol: 2, commandPrefixes: [], features: [] });
  });

  it('HELLO_ACK that is not the documented JSON is malformed', () => {
    for (const b of [
      new TextEncoder().encode('{'), json(null), json([1]), json({ commandPrefixes: [] }), json({ protocol: '1', commandPrefixes: [] }),
      json({ protocol: 1 }), json({ protocol: 1, commandPrefixes: '/ra' }), json({ protocol: 1, commandPrefixes: [1] }),
      json({ protocol: 1, commandPrefixes: [], features: 'x' }), json({ protocol: 1, commandPrefixes: [], features: [null] }),
      new Uint8Array(0),
    ]) expect(dec(0x81, b)).toEqual(bad(0x81));
  });

  it('SEND_ACTION, its short body, and extra bytes staying in the payload', () => {
    expect(dec(0x82, bytes('36 00 00 00 05 06 07'))).toEqual({ kind: 'sendAction', id: null, type: 0x36, payload: bytes('05 06 07') });
    expect(dec(0x82, bytes('b7 01 00 00'))).toEqual({ kind: 'sendAction', id: null, type: 0x1b7, payload: new Uint8Array(0) });
    expect(dec(0x82, bytes('36 00 00'))).toEqual(bad(0x82));
  });

  it('SEND_ACTION_TRACKED keeps the id when it can read it', () => {
    expect(dec(0x84, bytes('09 00 00 00 48 00 00 00 0a'))).toEqual({ kind: 'sendAction', id: 9, type: 0x48, payload: bytes('0a') });
    expect(dec(0x84, bytes('09 00 00 00 48 00 00'))).toEqual(bad(0x84, 9));
    expect(dec(0x84, bytes('09 00 00'))).toEqual(bad(0x84));
  });

  it('the payload is a copy, not a view of the frame', () => {
    const body = bytes('36 00 00 00 05');
    const f = decodeRynthFrame(0x82, body);
    body[4] = 0x99;
    expect(f).toMatchObject({ payload: bytes('05') });
  });

  it('PRINT decodes UTF-8 with replacement', () => {
    expect(dec(0x83, bytes('05 00 00 00 68 c3 a9'))).toEqual({ kind: 'print', chatType: 5, text: 'h\u00e9' });
    expect(dec(0x83, bytes('00 00 00 00 ff 41'))).toEqual({ kind: 'print', chatType: 0, text: '\ufffdA' });
    expect(dec(0x83, bytes('05 00 00'))).toEqual(bad(0x83));
  });

  it('KEY', () => {
    expect(dec(0x90, bytes('07 00 00 44 01 00'))).toEqual({ kind: 'key', motion: 0x44000007, down: true, run: false });
    expect(dec(0x90, bytes('05 00 00 45 00 01 ff'))).toEqual({ kind: 'key', motion: 0x45000005, down: false, run: true });
    expect(dec(0x90, bytes('07 00 00 44 01'))).toEqual(bad(0x90));
  });

  it('AUTORUN', () => {
    expect(dec(0x91, bytes('01'))).toEqual({ kind: 'autorun', on: true });
    expect(dec(0x91, bytes('00 01'))).toEqual({ kind: 'autorun', on: false });
    expect(dec(0x91, new Uint8Array(0))).toEqual(bad(0x91));
  });

  it('STOP has no body and ignores one', () => {
    expect(dec(0x92, new Uint8Array(0))).toEqual({ kind: 'stop' });
    expect(dec(0x92, bytes('01'))).toEqual({ kind: 'stop' });
  });

  it('FACE, short and non-finite', () => {
    expect(dec(0x93, bytes('00 00 b4 42'))).toEqual({ kind: 'face', degrees: 90 });
    expect(dec(0x93, bytes('00 00 b4'))).toEqual(bad(0x93));
    expect(dec(0x93, bytes(NAN))).toEqual(bad(0x93));
    expect(dec(0x93, bytes(INF))).toEqual(bad(0x93));
  });

  it('JUMP, extent clamped, short and non-finite', () => {
    expect(dec(0x94, bytes(`00 00 00 3f ${ONE} 00 00 00 40 00 00 40 40`))).toEqual({ kind: 'jump', extent: 0.5, vx: 1, vy: 2, vz: 3 });
    expect(dec(0x94, bytes(`00 00 00 40 ${ONE} ${ONE} ${ONE}`))).toMatchObject({ extent: 1 });
    expect(dec(0x94, bytes(`00 00 80 bf ${ONE} ${ONE} ${ONE}`))).toMatchObject({ extent: 0 });
    expect(dec(0x94, bytes(`${ONE} ${ONE} ${ONE} 00 00 80`))).toEqual(bad(0x94));
    for (let i = 0; i < 4; i++) {
      const fields = [ONE, ONE, ONE, ONE];
      fields[i] = NAN;
      expect(dec(0x94, bytes(fields.join(' ')))).toEqual(bad(0x94));
    }
  });

  it('SELECT', () => {
    expect(dec(0xa0, bytes('01 00 00 80'))).toEqual({ kind: 'select', objectId: 0x80000001 });
    expect(dec(0xa0, bytes('01 00 00'))).toEqual(bad(0xa0));
  });

  it('the pictures and textures of its own windows, passed on unread', () => {
    for (const t of [0xb0, 0xb1]) expect(dec(t, bytes('01 02'))).toEqual({ kind: 'ui', type: t, body: Uint8Array.of(1, 2) });
  });

  it('a type it does not know, client-to-Rynth types included', () => {
    for (const t of [0x00, 0x02, 0xb2, 0xc1, 0xff]) expect(dec(t, bytes('01'))).toEqual({ kind: 'unknown', type: t });
    // DRAW3D is passed on as it is: route/rynthShapes.ts reads it.
    expect(dec(0xc0, bytes('01'))).toEqual({ kind: 'draw3d', body: bytes('01') });
  });

  it('a frame at the size limit decodes and one past it is malformed', () => {
    const big = new Uint8Array(MAX_FRAME_BYTES);
    expect(decodeRynthFrame(0x92, big.subarray(0, MAX_FRAME_BYTES - 1))).toEqual({ kind: 'stop' });
    expect(decodeRynthFrame(0x92, big)).toEqual(bad(0x92));
    big[0] = 9;
    expect(decodeRynthFrame(0x84, big)).toEqual(bad(0x84, 9));
  });
});

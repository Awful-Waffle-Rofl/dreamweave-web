/**
 * DreamWeave chat command suggestions: the server's command list wire (dreamweave/chat/commandList.ts), ACE
 * `Docs/WebClient/command-list-v1.md`: C2S 0x44570007 (u32 opcode, u32 version 1); S2C 0x44570008 body
 * (u32 version 1, u32 byteLength, UTF-8 JSON `{"v":1,"commands":[...]}`). Parsing never throws; the feed asks once per
 * session and forgets the list on a disconnect.
 */
import { describe, expect, it } from 'vitest';
import {
  COMMAND_LIST_REQUEST, COMMAND_LIST_RESPONSE, CommandListFeed, MAX_SERVER_COMMANDS, buildCommandListRequest, parseCommandListResponse,
} from '../packages/renderer/src/dreamweave/chat/commandList.js';

function body(json: string | object, version = 1, declared?: number): Uint8Array {
  const bytes = new TextEncoder().encode(typeof json === 'string' ? json : JSON.stringify(json));
  const b = new Uint8Array(8 + bytes.length);
  const v = new DataView(b.buffer);
  v.setUint32(0, version, true);
  v.setUint32(4, declared ?? bytes.length, true);
  b.set(bytes, 8);
  return b;
}
const good = { v: 1, commands: [{ name: 'acehelp', usage: '(command)', description: 'Displays help.', access: 'Player' }, { name: 'admin' }] };
const message = (payload: Uint8Array) => ({ type: 'message', data: { type: 'direct', opcode: COMMAND_LIST_RESPONSE, payload } });

describe('command list wire', () => {
  it('opcodes are the ACE ones; the request is opcode then version 1, little-endian', () => {
    expect(COMMAND_LIST_REQUEST).toBe(0x44570007);
    expect(COMMAND_LIST_RESPONSE).toBe(0x44570008);
    expect([...buildCommandListRequest()]).toEqual([0x07, 0x00, 0x57, 0x44, 0x01, 0x00, 0x00, 0x00]);
  });

  it('parses the contract example into server rows', () => {
    expect(parseCommandListResponse(body(good))).toEqual([
      { name: 'acehelp', usage: '(command)', description: 'Displays help.', source: 'server' },
      { name: 'admin', usage: '', description: '', source: 'server' },
    ]);
  });

  it('reads UTF-8 text', () => {
    const r = parseCommandListResponse(body({ v: 1, commands: [{ name: 'caf\u00e9', description: 'd\u00e9j\u00e0 vu' }] }));
    expect(r?.[0]).toMatchObject({ name: 'caf\u00e9', description: 'd\u00e9j\u00e0 vu' });
  });

  it('ignores a short, empty, wrong-version or truncated message', () => {
    expect(parseCommandListResponse(undefined)).toBeNull();
    expect(parseCommandListResponse(new Uint8Array(0))).toBeNull();
    expect(parseCommandListResponse(new Uint8Array(7))).toBeNull();
    expect(parseCommandListResponse(body(good, 2))).toBeNull();
    expect(parseCommandListResponse(body(good, 1, 99999))).toBeNull(); // declares more bytes than it has
    expect(parseCommandListResponse(body(good).subarray(0, 20))).toBeNull();
  });

  it('ignores bad JSON, bad UTF-8, a wrong inner version and a wrong shape', () => {
    expect(parseCommandListResponse(body('{not json'))).toBeNull();
    expect(parseCommandListResponse(body('null'))).toBeNull();
    expect(parseCommandListResponse(body({ v: 2, commands: [] }))).toBeNull();
    expect(parseCommandListResponse(body({ v: 1 }))).toBeNull();
    expect(parseCommandListResponse(body({ v: 1, commands: 'x' }))).toBeNull();
    const badUtf8 = new Uint8Array([1, 0, 0, 0, 2, 0, 0, 0, 0xff, 0xfe]);
    expect(parseCommandListResponse(badUtf8)).toBeNull();
  });

  it('drops entries without a usable name and de-duplicates case-insensitively', () => {
    const r = parseCommandListResponse(body({
      v: 1,
      commands: [null, 5, {}, { name: 7 }, { name: '' }, { name: 'two words' }, { name: '/slash' }, { name: '@at' },
        { name: 'Real' }, { name: 'real', description: 'dupe' }, { name: 'other' }],
    }));
    expect(r?.map((c) => c.name)).toEqual(['Real', 'other']);
  });

  it('caps the list size and the string lengths', () => {
    const many = Array.from({ length: MAX_SERVER_COMMANDS + 50 }, (_, i) => ({ name: `c${i}` }));
    expect(parseCommandListResponse(body({ v: 1, commands: many }))).toHaveLength(MAX_SERVER_COMMANDS);
    const r = parseCommandListResponse(body({ v: 1, commands: [{ name: 'n'.repeat(500), usage: 'u'.repeat(500), description: 'd'.repeat(5000) }] }));
    expect(r?.[0]!.name.length).toBeLessThanOrEqual(64);
    expect(r?.[0]!.usage.length).toBeLessThanOrEqual(120);
    expect(r?.[0]!.description.length).toBeLessThanOrEqual(240);
  });

  it('refuses an oversize declared body without decoding it', () => {
    expect(parseCommandListResponse(body(good, 1, 5 * 1024 * 1024))).toBeNull();
  });
});

function feed(sendThrows = false) {
  const sent: Uint8Array[] = [];
  const logs: string[] = [];
  const f = new CommandListFeed({
    send: (b) => { if (sendThrows) throw new Error('boom'); sent.push(b); },
    log: (t) => { logs.push(t); },
  });
  return { f, sent, logs };
}

describe('CommandListFeed', () => {
  it('starts empty and asks once per session', () => {
    const { f, sent } = feed();
    expect(f.commands).toEqual([]);
    expect(f.requestOnce()).toBe(true);
    expect(f.requestOnce()).toBe(false);
    expect(sent).toHaveLength(1);
    expect([...sent[0]!]).toEqual([...buildCommandListRequest()]);
  });

  it('keeps the answer, and a later answer replaces it', () => {
    const { f } = feed();
    f.requestOnce();
    expect(f.onConnectionEvent(message(body(good)))).toBe(true);
    expect(f.commands.map((c) => c.name)).toEqual(['acehelp', 'admin']);
    f.onConnectionEvent(message(body({ v: 1, commands: [{ name: 'only' }] })));
    expect(f.commands.map((c) => c.name)).toEqual(['only']);
  });

  it('an answer nobody asked for is consumed and ignored', () => {
    const { f } = feed();
    expect(f.onConnectionEvent(message(body(good)))).toBe(true);
    expect(f.commands).toEqual([]);
  });

  it('a bad answer is ignored (the last good list stays) and logged once', () => {
    const { f, logs } = feed();
    f.requestOnce();
    f.onConnectionEvent(message(body(good)));
    f.onConnectionEvent(message(new Uint8Array(3)));
    f.onConnectionEvent(message(body('{nope')));
    expect(f.commands).toHaveLength(2);
    expect(logs).toHaveLength(1);
  });

  it('other messages are not its own', () => {
    const { f } = feed();
    f.requestOnce();
    expect(f.onConnectionEvent({ type: 'message', data: { type: 'direct', opcode: 0x44570006, payload: body(good) } })).toBe(false);
    expect(f.onConnectionEvent({ type: 'connected' })).toBe(false);
    expect(f.commands).toEqual([]);
  });

  it('a disconnect forgets the list and re-arms the request', () => {
    const { f, sent } = feed();
    f.requestOnce();
    f.onConnectionEvent(message(body(good)));
    f.onConnectionEvent({ type: 'disconnected' });
    expect(f.commands).toEqual([]);
    expect(f.isRequested).toBe(false);
    expect(f.requestOnce()).toBe(true);
    expect(sent).toHaveLength(2);
  });

  it('a send that throws leaves it unrequested and logs', () => {
    const { f, logs } = feed(true);
    expect(f.requestOnce()).toBe(false);
    expect(f.isRequested).toBe(false);
    expect(logs[0]).toMatch(/request failed: boom/);
  });
});

/**
 * DreamWeave chat command suggestions: how main.ts wires the command list into a session
 * (dreamweave/chat/commandListWiring.ts). The webAC edition sends nothing; the DreamWeave edition sends exactly one
 * request per world session at LoginComplete, a second after the session ends (teardown or a disconnect), and routes
 * the server's answer to the popup's row source.
 */
import { describe, expect, it } from 'vitest';
import { COMMAND_LIST_RESPONSE, buildCommandListRequest } from '../packages/renderer/src/dreamweave/chat/commandList.js';
import { wireCommandList, type ChatSuggestCallbackTarget } from '../packages/renderer/src/dreamweave/chat/commandListWiring.js';

function rig(dreamweave: boolean) {
  const state = { dw: dreamweave };
  const sent: Uint8Array[] = [];
  const w = wireCommandList({ isDreamWeave: () => state.dw, send: (b) => { sent.push(b); }, log: () => {} });
  return { w, sent, state };
}
function answer(names: string[]): { type: string; data: unknown } {
  const bytes = new TextEncoder().encode(JSON.stringify({ v: 1, commands: names.map((name) => ({ name })) }));
  const payload = new Uint8Array(8 + bytes.length);
  const v = new DataView(payload.buffer);
  v.setUint32(0, 1, true);
  v.setUint32(4, bytes.length, true);
  payload.set(bytes, 8);
  return { type: 'message', data: { type: 'direct', opcode: COMMAND_LIST_RESPONSE, payload } };
}

describe('wireCommandList', () => {
  it('the webAC edition sends nothing, ignores answers and installs no callbacks', () => {
    const { w, sent } = rig(false);
    w.onLoginComplete();
    w.onLoginComplete();
    expect(sent).toEqual([]);
    expect(w.onEvent(answer(['x']))).toBe(false);
    expect(w.feed.commands).toEqual([]);
    const target: ChatSuggestCallbackTarget = {};
    w.installCallbacks(target, () => []);
    expect(target.chatSuggestClientCommands).toBeUndefined();
    expect(target.chatSuggestServerCommands).toBeUndefined();
    w.onTeardown();
    expect(sent).toEqual([]);
  });

  it('the DreamWeave edition asks exactly once per session, then once more after a teardown', () => {
    const { w, sent } = rig(true);
    w.onLoginComplete();
    w.onLoginComplete();
    expect(sent).toHaveLength(1);
    expect([...sent[0]!]).toEqual([...buildCommandListRequest()]);
    w.onTeardown();
    w.onLoginComplete();
    expect(sent).toHaveLength(2);
  });

  it('a disconnect also ends the session: the list is forgotten and the next LoginComplete asks again', () => {
    const { w, sent } = rig(true);
    w.onLoginComplete();
    expect(w.onEvent(answer(['acehelp', 'admin']))).toBe(true);
    expect(w.feed.commands.map((c) => c.name)).toEqual(['acehelp', 'admin']);
    w.onEvent({ type: 'disconnected' });
    expect(w.feed.commands).toEqual([]);
    w.onLoginComplete();
    expect(sent).toHaveLength(2);
  });

  it('an answer nobody asked for is ignored', () => {
    const { w } = rig(true);
    expect(w.onEvent(answer(['x']))).toBe(true);
    expect(w.feed.commands).toEqual([]);
  });

  it('installs the two row sources: the live command table, and the server list', () => {
    const { w } = rig(true);
    const table = [
      { name: 'die', handler: () => true, help: 'HelpDie' },
      { name: 'status', handler: null, help: 'HelpStatusGroup' },
    ];
    const target: ChatSuggestCallbackTarget = {};
    w.installCallbacks(target, () => table);
    expect(target.chatSuggestClientCommands!().map((c) => c.name)).toEqual(['die']);
    expect(target.chatSuggestServerCommands!()).toEqual([]);
    w.onLoginComplete();
    w.onEvent(answer(['acehelp']));
    expect(target.chatSuggestServerCommands!().map((c) => c.name)).toEqual(['acehelp']);
    table.push({ name: 'tell', handler: () => true, help: 'HelpTell' }); // the table is read when asked, not when installed
    expect(target.chatSuggestClientCommands!().map((c) => c.name)).toEqual(['die', 'tell']);
  });

  it('reads the edition on every call (it is set after boot)', () => {
    const { w, sent, state } = rig(false);
    w.onLoginComplete();
    expect(sent).toHaveLength(0);
    state.dw = true;
    w.onLoginComplete();
    expect(sent).toHaveLength(1);
  });
});

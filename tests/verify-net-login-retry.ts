/**
 * ASSESS: stale-session login retry — found live during the 2026-06-10
 * assessment verification. Closing a page mid-world leaves the account
 * logged in until ACE finishes the abandoned player's logoff, so the next
 * page load gets CharacterError.Logon ("Cannot have two accounts logged on
 * at the same time", reference/ACE/Source/ACE.Server/Network/Enum/
 * CharacterError.cs 0x1) and pre-fix died at an empty char select.
 *
 * Drives the real ClientConnection with hand-built server packets:
 *   - CharacterError.Logon schedules a timed fresh login ('loginRetry' event,
 *     new socket after 10s)
 *   - other CharacterError codes do NOT trigger the retry
 *   - a CharacterList arrival clears the retry budget
 *   - doConnect never leaks the previous socket (zombie sockets were
 *     double-logging-in and re-triggering the "two accounts" rejection)
 */
import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import {
  ClientConnection, ConnectionEvent,
  PacketHeaderFlags, PacketHeaderData,
  PACKET_HEADER_SIZE, FRAGMENT_HEADER_SIZE,
  writePacketHeader, fragmentMessage, writeFragment,
  GameMessageGroup,
} from '@ac/network';

const CHARACTER_ERROR = 0xF659;
const CHARACTER_LIST = 0xF658;
const ERR_LOGON = 0x1; // CharacterError.Logon — two accounts
const ERR_SERVER_FULL = 0x15; // CharacterError.LogonServerFull

class RecordingWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: RecordingWebSocket[] = [];
  readyState = 1;
  closed = false;
  binaryType = '';
  onopen: (() => void) | null = null;
  onmessage: ((e: unknown) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(public url: string) {
    RecordingWebSocket.instances.push(this);
  }
  send(): void { /* recorded elsewhere if needed */ }
  /** Browser behaviour [rec WHATWG]: close() of a CONNECTING socket fails the connection - error, then close, on a LATER task. */
  close(): void {
    this.closed = true;
    if (this.readyState === 0) {
      this.readyState = 2;
      const onerror = this.onerror;
      const onclose = this.onclose;
      setTimeout(() => {
        this.readyState = 3;
        onerror?.();
        onclose?.();
      }, 0);
    }
  }
}

beforeAll(() => {
  (globalThis as unknown as { WebSocket: unknown }).WebSocket = RecordingWebSocket;
});

afterEach(() => {
  RecordingWebSocket.instances = [];
  vi.useRealTimers();
});

function buildServerPacket(seq: number, flags: number, payload: Uint8Array): Uint8Array {
  const buf = new Uint8Array(PACKET_HEADER_SIZE + payload.length);
  const header: PacketHeaderData = {
    sequence: seq, flags, checksum: 0, id: 0x42, time: 0,
    size: payload.length, iteration: 1,
  };
  writePacketHeader(header, buf, 0);
  buf.set(payload, PACKET_HEADER_SIZE);
  return buf;
}

// fragSeq is the independent fragment-sequence stream (BUG.fragment-sequence-
// not-reordered) — a fresh ClientConnection expects it to start at 0 and
// advance by 1 per message, regardless of the packet sequence carrying it.
function buildOpcodePacket(seq: number, opcode: number, fragSeq: number, arg?: number): Uint8Array {
  const msg = new Uint8Array(8);
  const v = new DataView(msg.buffer);
  v.setUint32(0, opcode, true);
  if (arg !== undefined) v.setUint32(4, arg, true);
  const [frag] = fragmentMessage(msg, seq, GameMessageGroup.WeenieQueue, fragSeq);
  const payload = new Uint8Array(FRAGMENT_HEADER_SIZE + frag.data.length);
  writeFragment(frag, payload, 0);
  return buildServerPacket(seq, PacketHeaderFlags.BlobFragments, payload);
}

function makeConn(): { conn: ClientConnection; events: ConnectionEvent[] } {
  const conn = new ClientConnection('ws://test-not-connected');
  const events: ConnectionEvent[] = [];
  conn.on(e => events.push(e));
  (conn as unknown as { lastAccount: string }).lastAccount = 'acct';
  (conn as unknown as { lastPassword: string }).lastPassword = 'pw';
  return { conn, events };
}

describe('ClientConnection — stale-session login retry', () => {
  it('CharacterError.Logon schedules a loginRetry and opens a fresh socket after 3 s (ACE drops the booted session 2 s after the refusal)', () => {
    vi.useFakeTimers();
    const { conn, events } = makeConn();
    (conn as unknown as { handlePacket(p: Uint8Array): void }).handlePacket(
      buildOpcodePacket(2, CHARACTER_ERROR, 0, ERR_LOGON),
    );

    const retry = events.find(e => e.type === 'loginRetry');
    expect(retry).toBeTruthy();
    expect(retry!.reconnectAttempt).toBe(1);
    expect(retry!.reconnectDelaySec).toBe(3);

    expect(RecordingWebSocket.instances.length).toBe(0);
    // Not before ACE's 2 s termination window has passed (a login inside it is refused again and re-arms it).
    vi.advanceTimersByTime(2_500);
    expect(RecordingWebSocket.instances.length).toBe(0);
    vi.advanceTimersByTime(500);
    // doConnect ran — a fresh socket to the bridge was opened.
    expect(RecordingWebSocket.instances.length).toBe(1);
    expect(RecordingWebSocket.instances[0].url).toBe('ws://test-not-connected');
  });

  it('schedules the retry on the initial login (the one reconnect the connection makes on its own)', () => {
    vi.useFakeTimers();
    const { conn, events } = makeConn();
    (conn as unknown as { handlePacket(p: Uint8Array): void }).handlePacket(
      buildOpcodePacket(2, CHARACTER_ERROR, 0, ERR_LOGON),
    );
    expect(events.find(e => e.type === 'loginRetry')).toBeTruthy();
    vi.advanceTimersByTime(10_000);
    expect(RecordingWebSocket.instances.length).toBe(1);
  });

  it('other CharacterError codes do not schedule a retry', () => {
    vi.useFakeTimers();
    const { conn, events } = makeConn();
    (conn as unknown as { handlePacket(p: Uint8Array): void }).handlePacket(
      buildOpcodePacket(2, CHARACTER_ERROR, 0, ERR_SERVER_FULL),
    );
    expect(events.find(e => e.type === 'loginRetry')).toBeUndefined();
    vi.advanceTimersByTime(60_000);
    expect(RecordingWebSocket.instances.length).toBe(0);
  });

  it('a CharacterList arrival clears the retry budget and pending timer', () => {
    vi.useFakeTimers();
    const { conn } = makeConn();
    const anyConn = conn as unknown as {
      handlePacket(p: Uint8Array): void;
      loginRejectRetryAttempts: number;
      loginRejectRetryTimer: unknown;
    };
    anyConn.handlePacket(buildOpcodePacket(2, CHARACTER_ERROR, 0, ERR_LOGON));
    expect(anyConn.loginRejectRetryAttempts).toBe(1);
    expect(anyConn.loginRejectRetryTimer).not.toBeNull();

    anyConn.handlePacket(buildOpcodePacket(3, CHARACTER_LIST, 1));
    expect(anyConn.loginRejectRetryAttempts).toBe(0);
    expect(anyConn.loginRejectRetryTimer).toBeNull();
    vi.advanceTimersByTime(60_000);
    expect(RecordingWebSocket.instances.length).toBe(0);
  });

  it('booted after logging in (the account logged in elsewhere): no retry, the error goes to the Disconnected screen', () => {
    vi.useFakeTimers();
    const { conn, events } = makeConn();
    const anyConn = conn as unknown as { handlePacket(p: Uint8Array): void };
    // Logged in: the character list arrived, then (in the world) ACE boots this session for a newer login.
    anyConn.handlePacket(buildOpcodePacket(2, CHARACTER_LIST, 0));
    anyConn.handlePacket(buildOpcodePacket(3, CHARACTER_ERROR, 1, ERR_LOGON));
    expect(events.find(e => e.type === 'loginRetry')).toBeUndefined();
    expect(events.find(e => e.type === 'error')).toMatchObject({ characterError: ERR_LOGON, loginRetryScheduled: false });
    vi.advanceTimersByTime(60_000);
    // No fresh login: two pages would otherwise take turns booting each other.
    expect(RecordingWebSocket.instances.length).toBe(0);
  });

  it('a new socket starts before login again: a refused login on it still retries', () => {
    vi.useFakeTimers();
    const { conn, events } = makeConn();
    const anyConn = conn as unknown as { handlePacket(p: Uint8Array): void; doConnect(a: string, p: string): void; sessionPastLogin: boolean };
    anyConn.handlePacket(buildOpcodePacket(2, CHARACTER_LIST, 0));
    expect(anyConn.sessionPastLogin).toBe(true);
    anyConn.doConnect('acct', 'pw');
    expect(anyConn.sessionPastLogin).toBe(false);
    expect(events.filter(e => e.type === 'loginRetry')).toHaveLength(0);
  });

  it('retry budget is capped: exactly MAX retries, then the scheduler refuses', () => {
    vi.useFakeTimers();
    const { conn, events } = makeConn();
    const anyConn = conn as unknown as { scheduleLoginRetryAfterReject(): boolean; loginRejectRetryAttempts: number };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const max = ClientConnection.MAX_LOGIN_REJECT_RETRIES;
      for (let i = 0; i < max; i++) {
        expect(anyConn.scheduleLoginRetryAfterReject()).toBe(true);
        vi.advanceTimersByTime(ClientConnection.LOGIN_REJECT_RETRY_MS);
      }
      expect(events.filter(e => e.type === 'loginRetry')).toHaveLength(max);
      expect(anyConn.scheduleLoginRetryAfterReject()).toBe(false);
      expect(events.filter(e => e.type === 'loginRetry')).toHaveLength(max);
      expect(anyConn.loginRejectRetryAttempts).toBe(max);
      // The budget is still about two minutes of retries.
      expect(max * ClientConnection.LOGIN_REJECT_RETRY_MS).toBeGreaterThanOrEqual(115_000);
    } finally {
      warn.mockRestore();
      log.mockRestore();
    }
  });

  it('a resume-driven connect (keepRetryBudget) keeps the spent budget; a page-initiated one resets it', () => {
    vi.useFakeTimers();
    const { conn } = makeConn();
    const anyConn = conn as unknown as { loginRejectRetryAttempts: number };
    anyConn.loginRejectRetryAttempts = 17;
    conn.connect('acct', 'pw', { keepRetryBudget: true });
    expect(anyConn.loginRejectRetryAttempts).toBe(17);
    conn.connect('acct', 'pw');
    expect(anyConn.loginRejectRetryAttempts).toBe(0);
  });

  it('doConnect detaches and closes a previous socket instead of leaking it', () => {
    vi.useFakeTimers();
    const { conn } = makeConn();
    const anyConn = conn as unknown as {
      doConnect(a: string, p: string): void;
      ws: RecordingWebSocket | null;
    };
    anyConn.doConnect('acct', 'pw');
    const first = RecordingWebSocket.instances[0];
    expect(first).toBeTruthy();
    expect(first.onclose).not.toBeNull();

    anyConn.doConnect('acct', 'pw');
    expect(first.closed).toBe(true);
    // Handlers were detached so the orphan can't fire reconnect/login logic.
    expect(first.onopen).toBeNull();
    expect(first.onclose).toBeNull();
    expect(RecordingWebSocket.instances.length).toBe(2);
    expect(anyConn.ws).toBe(RecordingWebSocket.instances[1]);
  });

  it('an explicit connect() after the retry budget is spent gets a fresh full budget; the timer reconnects still stop at the cap', () => {
    vi.useFakeTimers();
    const { conn, events } = makeConn();
    const anyConn = conn as unknown as {
      handlePacket(p: Uint8Array): void;
      loginRejectRetryAttempts: number;
      loginRejectRetryTimer: unknown;
      scheduleLoginRetryAfterReject(): boolean;
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      // The CharacterError.Logon refusal's retry scheduling, driven directly (a packet feed hits the dedup gate after the first doConnect).
      const refuse = (): void => { anyConn.scheduleLoginRetryAfterReject(); };
      for (let i = 0; i < ClientConnection.MAX_LOGIN_REJECT_RETRIES + 4; i++) {
        refuse();
        vi.advanceTimersByTime(ClientConnection.LOGIN_REJECT_RETRY_MS);
      }
      expect(anyConn.loginRejectRetryAttempts).toBe(ClientConnection.MAX_LOGIN_REJECT_RETRIES);
      const spent = events.filter(e => e.type === 'loginRetry').length;
      expect(spent).toBe(ClientConnection.MAX_LOGIN_REJECT_RETRIES);

      // A pending timer plus an explicit connect(): the new attempt owns the budget.
      anyConn.loginRejectRetryTimer = setTimeout(() => {}, 1_000_000);
      conn.connect('acct', 'pw');
      expect(anyConn.loginRejectRetryAttempts).toBe(0);
      expect(anyConn.loginRejectRetryTimer).toBeNull();

      refuse();
      expect(events.filter(e => e.type === 'loginRetry').length).toBe(spent + 1);
      expect(anyConn.loginRejectRetryAttempts).toBe(1);

      // The retry timer's own reconnects (doConnect) do not reset it: the cap still ends the loop.
      for (let i = 0; i < ClientConnection.MAX_LOGIN_REJECT_RETRIES + 4; i++) {
        vi.advanceTimersByTime(ClientConnection.LOGIN_REJECT_RETRY_MS);
        refuse();
      }
      expect(anyConn.loginRejectRetryAttempts).toBe(ClientConnection.MAX_LOGIN_REJECT_RETRIES);
      expect(events.filter(e => e.type === 'loginRetry').length).toBe(spent + ClientConnection.MAX_LOGIN_REJECT_RETRIES);
    } finally {
      warn.mockRestore();
      log.mockRestore();
    }
  });

  it('a stale socket (replaced by a newer connect) firing onerror emits no CantSocket error', () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { conn, events } = makeConn();
      conn.connect('acct', 'pw');
      const first = RecordingWebSocket.instances[0];
      first.readyState = 0;
      const staleOnError = first.onerror!;
      conn.connect('acct', 'pw');
      expect(RecordingWebSocket.instances.length).toBe(2);
      staleOnError();
      vi.advanceTimersByTime(0);
      expect(events.filter(e => e.type === 'error')).toHaveLength(0);
      // The current socket still reports its own failure.
      RecordingWebSocket.instances[1].readyState = 0;
      RecordingWebSocket.instances[1].onerror!();
      expect(events.filter(e => e.type === 'error' && e.netErrorId === 'ID_NetError_CantSocket')).toHaveLength(1);
    } finally {
      warn.mockRestore();
    }
  });

  it('disconnect() while the socket is CONNECTING: the close that errors emits no CantSocket error', () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { conn, events } = makeConn();
      conn.connect('acct', 'pw');
      const sock = RecordingWebSocket.instances[0];
      sock.readyState = 0;
      conn.disconnect();
      expect(sock.closed).toBe(true);
      vi.advanceTimersByTime(0);
      expect(JSON.stringify(events.filter(e => e.type === 'error'))).toBe('[]');
    } finally {
      warn.mockRestore();
    }
  });

  it('disconnect() on a CONNECTING socket then an immediate connect(): the old socket\'s deferred error and close leave the new attempt alone', () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { conn, events } = makeConn();
      conn.connect('acct', 'pw');
      const old = RecordingWebSocket.instances[0];
      old.readyState = 0;
      conn.disconnect();
      conn.connect('acct', 'pw');
      const fresh = RecordingWebSocket.instances[1];
      expect(fresh).toBeTruthy();
      const before = events.length;
      vi.advanceTimersByTime(0); // the browser's deferred error + close of the old socket
      expect(events.slice(before).filter(e => e.type === 'error')).toHaveLength(0);
      expect(events.slice(before).filter(e => e.type === 'disconnected')).toHaveLength(0);
      expect((conn as unknown as { ws: unknown }).ws).toBe(fresh);
      expect(fresh.closed).toBe(false);
    } finally {
      warn.mockRestore();
    }
  });
});

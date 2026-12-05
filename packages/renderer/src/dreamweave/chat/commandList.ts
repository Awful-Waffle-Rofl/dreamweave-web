/**
 * DreamWeave chat command suggestions: the server's command list (ACE `Docs/WebClient/command-list-v1.md`).
 *
 *  - C2S 0x44570007 DreamWeaveCommandListRequest: u32 opcode, u32 version (1), little-endian;
 *  - S2C 0x44570008 DreamWeaveCommandListResponse body (opcode already consumed by ClientConnection, as for the
 *    Thread zone feed in autoplay/threadZone.ts): u32 version (1), u32 byteLength, then byteLength bytes of UTF-8
 *    JSON `{"v":1,"commands":[{"name","usage","description","access"}]}`. Names carry no prefix; the list is already
 *    filtered to the session's access level. The server answers at most once per 2 s per session.
 *
 * Sent once per world session at LoginComplete; the feed forgets the list and re-arms when the connection drops.
 * A server that never answers leaves the list empty, and the popup works from the client's own table alone.
 * Parsing is defensive: a short, oversize, other-version or malformed message is ignored and never throws.
 */
import type { SuggestCommand } from '../ui/chatCommandSuggest.js';

export const COMMAND_LIST_REQUEST = 0x44570007;
export const COMMAND_LIST_RESPONSE = 0x44570008;
export const COMMAND_LIST_VERSION = 1;

/** Most commands kept from one answer. */
export const MAX_SERVER_COMMANDS = 2000;
/** Largest JSON body read (bytes). */
export const MAX_COMMAND_LIST_BYTES = 1 << 20;
const MAX_NAME = 64;
const MAX_USAGE = 120;
const MAX_DESCRIPTION = 240;

/** The whole C2S message: u32 opcode, u32 version 1, little-endian. */
export function buildCommandListRequest(): Uint8Array {
  const b = new Uint8Array(8);
  const v = new DataView(b.buffer);
  v.setUint32(0, COMMAND_LIST_REQUEST, true);
  v.setUint32(4, COMMAND_LIST_VERSION, true);
  return b;
}

const text = (v: unknown, max: number): string => (typeof v === 'string' ? v.trim().slice(0, max) : '');

/**
 * An S2C body (after the opcode) as suggestion rows; null when it is short, oversize, another version or not the
 * expected JSON. Entries without a usable name are dropped; names are de-duplicated case-insensitively. Never throws.
 */
export function parseCommandListResponse(payload: Uint8Array | undefined): SuggestCommand[] | null {
  try {
    if (!(payload instanceof Uint8Array) || payload.length < 8) return null;
    const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
    if (dv.getUint32(0, true) !== COMMAND_LIST_VERSION) return null;
    const byteLength = dv.getUint32(4, true);
    if (byteLength > MAX_COMMAND_LIST_BYTES || payload.length - 8 < byteLength) return null;
    const json = new TextDecoder('utf-8', { fatal: true }).decode(payload.subarray(8, 8 + byteLength));
    const root: unknown = JSON.parse(json);
    if (!root || typeof root !== 'object') return null;
    const doc = root as { v?: unknown; commands?: unknown };
    if (doc.v !== COMMAND_LIST_VERSION || !Array.isArray(doc.commands)) return null;
    const out: SuggestCommand[] = [];
    const seen = new Set<string>();
    for (const raw of doc.commands) {
      if (out.length >= MAX_SERVER_COMMANDS) break;
      if (!raw || typeof raw !== 'object') continue;
      const r = raw as Record<string, unknown>;
      const name = text(r.name, MAX_NAME);
      // A command word is typed after the prefix character: no prefix, no whitespace.
      if (!name || /\s/.test(name) || name.startsWith('/') || name.startsWith('@')) continue;
      const key = name.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ name, usage: text(r.usage, MAX_USAGE), description: text(r.description, MAX_DESCRIPTION), source: 'server' });
    }
    return out;
  } catch {
    return null;
  }
}

export interface CommandListFeedDeps {
  /** Sends one whole game message (opcode included). Throwing leaves the feed not requested. */
  send: (bytes: Uint8Array) => void;
  log: (text: string) => void;
}

/** Holds the server's command list for the session. */
export class CommandListFeed {
  private requested = false;
  private errorLogged = false;
  private list: readonly SuggestCommand[] = [];

  constructor(private readonly deps: CommandListFeedDeps) {}

  /** The server's commands, empty until it answers (and after a disconnect). */
  get commands(): readonly SuggestCommand[] { return this.list; }
  get isRequested(): boolean { return this.requested; }

  /** Whether a request went out now (false when already asked this session, or the send threw). */
  requestOnce(): boolean {
    if (this.requested) return false;
    try {
      this.deps.send(buildCommandListRequest());
    } catch (e) {
      this.deps.log(`command list: request failed: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
    this.requested = true;
    return true;
  }

  /** Feed every connection event here; returns whether it was a command list response. */
  onConnectionEvent(e: { type: string; data?: unknown }): boolean {
    if (e.type === 'disconnected') { this.reset(); return false; }
    if (e.type !== 'message') return false;
    const m = e.data as { type?: string; opcode?: number; payload?: Uint8Array } | undefined;
    if (!m || m.type !== 'direct' || m.opcode !== COMMAND_LIST_RESPONSE) return false;
    if (!this.requested) return true; // not asked for (or from before a reset): ignored
    const parsed = parseCommandListResponse(m.payload);
    if (!parsed) {
      if (!this.errorLogged) { this.errorLogged = true; this.deps.log(`command list: response ignored (${m.payload?.length ?? 0} bytes)`); }
      return true;
    }
    this.list = parsed;
    return true;
  }

  /** The session ended: the list is forgotten and the request re-armed. */
  reset(): void {
    this.requested = false;
    this.errorLogged = false;
    this.list = [];
  }
}

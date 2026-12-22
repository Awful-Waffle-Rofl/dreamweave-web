/**
 * DreamWeave fork, RynthLink: whether the server allows Rynth, as the game server says (ACE's RynthPolicy wire).
 *
 *  - C2S 0x44570016 RynthPolicySubscribe: u32 version (1), u32 flags (0);
 *  - S2C 0x44570017 RynthPolicyUpdate: u32 version (1), u32 flags (bit 0 = allowed; other bits are ignored), sent once
 *    on subscribe and when the server's setting changes.
 * As for auto-play's zone (autoplay/threadZone.ts), ClientConnection hands it over as { type: 'direct', opcode, payload }
 * with the opcode consumed. Only the game connection's events are read here: nothing Rynth sends reaches them.
 *
 * Asked only while "Connect Rynth" is ticked: at LoginComplete, before the zone subscribe (the server answers in order,
 * and Rynth cannot act before the zone answer), and when the box is ticked in the world. No answer means allowed. What
 * the server last said is kept by the connector (connector.ts), which lasts as long as the page.
 */
import { GameMessageGroup } from '@ac/network';
import type { RynthConnector } from './connector.js';

export const RYNTH_POLICY_SUBSCRIBE = 0x44570016;
export const RYNTH_POLICY_UPDATE = 0x44570017;
export const RYNTH_POLICY_VERSION = 1;
const FLAG_ALLOWED = 1;
const BODY_BYTES = 8;

/** The whole C2S message: u32 opcode, u32 version 1, u32 flags 0, little-endian. */
export function buildPolicySubscribeMessage(): Uint8Array {
  const b = new Uint8Array(4 + BODY_BYTES);
  const v = new DataView(b.buffer);
  v.setUint32(0, RYNTH_POLICY_SUBSCRIBE, true);
  v.setUint32(4, RYNTH_POLICY_VERSION, true);
  v.setUint32(8, 0, true);
  return b;
}

/** An S2C update body (after the opcode); null when it is short or another version. Never throws. */
export function parsePolicyUpdate(payload: Uint8Array): { allowed: boolean } | null {
  if (!(payload instanceof Uint8Array) || payload.length < BODY_BYTES) return null;
  const v = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  if (v.getUint32(0, true) !== RYNTH_POLICY_VERSION) return null;
  return { allowed: (v.getUint32(4, true) & FLAG_ALLOWED) !== 0 };
}

/** The game connection, as far as the feed uses it. */
export interface RynthPolicyConnection {
  on(listener: (e: { type: string; data?: unknown }) => void): void;
  sendMessage(bytes: Uint8Array, queue: GameMessageGroup): void;
}

export interface RynthPolicyWiring {
  /** LoginComplete: asks the server when the setting is ticked, then runs `zoneSubscribe`, in that order. */
  atLogin(zoneSubscribe: () => void): void;
  /** Out of the world: the next login asks again. What the server last said is kept. */
  teardown(): void;
}

/**
 * main.ts's whole part. `connector` null (the RynthLink switch off): nothing is listened for or sent. A subscribe goes
 * out once per login; an update counts whenever the server sends one.
 */
export function wireRynthPolicy(
  connector: Pick<RynthConnector, 'enabled' | 'serverPolicy' | 'bindPolicy'> | null,
  connection: RynthPolicyConnection,
  log: (text: string) => void,
): RynthPolicyWiring {
  if (!connector) return { atLogin: (zoneSubscribe) => zoneSubscribe(), teardown: () => {} };
  let subscribed = false;
  let errorLogged = false;
  const rearm = (): void => { subscribed = false; errorLogged = false; };

  /** Whether a subscribe went out now. */
  const subscribeOnce = (): boolean => {
    if (subscribed) return false;
    try {
      connection.sendMessage(buildPolicySubscribeMessage(), GameMessageGroup.UIQueue);
      subscribed = true;
    } catch (e) {
      log(`rynthlink policy: subscribe failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    return subscribed;
  };
  connector.bindPolicy(subscribeOnce);

  connection.on((e) => {
    if (e.type === 'disconnected') { rearm(); return; }
    if (e.type !== 'message') return;
    const m = e.data as { type?: string; opcode?: number; payload?: Uint8Array } | undefined;
    if (!m || m.type !== 'direct' || m.opcode !== RYNTH_POLICY_UPDATE) return;
    const update = parsePolicyUpdate(m.payload as Uint8Array);
    if (!update) {
      if (!errorLogged) { errorLogged = true; log(`rynthlink policy: update ignored (${m.payload?.length ?? 0} bytes)`); }
      return;
    }
    connector.serverPolicy(update.allowed);
  });

  return {
    atLogin(zoneSubscribe) {
      if (connector.enabled) subscribeOnce();
      zoneSubscribe();
    },
    teardown: rearm,
  };
}

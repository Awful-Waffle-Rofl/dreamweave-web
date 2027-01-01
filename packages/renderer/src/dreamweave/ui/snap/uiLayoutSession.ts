/**
 * UI layout session feed: glue between the wire (uiLayoutWire.ts) and the snap controller. Pure apart from the
 * injected deps; main/GameUI hands it every connection event.
 *  - request(): the caller calls it once; it sends a UiLayoutRequest while unanswered and the session retries it every
 *    REQUEST_RETRY_MS (up to REQUEST_MAX_ATTEMPTS sends in all), because the server drops a request without a reply
 *    when it has no player yet or its request gate refuses it. A duplicate request is harmless.
 *  - onConnectionEvent(): a 'direct' UiLayoutUpdate answers a pending request; one nobody asked for is ignored.
 *    'disconnected' tears the session down.
 *  - save(): drops everything until the layout reply has arrived (a pre-load JSON is a partial layout and must never
 *    reach the server; the caller re-saves after onLoaded). Then a trailing throttle. The first save sends at once; later ones within
 *    SAVE_MIN_INTERVAL_MS collapse into one send of the latest JSON when the interval has elapsed.
 */
import {
  UI_LAYOUT_OLD_WIRE_VERSION, UI_LAYOUT_UPDATE, buildUiLayoutRequestMessage, buildUiLayoutSaveMessage, parseUiLayoutUpdate,
} from './uiLayoutWire.js';

/**
 * Minimum spacing between saves. The server allows 4 saves per rolling 2 s; at 650 ms four intervals leave 600 ms of
 * slack for timer and arrival jitter, against 400 ms at 600.
 */
export const SAVE_MIN_INTERVAL_MS = 650;
/** Retry spacing for an unanswered request, above the server's 2 s request gate. */
export const REQUEST_RETRY_MS = 2500;
/** Total request sends (the first plus retries) before giving up for the session. */
export const REQUEST_MAX_ATTEMPTS = 5;

export interface UiLayoutSessionDeps {
  send(bytes: Uint8Array): void;
  log(text: string): void;
  /** `version` is the server's wire version: saves are built with it. */
  onLoaded(json: string | null, version: number): void;
  now(): number;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(h: unknown): void;
}

export interface UiLayoutSession {
  readonly answered: boolean;
  request(): boolean;
  onConnectionEvent(e: { type: string; data?: unknown }): boolean;
  save(json: string): void;
  /** Sends the held save now; nothing held (or after teardown) sends nothing. */
  flush(): void;
  teardown(): void;
}

export function wireUiLayout(deps: UiLayoutSessionDeps): UiLayoutSession {
  let answered = false;
  let requested = false;
  let lastSentAt = Number.NEGATIVE_INFINITY;
  let pending: string | null = null;
  let timer: unknown = null;
  let retryTimer: unknown = null;
  let attempts = 0;
  let serverVersion = UI_LAYOUT_OLD_WIRE_VERSION;

  const sendSave = (json: string): void => {
    try {
      deps.send(buildUiLayoutSaveMessage(json, serverVersion));
      lastSentAt = deps.now();
    } catch (e) {
      deps.log(`ui layout: save failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const clearRetry = (): void => {
    if (retryTimer !== null) { deps.clearTimer(retryTimer); retryTimer = null; }
  };

  const sendRequest = (): boolean => {
    try {
      deps.send(buildUiLayoutRequestMessage());
    } catch (e) {
      deps.log(`ui layout: request failed: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
    attempts++;
    requested = true;
    if (retryTimer === null) {
      retryTimer = deps.setTimer(() => {
        retryTimer = null;
        if (answered) return;
        if (attempts >= REQUEST_MAX_ATTEMPTS) {
          deps.log('ui layout: layout never loaded, snap saves are off for this session');
          return;
        }
        sendRequest();
      }, REQUEST_RETRY_MS);
    }
    return true;
  };

  const teardown = (): void => {
    clearRetry();
    attempts = 0;
    if (timer !== null) { deps.clearTimer(timer); timer = null; }
    pending = null;
    answered = false;
    requested = false;
  };

  return {
    get answered() { return answered; },
    request(): boolean {
      if (answered) return false;
      return sendRequest();
    },
    onConnectionEvent(e): boolean {
      if (e.type === 'disconnected') { teardown(); return false; }
      if (e.type !== 'message') return false;
      const m = e.data as { type?: string; opcode?: number; payload?: Uint8Array } | undefined;
      if (!m || m.type !== 'direct' || m.opcode !== UI_LAYOUT_UPDATE) return false;
      if (!requested || answered) return true;
      const r = parseUiLayoutUpdate(m.payload as Uint8Array);
      if (!r.ok) { deps.log(`ui layout: update ignored (${r.reason})`); return true; }
      answered = true;
      clearRetry();
      serverVersion = r.version;
      deps.onLoaded(r.msg.kind === 'layout' ? r.msg.json : null, r.version);
      return true;
    },
    flush(): void {
      if (pending === null) return;
      if (timer !== null) { deps.clearTimer(timer); timer = null; }
      const json = pending;
      pending = null;
      sendSave(json);
    },
    save(json: string): void {
      if (!answered) return;
      const wait = lastSentAt + SAVE_MIN_INTERVAL_MS - deps.now();
      if (timer === null && wait <= 0) { sendSave(json); return; }
      pending = json;
      if (timer !== null) return;
      timer = deps.setTimer(() => {
        timer = null;
        const j = pending;
        pending = null;
        if (j !== null) sendSave(j);
      }, Math.max(0, wait));
    },
    teardown,
  };
}

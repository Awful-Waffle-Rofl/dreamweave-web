/**
 * UI layout session feed: glue between the wire (uiLayoutWire.ts) and the snap controller. Pure apart from the
 * injected deps; main/GameUI hands it every connection event.
 *  - request(): sends a UiLayoutRequest while unanswered (a duplicate is harmless: the server gate drops it).
 *  - onConnectionEvent(): a 'direct' UiLayoutUpdate answers a pending request; one nobody asked for is ignored.
 *    'disconnected' tears the session down.
 *  - save(): drops everything until the layout reply has arrived (a pre-load JSON is a partial layout and must never
 *    reach the server; the caller re-saves after onLoaded). Then a trailing throttle. The first save sends at once; later ones within SAVE_MIN_INTERVAL_MS collapse into
 *    one send of the latest JSON when the interval has elapsed.
 */
import {
  UI_LAYOUT_UPDATE, buildUiLayoutRequestMessage, buildUiLayoutSaveMessage, parseUiLayoutUpdate,
} from './uiLayoutWire.js';

export const SAVE_MIN_INTERVAL_MS = 650;

export interface UiLayoutSessionDeps {
  send(bytes: Uint8Array): void;
  log(text: string): void;
  onLoaded(json: string | null): void;
  now(): number;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(h: unknown): void;
}

export interface UiLayoutSession {
  readonly answered: boolean;
  request(): boolean;
  onConnectionEvent(e: { type: string; data?: unknown }): boolean;
  save(json: string): void;
  teardown(): void;
}

export function wireUiLayout(deps: UiLayoutSessionDeps): UiLayoutSession {
  let answered = false;
  let requested = false;
  let lastSentAt = Number.NEGATIVE_INFINITY;
  let pending: string | null = null;
  let timer: unknown = null;

  const sendSave = (json: string): void => {
    try {
      deps.send(buildUiLayoutSaveMessage(json));
      lastSentAt = deps.now();
    } catch (e) {
      deps.log(`ui layout: save failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const teardown = (): void => {
    if (timer !== null) { deps.clearTimer(timer); timer = null; }
    pending = null;
    answered = false;
    requested = false;
  };

  return {
    get answered() { return answered; },
    request(): boolean {
      if (answered) return false;
      try {
        deps.send(buildUiLayoutRequestMessage());
      } catch (e) {
        deps.log(`ui layout: request failed: ${e instanceof Error ? e.message : String(e)}`);
        return false;
      }
      requested = true;
      return true;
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
      deps.onLoaded(r.msg.kind === 'layout' ? r.msg.json : null);
      return true;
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

/**
 * DreamWeave fork, RynthLink: when the page links to the player's Rynth, with the setting on. Every decision is here;
 * the runtime, the setting's store, the socket and the clock are passed in.
 *
 * A link is opened at character select, once the character list has named the account, so HELLO goes out at once (the
 * bridge drops a socket without one). A failed or lost link is tried again while still at character select. Nothing is
 * linked in the world: Rynth must see the login.
 *
 * The browser's permission to reach this PC (permission.ts) decides the rest. While it is not answered (`prompt`) a
 * failed attempt is never tried again by a timer: Chrome blocks the site after its question is closed three times.
 * Turning the setting on then asks at once, in the world too, on a socket that is closed as soon as it opens. While it is
 * blocked (`denied`) nothing is tried.
 *
 * In the world a LOOK says whether Rynth is there, for the status strip icon (stripIcon.ts): the socket is opened and
 * closed again, and no HELLO goes out. One runs at world entry, on a click, after a lost link and every LOOK_MS while
 * the page is on screen; never without the setting, and with the permission unanswered never but from a click.
 *
 * The server can turn Rynth off for everybody (policy.ts). While it is off there is no link, no attempt, no retry and no
 * permission question; the setting stays on. Allowed again, a link is made at character select only.
 */
import { ChatMessageType, chatColorFor } from '@ac/shared';
import type { ChatSender } from '../ui/chatTextLayer.js';
import type { RynthWorldDeps } from './controller.js';
import { RYNTH_COPY } from './copy.js';
import { pagePermission, type RynthPermission } from './permission.js';
import type { RynthRuntime } from './runtime.js';
import type { CloseReason, LinkState } from './session.js';
import type { LinkTransport } from './transport.js';

export const RYNTH_LINK_KEY = 'dw.rynthLink';
export const RETRY_MS = 5000;
export const LOOK_MS = 30_000;

export interface RynthLinkSetting {
  get(): boolean;
  set(on: boolean): void;
  /** Runs `fn` when another tab changes the setting. */
  watch(fn: () => void): void;
}

/** Where the `storage` event of another tab is heard. */
export interface StorageEvents {
  addEventListener(type: 'storage', listener: (e: { key: string | null }) => void): void;
}

function defaultStorage(): Storage | null {
  try { return typeof localStorage === 'undefined' ? null : localStorage; } catch { return null; }
}

/** Off unless the store says '1'. Read once, then kept in memory, as the text mode's store is. */
export function createRynthSetting(
  storage?: Storage | null,
  events: StorageEvents | null = typeof window === 'undefined' ? null : window,
): RynthLinkSetting {
  const store = storage === undefined ? defaultStorage() : storage;
  const read = (): boolean => {
    try { return store?.getItem(RYNTH_LINK_KEY) === '1'; } catch { return false; /* unreadable: off */ }
  };
  let on = read();
  return {
    watch(fn) {
      events?.addEventListener('storage', (e) => {
        // A null key is the whole storage cleared.
        if (e.key !== null && e.key !== RYNTH_LINK_KEY) return;
        const next = read();
        if (next === on) return;
        on = next;
        fn();
      });
    },
    get: () => on,
    set(next) {
      on = next;
      try { store?.setItem(RYNTH_LINK_KEY, next ? '1' : '0'); } catch { /* storage blocked: this page only */ }
    },
  };
}

/** The strip icon's look: linked, Rynth is there but not linked, or neither is known. */
export type RynthLight = 'dull' | 'ready' | 'connected';

export type RynthStatusKind = 'off' | 'waiting' | 'connecting' | 'connected' | 'problem';
export interface RynthStatus { kind: RynthStatusKind; text: string }

/** Why there is no link. The words depend on where the player is. */
type Problem = 'notFound' | 'unexpected' | 'late' | 'lost';

/** Lines held for the next chat log; past this the oldest printed one goes (Rynth prints as much as it likes). */
export const HELD_MAX = 200;

export interface RynthConnector {
  readonly enabled: boolean;
  setEnabled(on: boolean): void;
  /** False from the server's "off" until it says otherwise, across logout and login; true where it says nothing. */
  readonly serverAllows: boolean;
  /** An update from the game server (policy.ts). */
  serverPolicy(allowed: boolean): void;
  /** How to ask the server, for the setting turned on in the world; true when a subscribe went out. */
  bindPolicy(ask: () => boolean): void;
  status(): RynthStatus;
  /** The strip icon's line where the status text also says what to do (not found, not answered); else null. */
  shortStatus(): string | null;
  /** Why setting it now would not connect (the server has it off, or the browser blocks it), else null. */
  refusal(): string | null;
  /** 'ready' says a program answered on the port. Today's separate bridge opens RynthHost only after HELLO, so there: the bridge. */
  light(): RynthLight;
  /** Whether `lookAgain` would do anything. */
  readonly canLook: boolean;
  /** A click on the icon while it is on and dull: looks again, asking the browser where that is still to be done. */
  lookAgain(): void;
  /** Returns the unsubscribe. */
  onChange(fn: () => void): () => void;
  /** Where the chat line goes. */
  bindChat(say: (line: string) => void): void;
  /** The chat log of this world entry has been built: the lines held for it are said, in order. */
  chatLogBuilt(): void;
  /**
   * Every RynthLink line goes through here. In the world `write` runs at once. Otherwise the log on the page, if any,
   * is one about to be thrown away: `write` waits for the next one, and is dropped if `still` is then false. With no
   * `still` (what Rynth printed) it belongs to its session: dropped once that has ended.
   */
  line(write: () => void, still?: () => boolean): void;
}

export interface RynthConnectorDeps {
  runtime: Pick<RynthRuntime, 'state' | 'late' | 'accountKnown' | 'open' | 'close' | 'observe'>;
  setting: RynthLinkSetting;
  /** The browser's permission to reach this PC; the page's own when not given. */
  permission?: RynthPermission;
  /** Aborting `signal` gives up an attempt that is still opening. */
  openTransport(signal: AbortSignal): Promise<LinkTransport>;
  /** Runs `fn` after `ms` unless the returned function is called first. */
  schedule(fn: () => void, ms: number): () => void;
  log(line: string): void;
  /** Whether the page is on screen: a hidden one is not looked for. The document's own when not given. */
  visible?(): boolean;
}

export function createRynthConnector(d: RynthConnectorDeps): RynthConnector {
  const permission = d.permission ?? pagePermission();
  const visible = d.visible ?? ((): boolean => typeof document === 'undefined' || document.visibilityState !== 'hidden');
  /** A program answered on Rynth's port at the last try. */
  let answered = false;
  /** The look in flight, and the next timed one. */
  let looking: AbortController | null = null;
  let cancelLook: (() => void) | null = null;
  let inWorld = false;
  /** The attempt in flight; its result counts only while it is this one. */
  let attempting: AbortController | null = null;
  let cancelRetry: (() => void) | null = null;
  /** Why there is no link, while it matters. */
  let problem: Problem | null = null;
  let wasLinked = false;
  /** The chat line of this login has been said. */
  let told = false;
  /** The world was entered during a handshake: the line waits for its end. */
  let lineAfterHandshake = false;
  /** The server's last word (policy.ts). */
  let allowed = true;
  /** The "turned off" chat line has been said since this world was entered. */
  let offSaid = false;
  let askPolicy: (() => boolean) | null = null;
  /** The player turned it on while the server had it off: the permission question that asks is still to be asked. */
  let owesQuestion = false;
  /** An "off" the player has been shown since the setting was turned on: only then is "allowed again" news. */
  let offSeen = false;
  let say: ((line: string) => void) | null = null;
  /** A world's chat log is up. From character select until the next one is built, lines are held. */
  let logBuilt = false;
  let held: Array<{ write(): void; still(): boolean; printed: boolean }> = [];
  /** Moved on when a session's lines stop being anyone's to read: the next one may be another account's. */
  let session = 0;
  /** The game connection has ended and no character list has come since. */
  let ended = false;
  /** Moved on with each world entry's end: a "not connected" line not yet said is then about a past one. */
  let entry = 0;
  const listeners = new Set<() => void>();

  /** No link came of an attempt: what to check depends on what the browser says. */
  const notFoundText = (): string => {
    if (permission.state === 'prompt') return RYNTH_COPY.noAnswer;
    if (permission.state === 'granted') return inWorld ? RYNTH_COPY.notFoundAllowedWorld : RYNTH_COPY.notFoundAllowed;
    return inWorld ? RYNTH_COPY.notFoundWorld : RYNTH_COPY.notFound;
  };

  const problemText = (p: Problem): string => {
    if (p === 'notFound') return notFoundText();
    if (p === 'unexpected') return inWorld ? RYNTH_COPY.unexpectedWorld : RYNTH_COPY.unexpected;
    return p === 'late' ? RYNTH_COPY.late : RYNTH_COPY.lost;
  };

  const status = (): RynthStatus => {
    if (!d.setting.get()) return { kind: 'off', text: RYNTH_COPY.statusOff };
    if (!allowed) return { kind: 'problem', text: RYNTH_COPY.serverOff };
    if (d.runtime.state === 'linked') return { kind: 'connected', text: RYNTH_COPY.statusConnected };
    if (permission.state === 'denied') return { kind: 'problem', text: RYNTH_COPY.blocked };
    if (attempting && permission.state === 'prompt') return { kind: 'connecting', text: RYNTH_COPY.asking };
    if (problem !== null) return { kind: 'problem', text: problemText(problem) };
    if (attempting || cancelRetry || d.runtime.state !== 'idle') return { kind: 'connecting', text: RYNTH_COPY.statusConnecting };
    return { kind: 'waiting', text: RYNTH_COPY.statusWaiting };
  };

  /** `answered` is dropped wherever it stops counting: blocked, the server's "off", the setting off, a disconnect. */
  const light = (): RynthLight => {
    if (!d.setting.get()) return 'dull';
    if (d.runtime.state === 'linked') return 'connected';
    return answered && problem !== 'unexpected' ? 'ready' : 'dull';
  };

  const mayLook = (): boolean => inWorld && allowed && d.setting.get();

  const stopLook = (): void => {
    const mine = looking;
    looking = null;
    mine?.abort();
  };

  /** A try reached a program on the port, or did not. What it answered wrongly before stays said. */
  const heard = (there: boolean): void => {
    answered = there;
    // Finding nothing does not replace why the last link ended: that line also says to log out.
    if (problem === 'unexpected' || (!there && (problem === 'lost' || problem === 'late'))) return;
    problem = there ? null : 'notFound';
  };

  const look = (): void => {
    if (looking || attempting || !mayLook() || d.runtime.state !== 'idle') return;
    if (permission.state !== 'granted' && permission.state !== 'unknown') return;
    const mine = new AbortController();
    looking = mine;
    d.openTransport(mine.signal).then(
      (transport) => {
        transport.close();
        if (looking !== mine) return;
        looking = null;
        heard(true);
        publish();
      },
      () => {
        if (looking !== mine) return;
        looking = null;
        heard(false);
        publish();
      },
    );
  };

  const keepLooking = (): void => {
    if (!mayLook()) {
      cancelLook?.();
      cancelLook = null;
      stopLook();
      return;
    }
    cancelLook ??= d.schedule(() => {
      cancelLook = null;
      if (visible()) look();
      keepLooking();
    }, LOOK_MS);
  };

  const refusal = (): string | null => (!allowed ? RYNTH_COPY.serverOff : permission.state === 'denied' ? RYNTH_COPY.blocked : null);
  /** What a listener can see; `refusal` too, which shows while the setting is off and the status does not change. */
  const seen = (): string => status().text + light() + (refusal() ?? '');
  let shown = seen();
  const publish = (): void => {
    keepLooking();
    const next = seen();
    if (next === shown) return;
    shown = next;
    for (const fn of [...listeners]) {
      try { fn(); } catch (error) { d.log(`rynthlink: a status listener threw ${error instanceof Error ? error.name : typeof error}`); }
    }
  };

  const stopRetry = (): void => {
    cancelRetry?.();
    cancelRetry = null;
  };

  /** Closes the socket of an attempt in flight, now. */
  const giveUp = (): void => {
    const mine = attempting;
    attempting = null;
    mine?.abort();
  };

  const retryLater = (): void => {
    if (cancelRetry) return;
    cancelRetry = d.schedule(() => {
      cancelRetry = null;
      // Armed before the player reset the permission, or by a link that dropped: an attempt now would ask again.
      if (permission.state !== 'prompt') attempt();
      publish();
    }, RETRY_MS);
  };

  /** A link may be opened now: nothing else is linked or opening, and HELLO with the whole login would go out. */
  const wanted = (): boolean => d.setting.get() && allowed && d.runtime.state === 'idle' && !d.runtime.late && d.runtime.accountKnown;

  /** `ask`: from the player's own click, to bring up the browser's question even where no link can be made now. */
  const attempt = (ask = false): void => {
    if (!allowed || attempting || cancelRetry || permission.state === 'denied') return;
    const asking = ask && permission.state === 'prompt' && d.setting.get() && d.runtime.state === 'idle';
    if (!wanted() && !asking) return;
    stopLook();
    const mine = new AbortController();
    attempting = mine;
    publish();
    d.openTransport(mine.signal).then(
      (transport) => {
        if (attempting !== mine) { transport.close(); return; }
        attempting = null;
        if (!wanted()) {
          transport.close();
          heard(true);
        } else d.runtime.open(transport, ''); // the bridge adds the token; the link or its end is the result
        publish();
      },
      () => {
        if (attempting !== mine) return;
        attempting = null;
        answered = false;
        problem = 'notFound';
        // Never by a timer while the question is unanswered: each new one the player closes counts towards a block.
        if (!inWorld && (permission.state === 'granted' || permission.state === 'unknown')) retryLater();
        publish();
      },
    );
  };

  const notConnected = (): void => {
    lineAfterHandshake = false;
    // Turned off by the server: starting Rynth would not help, and the server's line is said when it answers.
    if (told || !allowed) return;
    told = true;
    const byPermission = {
      granted: RYNTH_COPY.notConnectedAllowed,
      prompt: attempting ? RYNTH_COPY.notConnectedWaiting : RYNTH_COPY.notConnectedNoAnswer,
      denied: RYNTH_COPY.notConnectedBlocked,
      unknown: RYNTH_COPY.notConnected,
    }[permission.state];
    const line = problem === 'unexpected' ? RYNTH_COPY.notConnectedUnexpected
      : problem === 'late' ? RYNTH_COPY.late : byPermission;
    const mine = entry;
    hold(() => say?.(line), () => mine === entry && d.setting.get() && allowed && d.runtime.state !== 'linked');
  };

  const hold = (write: () => void, still?: () => boolean): void => {
    if (logBuilt) { write(); return; }
    const mine = session;
    held.push({ write, still: still ?? (() => mine === session), printed: !still });
    if (held.length > HELD_MAX) held.splice(Math.max(0, held.findIndex((h) => h.printed)), 1);
  };

  const closed = (why: CloseReason): void => {
    const lost = wasLinked;
    wasLinked = false;
    // A link that came too late to be made was answered all the same.
    if (why !== 'local') answered = why === 'late' || why === 'overflow';
    // Our own close, or one after the game connection ended: nothing to report or to try at the login screen.
    if (!d.setting.get() || !allowed || why === 'local' || !d.runtime.accountKnown) return;
    const unexpected = why === 'bad-ack' || why === 'protocol' || why === 'timeout';
    if (inWorld) {
      const late = why === 'late' || why === 'overflow';
      problem = lost ? 'lost' : unexpected ? 'unexpected' : late ? 'late' : 'notFound';
      if (lineAfterHandshake) notConnected();
      if (lost) look();
      return;
    }
    if (why === 'account-changed' || why === 'late' || why === 'overflow') return;
    if (unexpected) problem = 'unexpected';
    else if (!lost) problem = 'notFound';
    retryLater();
  };

  d.runtime.observe({
    linkState(state: LinkState, why: CloseReason | null) {
      if (state === 'linked') {
        wasLinked = true;
        answered = true;
        problem = null;
        lineAfterHandshake = false;
      } else if (state === 'idle' && why) {
        closed(why);
      }
      publish();
    },
    characterList() {
      inWorld = false;
      stopLook();
      told = false;
      logBuilt = false;
      entry++;
      // What was printed between a disconnect and this list is for no one: the list may be another account's.
      if (ended) { ended = false; session++; }
      lineAfterHandshake = false;
      if (d.runtime.state === 'idle' && !attempting && !cancelRetry) {
        problem = null;
        attempt();
      }
      publish();
    },
    worldEntered() {
      inWorld = true;
      offSaid = false;
      stopRetry();
      // An open question stays on screen, so its attempt stays too: its answer is still to be heard.
      if (permission.state !== 'prompt') giveUp();
      // `problem` stays: the icon is only now on screen.
      if (d.setting.get() && d.runtime.state !== 'linked') {
        if (d.runtime.state === 'handshake') lineAfterHandshake = true;
        else notConnected();
      }
      look();
      publish();
    },
    sessionEnded() {
      inWorld = false;
      logBuilt = false;
      entry++;
      session++;
      ended = true;
      answered = false;
      stopRetry();
      giveUp();
      problem = null;
      lineAfterHandshake = false;
      publish();
    },
  });

  permission.watch(() => {
    if (permission.state === 'denied') {
      stopRetry();
      giveUp();
      stopLook();
      answered = false;
      problem = null;
    } else if (permission.state === 'granted') {
      if (problem === 'notFound') problem = null;
      stopRetry();
      attempt(); // at character select; in the world `wanted` says no
    }
    publish();
  });

  /** The setting is now `on`, changed here or in another tab. `ask`: by the player's own click, in this page. */
  const apply = (on: boolean, ask = false): void => {
    stopRetry();
    problem = null;
    lineAfterHandshake = false;
    if (on) {
      // A subscribe sent only now means the "off" held is a remembered one, which its answer may overturn.
      const sent = inWorld && askPolicy?.() === true;
      offSeen = inWorld && !allowed && !sent;
      owesQuestion = ask && !allowed;
      attempt(ask);
      if (ask) look(); // the player's own click
    } else {
      answered = false;
      giveUp();
      d.runtime.close();
    }
    publish();
  };
  d.setting.watch(() => apply(d.setting.get()));

  const serverPolicy = (next: boolean): void => {
    const was = allowed;
    allowed = next; // before the close: the world asks while it hears it
    if (!next) {
      stopRetry();
      giveUp();
      problem = null;
      lineAfterHandshake = false;
      d.runtime.close();
      answered = false;
      if (d.setting.get()) offSeen = true;
      if (d.setting.get() && inWorld && !offSaid) {
        offSaid = true;
        hold(() => say?.(RYNTH_COPY.serverOff), () => !allowed && d.setting.get());
      }
    } else if (!was) {
      offSaid = false;
      const owed = owesQuestion;
      owesQuestion = false;
      // In the world nothing links by itself: Rynth must see the login.
      if (inWorld && d.setting.get()) {
        if (offSeen) hold(() => say?.(RYNTH_COPY.serverOnAgain), () => allowed && d.setting.get() && d.runtime.state !== 'linked');
        // Only brings up the question: in the world the socket is closed as soon as it opens.
        if (owed) attempt(true);
      } else {
        attempt(); // at character select this dials, and asks where the browser still has to
      }
    }
    publish();
  };

  return {
    get enabled() { return d.setting.get(); },
    setEnabled(on) {
      d.setting.set(on);
      apply(on, true);
    },
    get serverAllows() { return allowed; },
    serverPolicy,
    bindPolicy(ask) { askPolicy = ask; },
    status,
    shortStatus() {
      const s = status();
      if (s.kind !== 'problem' || problem !== 'notFound' || s.text !== notFoundText()) return null;
      return permission.state === 'prompt' ? RYNTH_COPY.iconNoAnswer : RYNTH_COPY.iconNotFound;
    },
    refusal,
    light,
    get canLook() {
      return d.setting.get() && allowed && permission.state !== 'denied' && d.runtime.state === 'idle';
    },
    lookAgain() {
      if (!this.canLook) return;
      // The player asks: what Rynth got wrong before may be put right by now.
      if (problem === 'unexpected') problem = null;
      stopRetry();
      if (permission.state === 'prompt') {
        giveUp(); // a question closed, or never shown: Chrome keeps the one it has up across attempts
        attempt(true);
      } else if (inWorld) look();
      else attempt();
      publish();
    },
    onChange(fn) {
      listeners.add(fn);
      return () => { listeners.delete(fn); };
    },
    bindChat(next) {
      say = next;
    },
    chatLogBuilt() {
      logBuilt = true;
      for (const h of held.splice(0)) {
        try { if (h.still()) h.write(); } catch (error) { d.log(`rynthlink: a chat line threw ${error instanceof Error ? error.name : typeof error}`); }
      }
    },
    line: hold,
  };
}

/** The connector's chat line on the client's own log (main.ts). */
export function bindRynthChat(connector: RynthConnector, ui: {
  onChatLogBuilt: (() => void) | null;
  addSystemMessage(text: string, color: string, type: number): void;
}): void {
  connector.bindChat((line) => ui.addSystemMessage(line, chatColorFor(ChatMessageType.System), ChatMessageType.System));
  ui.onChatLogBuilt = () => connector.chatLogBuilt();
}

/** The world controller's `chatLine` on the client's own log, held as the connector's lines are (main.ts). */
export function rynthChatLine(connector: Pick<RynthConnector, 'line'> | null, ui: {
  addSystemMessage(text: string, color: string, type: number, targetWindowId: number, speech: null, preset: null, sender: ChatSender | null): void;
}): RynthWorldDeps['chatLine'] {
  return (text, color, type, sender, still) => {
    const write = (): void => ui.addSystemMessage(text, color, type, 0, null, null, sender);
    if (connector) connector.line(write, still);
    else write();
  };
}

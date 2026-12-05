/**
 * DreamWeave chat command suggestions: how main.ts wires the command list (commandList.ts) into a session.
 *
 * main.ts holds the connection, the LoginComplete send and the teardown; this holds the rules, so they can be tested
 * without it: the DreamWeave edition only (`isDreamWeave` is read on every call, since the edition is set after boot),
 * one request per world session at LoginComplete, the list forgotten at teardown and on a disconnect.
 */
import { CommandListFeed } from './commandList.js';
import { clientSuggestCommands, type ClientCommandEntry } from './clientCommandInfo.js';
import type { SuggestCommand } from '../ui/chatCommandSuggest.js';

export interface CommandListWiringDeps {
  isDreamWeave: () => boolean;
  /** Sends one whole game message (opcode included). */
  send: (bytes: Uint8Array) => void;
  log: (text: string) => void;
}

/** The two GameUI callbacks the popup reads its rows from. */
export interface ChatSuggestCallbackTarget {
  chatSuggestClientCommands?: () => readonly SuggestCommand[];
  chatSuggestServerCommands?: () => readonly SuggestCommand[];
}

export interface CommandListWiring {
  readonly feed: CommandListFeed;
  /** LoginComplete went out: ask the server for its command list, once per session. */
  onLoginComplete(): void;
  /** The world session ended: forget the list and re-arm the request. */
  onTeardown(): void;
  /** Feed every connection event here (a response, or a disconnect); returns whether it was a command list response. */
  onEvent(e: { type: string; data?: unknown }): boolean;
  /** Give GameUI its row sources: the active command table, and the server's list. A no-op outside the DreamWeave edition. */
  installCallbacks(target: ChatSuggestCallbackTarget, tableEntries: () => readonly ClientCommandEntry[]): void;
}

export function wireCommandList(deps: CommandListWiringDeps): CommandListWiring {
  const feed = new CommandListFeed({ send: deps.send, log: deps.log });
  return {
    feed,
    onLoginComplete(): void { if (deps.isDreamWeave()) feed.requestOnce(); },
    onTeardown(): void { if (deps.isDreamWeave()) feed.reset(); },
    onEvent(e): boolean { return deps.isDreamWeave() ? feed.onConnectionEvent(e) : false; },
    installCallbacks(target, tableEntries): void {
      if (!deps.isDreamWeave()) return;
      target.chatSuggestClientCommands = () => clientSuggestCommands(tableEntries());
      target.chatSuggestServerCommands = () => feed.commands;
    },
  };
}

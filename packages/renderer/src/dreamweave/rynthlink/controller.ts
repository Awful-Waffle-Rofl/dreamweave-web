/**
 * DreamWeave fork, RynthLink: the part that lives with the world (design "Behaviour"). It puts the gate, Rynth's movement,
 * the action table and the pose feed over the client's own operations, carries out Rynth's frames and takes the player's
 * Rynth commands from chat. main.ts only hands it the operations; every decision is here, where a test can drive it.
 *
 * Nothing runs while no link is `linked`. Everything of Rynth's is let go of when the link closes, the gate leaves open
 * (a teleport, a Thread, leaving the world), the character dies or the world ends.
 *
 * Rynth and Auto Fight / Patrol never run together: a link that becomes linked stops a run, and `blocksAutoPlay` refuses a
 * new one (autoPlayBlock, the AutoPlayController's `blocked`).
 *
 * The agent host is built by whoever asks first (main.ts ensureAgentHost), so it is asked for only when a linked Rynth
 * needs it: never at construction, never without a link.
 */
import { GameActionType } from '@ac/network';
import { ChatMessageType, chatColorFor } from '@ac/shared';
import type { AgentHost } from '../../agent/AgentApi.js';
import type { AttackRequestController } from '../../controllers/AttackRequest.js';
import type { CameraController, MovementEventSource } from '../../scene/CameraController.js';
import { agentYawHost } from '../autoplay/agentYawHost.js';
import type { ThreadZoneState } from '../autoplay/threadZone.js';
import { PLAIN_SENDER, type ChatSender } from '../ui/chatTextLayer.js';
import { createActions, MAX_RUNS_PER_WINDOW, RATE_WINDOW_MS, type ActionDeps } from './actions.js';
import { RESULT, type RynthFrame, type RynthTap } from './contracts.js';
import { closeLine, RYNTH_COPY } from './copy.js';
import { createGate, type Gate } from './gate.js';
import { controllerMoving, createMovement } from './movement.js';
import { createPoseFeed, type PoseDeps, type PoseFeed } from './pose.js';
import { createRateWindow } from './rate.js';
import type { RynthRoute } from './route/rynthRoute.js';
import type { CloseReason, LinkSession, LinkState } from './session.js';
import type { RynthWindows } from './windows/rynthWindows.js';

/** The longest PRINT line shown. */
export const PRINT_MAX = 2000;
/** PRINT lines shown a second. `/ra help` prints 114 at once; the lines held for a chat log are 200 as well. */
export const PRINT_PER_SECOND = 200;
/**
 * Controls Rynth may put down a second (keys, Shift, autorun on, a jump), and Stop Movings apart. Steering taps a few a
 * second; the relay drops messages past 200 a second, shared with actions and selections (50).
 */
export const KEY_PRESSES_PER_SECOND = 20;
/** Printed lines that would read as a tell or as the server's own message. */
const RESERVED_COLOURS: ReadonlySet<string> = new Set(
  [ChatMessageType.Tell, ChatMessageType.OutgoingTell, ChatMessageType.System].map((t) => chatColorFor(t)),
);
/** The command Rynth is sent on entering a Thread, when its prefix is one of Rynth's. */
const STOP_PREFIX = '/ra';
const STOP_LINE = '/ra stop';

/** The link as the world uses it (runtime.ts). */
export interface RynthLinkPort extends Pick<LinkSession, 'state' | 'commandPrefixes' | 'command' | 'pose' | 'selection' | 'actionResult'> {
  asRynth: RynthTap['asRynth'];
}

/** The agent host's parts Rynth uses (main.ts ensureAgentHost). */
export interface RynthHostParts {
  agentHost: AgentHost;
  /** One standing MoveToState before the session's first automated action (main.ts agentPrimeMoveState). */
  prime(): void;
  /** The host's attack: `cancel` drops a swing still waiting on the stance switch (agent/hostAttack.ts). */
  agentHostAttack: { cancel(): void };
}

/** The camera controller as Rynth's movement drives and reads it. */
export type RynthCamera = Parameters<typeof agentYawHost>[0] & Parameters<typeof controllerMoving>[0] & Pick<CameraController,
  'simulateKeyDown' | 'simulateKeyUp' | 'isCodeHeldElsewhere' | 'mouseRunHeld' | 'autoRun' | 'toggleAutoRun' | 'stopMoving' | 'runIsDefault'>;

export interface RynthWorldDeps {
  /** ms, the frame loop's clock. */
  now(): number;
  inWorld(): boolean;
  teleporting(): boolean;
  /** The auto-play Thread zone feed's state. */
  zone(): ThreadZoneState;
  /** False while the server has Rynth turned off (connector.ts), which then says so: a close is no news of its own. */
  serverAllows(): boolean;
  dead(): boolean;
  camera: RynthCamera;
  /** The pose as the client reports it to the server; null with no body. */
  poseFrame: PoseDeps['frame'];
  onGround(): boolean;
  /** The player's selection, 0 for none. */
  selectedId(): number;
  /** The creature the client itself has asked the server's health updates for (main.ts healthQueriedGuid); 0: none. */
  healthQueried(): number;
  select(guid: number): void;
  clearSelection(): void;
  /** Builds the agent host on the first call. */
  host(): RynthHostParts;
  /** The attack key's request controller; null before the world has one. */
  attackRequest(): Pick<AttackRequestController, 'dropUnsent' | 'abandonHeld' | 'attackRequestInProgress' | 'buildInProgress' | 'currentBuildIsAutomatic'> | null;
  sendGameAction: ActionDeps['sendGameAction'];
  inventoryBusy: ActionDeps['inventoryBusy'];
  place: ActionDeps['place'];
  releaseGroundObject: ActionDeps['releaseGroundObject'];
  vendorOpen(): boolean;
  vendorGuid(): number;
  autoPlay(): { readonly state: { fight: boolean; patrol: boolean }; setRun(attack: boolean, nav: boolean): Promise<void> } | null;
  /**
   * One chat line (GameUI.addSystemMessage). Said at once in the world; otherwise held for the next chat log, and then
   * dropped if `still` is false (connector.ts).
   */
  chatLine(text: string, color: string, type: number, sender: ChatSender | null, still?: () => boolean): void;
  /** Rynth's own windows; null while their switch is off. */
  windows?: Pick<RynthWindows, 'world' | 'bindPress' | 'playerActed'> | null;
  /** Rynth's route in the world; null while the windows' switch is off. */
  route?: Pick<RynthRoute, 'world' | 'worldEnded'> | null;
  log(line: string): void;
}

/** The server's yes / no dialog as the world keeps it. */
export interface ServerDialog {
  /** Answers as the dialog's own button does, and closes it if it is still the one on screen. */
  answer(yes: boolean): void;
  /** False once it has been answered, closed or replaced by another dialog. */
  shown(): boolean;
}

/**
 * The dialog the client has just shown for a server confirmation. `plate` reads the client's one confirmation dialog
 * element (GameUI.confirmationPlate), `hide` closes it, `respond` is the dialog's own answer callback.
 */
export function serverDialog(plate: () => unknown, hide: () => void, respond: (yes: boolean) => void): ServerDialog {
  const mine = plate();
  const shown = (): boolean => !!mine && plate() === mine;
  return {
    shown,
    answer: (yes) => {
      if (shown()) hide();
      respond(yes);
    },
  };
}

/** The longest run of spaces shown: what Rynth's help and usage lines put between columns. */
const PRINT_SPACES_MAX = 3;
/** What Rynth writes beyond ASCII. */
const ASCII_FOR: Readonly<Record<string, string>> = {
  '\u2012': '-', '\u2013': '-', '\u2014': '-', '\u2015': '-', '\u2018': "'", '\u2019': "'", '\u201c': '"', '\u201d': '"',
  '\u2022': '*', '\u2026': '...', '\u2190': '<-', '\u2192': '->',
  '\u00b0': 'deg', '\u00b1': '+/-', '\u00b2': '^2', '\u00bd': '1/2', '\u00d7': 'x', '\u00f7': '/', '\u2264': '<=', '\u2265': '>=',
};
const BEYOND_ASCII = new RegExp(`[${Object.keys(ASCII_FOR).join('')}]`, 'g');
const LONG_SPACES = new RegExp(` {${PRINT_SPACES_MAX + 1},}`, 'g');
/** How much of one PRINT is looked at: a second's worth of the longest lines. It can be 16 MiB, so the rest is never read. */
const PRINT_TEXT_MAX = PRINT_PER_SECOND * PRINT_MAX;
/** The markers Rynth's plugins start their own lines with; a line with any other start is given `[Rynth]`. */
const RYNTH_MARKERS: readonly string[] = [
  '', 'Ai', 'Ai Craft', 'Ai Expr', 'Ai Item', 'Ai LAND', 'Ai LOS', 'Ai Meta', 'Ai RAYLAND', 'Ai combat', 'Ai dumpinv',
  'Ai navstate', 'Ai salvstate', 'Chat', 'Core', 'Defective', 'Host', 'Inventory', 'Lua', 'Nav', 'Net', 'Oracle', 'Quest',
  'Sort', 'Test', 'Tracker', 'Vision',
].map((name) => `[Rynth${name}]`);

/**
 * PRINT text is untrusted, and the chat panel wraps it: a long blank gap would put what follows alone at the start of a
 * visual line, where it reads as another line. So only printable ASCII is left (the chat font gives a character it lacks
 * no width, which would hide a gap's parts), every kind of space and invisible filler is a space, and runs of them are cut.
 */
export function plainPrint(text: string): string {
  return text.replace(/(\d)\u00bd/g, '$1 1/2').replace(BEYOND_ASCII, (c) => ASCII_FOR[c]!)
    // NFD only, for the accents: NFKD makes one character into as many as 18.
    .normalize('NFD')
    .replace(/[\s\u00ad\u115f\u1160\u2800\u3164\uffa0]/g, ' ')
    .replace(/[^ -~]/g, '')
    .replace(LONG_SPACES, ' '.repeat(PRINT_SPACES_MAX))
    .slice(0, PRINT_MAX);
}

/**
 * The lines of one PRINT, each saying it is Rynth's; at most one more than a second shows, so the rest is seen as left out.
 * `cut`: there was more text than is looked at.
 */
export function printLines(text: string): { lines: string[]; cut: boolean } {
  const out: string[] = [];
  // Blank lines are passed over before the count, so they cannot push the rows after them out unsaid.
  for (const [raw] of text.slice(0, PRINT_TEXT_MAX).matchAll(/[^\r\n\u2028\u2029]+/g)) {
    const line = plainPrint(raw.slice(0, PRINT_MAX));
    if (!line.trim()) continue;
    out.push(RYNTH_MARKERS.some((m) => line.startsWith(m)) ? line : `[Rynth] ${line}`);
    if (out.length > PRINT_PER_SECOND) break;
  }
  return { lines: out, cut: text.length > PRINT_TEXT_MAX };
}

export interface RynthWorld {
  /** Once a frame, before the frame reads the jump key's release. */
  frame(nowMs: number): void;
  /** True: the line was Rynth's and is not sent to the server. */
  chat(line: string): boolean;
  noteSource(s: MovementEventSource): void;
  confirmationOpened(type: number, context: number, dialog: ServerDialog): void;
  confirmationClosed(): void;
  /** The agent host's swing has gone out (main.ts, after its attack-key calls; from peace a second after the request). */
  swung(): void;
  /** The player attacked by hand: what is being swung is theirs now. */
  playerAttacked(): void;
  /**
   * While linked, an attack key the player holds: a swing of Rynth's would take over its charge, and letting go of
   * the key would then count as a hand attack with nothing sent. The host's delayed swing waits for it.
   */
  attackKeyHeld(): boolean;
  /**
   * An attack key or button may have been let go unheard (focus lost, a release off the button): while linked the
   * request is dropped, or it would answer every attack of Rynth's busy.
   */
  abandonHeldAttack(): void;
  worldEnded(): void;
  /** True exactly while a link is linked. */
  blocksAutoPlay(): boolean;
  /** The runtime's handlers: the link this world is bound to (null: unbound), its state changes and its frames. */
  attach(port: RynthLinkPort | null): void;
  linkState(state: LinkState, why: CloseReason | null): void;
  linkFrame(f: RynthFrame): void;
}

/** The AutoPlayController's `blocked`: the refusal line while Rynth is linked, else null. */
export function autoPlayBlock(world: Pick<RynthWorld, 'blocksAutoPlay'> | null): string | null {
  return world?.blocksAutoPlay() ? RYNTH_COPY.autoPlayBlocked : null;
}

export function createRynthWorld(d: RynthWorldDeps): RynthWorld {
  let port: RynthLinkPort | null = null;
  let pose: PoseFeed | null = null;
  let parts: RynthHostParts | null = null;
  let actions: ReturnType<typeof createActions> | null = null;
  let dialog: { type: number; context: number; dialog: ServerDialog } | null = null;
  /** The Thread the character is in has been told to Rynth and the player. */
  let threadNoted = false;
  let wasDead = false;
  /** The cell of the last POSE: the landblock Rynth's camera is relative to. */
  let poseCell = 0;
  /** The link had reached `linked`, so its closing is news wherever the player is. */
  let wasLinked = false;
  /** The last swing was Rynth's, so a release stops it. */
  let rynthAttacked = false;

  const linked = (): RynthLinkPort | null => (port?.state === 'linked' ? port : null);
  const host = (): RynthHostParts => (parts ??= d.host());
  const say = (text: string, still: () => boolean = () => !!linked()): void =>
    d.chatLine(text, chatColorFor(ChatMessageType.System), ChatMessageType.System, null, still);
  /** Moved on with each line about the link itself: a held one that a later one has overtaken is not said. */
  let news = 0;

  /** One window for the link's life, whatever table or world comes and goes. */
  const admitSend = createRateWindow(MAX_RUNS_PER_WINDOW, RATE_WINDOW_MS, () => d.now());
  const admitPrint = createRateWindow(PRINT_PER_SECOND, RATE_WINDOW_MS, () => d.now());
  const admitPrintCut = createRateWindow(1, RATE_WINDOW_MS, () => d.now());
  /** The last SELECT not yet applied (of a frame's many only one goes), and what was selected when it came. */
  let pendingSelect: { id: number; had: number } | null = null;

  const movement = createMovement({
    admit: createRateWindow(KEY_PRESSES_PER_SECOND, RATE_WINDOW_MS, () => d.now()),
    admitStop: createRateWindow(KEY_PRESSES_PER_SECOND, RATE_WINDOW_MS, () => d.now()),
    key: (code, down) => { if (down) d.camera.simulateKeyDown(code, 'agent'); else d.camera.simulateKeyUp(code, 'agent'); },
    playerHolds: (code) => d.camera.isCodeHeldElsewhere(code),
    moving: (code) => controllerMoving(d.camera, code),
    mouseRunning: () => d.camera.mouseRunHeld,
    autoRunning: () => d.camera.autoRun,
    toggleAutoRun: () => d.camera.toggleAutoRun('synthetic_autorun'),
    stopMoving: () => d.camera.stopMoving('agent'),
    setYaw: (yaw) => agentYawHost(d.camera).setYaw(yaw),
    runIsDefault: () => d.camera.runIsDefault,
    jump: {
      state: (nowMs) => host().agentHost.jumpState!(nowMs),
      cancelCharge: () => host().agentHost.cancelJumpCharge?.(),
      releaseAt: (power, nowMs) => host().agentHost.releaseJumpAt?.(power, nowMs) ?? null,
    },
    gate: () => gate.state(),
    dead: () => d.dead(),
    onFaced: () => pose?.sendNow(),
  });

  /**
   * Drops what the attack controller has not sent. Rynth's swing presses and releases in one call, so a request still in
   * progress is a key the player holds: it is left alone.
   */
  const dropSwing = (): void => {
    const a = d.attackRequest();
    if (a && !a.attackRequestInProgress) a.dropUnsent();
  };

  /** Lets go of everything of Rynth's that would go on by itself. */
  const release = (): void => {
    pendingSelect = null;
    movement.releaseAll();
    parts?.agentHostAttack.cancel();
    if (!rynthAttacked) return;
    // Once per attack: a later release must not cancel the player's or Auto Fight's.
    rynthAttacked = false;
    dropSwing();
    // The server repeats a swing until it is told to stop. Inside asRynth: it is not the player's action.
    port?.asRynth(() => d.sendGameAction(GameActionType.CancelAttack, new Uint8Array(0)));
  };

  /**
   * The server keeps one health target per player (ACE Player.cs HandleActionQueryHealth): Rynth's query for anything
   * else freezes the player's target bar, so the client's own query for the selection is sent again.
   */
  const restoreHealthQuery = (p: RynthLinkPort, payload: Uint8Array): void => {
    const asked = new DataView(payload.buffer, payload.byteOffset, 4).getUint32(0, true);
    const selected = d.selectedId();
    if (!selected || asked === selected || d.healthQueried() !== selected) return;
    const own = new Uint8Array(4);
    new DataView(own.buffer).setUint32(0, selected, true);
    p.asRynth(() => d.sendGameAction(GameActionType.QueryHealth, own));
  };

  const newGate = (): Gate => {
    const g = createGate({
      inWorld: () => d.inWorld(),
      teleporting: () => d.teleporting(),
      zone: () => d.zone(),
      now: () => d.now(),
      onSlow: () => say(RYNTH_COPY.zoneSlow),
    });
    g.onChange = (s) => { if (s !== 'open') release(); };
    return g;
  };
  let gate = newGate();
  // A button of Rynth's is the player's command as much as a typed one: after a Thread it lets Rynth act again.
  d.windows?.bindPress(() => { if (linked()) gate.playerCommand(); });

  const newPose = (p: RynthLinkPort): PoseFeed => createPoseFeed({
    frame: () => d.poseFrame(),
    yaw: () => d.camera.playerYaw,
    onGround: () => d.onGround(),
    target: () => d.selectedId(),
    sendPose: (x) => { poseCell = x.cell; return p.pose(x); },
    sendSelection: (id) => p.selection(id),
  });

  /** Built on the first action: the table reads the agent host as it is made. */
  const table = (p: RynthLinkPort): ReturnType<typeof createActions> => (actions ??= createActions({
    gate: () => gate.state(),
    asRynth: (fn) => p.asRynth(fn),
    host: host().agentHost,
    sendGameAction: (type, payload) => d.sendGameAction(type, payload),
    prime: () => host().prime(),
    inventoryBusy: () => d.inventoryBusy(),
    attackCharging: () => {
      const a = d.attackRequest();
      return !!a && a.buildInProgress && !a.currentBuildIsAutomatic;
    },
    attackKeyHeld: () => !!d.attackRequest()?.attackRequestInProgress,
    // Rynth's cancel only: what the attack key has not sent, then the swing behind a stance switch.
    stopSwing: () => {
      dropSwing();
      host().agentHostAttack.cancel();
    },
    place: (itemId, r) => d.place(itemId, r),
    releaseGroundObject: () => d.releaseGroundObject(),
    playerActed: () => !!d.windows?.playerActed,
    openVendor: () => (d.vendorOpen() ? d.vendorGuid() >>> 0 : 0),
    confirmation: () => {
      const open = dialog;
      return open && open.dialog.shown() ? { type: open.type, context: open.context, answer: (yes) => open.dialog.answer(yes) } : null;
    },
    now: () => d.now(),
    admit: admitSend,
    log: (line) => d.log(line),
  }));

  /** Once per Thread entry: Rynth is told to stop, the player is told why. A teleport inside it is no new entry. */
  const watchThread = (p: RynthLinkPort): void => {
    const zone = d.zone();
    if (!d.inWorld() || zone === 'outside') { threadNoted = false; return; }
    if (threadNoted || zone !== 'inside' || gate.state() !== 'thread') return;
    threadNoted = true;
    if (p.commandPrefixes.some((x) => x.toLowerCase() === STOP_PREFIX)) p.command(STOP_LINE);
    say(RYNTH_COPY.thread);
  };

  const onLinked = (p: RynthLinkPort): void => {
    pose = newPose(p);
    wasLinked = true;
    // A request stranded before now cannot be told from a held key: it goes, and a player who is holding presses again.
    d.attackRequest()?.abandonHeld();
    // Stopped before anything is said: a chat fault must not leave both running.
    const auto = d.autoPlay();
    const running = !!auto && (auto.state.fight || auto.state.patrol);
    if (auto && running) void auto.setRun(false, false);
    const mine = ++news;
    const current = (): boolean => mine === news && !!linked();
    say(RYNTH_COPY.connected, current);
    // It happened, whatever the link has done since.
    if (running) say(RYNTH_COPY.autoPlayStopped, () => true);
  };

  /** A selection can send a health query, so it counts as an action does; over the limit it waits. */
  const selectPending = (): void => {
    if (pendingSelect === null) return;
    const { id, had } = pendingSelect;
    const now = d.selectedId();
    // Another object picked since is someone's newer choice (the player's): it stands. Nothing selected is no choice: the
    // target died or left, and that is when Rynth picks its next one.
    if (gate.state() !== 'open' || (now !== had && now !== 0) || (id === 0 && now === 0)) { pendingSelect = null; return; }
    if (!admitSend()) return;
    pendingSelect = null;
    pose?.noteRynthSelect(id);
    if (id === 0) d.clearSelection();
    else d.select(id);
  };

  return {
    frame(nowMs) {
      const p = linked();
      if (!p) return;
      d.windows?.world(d.inWorld());
      gate.tick();
      const dead = d.dead();
      if (dead && !wasDead) release();
      wasDead = dead;
      watchThread(p);
      selectPending();
      movement.tick(nowMs);
      pose?.tick(nowMs);
      // After the pose, so that the cell is this frame's. In a Thread the gate is not open, so nothing of the route shows.
      d.route?.world(gate.state() === 'open', poseCell);
    },

    chat(line) {
      const p = linked();
      if (!p) return false;
      const word = line.trim().split(/\s+/)[0].toLowerCase();
      if (!word || !p.commandPrefixes.some((x) => x.toLowerCase() === word)) return false;
      p.command(line);
      gate.playerCommand();
      if (d.zone() === 'inside') say(RYNTH_COPY.thread);
      return true;
    },

    noteSource(s) {
      if (linked()) movement.noteSource(s);
    },

    confirmationOpened(type, context, shown) { dialog = { type, context, dialog: shown }; },
    confirmationClosed() { dialog = null; },

    swung() { if (linked()) rynthAttacked = true; },
    playerAttacked() { rynthAttacked = false; },
    attackKeyHeld: () => !!linked() && !!d.attackRequest()?.attackRequestInProgress,

    abandonHeldAttack() { if (linked()) d.attackRequest()?.abandonHeld(); },

    worldEnded() {
      d.route?.worldEnded();
      d.windows?.world(false);
      release();
      dialog = null;
      threadNoted = false;
      wasDead = false;
      // A new gate: after a Thread, leaving the world ends the hold, whether or not a frame runs before the next login.
      gate = newGate();
      // The next character's first pose and target are said again.
      const p = linked();
      pose = p ? newPose(p) : null;
      poseCell = 0;
    },

    blocksAutoPlay: () => !!linked(),

    attach(next) {
      if (port && !next) {
        d.route?.world(false, 0);
        d.windows?.world(false);
        release();
        pose = null;
      }
      port = next;
      actions = null;
      const p = linked();
      if (p) onLinked(p);
    },

    linkState(state, why) {
      if (state === 'linked') {
        if (port) onLinked(port);
        return;
      }
      if (state !== 'idle') return;
      release();
      pose = null;
      // At character select an attempt that never linked is tried again and again: no line for each.
      // "Disconnected" is only for a link that was made; in the world, why one was never made is still said.
      const line = why && d.serverAllows() ? closeLine(why) : null;
      if (line && (wasLinked || (d.inWorld() && line !== RYNTH_COPY.closed))) {
        const mine = ++news;
        say(line, () => mine === news && !linked());
      }
      wasLinked = false;
    },

    linkFrame(f) {
      const p = linked();
      if (!p) return;
      switch (f.kind) {
        case 'sendAction': {
          selectPending(); // in the order Rynth sent them
          const outcome = table(p).run(f.type, f.payload);
          if (f.id !== null) p.actionResult(f.id, outcome);
          if (f.type === GameActionType.QueryHealth && outcome.status === RESULT.accepted) restoreHealthQuery(p, f.payload);
          return;
        }
        case 'malformed':
          if (f.id !== null) p.actionResult(f.id, { status: RESULT.refused, code: 0 });
          return;
        case 'key': case 'autorun': case 'stop': case 'face': case 'jump':
          movement.frame(f);
          return;
        case 'select':
          pendingSelect = { id: f.objectId >>> 0, had: d.selectedId() };
          return;
        case 'print': {
          const known = ChatMessageType[f.chatType] !== undefined;
          const type = known && !RESERVED_COLOURS.has(chatColorFor(f.chatType)) ? f.chatType : ChatMessageType.Broadcast;
          const { lines, cut } = printLines(f.text);
          const leftOut = (): void => { if (admitPrintCut()) say(RYNTH_COPY.printCut); };
          for (const text of lines) {
            if (!admitPrint()) {
              leftOut();
              return;
            }
            // PLAIN_SENDER: no coordinate or name link is made of it.
            d.chatLine(text, chatColorFor(type), type, PLAIN_SENDER);
          }
          if (cut) leftOut();
          return;
        }
        default:
          return;
      }
    },
  };
}

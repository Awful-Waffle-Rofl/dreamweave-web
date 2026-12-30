/**
 * RynthLink's world over the real parts: ClientConnection, the message copy, the runtime and its LinkSession, the gate,
 * movement on a real CameraController, the action table, the pose feed, the real createHostAttack and
 * AttackRequestController (composed as main.ts composes them) and the real AutoPlayController with its `blocked`.
 * Only the client operations are fakes, and tests/_harness/fakeRynth.ts is the other end. The clock is the rig's.
 *
 * The test sets the DreamWeave edition first: the message copy is off without it.
 */
import { BinaryWriter, ClientConnection, GameMessageGroup, GameMessageOpcode, serializeDirectMessage, serializeGameAction, type GameActionType } from '@ac/network';
import { CombatMode } from '@ac/shared';
import { agentHostCast } from '../../packages/renderer/src/agent/agentHostCast.js';
import { createHostAttack } from '../../packages/renderer/src/agent/hostAttack.js';
import type { AgentHost } from '../../packages/renderer/src/agent/AgentApi.js';
import { AttackRequestController, type AttackHeightName } from '../../packages/renderer/src/controllers/AttackRequest.js';
import { AutoPlayController, type AutoPlayDeps } from '../../packages/renderer/src/dreamweave/autoplay/controller.js';
import { autoPlayBlock, createRynthWorld, serverDialog, type RynthWorld } from '../../packages/renderer/src/dreamweave/rynthlink/controller.js';
import { createRynthRuntime, type RynthRuntime } from '../../packages/renderer/src/dreamweave/rynthlink/runtime.js';
import { createRynthSelection } from '../../packages/renderer/src/dreamweave/rynthlink/selection.js';
import { createRynthHub } from '../../packages/renderer/src/dreamweave/rynthlink/tap.js';
import type { RynthWindows } from '../../packages/renderer/src/dreamweave/rynthlink/windows/rynthWindows.js';
import type { ChatSender } from '../../packages/renderer/src/dreamweave/ui/chatTextLayer.js';
import { bindHeldInputRelease } from '../../packages/renderer/src/input/HeldInputRelease.js';
import type { PlacementResult } from '../../packages/renderer/src/inventory/ItemHolderPlacement.js';
import { watchReleaseOutside } from '../../packages/renderer/src/ui/releaseOutside.js';
import { CameraController } from '../../packages/renderer/src/scene/CameraController.js';
import { FakeHost } from './agentFake.js';
import { FakeRynth } from './fakeRynth.js';

export const ME = 0x50000001;
export const RAT = 0x80001175;
export const BAT = 0x80001176;
export const CHEST = 0x80002000;
/** A frame of the rig's loop, ms. */
export const STEP = 20;

export const words = (...values: number[]): Uint8Array => {
  const w = new BinaryWriter(values.length * 4);
  for (const v of values) w.writeUInt32(v);
  return w.toBuffer();
};

/** An attack's payload: target, height (medium), power. */
export function attackPayload(target: number, power = 0.8): Uint8Array {
  const out = new Uint8Array(12);
  const v = new DataView(out.buffer);
  v.setUint32(0, target, true);
  v.setUint32(4, 2, true);
  v.setFloat32(8, power, true);
  return out;
}

/** A CharacterList as the server writes it (ACE GameMessageCharacterList). */
export function charList(account: string): Uint8Array {
  const out: number[] = [];
  const u32 = (n: number): void => { out.push(n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff); };
  const str = (t: string): void => {
    out.push(t.length & 0xff, t.length >> 8);
    for (let i = 0; i < t.length; i++) out.push(t.charCodeAt(i));
    for (let i = 2 + t.length; i % 4 !== 0; i++) out.push(0);
  };
  u32(0xf658); u32(0); u32(1); u32(ME); str('Ann'); u32(0); u32(0); u32(11); str(account); u32(1); u32(1);
  return Uint8Array.from(out);
}

export interface ChatLine { text: string; color: string; type: number; sender: ChatSender | null }

/** `windows`: Rynth's own windows, given the rig's clock; none, as with their switch off, when not given. */
export function rynthWorldRig(makeWindows?: (now: () => number) => RynthWindows) {
  const at = { t: 1000 };
  const windows = makeWindows?.(() => at.t) ?? null;
  const state = {
    inWorld: false, teleporting: false, zone: 'outside' as 'unknown' | 'outside' | 'inside', dead: false, selected: 0,
    vendorOpen: false, hostBuilds: 0, poseX: 10, cell: 0xa9b40019,
    /** A Fight's loadout gather never answers; otherwise it fails at once, which a Nav-only run passes over. */
    gatherHangs: false,
    patrolPoints: [] as string[],
    /** An armed "use item on..." (main.ts pendingUseWithTargetGuid), and the health target the client asked for. */
    armed: 0, healthQueried: 0,
    /** Auto Target, the last attacker and the nearest compass item, as the attack controller reads them. */
    autoTarget: false, lastAttacker: 0, compass: 0,
    /** The chat panel throws. */
    chatThrows: false,
    /** The server's switch, as main.ts reads it from the connector. */
    serverAllows: (): boolean => true,
  };
  const chat: ChatLine[] = [];
  const logs: string[] = [];
  /** Game action types that reached the wire, in order. */
  const sent: number[] = [];
  /** The creature of each QueryHealth that reached the wire. */
  const healthAsked: number[] = [];
  const calls: unknown[][] = [];
  const timers: Array<{ at: number; fn: () => void }> = [];
  const intervals = new Set<() => void>();

  const connection = new ClientConnection('ws://fake');
  connection.sendMessage = (bytes: Uint8Array) => {
    const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    sent.push(v.getUint32(8, true));
    if (v.getUint32(8, true) === 0x01bf) healthAsked.push(v.getUint32(12, true));
  };
  const hub = createRynthHub({ now: () => at.t, log: (l) => logs.push(l) });
  const runtime: RynthRuntime = createRynthRuntime({
    tap: hub.tap,
    now: () => at.t,
    every: (fn) => { intervals.add(fn); return () => { intervals.delete(fn); }; },
    log: (l) => logs.push(l),
    windows,
  });
  hub.connect(connection, true);

  const sendGameAction = (type: GameActionType, payload: Uint8Array): boolean => {
    connection.sendMessage(serializeGameAction(1, type, payload), GameMessageGroup.SecureWeenieQueue);
    return true;
  };

  const host = new FakeHost();
  host.add({ guid: RAT, name: 'Rat', itemType: 0x10, objectDescFlags: 0x10 });
  host.add({ guid: BAT, name: 'Bat', itemType: 0x10, objectDescFlags: 0x10 });
  host.add({ guid: CHEST, name: 'Chest' });

  let stance = CombatMode.Melee;
  let slider = 1;
  let world: RynthWorld | null = null;
  /** main.ts selectGuid: the selection spends an armed use first (consumePendingUseWithTarget). */
  const selectRaw = (g: number): void => {
    if (state.armed) { sendGameAction(0x0035 as GameActionType, words(state.armed, g)); state.armed = 0; }
    state.selected = g;
  };
  const selection = createRynthSelection({
    armed: () => state.armed, setArmed: (g) => { state.armed = g; }, select: selectRaw, linked: () => !!world?.blocksAutoPlay(),
  });
  const attack = new AttackRequestController({
    now: () => at.t / 1000,
    getTarget: () => state.selected,
    isAttackable: (g) => !!host.isAttackable(g),
    inReadyPosition: () => true,
    combatMode: () => (stance === CombatMode.Melee ? 'melee' : null),
    currentStyle: () => 0,
    sliderPower: () => slider,
    autoRepeat: () => true,
    sendAttack: (_mode, target) => { calls.push(['swing', target]); sendGameAction(0x0008 as GameActionType, words(target)); },
    setPowerBarLevel: () => {},
    showError: (text) => { calls.push(['error', text]); },
    sendCancelAttack: () => { sendGameAction(0x01b7 as GameActionType, new Uint8Array(0)); },
    autoTarget: () => state.autoTarget,
    lastAttacker: () => state.lastAttacker,
    objectPresent: () => true,
    // As main.ts: selectTarget for the last attacker, selectGuid for the nearest item.
    selectObject: (g) => { if (g === 0) state.selected = 0; else selection.around(() => selectRaw(g)); },
    selectNextCompassItem: () => { if (state.compass) selection.host(state.compass); },
  });
  /** The client's mode change: main.ts runs onCombatModeSet on every one. */
  const changeMode = (m: CombatMode): void => { stance = m; sendGameAction(0x0053 as GameActionType, words(m)); attack.onCombatModeSet(); };
  const hostAttack = createHostAttack({
    inAttackStance: () => stance === CombatMode.Melee,
    autoEnterPlan: () => ({ sendAttack: true, mode: CombatMode.Melee }),
    changeCombatMode: (m) => changeMode(m),
    busy: () => !!world?.attackKeyHeld(),
    swing: (guid, power, height: AttackHeightName) => {
      if (state.selected !== guid) { selection.host(guid); attack.onSelectionChanged(guid); }
      attack.setRequestedAttackHeight(height);
      attack.startAttackRequest();
      attack.endAttackRequest(height, power);
      world?.swung();
    },
    setSliderPower: (p) => { slider = p; },
    requestPending: () => attack.attackChainPending(),
    now: () => at.t,
    schedule: (fn, ms) => { timers.push({ at: at.t + ms, fn }); },
  });
  host.attack = (g, p, h) => hostAttack.attack(g, p, h as AttackHeightName);
  host.attackPending = () => hostAttack.pending();
  host.cancelAttack = () => { sendGameAction(0x01b7 as GameActionType, new Uint8Array(0)); };
  let charging = false;
  // The fake declares its jump members as getters, so they are defined over, not assigned.
  const jumpState: AgentHost['jumpState'] = (now) => { calls.push(['jumpState', now]); return { charging, standing: false, power: 0, airborne: false, body: { x: 0, y: 0, z: 0 }, launch: null, touchdown: null, chargeEnd: null }; };
  const cancelJumpCharge = (): void => { calls.push(['cancelJumpCharge']); charging = false; };
  Object.defineProperties(host, { jumpState: { value: jumpState }, cancelJumpCharge: { value: cancelJumpCharge } });
  host.cast = agentHostCast({
    knownSpell: () => true, mode: () => CombatMode.Magic, selfGuid: () => ME, select: selection.host,
    selectedId: () => state.selected, prime: () => {}, press: (spell) => { calls.push(['cast', spell, state.selected]); sendGameAction(0x004a as GameActionType, words(state.selected, spell)); },
  });
  host.setCombatMode = (m) => { changeMode(m === 'melee' ? CombatMode.Melee : CombatMode.NonCombat); };
  const agentHost: AgentHost = host;

  const camera = new CameraController();
  let autoStops = 0;
  const autoSaid: string[] = [];
  const routine = {
    start: () => ({ ok: true }), stop: () => { autoStops++; }, setHold: () => {}, forgetMacroAttack: () => {},
    status: () => ({}), skipped: () => null, onLifecycle: null, onReport: null,
  };
  const autoPlay = new AutoPlayController({
    startRuntime: () => {},
    routine: () => routine as unknown as ReturnType<AutoPlayDeps['routine']>,
    loadout: () => (state.gatherHangs ? new Promise<never>(() => {}) : Promise.reject(new Error('no loadout'))),
    threadState: () => state.zone,
    engage: () => true,
    engageRangeM: () => 8,
    say: (line) => autoSaid.push(line),
    blocked: () => autoPlayBlock(world),
    patrolPlan: async () => ({ route: { points: state.patrolPoints } as never, hold: null }),
    now: () => at.t,
  });

  const builtWorld = createRynthWorld({
    now: () => at.t,
    inWorld: () => state.inWorld,
    teleporting: () => state.teleporting,
    zone: () => state.zone,
    serverAllows: () => state.serverAllows(),
    dead: () => state.dead,
    camera,
    poseFrame: () => (state.inWorld ? { cellId: state.cell, x: state.poseX, y: 20, z: 94 } : null),
    onGround: () => true,
    selectedId: () => state.selected,
    select: (g) => { calls.push(['select', g]); selection.rynth(g); },
    healthQueried: () => state.healthQueried,
    clearSelection: () => { calls.push(['clearSelection']); state.selected = 0; },
    host: () => {
      state.hostBuilds++;
      return { agentHost, prime: () => { calls.push(['prime']); }, agentHostAttack: hostAttack };
    },
    attackRequest: () => attack,
    sendGameAction,
    inventoryBusy: () => false,
    place: (item: number, r: PlacementResult) => { calls.push(['place', item, r.kind]); return true; },
    releaseGroundObject: () => { calls.push(['releaseGroundObject']); },
    vendorOpen: () => state.vendorOpen,
    vendorGuid: () => CHEST,
    autoPlay: () => autoPlay,
    chatLine: (text, color, type, sender) => {
      if (state.chatThrows) throw new TypeError('secret game text');
      chat.push({ text, color, type, sender });
    },
    windows,
    route: runtime.route,
    log: (l) => logs.push(l),
  });
  world = builtWorld;
  camera.onMovementEvent = () => builtWorld.noteSource(camera.recentMovementEventSources.at(-1)!);

  /** main.ts: the held input release (focus lost) and the attack button's release outside it. */
  const focus = { window: new EventTarget(), document: Object.assign(new EventTarget(), { visibilityState: 'visible' }) };
  bindHeldInputRelease(focus, () => builtWorld.abandonHeldAttack());
  const pointer = new EventTarget();
  const button = { inside: false, contains: (): boolean => button.inside };

  const rynth = new FakeRynth();
  /** The server sends a message: the connection's own dispatch. */
  const arrive = (bytes: Uint8Array): void => (connection as unknown as { processMessage(b: Uint8Array): void }).processMessage(bytes);

  /** The yes / no dialog the client has on screen, as main.ts wires a server confirmation. */
  const dialogs = { plate: null as object | null, answers: [] as boolean[] };
  const confirm = (type: number, context: number): void => {
    const respond = (yes: boolean): void => {
      builtWorld.confirmationClosed();
      dialogs.answers.push(yes);
      sendGameAction(0x0275 as GameActionType, words(type, context, yes ? 1 : 0));
    };
    dialogs.plate = {};
    builtWorld.confirmationOpened(type, context, serverDialog(() => dialogs.plate, () => { dialogs.plate = null; }, respond));
  };

  const rig = {
    at, state, chat, logs, sent, healthAsked, calls, intervals, connection, hub, runtime, world: builtWorld, host, attack, hostAttack,
    camera, rynth, arrive, autoPlay, autoSaid, dialogs, confirm, sendGameAction, selection, focus,
    /** The attack key held down by the player, as main.ts wires it. */
    pressAttack(target: number): void {
      builtWorld.playerAttacked();
      if (state.selected !== target) { selectRaw(target); attack.onSelectionChanged(target); }
      attack.setRequestedAttackHeight('medium');
    },
    /** The HUD's attack button pressed; GameUI watches for a release outside it. */
    pressAttackButton(target: number): void {
      rig.pressAttack(target);
      watchReleaseOutside(pointer, button, () => builtWorld.abandonHeldAttack());
    },
    /** The mouse button comes up, on the attack button (its click then releases) or off it. */
    mouseUp(onButton: boolean): void {
      button.inside = onButton;
      pointer.dispatchEvent(Object.assign(new Event('mouseup'), { button: 0 }));
      if (onButton) rig.releaseAttack();
    },
    releaseAttack(): void { builtWorld.playerAttacked(); attack.endAttackRequest('medium'); },
    autoStops: () => autoStops,
    setStance: (mode: CombatMode) => { stance = mode; },
    setCharging: (on: boolean) => { charging = on; },
    /** The lines said so far. */
    lines: (): string[] => chat.map((c) => c.text),
    /** The character list arrives: character select. */
    login: (account = 'alpha'): void => arrive(charList(account)),
    /** The server's PlayerCreate: the character is in the world. */
    enterWorld(): void {
      arrive(serializeDirectMessage(GameMessageOpcode.PlayerCreate, words(ME)));
      state.inWorld = true;
    },
    /** Rynth opens a link; `ack` answers its HELLO. */
    open(peer: FakeRynth = rynth): void { runtime.open(peer.transport, 'REDACTED'); },
    /** Character select, a link, the world bound, the world entered, one frame. */
    start(): void {
      rig.login();
      rig.open();
      rynth.ack();
      runtime.bindWorld(builtWorld);
      rig.enterWorld();
      rig.frame();
    },
    /** One frame of the game loop. */
    frame(): void {
      at.t += STEP;
      for (const due of timers.filter((x) => x.at <= at.t)) { timers.splice(timers.indexOf(due), 1); due.fn(); }
      attack.useTime();
      builtWorld.frame(at.t);
    },
    run(ms: number): void { for (const end = at.t + ms; at.t < end;) rig.frame(); },
    /** A tracked action from Rynth; its outcome as answered. */
    ask(type: number, payload: Uint8Array, id = 7, peer: FakeRynth = rynth): { status: number; code: number } | null {
      const before = peer.received.length;
      peer.sendAction(type, payload, id);
      const answer = peer.received.slice(before).find((r) => r.type === 0x0c && r.id === id);
      return answer ? { status: answer.status!, code: answer.code! } : null;
    },
    /** The keys the camera controller holds. */
    held: (): string[] => [...camera['keys'] as Set<string>].sort(),
  };
  return rig;
}

export type RynthWorldRig = ReturnType<typeof rynthWorldRig>;

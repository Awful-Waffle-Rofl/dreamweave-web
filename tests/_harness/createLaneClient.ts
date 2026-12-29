/**
 * createLaneClient - a client for the create waiting line's tests: real wire bytes through the real ClientConnection dispatch,
 * the real GatedEventQueue, ServerMessageHandler, ObjectBlobGate, PendingPlayScripts and ServerObjectManager, and the real
 * line (installCreateLane). What main.ts alone holds (the handler bodies, onSessionEvent's routing) is mirrored here, one for one:
 * each handler calls the manager method main.ts's does, and reads the table the same way (getObject, or the manager method).
 * The clock is fake: every created object costs `cost()` ms of it.
 */
import { ClientConnection, PhysicsTimestamp, type ConnectionEvent, type CreateObjectData, type GameMessage } from '@ac/network';
import { PhysicsState } from '@ac/shared';
import { makeSom } from './somFixture.js';
import { GatedEventQueue } from '../../packages/renderer/src/dat/streaming/PortalSpaceGate.js';
import { ServerMessageHandler } from '../../packages/renderer/src/network/ServerMessageHandler.js';
import { routeObjectSubject, PendingContainIds } from '../../packages/renderer/src/network/objectSubjectRouting.js';
import { createObjectBlobGate, gateObjectHandlers } from '../../packages/renderer/src/world/ObjectBlobGate.js';
import { PendingPlayScripts } from '../../packages/renderer/src/effects/PlayScriptResolve.js';
import { isSequenceNewer, type ServerObject } from '../../packages/renderer/src/world/ServerObjectManager.js';
import { attachOnItemCreate, heldItemsOf } from '../../packages/renderer/src/world/WieldAttach.js';
import { installCreateLane, wireCreateLane, type CreateLane } from '../../packages/renderer/src/dreamweave/net/createLane.js';
import { finishCreate, forgetWithoutWorldRecord, heldWithoutWorldRecord, type NonWorldObjects } from '../../packages/renderer/src/world/createBookkeeping.js';
import { NonWorldObjectRecords } from '../../packages/renderer/src/world/NonWorldObjectRecords.js';
import { FramePhaseTimer, PHASE } from '../../packages/renderer/src/telemetry/MainThreadCost.js';

export const ME = 0x5000000a;
export const CELL = 0x01010001;

// ── Wire bytes ──────────────────────────────────────────────────

export class Bytes {
  private readonly b: number[] = [];
  u8(v: number): this { this.b.push(v & 0xff); return this; }
  u16(v: number): this { return this.u8(v).u8(v >>> 8); }
  u32(v: number): this { return this.u16(v & 0xffff).u16(v >>> 16); }
  f32(v: number): this { const f = new Uint8Array(4); new DataView(f.buffer).setFloat32(0, v, true); this.b.push(...f); return this; }
  /** u16 length, the characters, padded so both together take a multiple of 4 bytes. */
  str16(s: string): this {
    this.u16(s.length);
    for (const c of s) this.u8(c.charCodeAt(0));
    for (let n = 2 + s.length; n % 4 !== 0; n++) this.u8(0);
    return this;
  }
  align4(): this { while (this.b.length % 4 !== 0) this.u8(0); return this; }
  done(): Uint8Array { return new Uint8Array(this.b); }
}

export interface CreateSpec {
  guid: number;
  instance?: number;
  name?: string;
  itemType?: number;
  /** World x inside the landblock; undefined: no Position block. */
  x?: number;
  parent?: number;
  parentLocation?: number;
  container?: number;
  wielder?: number;
  missile?: boolean;
}

function createBody(w: Bytes, s: CreateSpec): void {
  const hasPos = s.x !== undefined;
  w.u32(s.guid).u8(0x11).u8(0).u8(0).u8(0);
  w.u32(0x000001 | (hasPos ? 0x008000 : 0) | (s.parent ? 0x000020 : 0));
  w.u32(s.missile ? PhysicsState.Missile : 0);
  if (hasPos) w.u32(CELL).f32(s.x!).f32(12).f32(0).f32(1).f32(0).f32(0).f32(0);
  w.u32(0x02000181); // CSetup
  if (s.parent) w.u32(s.parent).u32(s.parentLocation ?? 1);
  const stamps = new Array<number>(9).fill(1);
  stamps[PhysicsTimestamp.Instance] = s.instance ?? 1;
  for (const t of stamps) w.u16(t);
  w.align4();
  w.u32((s.container ? 0x4000 : 0) | (s.wielder ? 0x8000 : 0));
  w.str16(s.name ?? `obj${s.guid.toString(16)}`);
  w.u16(1).u16(2); // weenie class, icon (packed, short form)
  w.u32(s.itemType ?? 0x10).u32(0);
  w.align4();
  if (s.container) w.u32(s.container);
  if (s.wielder) w.u32(s.wielder);
  w.align4();
}

const message = (opcode: number, body: (w: Bytes) => void): Uint8Array => { const w = new Bytes(); w.u32(opcode); body(w); return w.done(); };

export const wire = {
  create: (s: CreateSpec) => message(0xf745, (w) => createBody(w, s)),
  updateObject: (s: CreateSpec) => message(0xf7db, (w) => createBody(w, s)),
  remove: (guid: number, instance = 1) => message(0xf747, (w) => w.u32(guid).u16(instance).u16(0)),
  position: (guid: number, x: number, seq: number, instance = 1) => message(0xf748, (w) => w.u32(guid).u32(0).u32(CELL).f32(x).f32(20).f32(0).f32(1).f32(0).f32(0).f32(0).u16(instance).u16(seq).u16(1).u16(0)),
  motion: (guid: number, instance = 1) => message(0xf74c, (w) => { w.u32(guid).u16(instance); for (let i = 0; i < 4; i++) w.u32(0); }),
  setState: (guid: number, state: number, seq: number, instance = 1) => message(0xf74b, (w) => w.u32(guid).u32(state).u16(instance).u16(seq)),
  parent: (holder: number, item: number, instance = 1) => message(0xf749, (w) => w.u32(holder).u32(item).u32(1).u32(1).u16(instance).u16(2)),
  pickup: (guid: number, instance = 1) => message(0xf74a, (w) => w.u32(guid).u16(instance).u16(3)),
  appearance: (guid: number, seq: number, instance = 1) => message(0xf625, (w) => w.u32(guid).u8(0x11).u8(0).u8(0).u8(0).u16(instance).u16(seq)),
  /** PublicUpdatePropertyInt: a one-byte sequence BEFORE the guid. */
  propertyInt: (guid: number, key: number, value: number) => message(0x02ce, (w) => w.u8(1).u32(guid).u32(key).u32(value)),
  vital: (guid: number, current: number) => message(0x02e8, (w) => w.u8(1).u32(guid).u32(1).u32(10).u32(10).u32(0).u32(current)),
  teleport: () => message(0xf751, (w) => w.u16(1).u16(0)),
  logOff: () => message(0xf653, () => {}),
  /** The three feeds that list ids: one entry for `guid` (a delta). */
  questStatus: (guid: number) => message(0x44570004, (w) => w.u32(1).u8(1).u8(0).u16(1).u32(0).u16(6).u32(guid).u8(1).u8(0)),
  debuffs: (guid: number) => message(0x44570013, (w) => w.u32(1).u8(1).u8(0).u16(0).u32(1).u32(guid).u16(1).u32(1234).f32(60)),
  health: (guid: number, fraction: number) => message(0xf7b0, (w) => w.u32(ME).u32(1).u32(0x01c0).u32(guid).f32(fraction)),
  healthFeed: (guid: number, percent: number) => message(0x44570019, (w) => w.u32(1).u8(1).u8(0).u16(0).u32(1).u32(guid).u8(percent)),
  chat: () => message(0xf7e0, (w) => w.str16('hello').u32(0)),
};

// ── The client ──────────────────────────────────────────────────

export interface ClientOptions {
  lane: boolean;
  /** Fake ms one createObject takes. */
  cost?: () => number;
  inWorld?: () => boolean;
  /** Guids whose create throws. */
  throws?: Set<number>;
}

export function createClient(opts: ClientOptions) {
  const clock = { t: 1000 };
  const { som } = makeSom({ numParts: 1, playerGuid: ME, appearance: 'palette' });
  const pending = new PendingPlayScripts();
  const containIds = new PendingContainIds();
  const inventory = new Map<number, string>();
  const contained = new Map<number, number>();
  const nonWorld: NonWorldObjects = { created: new Set<number>(), records: new NonWorldObjectRecords(), inventoryHas: (guid) => inventory.has(guid) };
  const page = { covered: false, hidden: false };
  const attached = new Map<number, string>();
  const created: number[] = [];
  const errors: number[] = [];
  const atTeleport: number[][] = [];
  const sidePackGuids: number[] = [ME];
  let lane: CreateLane | null = null;

  const attach = (holder: number, item: number, location: number): void => {
    if (som.getObject(holder) && som.getObject(item)) attached.set(item, `${holder}:${location}`);
  };
  const detach = (guid: number): void => {
    attached.delete(guid);
    for (const [item, at] of attached) if (at.startsWith(`${guid}:`)) attached.delete(item);
  };

  /** main.ts handleObjectCreateOrUpdate. */
  const handleCreate = (data: CreateObjectData, isUpdate: boolean): void => {
    if (data.physicsParentId
      && gate.deferUntilKnown(data.physicsParentId, () => handleCreate(data, isUpdate))) return;
    handleCreateInner(data, isUpdate);
    finishCreate(nonWorld, data, ME, !!som.getObject(data.guid), pending, clock.t);
  };
  const handleCreateInner = (data: CreateObjectData, isUpdate: boolean): void => {
    data = containIds.resolve(data);
    const route = routeObjectSubject(data, ME, sidePackGuids);
    if (route === 'self') return;
    if (route === 'own-inventory') {
      inventory.set(data.guid, data.name);
      if (isUpdate) som.deleteObject(data.guid, 'own-inventory');
      return;
    }
    if (data.containerId) { contained.set(data.guid, data.containerId); return; }
    if (opts.throws?.has(data.guid)) throw new Error(`boom ${data.guid.toString(16)}`);
    clock.t += opts.cost?.() ?? 1;
    const obj = som.createObject(data, isUpdate);
    if (!obj) return;
    created.push(data.guid);
    const item = attachOnItemCreate(data, ME);
    if (item) attach(item.holder, data.guid, item.location);
    else for (const h of heldItemsOf(obj.guid, som.getAllObjects().values())) attach(obj.guid, h.item, h.location);
  };

  const gate = createObjectBlobGate({
    queue: pending,
    worldInstance: (guid) => { const o = som.getObject(guid); return o ? o.instanceSequence : null; },
    knownWithoutWorldRecord: (guid) => guid === ME || heldWithoutWorldRecord(nonWorld, guid),
    isNewer: isSequenceNewer,
    now: () => clock.t,
    reviveReleased: (guid, seq) => som.reviveReleased(guid, (rec) => handleCreate(rec, false), seq),
    forgetReleased: (guid, seq) => som.forgetReleased(guid, seq),
  });

  lane = installCreateLane(som, {
    run: (data) => handleCreate(data, false),
    playerGuid: () => ME,
    sidePackGuids,
    inWorld: opts.inWorld ?? (() => true),
    knownElsewhere: (guid) => heldWithoutWorldRecord(nonWorld, guid) || containIds.has(guid),
    hasParkedMessages: (guid) => pending.has(guid),
    now: () => clock.t,
    onError: (_e, data) => { errors.push(data.guid); },
  }, opts.lane);

  const handler = new ServerMessageHandler();
  handler.setHandlers(gateObjectHandlers({
    onObjectCreate: (data) => { if (lane) lane.create(data); else handleCreate(data, false); },
    onObjectUpdate: (data) => handleCreate(data, true),
    onObjectDelete: (d) => { detach(d.guid); som.deleteObject(d.guid); inventory.delete(d.guid); contained.delete(d.guid); forgetWithoutWorldRecord(nonWorld, d.guid); },
    onUpdatePosition: (d) => som.updatePosition(d),
    onMovementEvent: (d) => som.handleMovementEvent(d),
    onSetState: (d) => som.setPhysicsState(d.guid, d.physicsState, d.stateSequence),
    onObjDescEvent: (d) => som.updateAppearance(d),
    onPickupEvent: (d) => { detach(d.guid); som.deleteObject(d.guid, 'pickup'); },
    onVectorUpdate: () => {},
    onParentEvent: (d) => {
      const o = som.getObject(d.wieldedGuid);
      if (!o) return;
      o.wielderId = d.creatureGuid;
      o.parentLocation = d.parentLocation;
      o.outOfWorld = true;
      attach(d.creatureGuid, d.wieldedGuid, d.parentLocation);
    },
    onPublicUpdatePropertyInt: (d) => { const o = som.getObject(d.guid); if (o && d.key === 19) o.value = d.value as number; },
    // main.ts calls the manager method, which reads its own table: only the naming rule covers a waiting object here.
    onPublicUpdateVital: (d) => som.applyPublicVital(d.guid, d.attribute, d.currentValue, d.baseValue),
    // A reader of the enumeration (the radar's shape): no lookup by id, so only the naming rule covers it.
    onUpdateHealth: (d) => { const o = som.getAllObjects().get(d.guid); if (o) o.staminaCurrent = Math.round(d.healthFraction * 100); },
    onCharacterLogOff: () => { hooks.worldEnded(); },
    onPlayerTeleport: () => { atTeleport.push([...som.getAllObjects().keys()].sort((a, b) => a - b)); },
  }, gate));

  const phases = new FramePhaseTimer(() => clock.t);
  // The same call sites main.ts uses (wireCreateLane).
  const hooks = wireCreateLane({ lane: () => lane, covered: () => page.covered, hidden: () => page.hidden, markPhase: () => phases.mark(PHASE.creates) });

  /** main.ts onSessionEvent. */
  const onSessionEvent = (event: ConnectionEvent): void => {
    hooks.sessionEvent(event);
    if (event.type === 'gameEvent') handler.handleMessage(event.data as GameMessage);
    else if (event.type === 'message' && (event.data as GameMessage).type !== 'event') handler.handleMessage(event.data as GameMessage);
  };

  let hold: Promise<void> | null = null;
  let releaseHold: (() => void) | null = null;
  const queue: GatedEventQueue<ConnectionEvent> = new GatedEventQueue<ConnectionEvent>({
    dispatch: onSessionEvent,
    passThrough: (e) => { if (e.type === 'disconnected') { queue.clear(); return true; } return false; },
    gateFor: () => hold,
  });
  const connection = new ClientConnection('ws://fake');
  connection.on(queue.push);

  const receive = (bytes: Uint8Array): void => {
    (connection as unknown as { processMessage(d: Uint8Array): void }).processMessage(bytes);
  };

  return {
    som, clock, pending, inventory, contained, attached, created, errors, atTeleport, queue,
    get lane() { return lane; },
    receive,
    hooks, phases, nonWorld,
    /** A socket drop, as the connection reports it. */
    disconnect: () => queue.push({ type: 'disconnected' }),
    /** The session gate holds from the next event; call the returned function to release it. */
    holdGate(): () => Promise<void> {
      hold = new Promise<void>((resolve) => { releaseHold = resolve; });
      return async () => {
        hold = null;
        releaseHold!();
        for (let i = 0; i < 10; i++) await Promise.resolve();
      };
    },
    /** One frameStep: its phase timer begins, the line's hook runs, and the next phase ('nav') closes. */
    frame: (covered = false, hidden = false): void => {
      page.covered = covered;
      page.hidden = hidden;
      phases.begin();
      hooks.frame();
      phases.mark(PHASE.nav);
    },
  };
}

export type Client = ReturnType<typeof createClient>;

/** What an object looks like to the game (no clock readings). */
export function objectState(c: Client, o: ServerObject): string {
  return JSON.stringify([
    o.guid, o.name, o.instanceSequence, o.physicsState, o.value, o.healthCurrent, o.healthMax, o.staminaCurrent,
    o.wielderId, o.parentLocation, o.outOfWorld, o.serverPlace, c.attached.get(o.guid) ?? null,
  ]);
}

export function worldState(c: Client): string[] {
  return [...c.som.getAllObjects().values()].sort((a, b) => a.guid - b.guid).map((o) => objectState(c, o));
}

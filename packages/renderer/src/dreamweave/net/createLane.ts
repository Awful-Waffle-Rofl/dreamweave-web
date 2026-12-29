/**
 * DreamWeave perf (arrival smoothing): a short waiting line for the creation of new world objects, so a burst of CreateObjects no longer
 * fills one frame. Switch `?createlane=0` (dreamweave/perf/perfSwitch.ts); off, nothing here is built and main.ts creates at once.
 *
 * What waits (mayWaitInLine): only a NEW object that will stand in the world. Never the player, own inventory, contained items, an object
 * the client already knows, or a missile in flight.
 *
 * Drain: in arrival order, by time. One budget per frame window (frame() to frame()): 6 ms while the world is visible, 24 ms while the
 * portal tunnel covers it, no limit on a hidden tab; at least one per frame; a create runs at once while the line is empty and budget
 * remains, so a lone arrival behaves as before. A create that has waited 500 ms runs whatever the budget.
 *
 * Network order: nothing else is delayed. Before a server message is handled, every waiting object it names is created
 * (beforeEvent). "Names" is decided on the raw payload, not per parsed message: the waiting ids are searched for at every byte offset. That
 * covers every opcode, including the ones the side feeds (quest status, combat overlay, nav, pins...) parse for themselves before
 * ServerMessageHandler does, and ids behind a one-byte sequence. A chance match only creates an object early. The two creates are the
 * exception and use their parsed or leading id: a CreateObject or UpdateObject counts its own id only (a held item names its holder in the
 * payload, and matching that would undo the spreading). On top of that, a holder comes before its held item, and a rebuild of a holder
 * comes after the items waiting on it.
 *
 * Local code that looks an id up without a message goes through ServerObjectManager.getObject, which asks need(): a waiting object is
 * created on the spot, never reported as absent. Enumerations (getAllObjects) do not list it until it is created, the same as a create
 * that has not arrived yet.
 */
import { GameMessageOpcode, type CreateObjectData } from '@ac/network';
import { PhysicsState } from '@ac/shared';
import { routeObjectSubject } from '../../network/objectSubjectRouting.js';
import { createLaneOn } from '../perf/perfSwitch.js';

/** Time spent creating per frame while the world is drawn, ms (tuned by measurement). */
export const CREATE_LANE_VISIBLE_BUDGET_MS = 6;
/** The same while the portal tunnel covers the world, ms (tuned by measurement). */
export const CREATE_LANE_COVERED_BUDGET_MS = 24;
/** A create that has waited this long runs whatever the budget, ms. */
export const CREATE_LANE_MAX_WAIT_MS = 500;

export interface CreateLaneDeps {
  /** Create the object (main.ts: handleObjectCreateOrUpdate(data, false)). */
  run(data: CreateObjectData): void;
  playerGuid(): number | null;
  /** The player's side packs (read at each create; main.ts mutates the one array). */
  sidePackGuids: readonly number[];
  /** A world session is running (its frames drain the line). */
  inWorld(): boolean;
  /** The client knows the object without a world record: our pack, an open container's contents, a ContainId ahead of its create. */
  knownElsewhere(guid: number): boolean;
  /**
   * Messages are already parked for this guid (the blob gate's queue): a ParentEvent or a delete that beat the create, or the
   * create of a held item that beat its holder's. The create replays them, so it runs at once: waiting, it would leave a held item
   * absent under an id no later message pairs with its holder.
   */
  hasParkedMessages(guid: number): boolean;
  now?(): number;
  onError?(error: unknown, data: CreateObjectData): void;
}

/** The slice of ServerObjectManager the line uses. */
export interface CreateLaneObjects {
  getAllObjects(): { has(guid: number): boolean };
  createWaiting: ((guid: number) => boolean) | null;
}

/** Whether this CreateObject may wait in the line. */
export function mayWaitInLine(
  data: CreateObjectData,
  deps: Pick<CreateLaneDeps, 'playerGuid' | 'sidePackGuids' | 'inWorld' | 'knownElsewhere' | 'hasParkedMessages'>,
  inWorldTable: boolean,
): boolean {
  if (!deps.inWorld() || inWorldTable) return false;
  const me = deps.playerGuid();
  if (data.guid === me || data.containerId) return false;
  if (routeObjectSubject(data, me, deps.sidePackGuids) !== 'world') return false;
  if (!data.position && !data.physicsParentId) return false;
  // Shown on our own figure, which never waits.
  if (me !== null && data.physicsParentId === me) return false;
  // A missile flies from the moment it is made: held back, it would fly late.
  if ((data.physicsState & PhysicsState.Missile) !== 0) return false;
  return !deps.knownElsewhere(data.guid) && !deps.hasParkedMessages(data.guid);
}

interface Waiting {
  guid: number;
  /** The holder of a held item (PhysicsDesc parent, else wielder), 0 for none. */
  holder: number;
  data: CreateObjectData;
  at: number;
  order: number;
  done: boolean;
}

export class CreateLane {
  /** Arrival order; `head` skips the ones already run. */
  private readonly line: Waiting[] = [];
  private head = 0;
  private readonly byGuid = new Map<number, Waiting>();
  private readonly byHolder = new Map<number, Waiting[]>();
  private budget = CREATE_LANE_VISIBLE_BUDGET_MS;
  private spent = 0;
  private depth = 0;
  private order = 0;
  private readonly now: () => number;

  constructor(private readonly deps: CreateLaneDeps, private readonly objects: CreateLaneObjects) {
    this.now = deps.now ?? (() => performance.now());
  }

  /** How many creates are waiting. */
  get size(): number { return this.byGuid.size; }

  isWaiting(guid: number): boolean { return this.byGuid.has(guid >>> 0); }

  /** A CreateObject arrived: run it now, or put it in the line. */
  create(data: CreateObjectData): void {
    const guid = data.guid >>> 0;
    // A repeated create rebuilds its object, and the rebuild lets go of held items: the first create, and the items waiting on
    // it, come before.
    if (this.byGuid.has(guid) || this.objects.getAllObjects().has(guid)) this.runNamed(guid);
    const holder = (data.physicsParentId || data.wielderId || 0) >>> 0;
    if (!mayWaitInLine(data, this.deps, this.objects.getAllObjects().has(guid))) {
      // A held item comes after its holder.
      const h = holder ? this.byGuid.get(holder) : undefined;
      if (h) this.runWaiting(h);
      this.deps.run(data);
      return;
    }
    if (this.byGuid.size === 0 && this.spent < this.budget) {
      this.timed(data, false);
      return;
    }
    const e: Waiting = { guid, holder, data, at: this.now(), order: this.order++, done: false };
    this.line.push(e);
    this.byGuid.set(guid, e);
    if (holder) {
      const held = this.byHolder.get(holder);
      if (held) held.push(e);
      else this.byHolder.set(holder, [e]);
    }
  }

  /** Call before a connection event is handled (main.ts onSessionEvent): creates whatever the message names. */
  beforeEvent(event: { type: string; data?: unknown }): void {
    if (event.type === 'disconnected') { this.clear(); return; }
    if (this.byGuid.size === 0) return;
    if (event.type !== 'message' && event.type !== 'gameEvent') return;
    const msg = event.data as { type?: string; opcode?: number; payload?: Uint8Array } | undefined;
    const b = msg?.payload;
    if (!msg || !b) return;
    if (msg.type === 'direct') {
      // create() handles a CreateObject's own id and holder.
      if (msg.opcode === GameMessageOpcode.ObjectCreate) return;
      // UpdateObject rebuilds its subject: its own waiting create first, and any item waiting on it (a rebuild lets go of held items).
      if (msg.opcode === GameMessageOpcode.UpdateObject) {
        if (b.length >= 4) this.runNamed(u32At(b, 0));
        return;
      }
      // A teleport: everything that arrived before it is created before it, as without the line.
      if (msg.opcode === GameMessageOpcode.PlayerTeleport) { this.flush(); return; }
    }
    this.createNamed(b);
  }

  /** A by-id lookup missed (ServerObjectManager.getObject): create the object now if it waits. */
  need(guid: number): boolean {
    const e = this.byGuid.get(guid >>> 0);
    if (!e) return false;
    this.runWaiting(e);
    return true;
  }

  /** Once per frameStep: a new budget window, then drain. */
  frame(covered: boolean, hidden: boolean): void {
    this.budget = hidden ? Number.POSITIVE_INFINITY : covered ? CREATE_LANE_COVERED_BUDGET_MS : CREATE_LANE_VISIBLE_BUDGET_MS;
    this.spent = 0;
    if (this.byGuid.size === 0) return;
    // Overdue is judged at the frame's start: judged as the drain goes, a long queue would all turn overdue inside one frame.
    const started = this.now();
    let ran = 0;
    for (let e = this.peek(); e !== undefined; e = this.peek()) {
      if (ran > 0 && this.spent >= this.budget && started - e.at < CREATE_LANE_MAX_WAIT_MS) break;
      this.runWaiting(e);
      ran++;
    }
  }

  /** Create everything waiting, in arrival order. */
  flush(): void {
    for (let e = this.peek(); e !== undefined; e = this.peek()) this.runWaiting(e);
  }

  /** The session or world ended: drop the line without creating anything. */
  clear(): void {
    for (const e of this.line) e.done = true;
    this.line.length = 0;
    this.head = 0;
    this.byGuid.clear();
    this.byHolder.clear();
    this.spent = 0;
  }

  /** One named id: its waiting create, and the waiting items it holds, in arrival order. */
  private runNamed(guid: number): void {
    const named = this.byGuid.get(guid);
    const held = this.byHolder.get(guid);
    if (!named && !held) return;
    const hits = held ? [...held] : [];
    if (named) hits.push(named);
    this.runInOrder(hits);
  }

  private runInOrder(hits: Waiting[]): void {
    hits.sort((x, y) => x.order - y.order);
    for (const e of hits) this.runWaiting(e);
  }

  /** The waiting objects this payload names, and the waiting items held by anything it names, created in arrival order. */
  private createNamed(b: Uint8Array): void {
    let hits: Waiting[] | null = null;
    let v = 0;
    for (let i = 0; i < b.length; i++) {
      v = ((v >>> 8) | (b[i] << 24)) >>> 0; // the little-endian u32 ending at i
      if (i < 3) continue;
      const named = this.byGuid.get(v);
      if (named) (hits ??= []).push(named);
      const held = this.byHolder.get(v);
      if (held) (hits ??= []).push(...held);
    }
    if (hits) this.runInOrder(hits);
  }

  private peek(): Waiting | undefined {
    while (this.head < this.line.length && this.line[this.head].done) this.head++;
    if (this.head === this.line.length) {
      this.line.length = 0;
      this.head = 0;
      return undefined;
    }
    if (this.head > 256 && this.head * 2 > this.line.length) {
      this.line.splice(0, this.head);
      this.head = 0;
    }
    return this.line[this.head];
  }

  private runWaiting(e: Waiting): void {
    if (e.done) return;
    e.done = true;
    this.byGuid.delete(e.guid);
    if (e.holder) {
      const held = this.byHolder.get(e.holder);
      if (held) {
        held.splice(held.indexOf(e), 1);
        if (held.length === 0) this.byHolder.delete(e.holder);
      }
      const h = this.byGuid.get(e.holder);
      if (h) this.runWaiting(h);
    }
    this.timed(e.data, true);
    if (this.byGuid.size === 0) this.peek(); // empties the array
  }

  /** Run one create and charge it to this window (a create nested in another is already inside its time). */
  private timed(data: CreateObjectData, contain: boolean): void {
    const outer = this.depth++ === 0;
    const t0 = outer ? this.now() : 0;
    try {
      this.deps.run(data);
    } catch (error) {
      if (!contain) throw error; // a create that never waited fails as it did without the line
      if (this.deps.onError) this.deps.onError(error, data);
      else console.error(`[AC] create of 0x${(data.guid >>> 0).toString(16)} threw`, error);
    } finally {
      this.depth--;
      if (outer) this.spent += this.now() - t0;
    }
  }
}

function u32At(b: Uint8Array, i: number): number {
  return (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) >>> 0;
}

/** Build the line over the world's object table and hook its by-id lookups; null with the switch off. */
export function installCreateLane(
  objects: CreateLaneObjects,
  deps: CreateLaneDeps,
  enabled: boolean = createLaneOn(),
): CreateLane | null {
  if (!enabled) return null;
  const lane = new CreateLane(deps, objects);
  objects.createWaiting = (guid) => lane.need(guid);
  return lane;
}

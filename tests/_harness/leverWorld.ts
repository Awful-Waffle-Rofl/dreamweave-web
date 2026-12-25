/**
 * A scripted world for the lever-door tests (tools/playtest/lever-doors.ts): doors that open and shut on a fake clock, switches and plates that toggle them through a link
 * (ACE: a second activation through a link SHUTS an open door), and an agent that records every call it receives. No browser, no daemon, no server.
 *
 * The walk is scripted by `blocks`: a walk to a target (an object `#guid` or a plate point) answers "stopped at lever door D" while D is shut, which is what AgentApi.walkTo answers
 * when the only way on runs through a door no Use opens. Everything a test asserts on is in `calls`, in order.
 */
import type { LeverPoint } from '../../tools/playtest/lever-doors.ts';
import type { WalkStopReason } from '../../packages/renderer/src/agent/types.ts';

export interface FakeDoor { guid: number; name: string; open: boolean; openedAt: number; resetMs: number }

export interface FakeOpener {
  guid: number;
  kind: 'use' | 'walk';
  /** The doors a working of it toggles (the link). */
  toggles: number[];
  /** A plate's point (a walkToPoint that arrives steps on it), or where a switch stands (arriving there brings a hidden one into view). */
  at?: LeverPoint;
}

export type WalkAnswer = { ok: boolean; text: string; reason?: WalkStopReason };

export class LeverWorld {
  now = 0;
  doors = new Map<number, FakeDoor>();
  openers = new Map<number, FakeOpener>();
  /** What walking to `#hex` of a guid costs on the clock (ms); a plate point costs `pointMs`. Default 2 s. */
  walkMs = new Map<number, number>();
  pointMs = 2000;
  /** Per guid, the costs of its next walks in order (ms); once used up `walkMs` applies. */
  walkQueue = new Map<number, number[]>();
  /** target (`#hex`) -> doors that must be OPEN for the walk to get there; while one is shut the walk ends stuck there (lever-only). */
  blocks = new Map<string, number[]>();
  /** targets whose walk fails plain (no reason). */
  unreachable = new Set<string>();
  /** guids whose Use is refused. */
  useRefused = new Set<number>();
  /** doors that never swing when worked (a broken link). */
  deaf = new Set<number>();
  calls: string[] = [];
  /** Objects (openers, doors) not in the client's view: walkTo answers as AgentApi does, and a door's state reads unknown. */
  hidden = new Set<number>();
  /** The time limit each walkToPoint was given, in order. */
  pointLimits: Array<number | undefined> = [];
  /** Runs at the start of every walkTo (before its cost): lets a test change the world mid-walk (something else opens a door). */
  onWalk: (target: string, w: LeverWorld) => void = () => undefined;

  addDoor(guid: number, name: string, resetS = 30, open = false): FakeDoor {
    const d = { guid, name, open, openedAt: open ? 0 : -1, resetMs: resetS * 1000 };
    this.doors.set(guid, d);
    return d;
  }

  addOpener(o: FakeOpener): void { this.openers.set(o.guid, o); }

  /** A door's state now: an open door shuts by itself once its reset has passed. */
  isOpen(guid: number): boolean {
    const d = this.doors.get(guid);
    if (!d) return false;
    if (d.open && d.openedAt >= 0 && this.now - d.openedAt >= d.resetMs) d.open = false;
    return d.open;
  }

  private work(o: FakeOpener): void {
    for (const g of o.toggles) {
      const d = this.doors.get(g);
      if (!d || this.deaf.has(g)) continue;
      // The link toggles: a second working shuts an open door.
      if (this.isOpen(g)) d.open = false;
      else { d.open = true; d.openedAt = this.now; }
    }
  }

  private blockedBy(target: string): WalkStopReason | null {
    const shut = (this.blocks.get(target) ?? []).filter((g) => !this.isOpen(g));
    if (shut.length === 0) return null;
    return { kind: 'lever-only', doors: shut.map((g) => ({ guid: g, name: this.doors.get(g)?.name ?? '' })) };
  }

  walkTo = async (target: string): Promise<WalkAnswer> => {
    this.calls.push(`walk ${target}`);
    this.onWalk(target, this);
    const guid = target.startsWith('#') ? parseInt(target.slice(1), 16) : NaN;
    this.now += this.walkQueue.get(guid)?.shift() ?? this.walkMs.get(guid) ?? 2000;
    if (this.hidden.has(guid)) return { ok: false, text: `no object #${guid.toString(16)} in view (it died, left, or was never seen here; ac_observe lists what is)` };
    const reason = this.blockedBy(target);
    if (reason) return { ok: false, text: `stopped 12.0 m short: the doorway ahead has ${reason.doors[0].name} shut, and it won't open by hand`, reason };
    if (this.unreachable.has(target)) return { ok: false, text: 'stopped: no way there from here' };
    return { ok: true, text: 'arrived' };
  };

  walkToPoint = async (p: LeverPoint, within: number, timeoutMs?: number): Promise<WalkAnswer> => {
    this.pointLimits.push(timeoutMs);
    const key = `point ${p.cell} ${p.x} ${p.y} ${p.z}`;
    this.calls.push(`${key} within ${within}`);
    this.now += this.pointMs;
    const reason = this.blockedBy(key);
    if (reason) return { ok: false, text: `stopped short: ${reason.doors[0].name} shut`, reason };
    if (this.unreachable.has(key)) return { ok: false, text: 'stopped: no way there from here' };
    // Arriving brings what stands there into view, and steps on a plate.
    for (const o of this.openers.values()) {
      if (!o.at || o.at.cell !== p.cell || o.at.x !== p.x || o.at.y !== p.y || o.at.z !== p.z) continue;
      this.hidden.delete(o.guid);
      if (o.kind === 'walk') this.work(o);
    }
    return { ok: true, text: 'arrived' };
  };

  use = async (target: string): Promise<{ ok: boolean; text: string }> => {
    this.calls.push(`use ${target}`);
    const guid = parseInt(target.slice(1), 16);
    if (this.useRefused.has(guid)) return { ok: false, text: 'the switch will not move' };
    const o = this.openers.get(guid);
    if (o) this.work(o);
    return { ok: true, text: 'used' };
  };

  doorOpen = async (guid: number): Promise<boolean | null> => {
    this.calls.push(`state ${guid}`);
    return this.doors.has(guid) && !this.hidden.has(guid) ? this.isOpen(guid) : null;
  };

  inView = async (guid: number): Promise<boolean | null> => !this.hidden.has(guid);

  sleep = async (ms: number): Promise<void> => { this.now += ms; };

  /** The calls that move or act (no state reads), for asserting the path the lever step took. */
  get acts(): string[] { return this.calls.filter((c) => !c.startsWith('state ')); }
}

export const hex = (guid: number): string => `#${guid.toString(16)}`;

/**
 * RynthLink client: the actions Rynth asks for (design: "Actions Rynth asks for").
 * Every request gets exactly one outcome. "Accepted" means something was sent or is pending: Rynth counts on it to
 * know whether the character is busy, so a request is judged by what went out, not by what an operation returned.
 * Payloads are the protocol's "Action types" table (little-endian).
 */
import { WeenieError, attemptToOpenTradeNegotiations } from '@ac/shared';
import { GameActionType } from '@ac/network';
import type { AgentHost, AttackHeightName, CombatModeName } from '../../agent/AgentApi.js';
import { isGatedInventoryAction } from '../../inventory/InventoryRequests.js';
import type { PlacementResult } from '../../inventory/ItemHolderPlacement.js';
import { ERR_TOO_BUSY, RESULT, type ActionOutcome, type GateState, type RynthTap } from './contracts.js';
import { createRateWindow } from './rate.js';

/** More runs than this inside RATE_WINDOW_MS answer busy: the relay drops messages past 200 a second. */
export const MAX_RUNS_PER_WINDOW = 50;
export const RATE_WINDOW_MS = 1000;
/** No action on the list needs more (a salvage or a sale of two thousand items fits), and it goes to the server as sent. */
export const MAX_PAYLOAD_BYTES = 16 * 1024;

export interface ActionDeps {
  gate(): GateState;
  /** The tap's: game actions sent inside `fn` are Rynth's, and their types come back. */
  asRynth: RynthTap['asRynth'];
  host: Pick<AgentHost,
    | 'self' | 'object' | 'isAttackable' | 'isDying' | 'carriedGuids' | 'openContainer' | 'vendor' | 'busy'
    | 'attack' | 'attackPending' | 'cancelAttack' | 'cast' | 'useWithTarget' | 'setCombatMode' | 'combatModeRefusal'
    | 'appraise' | 'give' | 'drop' | 'wieldAt' | 'salvage' | 'tradeAction'>;
  /** main.ts sendGameAction: false when nothing went out. It shows a red line for a gated action it refuses. */
  sendGameAction(type: GameActionType, payload: Uint8Array): boolean;
  /** main.ts agentPrimeMoveState. */
  prime(): void;
  /** True when gateInventoryRequestSend would refuse now, without its line: InventoryRequestTracker.refusal() !== null. */
  inventoryBusy(): boolean;
  /**
   * A swing still charging on the power bar (AttackRequestController: buildInProgress and not currentBuildIsAutomatic).
   * Nothing is sent until the bar is up, and host.attackPending() (attackChainPending) does not count it.
   */
  attackCharging(): boolean;
  /** The player holds an attack key (AttackRequestController.attackRequestInProgress): Rynth's attack is answered busy. */
  attackKeyHeld(): boolean;
  /**
   * Stop a swing not yet sent, which host.cancelAttack (the CancelAttack message alone) leaves running. main.ts wires
   * `attackRequest?.dropUnsent()` (the charging bar) plus createHostAttack's `cancel()` (the swing scheduled after a stance
   * change; PR 6 adds it to agent/hostAttack.ts).
   */
  stopSwing(): void;
  /** main.ts runPlacement. */
  place(itemId: number, r: PlacementResult): boolean;
  releaseGroundObject(): void;
  /** The player has just pressed a button in one of Rynth's own windows (windows/rynthWindows.ts). */
  playerActed(): boolean;
  /** The guid of the open vendor window, 0 for none. */
  openVendor(): number;
  /** The server's yes / no dialog now open. `answer` must send before it returns. */
  confirmation(): { type: number; context: number; answer(yes: boolean): void } | null;
  /** ms. */
  now(): number;
  /** The rate window of the whole link (rate.ts), when selections share it; else the table keeps its own. */
  admit?(): boolean;
  log(line: string): void;
}

/** Who you are and what you carry, read at most once a run: the host builds each answer afresh. */
interface Look {
  self(): ReturnType<AgentHost['self']>;
  carried(): Set<number>;
}

/** A parsed request. Parsing reads the payload only; every look at the client is inside `run` and `pending`. */
interface Plan {
  /** Objects the request names; one that does not exist refuses it. */
  objects?: number[];
  /** Action types that count as this request going out; the request's own when absent. */
  sends?: readonly number[];
  /** Do it. A returned outcome is the answer when nothing went out and nothing is pending. */
  run(look: Look): ActionOutcome | void;
  /** The operation left something to be sent later. `sent` is every game action type sent inside `run`. */
  pending?(sent: readonly number[]): boolean;
  accepted?(): void;
}

const accepted = (): ActionOutcome => ({ status: RESULT.accepted, code: 0 });
const tooBusy = (): ActionOutcome => ({ status: RESULT.busy, code: ERR_TOO_BUSY });
const refused = (code = 0): ActionOutcome => ({ status: RESULT.refused, code });

/** Bounds-checked little-endian reads; any read past the end throws, which makes the payload malformed. */
function reader(p: Uint8Array) {
  const view = new DataView(p.buffer, p.byteOffset, p.byteLength);
  let at = 0;
  const take = (n: number): number => {
    const from = at;
    if (from + n > p.byteLength) throw new RangeError('short payload');
    at += n;
    return from;
  };
  const u32 = (): number => view.getUint32(take(4), true);
  return {
    u32,
    i32: (): number => view.getInt32(take(4), true),
    f32(): number {
      const v = view.getFloat32(take(4), true);
      if (!Number.isFinite(v)) throw new RangeError('non-finite float');
      return v;
    },
    /** A count of `size`-byte entries that must all be present. */
    count(size: number): number {
      const n = u32();
      if (n * size > p.byteLength - at) throw new RangeError('count past the payload');
      return n;
    },
    /** The game's string: u16 length, the bytes, padding to a multiple of 4. The text itself is passed on raw. */
    skipString(): void {
      at = (at + 3) & ~3;
      const n = view.getUint16(take(2), true);
      take(n);
    },
  };
}

const ATTACK_HEIGHTS: Record<number, AttackHeightName> = { 1: 'high', 2: 'medium', 3: 'low' };
const COMBAT_MODES: Record<number, CombatModeName> = { 1: 'peace', 2: 'melee', 4: 'missile', 8: 'magic' };
/** The swing itself. A stance change counts only with the swing pending behind it. */
const ATTACK_SENDS = [GameActionType.TargetedMeleeAttack, GameActionType.TargetedMissileAttack];
/** A wield: the wield itself (whole or split), or the piece in the way coming off first. */
const WIELD_SENDS = [
  GameActionType.GetAndWieldItem, GameActionType.StackableSplitToWield, GameActionType.PutItemInContainer,
  GameActionType.StackableMerge, GameActionType.StackableSplitToContainer,
];
const ATTACK_TYPES: readonly number[] = [GameActionType.TargetedMeleeAttack, GameActionType.TargetedMissileAttack];
const CAST_SENDS = [GameActionType.CastUntargetedSpell, GameActionType.CastTargetedSpell];
const TRADE_ACTIONS: Partial<Record<number, 'close' | 'add' | 'accept' | 'decline' | 'reset'>> = {
  [GameActionType.CloseTradeNegotiations]: 'close', [GameActionType.AddToTrade]: 'add', [GameActionType.AcceptTrade]: 'accept',
  [GameActionType.DeclineTrade]: 'decline', [GameActionType.ResetTrade]: 'reset',
};

export function createActions(deps: ActionDeps): { run(type: number, payload: Uint8Array): ActionOutcome } {
  const { host } = deps;
  const admit = deps.admit ?? createRateWindow(MAX_RUNS_PER_WINDOW, RATE_WINDOW_MS, () => deps.now());
  /** The target of the last attack accepted, for the "same target" rule. */
  let swingTarget = 0;

  const look = (): Look => {
    let self: ReturnType<AgentHost['self']> | undefined;
    let carried: Set<number> | undefined;
    return {
      self: () => (self === undefined ? (self = host.self()) : self),
      carried: () => (carried ??= host.carriedGuids()),
    };
  };

  /** The open container, what lies in it, and the shop's wares. */
  const openOrForSale = (): Set<number> => {
    const open = host.openContainer();
    const inside = open ? [open.guid, ...open.items.map((i) => i.guid)] : [];
    return new Set([...inside, ...(host.vendor()?.items.map((i) => i.guid) ?? [])]);
  };

  /** The client's own target search (targetResolves): you, the world, your things, the open container, the shop. */
  const allExist = (guids: number[], seen: Look): boolean => {
    const self = seen.self();
    if (!self) return true; // nothing to judge by yet
    let others: Set<number> | undefined; // a salvage list can be long: built once
    return guids.every((guid) => guid !== 0 && (guid === self.guid || seen.carried().has(guid)
      || !!host.object(guid) || (others ??= openOrForSale()).has(guid)));
  };

  const raw = (type: GameActionType, payload: Uint8Array): Plan =>
    ({ run: () => { deps.sendGameAction(type, payload); } });

  const placement = (item: number, objects: number[], r: PlacementResult): Plan =>
    ({ objects, run: () => { deps.prime(); deps.place(item, r); } });

  /** Null for a type not on the list; throws for a payload that does not fit its type. */
  function parse(type: number, payload: Uint8Array): Plan | null {
    const r = reader(payload);
    switch (type) {
      case GameActionType.TargetedMeleeAttack:
      case GameActionType.TargetedMissileAttack: {
        const target = r.u32();
        const height = ATTACK_HEIGHTS[r.u32()];
        const power = Math.min(1, Math.max(0, r.f32()));
        if (!height) throw new RangeError('attack height');
        const swinging = (): boolean => host.attackPending() || deps.attackCharging();
        return {
          objects: [target],
          sends: ATTACK_SENDS,
          run: () => {
            if (target === swingTarget && swinging()) return accepted(); // Rynth may ask every tick
            // No swing would follow, but the host would still change stance, selection and slider, and show red lines.
            if (!host.isAttackable(target) || host.isDying(target)) return;
            host.attack(target, power, height);
          },
          pending: (sent) => (sent.includes(GameActionType.ChangeCombatMode) && host.attackPending())
            // A swing left over from an earlier request says nothing about a target the client will not swing at.
            || (swinging() && host.isAttackable(target) && !host.isDying(target)),
          accepted: () => { swingTarget = target; },
        };
      }
      case GameActionType.Talk:
      case GameActionType.Emote:
      case GameActionType.SoulEmote:
        r.skipString();
        return raw(type, payload);
      case GameActionType.Tell:
        r.skipString();
        r.skipString();
        return raw(type, payload);
      case GameActionType.QueryHealth:
        r.u32();
        return raw(type, payload);
      case GameActionType.TeleToLifestone: // no body: the client's own @lifestone sends it bare
        return raw(type, payload);
      case GameActionType.PutItemInContainer: {
        const item = r.u32(), containerId = r.u32(), slot = r.i32();
        return placement(item, [item, containerId], { kind: 'put', containerId, placement: slot });
      }
      case GameActionType.StackableMerge: {
        const item = r.u32(), targetId = r.u32(), amount = r.i32();
        return placement(item, [item, targetId], { kind: 'merge', targetId, amount });
      }
      case GameActionType.StackableSplitToContainer: {
        const item = r.u32(), containerId = r.u32(), slot = r.i32(), amount = r.i32();
        return placement(item, [item, containerId], { kind: 'split', containerId, placement: slot, amount });
      }
      case GameActionType.GetAndWieldItem: {
        const item = r.u32(), mask = r.u32();
        return {
          objects: [item],
          sends: WIELD_SENDS,
          run: (seen) => {
            if (!seen.carried().has(item)) return refused();
            host.wieldAt?.(item, mask);
          },
        };
      }
      case GameActionType.UseWithTarget: {
        const source = r.u32(), target = r.u32();
        return { objects: [source, target], run: () => { host.useWithTarget(source, target); } };
      }
      case GameActionType.Use: {
        const object = r.u32();
        // Not host.use: that can wield, open a trade or raise a dialog, and always reports success.
        return {
          objects: [object],
          run: (seen) => {
            // The client never sends a Use of yourself (input/UseSubjectFor.ts): unanswered, it leaves both sides busy.
            if (seen.self()?.guid === object) return refused();
            deps.prime();
            deps.sendGameAction(type, payload);
          },
        };
      }
      case GameActionType.CastUntargetedSpell: {
        const spell = r.u32();
        return { sends: CAST_SENDS, run: () => { host.cast(spell, null); } };
      }
      case GameActionType.CastTargetedSpell: {
        const target = r.u32(), spell = r.u32();
        return { objects: [target], sends: CAST_SENDS, run: () => { host.cast(spell, target); } };
      }
      case GameActionType.ChangeCombatMode: {
        const mode = COMBAT_MODES[r.u32()];
        if (!mode) throw new RangeError('combat mode');
        return {
          run: (seen) => {
            // Also when another change is parked (PendingCombatMode): accepted, and the parked one still applies later.
            if (seen.self()?.combatMode === mode) return accepted();
            if (host.combatModeRefusal?.(mode)) return refused();
            host.setCombatMode(mode);
          },
          // A change the client would not refuse and did not send is held until the body is ready (PendingCombatMode).
          pending: () => !!host.combatModeRefusal && host.combatModeRefusal(mode) === null,
        };
      }
      case GameActionType.IdentifyObject: {
        const object = r.u32();
        return { objects: [object], run: () => { host.appraise(object, true); } };
      }
      case GameActionType.GiveObjectRequest: {
        const target = r.u32(), item = r.u32(), amount = r.i32();
        return { objects: [target, item], run: () => { host.give(target, item, amount); } };
      }
      case GameActionType.DropItem: {
        const item = r.u32();
        return { objects: [item], run: () => { host.drop(item); } };
      }
      case GameActionType.NoLongerViewingContents: {
        const container = r.u32();
        return {
          run: () => {
            if (host.openContainer()?.guid === container) deps.releaseGroundObject();
            else deps.sendGameAction(type, payload);
          },
        };
      }
      case GameActionType.CancelAttack:
        return { run: () => { swingTarget = 0; deps.stopSwing(); host.cancelAttack(); } };
      case GameActionType.ConfirmationResponse: {
        const kind = r.u32(), context = r.u32(), answer = r.u32();
        return {
          run: () => {
            const open = deps.confirmation();
            if (!open || (open.type >>> 0) !== kind || (open.context >>> 0) !== context) return refused();
            open.answer(answer !== 0);
          },
        };
      }
      case GameActionType.CreateTinkeringTool: {
        const tool = r.u32();
        const items = Array.from({ length: r.count(4) }, () => r.u32());
        return { objects: [tool, ...items], run: () => { host.salvage?.(tool, items); } };
      }
      case GameActionType.Buy:
      case GameActionType.Sell: {
        const vendor = r.u32();
        r.count(8); // the rows themselves go to the server as they are
        return {
          run: () => {
            if (vendor === 0 || vendor !== deps.openVendor() >>> 0) return refused();
            deps.sendGameAction(type, payload);
          },
        };
      }
      // Experience and skill credits, and nothing gives them back: only from the player's own click in Rynth's windows.
      case GameActionType.RaiseVital:
      case GameActionType.RaiseAttribute:
      case GameActionType.RaiseSkill:
      case GameActionType.TrainSkill:
        r.u32();
        r.u32();
        return deps.playerActed() ? raw(type, payload) : null;
      case GameActionType.OpenTradeNegotiations: {
        const partner = r.u32();
        return {
          objects: [partner],
          run: (seen) => {
            const mode = seen.self()?.combatMode;
            const inPeace = mode !== 'melee' && mode !== 'missile' && mode !== 'magic';
            if (!attemptToOpenTradeNegotiations(inPeace, partner).send) return refused(inPeace ? 0 : WeenieError.TradeNonCombatMode);
            deps.sendGameAction(type, payload);
          },
        };
      }
      default: {
        const action = TRADE_ACTIONS[type];
        if (!action) return null;
        const item = action === 'add' ? r.u32() : undefined; // the slot that follows is the client's to choose
        return {
          ...(item !== undefined ? { objects: [item] } : {}),
          // False: there is no trade to act on.
          run: () => (host.tradeAction(action, item) ? undefined : refused()),
        };
      }
    }
  }

  function perform(type: number, plan: Plan): ActionOutcome {
    const seen = look();
    if (plan.objects && !allExist(plan.objects, seen)) return refused(WeenieError.NoObject);
    // `sent` lists every game action sent inside, a movement message or a health query included: only this
    // request's own types say it went out.
    const { value: verdict, sent } = deps.asRynth(() => plan.run(seen));
    const sends: readonly number[] = plan.sends ?? [type];
    if (sent.some((t) => sends.includes(t)) || plan.pending?.(sent)) return accepted();
    // What run() answered; else nothing went out, and the client may only be busy.
    return verdict ?? (host.busy() ? tooBusy() : refused());
  }

  return {
    run(type, payload) {
      try {
        const gate = deps.gate();
        if (gate === 'offline' || gate === 'wait') return tooBusy();
        if (gate === 'thread') return refused();
        if (payload.length > MAX_PAYLOAD_BYTES) return refused();
        let plan: Plan | null;
        try { plan = parse(type, payload); } catch { return refused(); }
        if (!plan) return refused();
        if (isGatedInventoryAction(type) && deps.inventoryBusy()) return tooBusy();
        if (ATTACK_TYPES.includes(type) && deps.attackKeyHeld()) return tooBusy();
        if (!admit()) return tooBusy();
        const outcome = perform(type, plan);
        if (outcome.status === RESULT.accepted) plan.accepted?.();
        return outcome;
      } catch (e) {
        deps.log(`Rynth action 0x${type.toString(16).padStart(4, '0')} failed: ${e instanceof Error ? e.message : String(e)}`);
        return { status: RESULT.failed, code: 0 };
      }
    },
  };
}

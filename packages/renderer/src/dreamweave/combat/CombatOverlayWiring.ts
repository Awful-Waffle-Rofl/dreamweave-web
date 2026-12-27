/**
 * CombatOverlayWiring: the session glue that connects the three toggles, the debuff and health feeds and stores, combat
 * events, the chat parser and the name resolver to CombatOverlay. Pure apart from the injected deps; main.ts builds one per session.
 *
 *  - Melee and missile hits arrive as AttackerNotification, and the client builds its own chat line from it locally
 *    (main.ts: attackerNotificationLine -> addTextToScroll, which never reaches the server-line path). Spell hits arrive
 *    only as server chat lines. So onAttacker and onServerLine cover disjoint hits and one hit never makes two numbers.
 *  - With a toggle off nothing runs for it: no subscribe, no chat parse or name resolution, and CombatOverlay builds
 *    no DOM.
 */
import { CHOOSE_INTERVAL_MS } from './constants.js';
import { COMBAT_CHAT_TYPES, parseCombatChatLine } from './combatChatParser.js';
import {
  fromAttackerNotification, fromDefenderNotification, fromEvasionAttacker, fromEvasionDefender,
} from './combatEvents.js';
import { currentCombatOverlayToggles, onCombatOverlayChange, type CombatOverlayToggles } from './combatOverlaySettings.js';
import { CombatOverlay, type CombatOverlayHost } from './CombatOverlay.js';
import { DebuffFeed } from './debuffFeed.js';
import { DebuffStore } from './debuffStore.js';
import { HealthBarModel, type HealthBarDeps } from './healthBars.js';
import { HealthFeed } from './healthFeed.js';
import { HealthStore } from './healthStore.js';
import { resolveCombatTarget } from './nameResolver.js';
import type { CombatTextEvent, NamedObject, Vec3Like } from './types.js';

export interface CombatOverlayWiringDeps extends CombatOverlayHost {
  /** Sends one whole game message (opcode included). */
  send(bytes: Uint8Array): void;
  log(text: string): void;
  now(): number;
  /**
   * CONTRACT: yields only creatures that are visible and not wielded. The name resolver is given no visibility
   * input, so a hidden, culled or wielded object in this sequence could receive a number. Only called when
   * floating combat text is on and a name has to be resolved.
   */
  namedObjects(): Iterable<NamedObject>;
  worldHidden(): boolean;
  /** Health bars; absent, there are no bars and nothing is asked of the server for them. */
  health?: HealthBarDeps;
}

export class CombatOverlayWiring {
  private toggles: CombatOverlayToggles;
  private live = false;
  private disposed = false;
  private probed = false;
  private lastPruneMs = -Infinity;
  private readonly store = new DebuffStore();
  private readonly feed: DebuffFeed;
  private readonly healthStore = new HealthStore();
  private readonly healthFeed: HealthFeed;
  private readonly bars: HealthBarModel | null;
  private readonly overlay: CombatOverlay;
  private readonly me: Vec3Like = { x: 0, y: 0, z: 0 };
  private readonly unsubscribe: () => void;

  constructor(private readonly deps: CombatOverlayWiringDeps) {
    this.toggles = currentCombatOverlayToggles();
    this.overlay = new CombatOverlay(deps);
    this.overlay.setToggles(this.toggles);
    this.feed = new DebuffFeed({ store: this.store, send: (b) => deps.send(b), log: (t) => deps.log(t), now: () => deps.now() });
    this.healthFeed = new HealthFeed({ store: this.healthStore, send: (b) => deps.send(b), log: (t) => deps.log(t), now: () => deps.now() });
    this.bars = deps.health ? new HealthBarModel(this.healthStore, deps.health, () => deps.selfGuid(), () => deps.selectedGuid()) : null;
    this.unsubscribe = onCombatOverlayChange((t) => this.onToggles(t));
    if (this.toggles.healthBars) deps.health?.wantFellowVitals(true);
  }

  private onToggles(t: CombatOverlayToggles): void {
    this.toggles = { debuffIcons: t.debuffIcons, combatText: t.combatText, healthBars: t.healthBars };
    this.overlay.setToggles(this.toggles);
    this.deps.health?.wantFellowVitals(this.toggles.healthBars);
    this.subscribeWanted();
  }

  private subscribeWanted(): void {
    if (!this.live) return;
    if (this.toggles.debuffIcons) this.feed.subscribeOnce();
    if (this.toggles.healthBars) this.healthFeed.subscribeOnce();
  }

  onLoginComplete(): void {
    if (this.disposed) return;
    this.live = true;
    this.subscribeWanted();
  }

  onConnectionEvent(e: { type: string; data?: unknown }): void {
    // The session is over the moment the link drops, even if the host's teardown() comes later: a toggle flipped in
    // that gap must not subscribe on a dead session and leave the next login thinking it is already subscribed.
    if (e.type === 'disconnected') this.live = false;
    this.feed.onConnectionEvent(e);
    this.healthFeed.onConnectionEvent(e);
  }

  onAttacker(d: { defenderName: string; damage: number; critical: boolean }): void {
    if (!this.toggles.combatText) return;
    this.spawnEvent(fromAttackerNotification(d));
  }

  onDefender(d: { damage: number; critical: boolean }): void {
    if (!this.toggles.combatText) return;
    this.spawnEvent(fromDefenderNotification(d));
  }

  onEvasionAttacker(targetName: string): void {
    if (!this.toggles.combatText) return;
    this.spawnEvent(fromEvasionAttacker(targetName));
  }

  onEvasionDefender(): void {
    if (!this.toggles.combatText) return;
    this.spawnEvent(fromEvasionDefender());
  }

  onServerLine(text: string, chatType: number): void {
    if (!this.toggles.combatText || !COMBAT_CHAT_TYPES.has(chatType)) return;
    const ev = parseCombatChatLine(text, chatType);
    if (ev) this.spawnEvent(ev);
  }

  onObjectDeleted(guid: number): void {
    guid >>>= 0;
    this.feed.forgetObject(guid);
    this.healthFeed.forgetObject(guid);
    this.overlay.forget(guid);
  }

  teardown(): void {
    this.live = false;
    this.feed.reset();
    this.healthFeed.reset();
    this.overlay.clear();
    this.lastPruneMs = -Infinity;
  }

  /** True while any toggle is on; with all off frame() is a no-op and the host can skip its per-frame prep. */
  get active(): boolean { return this.toggles.debuffIcons || this.toggles.combatText || this.toggles.healthBars; }

  frame(nowMs: number): void {
    if ((this.toggles.debuffIcons || this.toggles.combatText) && nowMs - this.lastPruneMs >= CHOOSE_INTERVAL_MS) {
      this.lastPruneMs = nowMs;
      this.store.prune(nowMs);
    }
    this.overlay.frame(nowMs, this.toggles.debuffIcons ? this.store : null, this.deps.worldHidden(), this.toggles.healthBars ? this.bars : null);
  }

  /**
   * Diagnostics only (acDebug.overlayProbe): made-up health on these creatures, so bars can be seen on a server without
   * the feed. Null drops it and, on a server with the feed, asks for a fresh Snapshot.
   */
  probeHealth(guids: readonly number[] | null): void {
    if (guids === null) {
      if (!this.probed) return;
      this.probed = false;
      this.healthFeed.reset();
      this.subscribeWanted();
      return;
    }
    this.probed = true;
    const percents = [90, 70, 45, 20, 60, 5];
    this.healthStore.apply({ version: 1, kind: 'snapshot', entries: guids.map((guid, i) => ({ guid, percent: percents[i % percents.length] })) });
  }

  /** The pointer over the game canvas, client px; the overlay hit-tests it against its debuff icons on the next frame. */
  setPointer(x: number, y: number): void { this.overlay.setPointer(x, y); }
  clearPointer(): void { this.overlay.clearPointer(); }

  dispose(): void {
    this.disposed = true;
    this.unsubscribe();
    this.overlay.dispose();
    this.feed.reset();
    this.healthFeed.reset();
    this.deps.health?.wantFellowVitals(false);
    this.live = false;
  }

  private spawnEvent(ev: CombatTextEvent): void {
    let guid: number | null;
    if (ev.over === 'self') {
      guid = this.deps.selfGuid();
    } else {
      if (ev.name === null || !this.deps.selfPos(this.me)) return;
      guid = resolveCombatTarget(ev.name, this.deps.selectedGuid(), this.deps.selfGuid(), this.me, this.deps.namedObjects());
    }
    if (guid === null || guid === 0) return;
    this.overlay.spawn(guid, ev, this.deps.now());
  }
}

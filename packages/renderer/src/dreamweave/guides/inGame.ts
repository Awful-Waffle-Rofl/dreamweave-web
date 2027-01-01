/**
 * Guides & news in the game: the host that joins the clip engine (clipEngine.ts), the strip, the player and the Help menu,
 * and the entry points main.ts, GameUI.ts and the HUD call. The moments come from where each is already known: the tip
 * events (tips/index.ts, which this registers with as its companion, so no second hook sits beside a tip's), the window
 * hooks, and the landblock for the academy and the town.
 *
 * Cost: nothing per frame. A timer runs only while a clip waits or is on screen, or while the zone could still offer one.
 *
 * Upstream-edition builds never call any of this: every hook site is behind `isDreamWeave()`.
 * Design: docs/superpowers/specs/2026-12-31-guides-and-news-design.md ("Moments").
 */
import { CombatMode } from '@ac/shared';
import { HEADER_COPY } from '../frontdoor/copy.js';
import { REPORT_FORM_ROOT_ID, closeReportIssueForm } from '../reportissue/ReportIssueForm.js';
import { WEB_PANEL_ROOT_ID, closeWebPagePanel } from '../webpages/WebPagePanel.js';
import { TIP_SHOW_ME_SELECTOR } from '../tips/view.js';
import {
  resetTips, setTipsCompanion, tipsEnabled, tipsTargetModeActive, visibleModal, type TipEvent, type TipsCompanion,
} from '../tips/index.js';
import { accountBestLevel, accountFromDoor } from './accountLevel.js';
import { ClipEngine, type ClipEligibility, type Moment } from './clipEngine.js';
import { loadClipSet, pageClipSet, type ClipFetch } from './clipSet.js';
import { loadClipsState, saveClipsState, CLIPS_STORE_KEY } from './clipStore.js';
import { clipLength, type Clip, type ClipWindow, type GuideList } from './contract.js';
import { GUIDES_COPY } from './copy.js';
import type { GuideSource } from './guideList.js';
import { openHelpMenu, type HelpMenu } from './helpMenu.js';
import { GUIDES_PANEL_ID } from './panel.js';
import { openClipPlayer, type ClipPlayer } from './player.js';
import { patchDate } from './seen.js';
import { GuideStrip, helpAnchor } from './strip.js';

/** The Training Academy's landblocks (ACE Content/quest-guides/TrainingAcademy.json, landblockSets.academy). */
export const ACADEMY_LANDBLOCKS: ReadonlySet<number> = new Set([
  0x7202, 0x7203, 0x7204, 0x7302, 0x7303, 0x7F03, 0x7F04, 0x8002, 0x8003, 0x8004,
  0x8602, 0x8603, 0x8604, 0x8702, 0x8703, 0x8C04, 0x8D02, 0x8D03, 0x8D04, 0x8E02,
]);

/** How often a waiting or shown clip is looked at, and how often the zone alone is. */
export const OFFER_POLL_MS = 250;
export const ZONE_POLL_MS = 1000;

/** The Options row for patch clips (beside "Show new-player tips"). The key lives in memory only, like the tips'. */
export const CLIPS_OPTION_KEY = 'dwClips';
export const CLIPS_OPTION_LABEL = 'Show what\'s new clips';

/** The words for a clip's whole video in the guide list ("Level 1 to 10"), or null when the list does not have it. */
export function guideNameFor(list: GuideList | null, videoId: string): string | null {
  for (const series of list?.series ?? []) {
    const v = series.videos.find((x) => x.id === videoId);
    if (!v) continue;
    if (series.id === 'patches') return `${patchDate(v.date)} patch notes`;
    if (series.id === 'features' || v.levelMin === null || v.levelMax === null) return v.title;
    return v.levelMin === v.levelMax
      ? GUIDES_COPY.level.replace('{n}', String(v.levelMin))
      : GUIDES_COPY.levelRange.replace('{min}', String(v.levelMin)).replace('{max}', String(v.levelMax));
  }
  return null;
}

/** What only the game knows. */
export interface GuideGame {
  /** In a melee, missile or magic stance. */
  combatStance(): boolean;
  /** The character's level, or null until the server has said it. */
  characterLevel(): number | null;
  /** The landblock the player is in (0xXXYY), or null before that is known. */
  landblock(): number | null;
  /** The existing Report Issue form. */
  openReport(): void;
  /** The Guides & news panel (panel.ts `openGuidesPanel`). */
  openGuides(doc: Document, host: HTMLElement, o: { level: number | null; onClosed(): void }): { close(): void };
  /** The website's guide list, for naming a clip's whole guide. Asked only when a clip is opened. */
  guides?: Pick<GuideSource, 'cached' | 'load'>;
}

export interface GuideHostDeps {
  doc: Document;
  game: GuideGame;
  storage: () => Storage | null;
  now: () => number;
  timers: { setInterval(cb: () => void, ms: number): number; clearInterval(handle: number): void };
  fetchLike: ClipFetch;
  /** How the clip set is got; default: a load of its own through `fetchLike`. The game shares the page's one. */
  loadClips?(): ReturnType<typeof loadClipSet>;
  openUrl(url: string): void;
}

export class GuideHost {
  readonly engine: ClipEngine;
  private readonly strip: GuideStrip;
  private stripClip: string | null = null;
  private player: ClipPlayer | null = null;
  private menu: HelpMenu | null = null;
  private panel: { close(): void } | null = null;
  private zone: 'academy' | 'town' | null = null;
  private timer: { handle: number; ms: number } | null = null;
  private setState: 'none' | 'loading' | 'loaded' = 'none';

  constructor(private deps: GuideHostDeps) {
    this.engine = new ClipEngine(loadClipsState(deps.storage), (_s, change) => saveClipsState(deps.storage, change));
    this.strip = new GuideStrip(deps.doc, {
      onWatch: () => { const c = this.engine.shown; if (c) this.watch(c); },
      onClose: () => { this.engine.close(); this.pump(); },
      onHover: () => this.pump(),
    });
    deps.doc.defaultView?.addEventListener('storage', this.onStorage);
  }

  /** Another tab stored something: take it over (a strip for a clip it switched off goes at the pump). */
  private readonly onStorage = (e: StorageEvent): void => {
    if (e.key !== CLIPS_STORE_KEY && e.key !== null) return;
    this.engine.adopt(loadClipsState(this.deps.storage));
    this.pump();
  };

  /** A new session of the same page: what was offered and "Right now" stay with it. */
  setGame(game: GuideGame): void {
    this.deps = { ...this.deps, game };
  }

  /**
   * The account's best level and the character's own: both known, the higher. After a sign-in on the door an account
   * level not yet known stays unknown; only a login that skipped the door goes by the character's own.
   */
  level(): number | null {
    const account = accountBestLevel();
    const own = this.deps.game.characterLevel();
    if (account === null) return accountFromDoor() ? null : own;
    return own === null ? account : Math.max(account, own);
  }

  private eligibility(): ClipEligibility {
    return { level: this.level(), newPlayerTips: tipsEnabled() };
  }

  // -- events ----------------------------------------------------------------------------------------------

  event(e: TipEvent): void {
    switch (e.type) {
      case 'worldEntered':
        this.engine.enter();
        this.zone = null;
        this.loadSet();
        break;
      case 'worldLeft': this.leave(); return;
      case 'died': this.engine.died(); this.engine.moment({ type: 'death' }); break;
      case 'revived': this.engine.revived(); break;
      case 'combatMode': if (e.mode !== CombatMode.NonCombat) this.engine.moment({ type: 'combat' }); break;
      case 'level': this.engine.moment({ type: 'level', oldLevel: e.oldLevel, newLevel: e.newLevel }); break;
      case 'vendorOpened': this.engine.moment({ type: 'vendor' }); break;
      case 'panel': if (e.key === 'map' && e.show) this.engine.moment({ type: 'window', window: 'map' }); break;
      default: return;
    }
    this.pump();
  }

  moment(m: Moment): void {
    this.engine.moment(m);
    this.pump();
  }

  /** When wired, and again at a world entry after a failure; nothing waits for it. */
  loadSet(): void {
    if (this.setState !== 'none') return;
    this.setState = 'loading';
    this.engine.awaitSet();
    void (this.deps.loadClips?.() ?? loadClipSet(this.deps.fetchLike)).then((set) => {
      this.setState = set ? 'loaded' : 'none';
      this.engine.setClips(set);
      this.pump();
    });
  }

  // -- the tick --------------------------------------------------------------------------------------------

  pump(): void {
    const elig = this.eligibility();
    const onScreen = helpAnchor(this.deps.doc) !== null;
    if (this.engine.isInWorld && onScreen && this.engine.wantsZone(elig)) this.readZone();
    const clip = this.engine.update({
      ...elig, now: this.deps.now(), blocked: !onScreen || this.blocked(), hovered: this.strip.hovered,
    });
    if ((clip?.id ?? null) !== this.stripClip) {
      this.stripClip = clip?.id ?? null;
      if (clip) this.strip.show(clip);
      else this.strip.hide();
    } else if (clip) this.strip.place();
    this.syncTimer();
  }

  private readZone(): void {
    const lb = this.deps.game.landblock();
    if (lb === null) return;
    const zone = ACADEMY_LANDBLOCKS.has(lb) ? 'academy' : 'town';
    if (zone === this.zone) return;
    this.zone = zone;
    this.engine.moment({ type: 'zone', zone });
  }

  /** A stance, target mode, a dialog of the game's or ours, a tip card with its own "Show me", or a clip playing. */
  private blocked(): boolean {
    const doc = this.deps.doc;
    return this.deps.game.combatStance()
      || tipsTargetModeActive()
      || this.player !== null || this.menu !== null
      || doc.getElementById(GUIDES_PANEL_ID) !== null
      || doc.getElementById(REPORT_FORM_ROOT_ID) !== null
      || doc.getElementById(WEB_PANEL_ROOT_ID) !== null
      || doc.querySelector(TIP_SHOW_ME_SELECTOR) !== null
      || visibleModal(doc);
  }

  private syncTimer(): void {
    const ms = !this.engine.isInWorld ? null
      : this.engine.hasWork ? OFFER_POLL_MS
        : this.engine.wantsZone(this.eligibility()) ? ZONE_POLL_MS : null;
    if (this.timer && this.timer.ms === ms) return;
    if (this.timer) { this.deps.timers.clearInterval(this.timer.handle); this.timer = null; }
    if (ms !== null) this.timer = { handle: this.deps.timers.setInterval(() => this.pump(), ms), ms };
  }

  // -- the player's actions ----------------------------------------------------------------------------------

  /** Opens the clip (the strip, a tip card or the Help menu): one player at a time. */
  watch(clip: Clip): void {
    this.engine.watched(clip);
    this.player?.close();
    const source = this.deps.game.guides;
    const player = openClipPlayer(this.deps.doc, clip, {
      guideName: guideNameFor(source?.cached() ?? null, clip.video),
      onClose: () => {
        if (this.player !== player) return;
        this.player = null;
        this.pump();
      },
    });
    this.player = player;
    void source?.load().then((list) => {
      const name = guideNameFor(list, clip.video);
      if (name && this.player === player) player.setGuideName(name);
    });
    this.pump();
  }

  toggleHelp(anchor: HTMLElement): void {
    if (this.menu) { this.menu.close(); return; }
    // A strip that is up goes first, so the menu lists it under "Right now".
    this.engine.close();
    this.menu = openHelpMenu(this.deps.doc, {
      anchor,
      rightNow: this.engine.rightNow(this.eligibility()),
      onWatch: (c) => this.watch(c),
      onGuides: () => this.openGuides(),
      discordHref: HEADER_COPY.discordHref,
      openUrl: (url) => this.deps.openUrl(url),
      onTipsAgain: () => resetTips(),
      onReport: () => this.deps.game.openReport(),
      onClose: () => { this.menu = null; this.pump(); },
    });
    this.pump();
  }

  private openGuides(): void {
    // One modal at a time.
    closeReportIssueForm();
    closeWebPagePanel();
    this.panel = this.deps.game.openGuides(this.deps.doc, this.deps.doc.body, {
      // The panel marks the guide for the character being played, not the account's best.
      level: this.deps.game.characterLevel(),
      onClosed: () => { this.panel = null; this.pump(); },
    });
    this.pump();
  }

  // -- tip cards, Options, logout ------------------------------------------------------------------------------

  showMe(tipId: string): ReturnType<TipsCompanion['showMe']> {
    const clip = this.engine.forTip(tipId, this.eligibility());
    if (!clip) return null;
    return {
      label: `Show me, ${clipLength(clip.seconds)}`,
      shown: () => { this.engine.offeredOnTip(clip, tipId); this.pump(); },
      press: () => this.watch(clip),
    };
  }

  tipClosed(tipId: string): void {
    this.engine.tipClosed(tipId);
    this.pump();
  }

  tipsReset(): void {
    this.engine.resetNewPlayer();
    this.zone = null;
    this.pump();
  }

  setPatchClips(on: boolean): void {
    this.engine.setPatchOff(!on);
    this.pump();
  }

  /** Logout, a character switch or the front door: every piece goes and a playing clip releases its file. */
  leave(): void {
    this.engine.leave();
    this.menu?.close();
    this.player?.close();
    this.player = null;
    this.panel?.close();
    this.panel = null;
    this.stripClip = null;
    this.strip.hide();
    this.syncTimer();
  }

  destroy(): void {
    this.deps.doc.defaultView?.removeEventListener('storage', this.onStorage);
    this.leave();
  }

  companion(): TipsCompanion {
    return {
      event: (e) => this.event(e),
      showMe: (id) => this.showMe(id),
      closed: (id) => this.tipClosed(id),
      changed: () => this.pump(),
      reset: () => this.tipsReset(),
    };
  }
}

// -- the module-level entry points ---------------------------------------------------------------------------

let host: GuideHost | null = null;

function browserStorage(): Storage | null {
  try { return typeof localStorage === 'undefined' ? null : localStorage; } catch { return null; }
}

/** Build the host with `deps` (tests; the game uses `wireGuides`). Replaces any existing one. */
export function configureGuides(deps: GuideHostDeps): GuideHost {
  host?.destroy();
  host = new GuideHost(deps);
  setTipsCompanion(host.companion());
  host.loadSet(); // when the in-game part is wired, so the first moment finds it there
  return host;
}

/** Drop the host (tests). */
export function resetGuidesHost(): void {
  host?.destroy();
  host = null;
  setTipsCompanion(null);
}

/** main.ts, once, before the world: what only the game knows. */
export function wireGuides(game: GuideGame): void {
  if (typeof document === 'undefined' || typeof window === 'undefined') return;
  if (host) { host.setGame(game); return; }
  configureGuides({
    doc: document,
    game,
    storage: browserStorage,
    now: () => performance.now(),
    timers: { setInterval: (cb, ms) => window.setInterval(cb, ms), clearInterval: (h) => window.clearInterval(h) },
    fetchLike: (url, init) => window.fetch(url, init),
    loadClips: () => pageClipSet((url, init) => window.fetch(url, init)),
    openUrl: (url) => { window.open(url, '_blank', 'noopener,noreferrer'); },
  });
}

/** A guide must never take the game down. */
function safely(run: (h: GuideHost) => void): void {
  try { if (host) run(host); } catch (err) { console.error('[DreamWeave] guides failed', err); }
}

/** The player opened this window themselves (never the client at login). */
export function guidesWindowOpened(window: ClipWindow): void {
  safely((h) => h.moment({ type: 'window', window }));
}

/** The "?" HUD icon. */
export function toggleHelpMenu(anchor: HTMLElement): void {
  safely((h) => h.toggleHelp(anchor));
}

/** main.ts's world teardown. */
export function leaveGuides(): void {
  safely((h) => h.leave());
}

export function patchClipsEnabled(): boolean {
  return host ? !host.engine.isPatchOff : !loadClipsState(browserStorage).patchOff;
}

export function setPatchClipsEnabled(on: boolean): void {
  if (host) { safely((h) => h.setPatchClips(on)); return; }
  saveClipsState(browserStorage, { patchOff: !on });
}

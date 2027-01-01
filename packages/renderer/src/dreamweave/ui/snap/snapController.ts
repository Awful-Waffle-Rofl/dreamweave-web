/**
 * DreamWeave UI window snapping: the stateful controller between GameUI and the pure snap model.
 * Holds the layout, the windows dropped this session and the drag state; talks to the world only
 * through SnapControllerDeps. Session intents win over a layout that arrives after them.
 */
import {
  DOCKS_REV, LATE_DEFAULT_DOCK_IDS, PINS_OLD_DEFAULT_DOCKS, QUESTS_PINS_OLD_DEFAULT_DOCK, QUESTS_PINS_WINDOW_ID, isExactDock, SNAPPABLE_WINDOW_IDS, defaultLayout, deriveFromPositions, detectSnap, convertOrphans, isFollow,
  heightAnchor, parseUiLayout, resolveLayout, serializeUiLayout, wouldLoop,
  type FollowSnap, type HeightAnchor, type Rect, type Screen, type UiLayout, type WindowSnap,
} from './snapModel.ts';
import { seedRects, type WebRect, type WebRects } from './webRects.ts';
import { PINS_WINDOW_ID } from '../../../ui/FloatyWindowModel.ts';

type Pos = { x: number; y: number };
type Size = { w: number; h: number };

/** GameUI must end every drag begun with dragMove with exactly one of drop or cancelDrag. */
export interface WindowSnapHooks {
  placeFor(windowId: number, w?: number, h?: number): Pos | null;
  dragMove(windowId: number, rect: Rect, altKey: boolean): void;
  drop(windowId: number, rect: Rect, altKey: boolean): Rect;
  /** Ends a drag without a drop (pointer cancel, blur, window closed): clears guides, no save, no move. */
  cancelDrag(windowId: number): void;
  adjustResize(windowId: number, rect: Rect): Rect;
  /**
   * The window changed size or place by itself (its content did): everything docked to it, directly or through a chain,
   * goes where the layout puts it now. Saves nothing.
   */
  placeFollowers(windowId: number): void;
  /** The edge of the window that the layout holds, and where it is; null when it has no entry or its leader is away. */
  heightAnchor(windowId: number): HeightAnchor | null;
  /** True when `id` follows `leader`, directly or through a chain. */
  followsChain(id: number, leader: number): boolean;
  screenResized(): void;
  resetLayout(): void;
  isDragging(windowId: number): boolean;
}

export interface SnapControllerDeps {
  screen(): Screen;
  rects(): ReadonlyMap<number, Rect>;
  fallback(windowId: number): Pos | null;
  applyPositions(pos: ReadonlyMap<number, Pos>): void;
  clearGeometry(windowIds: readonly number[]): void;
  showGuides(guides: Rect[]): void;
  save(json: string): void;
  /**
   * The revision of the default docks this character has migrated to, 0 for none (kept client-side, never in the layout JSON:
   * the server accepts only the root keys v and windows). Absent: an in-memory flag, so each step runs once per session.
   */
  docksRev?(): number;
  markDocksRev?(rev: number): void;
  /** Gives a radar still at the earlier default size the new one (the rev 2 step), before any rect is read. */
  adoptRadarDefaultSize?(): void;
  /** The window layout reset: forget these windows' stored sizes and give the shown ones their default size. */
  resetSizes?(ids: readonly number[]): void;
  /** Redraws the sizes that depend on the screen or on a docked edge (the docks have just been placed). */
  refit?(): void;
  /** Brings every window not being dragged fully onto the screen; true when one moved. Saves nothing. */
  clamp?(): boolean;
  /** The size of a window in the layout that is not on screen: its stored one fitted, else its default. */
  sizeOf?(windowId: number): Size | null;
  /**
   * The web client's own window rects, carried with the docks as record v2. Absent: docks only, as record v1, and
   * the three members below are not used.
   */
  rectStore?: WebRects;
  /** The desktop layout's places and sizes (and the floaty chats' open flags), for the first copy. */
  desktopRects?(): ReadonlyMap<number, WebRect>;
  /** Draws every window from the rect store (it has just been loaded or reset). */
  applyWebLayout?(): void;
}

/** The transaction dock (6) and the assess window (7): the reset covers them though they never snap. */
const RESET_ONLY_WINDOW_IDS: readonly number[] = [6, 7];

export class SnapController implements WindowSnapHooks {
  private layout: UiLayout = { windows: new Map() };
  private isLoaded = false;
  private memRev = 0;
  private docksRev(): number { return Math.max(this.memRev, this.deps.docksRev?.() ?? 0); }
  private touched = new Set<number>();
  private droppedBeforeLoad = false;
  private dragging = new Set<number>();
  /** False between a teardown and the next begin(): a drag that spans the session end must not touch the next one. */
  private active = true;
  /** The server's wire version: window rects are saved from 2 on; an older server keeps them for the session only. */
  private wireVersion = 1;
  private resetBeforeLoad = false;
  private resetting = false;

  constructor(private readonly deps: SnapControllerDeps) {
    if (!deps.rectStore) return;
    // A player's move, resize, open or close. Before the layout is loaded nothing is saved.
    deps.rectStore.onChange = () => { if (this.active && this.isLoaded && !this.resetting && this.wireVersion >= 2) this.save(); };
  }

  get loaded(): boolean { return this.isLoaded; }

  private sizes(over?: Map<number, Size>): Map<number, Size> {
    const out = new Map<number, Size>();
    for (const [id, r] of this.deps.rects()) out.set(id, { w: r.w, h: r.h });
    if (over) for (const [id, s] of over) out.set(id, s);
    return out;
  }

  private fallbacks(over?: Map<number, Pos>): Map<number, Pos> {
    const out = new Map<number, Pos>();
    const rects = this.deps.rects();
    const want = new Set<number>();
    for (const [id, s] of this.layout.windows) { want.add(id); if (isFollow(s)) want.add(s.to); }
    for (const id of want) {
      // A leader with no snap of its own (the toolbar, the vitals, the power bar, the combat bar until moved) sits
      // where the client put it: its live rect is the truth, a stored position may not exist.
      const live = this.layout.windows.has(id) ? undefined : rects.get(id);
      const p = live ? { x: live.x, y: live.y } : this.deps.fallback(id);
      if (p) out.set(id, p);
    }
    if (over) for (const [id, p] of over) out.set(id, p);
    return out;
  }

  private resolve(sizeOver?: Map<number, Size>, posOver?: Map<number, Pos>): Map<number, Pos> {
    return resolveLayout(this.layout, this.sizes(sizeOver), this.fallbacks(posOver), this.deps.screen());
  }

  private others(windowId: number): Map<number, Rect> {
    const m = new Map(this.deps.rects());
    m.delete(windowId);
    return m;
  }

  private save(): void {
    const store = this.deps.rectStore;
    const rects = store && this.wireVersion >= 2 ? new Map(store.entries()) : null;
    this.deps.save(serializeUiLayout({ windows: this.layout.windows, rects }));
  }

  /**
   * Fills the rect store: the record's rects, else a first copy of the desktop layout; what the player moved before
   * the reply wins. Draws the windows from it. Returns whether the player had moved anything.
   */
  private loadRects(record: ReadonlyMap<number, WebRect> | null): boolean {
    const store = this.deps.rectStore;
    if (!store) return false;
    const base = this.resetBeforeLoad ? new Map<number, WebRect>()
      : record ?? seedRects(this.deps.desktopRects?.() ?? new Map(), this.deps.screen());
    const merged = new Map(base);
    const mine = [...store.entries()];
    for (const [id, p] of mine) merged.set(id, { ...merged.get(id), ...p });
    store.replaceAll(merged);
    this.deps.applyWebLayout?.();
    return mine.length > 0;
  }

  placeFor(windowId: number, w?: number, h?: number): Pos | null {
    if (!this.isLoaded && !this.touched.has(windowId)) return null;
    if (!this.layout.windows.has(windowId)) return null;
    // The size given, else the drawn one, else the one the host knows: a window not yet shown has its dock too.
    let over: Map<number, Size> | undefined;
    if (w !== undefined && h !== undefined && w > 0 && h > 0) over = new Map([[windowId, { w, h }]]);
    else if (!this.deps.rects().has(windowId)) {
      const size = this.deps.sizeOf?.(windowId);
      if (!size) return null;
      over = new Map([[windowId, size]]);
    }
    return this.resolve(over).get(windowId) ?? null;
  }

  heightAnchor(windowId: number): HeightAnchor | null {
    if (!this.isLoaded && !this.touched.has(windowId)) return null;
    const s = this.layout.windows.get(windowId);
    return s ? heightAnchor(s, isFollow(s) ? this.deps.rects().get(s.to) : undefined, this.deps.screen()) : null;
  }

  onLayoutLoaded(json: string | null, version = 1): void {
    const rev = this.docksRev();
    const parsed = json === null ? null : parseUiLayout(json);
    this.wireVersion = version;
    // No rects in the record: the desktop layout has never been copied.
    const uncopied = !parsed?.rects;
    const moved = this.loadRects(parsed?.rects ?? null);
    // A record with rects was written after these migrations: its sizes and docks are the player's own.
    if (rev < 2 && uncopied) this.deps.adoptRadarDefaultSize?.();
    let base: UiLayout;
    let mustSave = false;
    if (this.deps.rectStore && version >= 2 && ((uncopied && parsed !== null) || moved)) mustSave = true;
    if (parsed) {
      base = { windows: new Map(parsed.windows) };
      // A layout saved before a window joined the snap set: that window docks where the default layout puts it, unless the
      // player already placed it (a stored position) or dropped it this session. Saved once: applySnapPositions writes the docked
      // position into storage as soon as the window is on screen, so a later load would find a stored position and skip this.
      const defaults = defaultLayout();
      for (const id of LATE_DEFAULT_DOCK_IDS) {
        const d = defaults.windows.get(id);
        if (d && !base.windows.has(id) && !this.touched.has(id) && !this.deps.fallback(id) && !(isFollow(d) && wouldLoop(base, id, d.to))) { base.windows.set(id, d); mustSave = true; }
      }
      // A window whose default has moved: an entry still exactly an earlier default takes the new one. Once per revision (kept
      // per character by the host): after that, an earlier-default entry is the player's own choice and stays.
      const steps: Array<[number, number, readonly FollowSnap[]]> = [
        [1, QUESTS_PINS_WINDOW_ID, [QUESTS_PINS_OLD_DEFAULT_DOCK]],
        [2, PINS_WINDOW_ID, PINS_OLD_DEFAULT_DOCKS],
      ];
      for (const [step, id, old] of steps) {
        if (rev >= step || !uncopied || this.touched.has(id) || !old.some((o) => isExactDock(base.windows.get(id), o))) continue;
        const d = defaults.windows.get(id)!;
        if (isFollow(d) && wouldLoop(base, id, d.to)) continue; // the player's own docks hang from this window: theirs stay
        base.windows.set(id, d); mustSave = true;
      }
    } else {
      const rects = this.deps.rects();
      const withFallback = new Map<number, Rect>();
      for (const id of SNAPPABLE_WINDOW_IDS) {
        const r = rects.get(id);
        if (r && this.deps.fallback(id)) withFallback.set(id, r);
      }
      const derived = deriveFromPositions(withFallback, this.deps.screen());
      const defaults = defaultLayout();
      const windows = new Map<number, WindowSnap>();
      for (const id of SNAPPABLE_WINDOW_IDS) {
        const s = this.deps.fallback(id) ? derived.windows.get(id) : defaults.windows.get(id);
        if (s) windows.set(id, s);
      }
      base = { windows };
      mustSave = json === null;
    }
    if (uncopied && this.deps.rectStore) this.deriveHiddenDocks(base);
    for (const id of this.touched) {
      const s = this.layout.windows.get(id);
      if (s) base.windows.set(id, s); else base.windows.delete(id);
    }
    for (const [id, s] of [...base.windows]) {
      if (this.touched.has(id) || !isFollow(s)) continue;
      if (wouldLoop(base, id, s.to)) base.windows.delete(id);
    }
    const before = serializeUiLayout(base);
    // With web rects a dock stays when its leader is closed or not drawn yet (the follower uses its stored place
    // meanwhile): logging in changes nothing.
    this.layout = this.deps.rectStore ? base : convertOrphans(base, this.deps.rects(), this.deps.screen());
    if (serializeUiLayout(this.layout) !== before) mustSave = true;
    if (this.droppedBeforeLoad) mustSave = true;
    this.isLoaded = true;
    this.droppedBeforeLoad = false;
    this.memRev = DOCKS_REV; // in memory too: a host whose storage throws still migrates once per session
    this.deps.markDocksRev?.(DOCKS_REV);
    this.placeDocks();
    if (mustSave) this.save();
  }

  /**
   * The first copy: a window that is closed or hidden at login (the panels window, the power bar, the combat window, a
   * closed chat) docks too, from its copied place and the size the host knows for it. A window with a dock already, or
   * with no copied place, is left alone.
   */
  private deriveHiddenDocks(base: UiLayout): void {
    const drawn = this.deps.rects();
    const screen = this.deps.screen();
    const all = new Map<number, Rect>();
    const hidden: number[] = [];
    for (const id of SNAPPABLE_WINDOW_IDS) {
      const r = drawn.get(id);
      if (r) { if (this.deps.fallback(id)) all.set(id, r); continue; }
      const at = this.deps.fallback(id);
      const size = at && this.deps.sizeOf?.(id);
      if (!at || !size) continue;
      // Where it would be drawn: a place saved on a larger screen is brought onto this one.
      all.set(id, { x: Math.max(0, Math.min(at.x, screen.w - size.w)), y: Math.max(0, Math.min(at.y, screen.h - size.h)), w: size.w, h: size.h });
      if (!base.windows.has(id) && !this.touched.has(id)) hidden.push(id);
    }
    if (hidden.length === 0) return;
    const derived = deriveFromPositions(all, screen);
    for (const id of hidden) {
      const s = derived.windows.get(id);
      if (s && !(isFollow(s) && wouldLoop(base, id, s.to))) base.windows.set(id, s);
    }
  }

  private visibleOnly(pos: Map<number, Pos>, skip?: (id: number) => boolean): Map<number, Pos> {
    const rects = this.deps.rects();
    const out = new Map<number, Pos>();
    for (const [id, p] of pos) if (rects.has(id) && !(skip && skip(id))) out.set(id, p);
    return out;
  }

  /** A new session starts: the hooks act again (teardown made them inert). */
  begin(): void {
    if (!this.active) this.deps.rectStore?.clear(); // nothing of the session that ended reaches this one
    this.active = true;
  }

  dragMove(windowId: number, rect: Rect, altKey: boolean): void {
    if (!this.active) return;
    this.dragging.add(windowId);
    if (altKey) { this.deps.showGuides([]); return; }
    this.deps.showGuides(detectSnap(windowId, rect, this.others(windowId), this.deps.screen(), this.layout).guides);
  }

  drop(windowId: number, rect: Rect, altKey: boolean): Rect {
    if (!this.active) { this.deps.showGuides([]); return { ...rect }; }
    this.dragging.delete(windowId);
    const before = this.layout.windows.get(windowId);
    const res = altKey ? null : detectSnap(windowId, rect, this.others(windowId), this.deps.screen(), this.layout);
    const out: Rect = res && res.snap ? res.rect : { ...rect };
    if (res && res.snap) this.layout.windows.set(windowId, res.snap);
    else this.layout.windows.delete(windowId);
    this.touched.add(windowId);
    if (!this.isLoaded) this.droppedBeforeLoad = true;
    this.deps.showGuides([]);

    const pos = this.resolve(
      new Map([[windowId, { w: out.w, h: out.h }]]),
      new Map([[windowId, { x: out.x, y: out.y }]]),
    );
    this.applyFollowers(windowId, pos);

    const after = this.layout.windows.get(windowId);
    const changed = JSON.stringify(before ?? null) !== JSON.stringify(after ?? null);
    if (changed && this.isLoaded) this.save();
    return out;
  }

  cancelDrag(windowId: number): void {
    this.dragging.delete(windowId);
    this.deps.showGuides([]);
  }

  followsChain(id: number, leader: number): boolean {
    let cur = id;
    for (let i = 0; i <= this.layout.windows.size; i++) {
      const s = this.layout.windows.get(cur);
      if (!s || !isFollow(s)) return false;
      if (s.to === leader) return true;
      cur = s.to;
    }
    return false;
  }

  /**
   * The window is being resized to `rect`: returns the rect it should take (a snapped window keeps its edge) and
   * re-places every window stuck to it, snapped or not, the way a drop does. Saves nothing.
   */
  adjustResize(windowId: number, rect: Rect): Rect {
    if (!this.active) return { ...rect };
    const own = this.layout.windows.has(windowId)
      ? this.resolve(
        new Map([[windowId, { w: rect.w, h: rect.h }]]),
        new Map([[windowId, { x: rect.x, y: rect.y }]]),
      ).get(windowId)
      : undefined;
    const at: Rect = own ? { x: own.x, y: own.y, w: rect.w, h: rect.h } : { ...rect };
    const pos = this.resolve(
      new Map([[windowId, { w: at.w, h: at.h }]]),
      new Map([[windowId, { x: at.x, y: at.y }]]),
    );
    this.applyFollowers(windowId, pos);
    return at;
  }

  placeFollowers(windowId: number): void {
    if (!this.active) return;
    const lead = this.deps.rects().get(windowId);
    if (!lead || lead.w <= 0 || lead.h <= 0) return; // not on screen
    this.applyFollowers(windowId, this.resolve(
      new Map([[windowId, { w: lead.w, h: lead.h }]]),
      new Map([[windowId, { x: lead.x, y: lead.y }]]),
    ));
  }

  /** Puts everything stuck to `leader`, directly or through a chain, at `pos`, except a window being dragged. */
  private applyFollowers(leader: number, pos: Map<number, Pos>): void {
    this.deps.applyPositions(this.visibleOnly(pos, (id) => id === leader || this.dragging.has(id) || !this.followsChain(id, leader)));
  }

  screenResized(): void {
    this.placeDocks();
  }

  /**
   * Fit, then docks, then every window not being dragged fully on screen: sizes follow the room at each docked edge,
   * the docks are placed at those sizes, and the clamp has the last word. A window the clamp moved takes its
   * followers with it. Saves nothing.
   */
  private placeDocks(): void {
    const place = (): void => this.deps.applyPositions(this.visibleOnly(this.resolve(), (id) => this.dragging.has(id)));
    place();
    if (this.deps.refit) {
      this.deps.refit();
      place();
    }
    if (this.deps.clamp?.()) {
      place();
      this.deps.clamp();
    }
  }

  resetLayout(): void {
    if (!this.active) return;
    const defaults = defaultLayout();
    this.layout = { windows: new Map(defaults.windows) };
    this.touched = new Set(SNAPPABLE_WINDOW_IDS);
    if (!this.isLoaded) this.droppedBeforeLoad = true;
    const store = this.deps.rectStore;
    if (store) {
      this.resetting = true;
      store.replaceAll(new Map()); // from here the desktop layout is not read again
      if (!this.isLoaded) this.resetBeforeLoad = true;
    }
    // With the web layout the transaction dock and the assess window go back too; neither snaps.
    const reset = store ? [...SNAPPABLE_WINDOW_IDS, ...RESET_ONLY_WINDOW_IDS] : SNAPPABLE_WINDOW_IDS;
    this.deps.resetSizes?.(reset); // first: the positions below resolve against the new sizes
    this.deps.clearGeometry(reset.filter((id) => !defaults.windows.has(id)));
    if (store) this.deps.applyWebLayout?.();
    this.resetting = false;
    this.placeDocks();
    this.save();
  }

  isDragging(windowId: number): boolean { return this.dragging.has(windowId); }

  teardown(): void {
    this.active = false;
    this.layout = { windows: new Map() };
    this.isLoaded = false;
    this.touched.clear();
    this.droppedBeforeLoad = false;
    this.dragging.clear();
    this.memRev = 0; // the next session may be another character's
    this.deps.rectStore?.clear();
    this.wireVersion = 1;
    this.resetBeforeLoad = false;
  }
}

/**
 * DreamWeave UI window snapping: the stateful controller between GameUI and the pure snap model.
 * Holds the layout, the windows dropped this session and the drag state; talks to the world only
 * through SnapControllerDeps. Session intents win over a layout that arrives after them.
 */
import {
  LATE_DEFAULT_DOCK_IDS, QUESTS_PINS_WINDOW_ID, isOldQuestsPinsDock, SNAPPABLE_WINDOW_IDS, defaultLayout, deriveFromPositions, detectSnap, convertOrphans, isFollow,
  parseUiLayout, resolveLayout, serializeUiLayout, wouldLoop,
  type Rect, type Screen, type UiLayout, type WindowSnap,
} from './snapModel.ts';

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
   * The one-shot Quests & Pins dock migration has run for this character (kept client-side, never in the layout JSON: the server
   * accepts only the root keys v and windows). Absent: an in-memory flag, so the migration runs once per controller.
   */
  qpDockMigrated?(): boolean;
  markQpDockMigrated?(): void;
}

export class SnapController implements WindowSnapHooks {
  private layout: UiLayout = { windows: new Map() };
  private isLoaded = false;
  private memMigrated = false;
  private qpMigrated(): boolean { return this.memMigrated || !!this.deps.qpDockMigrated?.(); }
  private touched = new Set<number>();
  private droppedBeforeLoad = false;
  private dragging = new Set<number>();
  /** False between a teardown and the next begin(): a drag that spans the session end must not touch the next one. */
  private active = true;

  constructor(private readonly deps: SnapControllerDeps) {}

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

  private save(): void { this.deps.save(serializeUiLayout(this.layout)); }

  placeFor(windowId: number, w?: number, h?: number): Pos | null {
    if (!this.isLoaded && !this.touched.has(windowId)) return null;
    if (!this.layout.windows.has(windowId)) return null;
    let over: Map<number, Size> | undefined;
    if (w !== undefined && h !== undefined) over = new Map([[windowId, { w, h }]]);
    else if (!this.deps.rects().has(windowId)) return null;
    return this.resolve(over).get(windowId) ?? null;
  }

  onLayoutLoaded(json: string | null): void {
    const parsed = json === null ? null : parseUiLayout(json);
    let base: UiLayout;
    let mustSave = false;
    if (parsed) {
      base = { windows: new Map(parsed.windows) };
      // A layout saved before a window joined the snap set: that window docks where the default layout puts it, unless the
      // player already placed it (a stored position) or dropped it this session. Saved once: applySnapPositions writes the docked
      // position into storage as soon as the window is on screen, so a later load would find a stored position and skip this.
      const defaults = defaultLayout();
      for (const id of LATE_DEFAULT_DOCK_IDS) {
        const d = defaults.windows.get(id);
        if (d && !base.windows.has(id) && !this.touched.has(id) && !this.deps.fallback(id)) { base.windows.set(id, d); mustSave = true; }
      }
      // Quests & Pins used to default to docking above the chat; an entry still exactly that moves to the new default.
      // One-shot (flag kept per character by the host): after the first load, an old-dock entry is the player's own choice and stays.
      const qp = defaults.windows.get(QUESTS_PINS_WINDOW_ID);
      if (qp && !this.qpMigrated() && !this.touched.has(QUESTS_PINS_WINDOW_ID) && isOldQuestsPinsDock(base.windows.get(QUESTS_PINS_WINDOW_ID))) {
        base.windows.set(QUESTS_PINS_WINDOW_ID, qp); mustSave = true;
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
    for (const id of this.touched) {
      const s = this.layout.windows.get(id);
      if (s) base.windows.set(id, s); else base.windows.delete(id);
    }
    for (const [id, s] of [...base.windows]) {
      if (this.touched.has(id) || !isFollow(s)) continue;
      if (wouldLoop(base, id, s.to)) base.windows.delete(id);
    }
    const before = serializeUiLayout(base);
    this.layout = convertOrphans(base, this.deps.rects(), this.deps.screen());
    if (serializeUiLayout(this.layout) !== before) mustSave = true;
    if (this.droppedBeforeLoad) mustSave = true;
    this.isLoaded = true;
    this.droppedBeforeLoad = false;
    this.memMigrated = true; // in memory too: a host whose storage throws still migrates once per session
    this.deps.markQpDockMigrated?.();
    this.deps.applyPositions(this.visibleOnly(this.resolve()));
    if (mustSave) this.save();
  }

  private visibleOnly(pos: Map<number, Pos>, skip?: (id: number) => boolean): Map<number, Pos> {
    const rects = this.deps.rects();
    const out = new Map<number, Pos>();
    for (const [id, p] of pos) if (rects.has(id) && !(skip && skip(id))) out.set(id, p);
    return out;
  }

  /** A new session starts: the hooks act again (teardown made them inert). */
  begin(): void { this.active = true; }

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
    this.deps.applyPositions(this.visibleOnly(pos, (id) => id === windowId || !this.followsChain(id, windowId)));

    const after = this.layout.windows.get(windowId);
    const changed = JSON.stringify(before ?? null) !== JSON.stringify(after ?? null);
    if (changed && this.isLoaded) this.save();
    return out;
  }

  cancelDrag(windowId: number): void {
    this.dragging.delete(windowId);
    this.deps.showGuides([]);
  }

  /** True when `id` follows `leader`, directly or through a chain. */
  private followsChain(id: number, leader: number): boolean {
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
    this.deps.applyPositions(this.visibleOnly(pos, (id) => id === windowId || !this.followsChain(id, windowId)));
    return at;
  }

  screenResized(): void {
    this.deps.applyPositions(this.visibleOnly(this.resolve(), (id) => this.dragging.has(id)));
  }

  resetLayout(): void {
    if (!this.active) return;
    const defaults = defaultLayout();
    this.layout = { windows: new Map(defaults.windows) };
    this.touched = new Set(SNAPPABLE_WINDOW_IDS);
    if (!this.isLoaded) this.droppedBeforeLoad = true;
    this.deps.clearGeometry(SNAPPABLE_WINDOW_IDS.filter((id) => !defaults.windows.has(id)));
    this.deps.applyPositions(this.visibleOnly(this.resolve()));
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
  }
}

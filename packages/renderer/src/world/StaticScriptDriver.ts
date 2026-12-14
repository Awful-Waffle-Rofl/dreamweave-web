/**
 * VISUAL.dat-static-default-scripts — DAT static objects run their Setup's
 * DefaultScript.
 *
 * Retail: every CPhysicsObj runs CPartArray::InitDefaults @ 00518980 →
 * CPhysicsObj::InitDefaults @ 005139d0, which calls
 * `play_script_internal(setup->default_script_id)` when the Setup has one.
 * The landblock's static objects (LandBlockInfo objects) and the EnvCell
 * stabs are CPhysicsObjs like any server object, so their wall-torch flames,
 * brazier fire, lamp glows, chimney/oven smoke and ambient sound loops come
 * from that call. The server never sends these objects, so the client must
 * start the script itself when the object is built.
 *
 * The renderers tag one anchor per such static (the per-object mesh, or a
 * transform-only anchor at the instanced object's frame) with
 * tagStaticScriptAnchor. The owners of the object trees (the landblock
 * streamer, the dungeon streamer) hand each tree to attach() when it enters
 * the scene and to detach() before it is disposed.
 *
 * Particles follow the anchor's effective visibility each frame (sync()):
 * a static in a cell that is not drawn (portal/PVS gated) or on a block
 * outside the full-detail ring draws nothing, its emitters included — retail
 * only draws the objects of the cells it draws (CObjCell::draw_visible).
 */

/**
 * C3-z: what the driver reads of an anchor node (this module imports no three; an `Object3D` satisfies it): its tags, whether it and every ancestor is visible and the chain
 * reaches a scene, and a walk of a tree for the tagged anchors under it.
 */
export interface ScriptNode {
  visible: boolean;
  readonly userData: Record<string, unknown>;
  readonly parent: ScriptNode | null;
  /** True on a three `Scene` only. */
  readonly isScene?: boolean;
  traverse(visit: (node: ScriptNode) => void): void;
  /** A three `Object3D`'s world matrix, which the nearest-first start order reads (what `getWorldPosition` reads: refresh the chain, then the translation). */
  updateWorldMatrix?(updateParents: boolean, updateChildren: boolean): void;
  readonly matrixWorld?: { readonly elements: ArrayLike<number> };
}

/** userData key: the DefaultScript id (0x33…) to play on this anchor. */
export const STATIC_SCRIPT_KEY = 'staticDefaultScript';

/** Mark an anchor as a DAT static whose Setup DefaultScript plays while it is in the scene. */
export function tagStaticScriptAnchor(anchor: Pick<ScriptNode, 'userData'>, setupId: number, scriptId: number): void {
  anchor.userData.setupId = setupId;
  anchor.userData[STATIC_SCRIPT_KEY] = scriptId;
}

export interface StaticScriptDriverDeps {
  /** Start the script on the anchor (PhysicsScriptPlayer.play). */
  play(scriptId: number, anchor: ScriptNode): void;
  /** Stop every script / emitter / timer the anchor owns (PhysicsScriptPlayer.stopForAnchor). */
  stop(anchor: ScriptNode): void;
  /** Show / hide the anchor's emitters (PhysicsScriptPlayer.setAnchorParticlesVisible). */
  setParticlesVisible(anchor: ScriptNode, visible: boolean): void;
  /**
   * Streamed DATs: null when the script (and the files it plays) are
   * resident, else a promise for their arrival — the static then starts on
   * arrival instead of playing a script that is not there (retail's
   * DBObj::Get blocks until the file is local). Absent → always resident.
   */
  scriptPending?(scriptId: number): Promise<void> | null;
}

/**
 * PERF.static-script-stagger - a per-frame budget for starting DefaultScripts.
 * A block crossing in scripted scenery (Patriarch valley's snow pines, Setups
 * 0x02000406 / 0x02000407) attached about 250 anchors at once, and the frame
 * after it started all of them: about 0.035 ms a start at 1x and about 0.4 ms
 * at a 4x CPU throttle (live, 2026-12-03: the start frame's fx phase rose
 * 7-11 ms over its median at 1x and 84-131 ms at 4x for 251 starts).
 */
export interface StaticScriptStartBudget {
  /** Stop starting once this much time has passed in this sync (after minStarts). */
  budgetMs: number;
  /** Always start at least this many a frame, so a slow machine still drains a burst in a bounded number of frames. */
  minStarts: number;
  /** Start the anchors nearest to this point (world x / z) first: what is in view starts before what is far. */
  viewer: { x: number; z: number } | null;
  /** Clock (tests); default performance.now. */
  now?: () => number;
}

/** Starts a frame: about 85 at 1x (a 251-start burst over 3 frames), never fewer than 16 (at 4x, 16 frames). */
export const STATIC_SCRIPT_START_BUDGET_MS = 3;
export const STATIC_SCRIPT_MIN_STARTS = 16;
/** The nearest-first order is kept until the pending set changes or the viewer moves this far (m). */
export const STATIC_SCRIPT_RESORT_DISTANCE = 10;

/**
 * The budget for this frame's sync: none (start everything, as before) while
 * the portal-space cover hides the world, since an arrival's statics then
 * start in one frame nobody sees; otherwise the per-frame budget, nearest to
 * the player first.
 */
export function staticScriptStartBudget(covered: boolean, playerX: number, playerZ: number): StaticScriptStartBudget | null {
  if (covered) return null;
  return { budgetMs: STATIC_SCRIPT_START_BUDGET_MS, minStarts: STATIC_SCRIPT_MIN_STARTS, viewer: { x: playerX, z: playerZ } };
}

const _pos = { x: 0, y: 0, z: 0 };

/** The node's world position (Object3D.getWorldPosition: refresh the chain, read the matrix translation); the origin for a node with no matrix. */
function worldPositionOf(node: ScriptNode, out: { x: number; y: number; z: number }): void {
  node.updateWorldMatrix?.(true, false);
  const e = node.matrixWorld?.elements;
  if (e) { out.x = e[12]; out.y = e[13]; out.z = e[14]; } else { out.x = 0; out.y = 0; out.z = 0; }
}

/** Whether a node and every ancestor are visible, and the chain reaches a scene. */
function effectivelyVisible(node: ScriptNode): boolean {
  let n: ScriptNode = node;
  for (;;) {
    if (!n.visible) return false;
    if (!n.parent) return n.isScene === true;
    n = n.parent;
  }
}

export class StaticScriptDriver {
  /** Tagged anchors that entered the scene and start on the next sync(). */
  private readonly pending = new Set<ScriptNode>();
  /** Running anchors → the visibility last applied to their emitters. */
  private readonly running = new Map<ScriptNode, boolean>();
  /**
   * FX.static-script-never-retried — statics waiting for their streamed
   * script → the arrival they wait on (only the latest counts).
   */
  private readonly waiting = new Map<ScriptNode, Promise<void>>();
  /** Statics whose wait ended: they play on the next sync without asking again (once). */
  private readonly arrived = new Set<ScriptNode>();
  /**
   * PERF.static-script-stagger - the nearest-first order of `pending`, kept
   * across frames: bumped on every add / removal other than a start, re-sorted
   * only then or when the viewer moved STATIC_SCRIPT_RESORT_DISTANCE. Starts
   * consume it from `orderAt`.
   */
  private pendingVersion = 0;
  private order: ScriptNode[] = [];
  private orderAt = 0;
  private orderVersion = -1;
  private orderViewer = { x: 0, z: 0 };

  constructor(private readonly deps: StaticScriptDriverDeps) {}

  /** Number of statics whose DefaultScript is running. */
  get count(): number { return this.running.size; }

  /** Whether an anchor is one of this driver's (the server-object script cap ignores them). */
  owns(anchor: ScriptNode): boolean { return this.running.has(anchor) || this.pending.has(anchor) || this.waiting.has(anchor); }

  /**
   * A tree entered the scene: its tagged statics start their DefaultScript
   * on the next sync() (the frame loop, not the time-budgeted load step).
   */
  attach(root: ScriptNode): void {
    root.traverse(node => {
      if (node.userData[STATIC_SCRIPT_KEY] && !this.running.has(node) && !this.pending.has(node)) {
        this.pending.add(node);
        this.pendingVersion++;
      }
    });
  }

  /**
   * A tree is leaving the scene: stop its statics' scripts and emitters.
   * (FX.relog-leak: a static that only animates has no anchor here any more; the streamer
   * hands its animation host's record back, which ends whatever its hooks started.)
   */
  detach(root: ScriptNode): void {
    if (this.running.size > 0 || this.pending.size > 0 || this.waiting.size > 0) {
      root.traverse(node => {
        if (this.pending.delete(node)) this.pendingVersion++;
        this.waiting.delete(node);
        this.arrived.delete(node);
        if (this.running.delete(node)) this.deps.stop(node);
      });
    }
  }

  /**
   * The pending anchors nearest to `v` first, from the kept order: re-sorted
   * only when the pending set changed or the viewer moved more than
   * STATIC_SCRIPT_RESORT_DISTANCE since the last sort. Yields from the first
   * not yet consumed.
   */
  private *nearestFirst(v: { x: number; z: number }, mayResort: boolean): Generator<ScriptNode> {
    const moved = (v.x - this.orderViewer.x) ** 2 + (v.z - this.orderViewer.z) ** 2 > STATIC_SCRIPT_RESORT_DISTANCE ** 2;
    if (mayResort && (this.orderVersion !== this.pendingVersion || moved)) {
      const list = [...this.pending];
      const d = new Map<ScriptNode, number>();
      for (const a of list) { worldPositionOf(a, _pos); d.set(a, (_pos.x - v.x) ** 2 + (_pos.z - v.z) ** 2); }
      list.sort((a, b) => d.get(a)! - d.get(b)!);
      this.order = list;
      this.orderAt = 0;
      this.orderVersion = this.pendingVersion;
      this.orderViewer = { x: v.x, z: v.z };
    }
    for (let i = this.orderAt; i < this.order.length; i++) yield this.order[i];
  }

  /** Statics attached but not started yet (budgeted starts carry over to the next frame). */
  get pendingCount(): number { return this.pending.size; }

  /**
   * Per frame: start what entered the scene; emitters draw exactly while
   * their static does. With a budget only part of a burst starts, nearest to
   * the viewer first; the rest stay pending for the next sync.
   */
  sync(budget: StaticScriptStartBudget | null = null): void {
    if (this.pending.size > 0) {
      const now = budget?.now ?? (() => performance.now());
      const t0 = budget ? now() : 0; // the ordering below counts against the budget too
      // No more than minStarts pending: everything starts this frame, so no sort is paid for it (a still valid
      // kept order is used as is, for a stable nearest-first sequence).
      const v = budget?.viewer ?? null;
      const ordered = !v ? null
        : this.pending.size > budget!.minStarts ? this.nearestFirst(v, true)
        : this.orderVersion === this.pendingVersion ? this.nearestFirst(v, false) : null;
      let started = 0;
      for (const anchor of ordered ?? this.pending) {
        if (ordered && !this.pending.has(anchor)) continue; // detached since the order was taken
        if (budget && started >= budget.minStarts && now() - t0 >= budget.budgetMs) break;
        this.pending.delete(anchor);
        const scriptId = anchor.userData[STATIC_SCRIPT_KEY] as number;
        const wait = this.arrived.delete(anchor) ? null : this.deps.scriptPending?.(scriptId) ?? null;
        if (wait) {
          // Started once the files land (next sync), unless it left the
          // scene; a failed fetch falls through to a plain play once.
          this.waiting.set(anchor, wait);
          const retry = (): void => {
            if (this.waiting.get(anchor) !== wait) return;
            this.waiting.delete(anchor);
            this.arrived.add(anchor);
            this.pending.add(anchor);
            this.pendingVersion++;
          };
          wait.then(retry, retry);
          continue;
        }
        this.deps.play(scriptId, anchor);
        this.running.set(anchor, true);
        started++;
      }
      if (ordered) while (this.orderAt < this.order.length && !this.pending.has(this.order[this.orderAt])) this.orderAt++;
    }
    for (const [anchor, was] of this.running) {
      const visible = effectivelyVisible(anchor);
      if (visible === was) continue;
      this.running.set(anchor, visible);
      this.deps.setParticlesVisible(anchor, visible);
    }
  }
}

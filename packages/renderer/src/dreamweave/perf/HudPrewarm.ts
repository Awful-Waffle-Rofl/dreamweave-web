/**
 * DreamWeave perf (HUD build split, PR 5): warm the HUD's caches while the player sits on the character-select
 * screen, so the first renderHUD at login hits them instead of filling them.
 *
 * What a cold first login pays inside renderHUD (design section 2): art data URLs (UITextureLoader's per-texture
 * cache, about 24% of renderHUD), the first tinted glyph sheet of each font and colour (ACFontRenderer's LRU,
 * part of the 27% text share), the layout description resolve (LayoutRenderer.getResolvedLayout, 10%), and the
 * first-call Intl setup behind toLocaleString. All of it is idle CPU at select. This module fills those very
 * caches (it calls the same methods render does, so the keys are the ones renderHUD hits) and draws nothing.
 *
 * Rules: runs only while the character-select screen is shown, in idle-time slices of at most 8 ms of work,
 * stops at once when select is left or Play is pressed (the tunnel opens while currentScreen is still
 * character-select), and runs at most once per page. A slice takes another step only when the last step's
 * class (intl, layout, texture, sheet), at its decaying average cost, still fits in the budget left (and in the
 * idle deadline); a step that is itself longer than the budget runs alone, and `maxSliceMs` records the worst slice.
 *
 * ON BY DEFAULT in the DreamWeave edition (HUD_PREWARM_DREAMWEAVE_DEFAULT): it changes no pixel. `?hudprewarm=0`
 * turns it off on every build; `?hudprewarm=1` turns it on only where URL overrides are honoured. The upstream
 * edition defaults to off.
 */
import { isDreamWeave } from '../edition.js';
import { urlOverridesEnabled } from '../../config/urlOverrides.js';
import type { LayoutDescData } from '@ac/dat-parser/file-types/LayoutDesc.js';
import type { LayoutPrewarmStep } from '../../ui/LayoutRenderer.js';
import { GAMEPLAY_LAYOUT_ID, MAIN_CHAT_WINDOW, FLOATY_CHAT_WINDOWS } from '../../ui/FloatyChatModel.js';
import { COMBAT_WINDOW } from '../../ui/CombatWindow.js';

/** The DreamWeave edition's default for `?hudprewarm=`. */
export const HUD_PREWARM_DREAMWEAVE_DEFAULT = true;
/** Most work (ms) one idle slice does before it hands the thread back. */
export const HUD_PREWARM_SLICE_MS = 8;
/** Most tinted sheets the prewarm leaves in one font's cache (ACFontRenderer's LRU holds 48 per cache). */
export const HUD_PREWARM_SHEET_LIMIT = 24;

export type HudPrewarmState = 'idle' | 'running' | 'done' | 'stopped' | 'skipped' | 'failed';

/** The kinds of step the run yields; each has its own running cost estimate. */
type StepClass = 'intl' | 'layout' | 'texture' | 'sheet';

/** `window.__ac.hudPrewarm`. */
export interface HudPrewarmReadings {
  state: HudPrewarmState;
  /** Distinct layouts resolved (or already resolved). */
  layouts: number;
  /** Distinct UI textures whose data URL is cached. */
  textures: number;
  /** Tinted glyph sheets built (not counting ones already cached). */
  fontSheets: number;
  /** Total ms spent inside slices. */
  workMs: number;
  slices: number;
}

const SWITCH_OFF = new Set(['0', 'false', 'off', 'no']);
const SWITCH_ON = new Set(['1', 'true', 'on', 'yes']);

export interface HudPrewarmInputs {
  /** The page URL's query string. */
  search: string;
  /** isDreamWeave(). */
  dreamWeave: boolean;
  /** urlOverridesEnabled(): a dev server or a VITE_ACJS_URL_OVERRIDES=1 build. */
  urlOverrides: boolean;
  /** The DreamWeave edition's default (HUD_PREWARM_DREAMWEAVE_DEFAULT). */
  dreamWeaveDefault?: boolean;
}

/**
 * The switch. `?hudprewarm=0` (or false/off/no) turns it off on every build. `?hudprewarm=1` (or true/on/yes)
 * turns it on only where URL overrides are honoured (either edition). Otherwise: the DreamWeave edition's
 * default, and off in the upstream edition.
 */
export function hudPrewarmOn(i: HudPrewarmInputs): boolean {
  const raw = new URLSearchParams(i.search).get('hudprewarm');
  const v = raw === null ? null : raw.toLowerCase();
  if (v !== null && SWITCH_OFF.has(v)) return false;
  if (v !== null && SWITCH_ON.has(v) && i.urlOverrides) return true;
  return i.dreamWeave ? (i.dreamWeaveDefault ?? HUD_PREWARM_DREAMWEAVE_DEFAULT) : false;
}

export interface HudPrewarmTargetSpec { layoutId: number; rootElementId?: number }

/**
 * The layouts (and subtree roots) renderHUD renders, in the order it renders them. Shown at login first, the
 * panels hidden at a normal login (floating chats, spell bar, combat bar) last. Both vitals clusters are listed:
 * which one renders depends on the sideBySideVitals option.
 */
export const HUD_PREWARM_TARGETS: readonly HudPrewarmTargetSpec[] = [
  { layoutId: 0x2100006c, rootElementId: 0x100005f9 },
  { layoutId: 0x21000075, rootElementId: 0x100006d4 },
  { layoutId: 0x21000071 },
  { layoutId: MAIN_CHAT_WINDOW.layoutId, rootElementId: MAIN_CHAT_WINDOW.rootElementId },
  { layoutId: 0x21000070, rootElementId: 0x10000602 },
  ...FLOATY_CHAT_WINDOWS.map((def) => ({ layoutId: GAMEPLAY_LAYOUT_ID, rootElementId: def.elementId })),
  { layoutId: 0x21000010, rootElementId: 0x1000009f },
  { layoutId: COMBAT_WINDOW.combatPage.layout, rootElementId: COMBAT_WINDOW.combatPage.root },
];

/** The slice of LayoutRenderer the prewarm drives (fakes stand in for it in tests). */
export interface HudPrewarmLayouts {
  getResolvedLayout(layoutId: number): LayoutDescData | null;
  prewarmLayout(layout: LayoutDescData, rootElementId?: number, fontSheetLimit?: number, seen?: Set<string>): Iterator<LayoutPrewarmStep>;
}

/** The slice of UIManager the prewarm reads. */
export interface HudPrewarmScreens {
  readonly currentScreen: string | undefined;
  on(event: string, callback: (screen: string | undefined) => void): void;
  off(event: string, callback: (screen: string | undefined) => void): void;
}

export interface HudPrewarmDeps {
  /** Null when the dats are not loaded yet (first-run file import): the prewarm skips. */
  layouts: HudPrewarmLayouts | null;
  screens: HudPrewarmScreens;
  /** The switch, read once. */
  on: boolean;
  /** ms clock (performance.now). */
  now: () => number;
  /** Schedule `run` for the next idle time (handing it the idle deadline when there is one); returns a cancel function. */
  schedule: (run: (deadline?: { timeRemaining(): number }) => void) => () => void;
  /** True once the tunnel is open (the player pressed Play): the prewarm stops for good. */
  blocked?: () => boolean;
  /** True while the browser has input waiting: the slice ends early. */
  inputPending?: () => boolean;
  /** The first-call Intl setup (default `(0).toLocaleString()`). */
  warmIntl?: () => void;
  targets?: readonly HudPrewarmTargetSpec[];
  sliceMs?: number;
  sheetLimit?: number;
}

export class HudPrewarm {
  private readonly deps: HudPrewarmDeps;
  private state: HudPrewarmState = 'idle';
  private layoutIds = new Set<number>();
  private textureIds = new Set<number>();
  private fontSheets = 0;
  private workMs = 0;
  private slices = 0;
  /** Longest single slice, ms (a step longer than the budget runs to its end). */
  maxSliceMs = 0;
  /** Running cost estimate per step class, ms (a decaying average, so one slow step does not pin every later slice). */
  private readonly estimate: Partial<Record<StepClass, number>> = {};
  private lastClass: StepClass | null = null;
  private started = false;
  private cancel: (() => void) | null = null;
  private units: Generator<StepClass, void, void> | null = null;
  private readonly onScreen = (screen: string | undefined): void => this.screenChanged(screen);

  constructor(deps: HudPrewarmDeps) {
    this.deps = deps;
  }

  get readings(): HudPrewarmReadings {
    return {
      state: this.state,
      layouts: this.layoutIds.size,
      textures: this.textureIds.size,
      fontSheets: this.fontSheets,
      workMs: this.workMs,
      slices: this.slices,
    };
  }

  /** Begin watching the screen: starts now when select is already up. */
  attach(): void {
    if (!this.deps.on) return;
    this.deps.screens.on('screen-change', this.onScreen);
    if (this.deps.screens.currentScreen === 'character-select') this.start();
  }

  /** Stop watching (page teardown, tests). */
  detach(): void {
    this.deps.screens.off('screen-change', this.onScreen);
    this.stop();
  }

  private screenChanged(screen: string | undefined): void {
    if (screen === 'character-select') this.start();
    else this.stop();
  }

  private start(): void {
    if (this.started) return;   // once per page, whether it finished, was stopped or was skipped
    this.started = true;
    if (!this.deps.layouts) { this.state = 'skipped'; return; }
    this.state = 'running';
    this.units = this.run(this.deps.layouts);
    this.cancel = this.deps.schedule((d) => this.slice(d));
  }

  /** Stop for good (leaving select, the Play press, page teardown). */
  stop(): void {
    if (this.state !== 'running') return;
    this.cancel?.();
    this.cancel = null;
    this.units?.return();
    this.units = null;
    this.state = 'stopped';
  }

  private slice(deadline?: { timeRemaining(): number }): void {
    this.cancel = null;
    if (this.state !== 'running' || !this.units) return;
    if (this.deps.blocked?.()) { this.stop(); return; }
    let budget = this.deps.sliceMs ?? HUD_PREWARM_SLICE_MS;
    const remaining = deadline?.timeRemaining?.();
    if (typeof remaining === 'number') budget = Math.min(budget, remaining);
    const t0 = this.deps.now();
    let finished = false;
    try {
      for (let first = true; ; first = false) {
        // Another step only when the last step's class, at its running estimate, still fits in what is left of
        // the budget (the first step of a slice always runs, so a step longer than the budget cannot stall the run).
        if (!first) {
          const guess = this.lastClass ? (this.estimate[this.lastClass] ?? 0) : 0;
          if (this.deps.now() - t0 + guess > budget || this.deps.inputPending?.() || this.deps.blocked?.()) break;
        }
        const u0 = this.deps.now();
        const r: IteratorResult<StepClass, void> = this.units.next();
        const cost = this.deps.now() - u0;
        if (r.done) { finished = true; break; }
        const cls = r.value;
        const prev = this.estimate[cls];
        this.estimate[cls] = prev === undefined ? cost : 0.7 * prev + 0.3 * cost;
        this.lastClass = cls;
      }
    } catch (e) {
      console.warn('[AC] HUD prewarm failed:', e);
      this.state = 'failed';
      this.units = null;
    }
    const spent = this.deps.now() - t0;
    this.workMs += spent;
    this.slices++;
    if (spent > this.maxSliceMs) this.maxSliceMs = spent;
    if (this.state === 'running' && this.deps.blocked?.()) { this.stop(); return; }
    if (this.state !== 'running') return;   // skipped, failed or stopped during the slice
    if (finished) { this.state = 'done'; this.units = null; return; }
    this.cancel = this.deps.schedule((d) => this.slice(d));
  }

  /** One unit of work per yield, in priority order. */
  private *run(layouts: HudPrewarmLayouts): Generator<StepClass, void, void> {
    (this.deps.warmIntl ?? (() => { (0).toLocaleString(); }))();
    yield 'intl';
    const limit = this.deps.sheetLimit ?? HUD_PREWARM_SHEET_LIMIT;
    let first = true;
    const seen = new Set<string>();   // (font, colour, outline) tuples already warmed, across every layout
    for (const { layoutId, rootElementId } of this.deps.targets ?? HUD_PREWARM_TARGETS) {
      const layout = layouts.getResolvedLayout(layoutId);
      if (!layout) {
        // The first layout missing means the language dat is not usable: quit quietly.
        if (first) { this.state = 'skipped'; return; }
        yield 'layout';
        continue;
      }
      first = false;
      this.layoutIds.add(layoutId);
      yield 'layout';
      const steps = layouts.prewarmLayout(layout, rootElementId, limit, seen);
      for (let s = steps.next(); !s.done; s = steps.next()) {
        const step = s.value;
        if (step.kind === 'texture') { if (step.ok) this.textureIds.add(step.id); }
        else this.fontSheets += step.built;
        yield step.kind;
      }
    }
  }
}

/** The scheduler: requestIdleCallback with a setTimeout fallback. */
export function idleSchedule(run: (deadline?: { timeRemaining(): number }) => void): () => void {
  const w = globalThis as {
    requestIdleCallback?: (cb: (d: { timeRemaining(): number }) => void, opts?: { timeout: number }) => number;
    cancelIdleCallback?: (id: number) => void;
  };
  if (typeof w.requestIdleCallback === 'function') {
    const id = w.requestIdleCallback(run, { timeout: 1000 });
    return () => w.cancelIdleCallback?.(id);
  }
  const id = setTimeout(() => run(), 16);
  return () => clearTimeout(id);
}

/** main.ts's one call: the real switch (URL, edition, URL-override gate), real clock and scheduler. */
export function installHudPrewarm(layouts: HudPrewarmLayouts | null, screens: HudPrewarmScreens, blocked?: () => boolean): HudPrewarm {
  const prewarm = new HudPrewarm({
    layouts,
    screens,
    on: hudPrewarmOn({
      search: typeof location !== 'undefined' ? location.search : '',
      dreamWeave: isDreamWeave(),
      urlOverrides: urlOverridesEnabled(),
    }),
    now: () => performance.now(),
    schedule: idleSchedule,
    blocked,
    inputPending: () => (globalThis as { navigator?: { scheduling?: { isInputPending?: () => boolean } } })
      .navigator?.scheduling?.isInputPending?.() === true,
  });
  prewarm.attach();
  return prewarm;
}

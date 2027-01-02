/**
 * DreamWeave quest direction marker: a screen-space (DOM, not depth-tested) marker for the tracked quest pin, so the player still
 * sees which way to go when the beam is behind a wall or door. In view: a gold diamond with the distance under it. Off-screen or
 * behind the camera: an arrow on an inset edge pointing toward the target (questDirectionMath.ts). Takes no pointer events.
 *
 * It follows the SAME pin the beam draws (the quest pin watch, so routeWaypoint / gated redirection is already in the pin's
 * coordinates) under questDirectionMarkerVisible (questPin.ts). Two steps per frame: setTarget (with the beam update, early in the
 * frame) decides whether and what to show; place (after the camera moved and the world rendered) projects it, so it never lags the
 * canvas. Per frame it allocates nothing: reused vectors and result, DOM writes only on change.
 *
 * A kill task route's pin has a second one of these (KILL_TASK_DIRECTION_STYLE): cyan, its arrows on a ring further in, so two arrows
 * pointing the same way never cover each other.
 */
import { worldToViewInto, type CameraMatrices, type PointOut } from '@ac/world-geom/cameraMatrices.js';
import type { TrackerPin } from './questTracker.js';
import { KILL_TASK_PIN_COLOR, QUEST_PIN_COLOR, questDirectionMarkerVisible } from './questPin.js';
import { ZLayer, zLayer } from '../../ui/ZIndexRegistry.js';
import { formatPinDistance, pinWorld, type Vec3 } from '../pins/pinPlacement.js';
import {
  QUEST_DIRECTION_EDGE_INSET, QUEST_DIRECTION_LIFT, makePlacement, placeDirection, questDirectionWanted,
  type QuestDirectionPlacement,
} from './questDirectionMath.js';

export const QUEST_DIRECTION_ROOT_ID = 'dw-quest-direction';
export const KILL_TASK_DIRECTION_ROOT_ID = 'dw-kill-task-direction';
/** What tells one marker from another: its root's id, its colour, and how far from the viewport's edges its arrows stand (CSS px). */
export interface QuestDirectionStyle { readonly id: string; readonly color: string; readonly inset: number }
export const QUEST_DIRECTION_STYLE: QuestDirectionStyle = { id: QUEST_DIRECTION_ROOT_ID, color: QUEST_PIN_COLOR, inset: QUEST_DIRECTION_EDGE_INSET };
export const KILL_TASK_DIRECTION_STYLE: QuestDirectionStyle = { id: KILL_TASK_DIRECTION_ROOT_ID, color: KILL_TASK_PIN_COLOR, inset: 2 * QUEST_DIRECTION_EDGE_INSET };
/** Marker sizes in CSS px: the in-view diamond and the edge arrow. The svg viewBox stays -10 -10 20 20, so each scales by size / 20. */
export const QUEST_DIAMOND_PX = 30;
export const QUEST_ARROW_PX = 32;
/** The distance label's font size, and its gap below the larger icon. */
export const QUEST_LABEL_FONT_PX = 13;
const VIEWBOX = 20;
/** Arrow nudge: slides toward the pointing direction and back. Applied to the path inside the rotated svg, in the arrow's own frame. */
export const QUEST_ARROW_NUDGE_PX = 5;
/** Diamond bob: rises and falls on screen y. */
export const QUEST_DIAMOND_BOB_PX = 5;
export const QUEST_ARROW_NUDGE_MS = 1200;
export const QUEST_DIAMOND_BOB_MS = 1600;
export const QUEST_ARROW_CLASS = 'dw-qd-nudge';
export const QUEST_DIAMOND_CLASS = 'dw-qd-bob';
// Transforms on an svg child are in user units, so the nudge (inside the scaled viewBox) is converted from screen px.
const NUDGE_UNITS = Math.round((QUEST_ARROW_NUDGE_PX * VIEWBOX / QUEST_ARROW_PX) * 1000) / 1000;
/**
 * The marker's animation CSS (compositor-only: transform). Under prefers-reduced-motion nothing animates and the sizes still apply.
 * Exported so tests can pin the generated rules.
 */
export const QUEST_DIRECTION_CSS =
  `@keyframes dw-qd-nudge{0%,100%{transform:translateX(0)}50%{transform:translateX(${NUDGE_UNITS}px)}}`
  + `@keyframes dw-qd-bob{0%,100%{transform:translateY(0)}50%{transform:translateY(-${QUEST_DIAMOND_BOB_PX}px)}}`
  + `.${QUEST_ARROW_CLASS}{animation:dw-qd-nudge ${QUEST_ARROW_NUDGE_MS}ms ease-in-out infinite}`
  + `.${QUEST_DIAMOND_CLASS}{animation:dw-qd-bob ${QUEST_DIAMOND_BOB_MS}ms ease-in-out infinite}`
  + `@media (prefers-reduced-motion: reduce){.${QUEST_ARROW_CLASS},.${QUEST_DIAMOND_CLASS}{animation:none}}`;
const OPACITY = '0.85';
const OUTLINE = '#1a1206';
const SVG_NS = 'http://www.w3.org/2000/svg';

export class QuestDirectionMarker {
  private root: HTMLDivElement | null = null;
  private diamond!: SVGSVGElement;
  private arrow!: SVGSVGElement;
  private text!: HTMLDivElement;
  private shown = false;
  private lastKind = '';
  private lastTx = NaN;
  private lastTy = NaN;
  private lastDist = NaN;
  private active = false;
  private dist = 0;
  /** Metres of walk past the marker (TrackerPin.beyondM): shown in its distance, never in whether it hides. */
  private beyond = 0;
  private lastRot = NaN;
  private pin: TrackerPin | null = null;
  private world: Vec3 = { x: 0, y: 0, z: 0 };
  private readonly view: PointOut = { x: 0, y: 0, z: 0 };
  private readonly out: QuestDirectionPlacement = makePlacement();

  /** `mount` puts the root where it should live (main.ts: inside GameUI's HUD container, so windows cover it); default is document.body. */
  constructor(
    private readonly doc: Document | null = typeof document === 'undefined' ? null : document,
    private readonly mount: ((el: HTMLElement) => void) | null = null,
    private readonly look: QuestDirectionStyle = QUEST_DIRECTION_STYLE,
  ) {}

  /** True while the marker is on screen (tests). */
  get visible(): boolean { return this.shown; }
  get element(): HTMLElement | null { return this.root; }
  /** True when the last setTarget left a target to place (tests). */
  get hasTarget(): boolean { return this.active; }

  /** No target: nothing to place, and the element hides. */
  hide(): void {
    this.active = false;
    if (!this.shown || !this.root) { this.shown = false; return; }
    this.root.style.display = 'none';
    this.shown = false;
  }

  /**
   * Early in the frame. `pin` is the EFFECTIVE quest pin (null: none), `enabled` the Options toggle, `viewer` the player's world
   * position, `viewerCellId` the radar's viewer cell. Decides whether the marker is wanted; `place` draws it.
   */
  setTarget(enabled: boolean, pin: TrackerPin | null, viewer: Vec3, playerInDungeon: boolean, viewerCellId: number): void {
    if (!enabled || !questDirectionMarkerVisible(pin, playerInDungeon, viewerCellId)) { this.hide(); return; }
    if (this.pin !== pin) { this.pin = pin; this.world = pinWorld(pin!); }
    const w = this.world;
    this.dist = Math.hypot(w.x - viewer.x, w.y - viewer.y, w.z - viewer.z);
    if (!questDirectionWanted(this.dist)) { this.hide(); return; }
    this.beyond = pin!.beyondM ?? 0;
    this.active = true;
  }

  /** After the camera update and the render: project the target with the camera as it is now (`camera.view` current). `width`/`height` are CSS pixels. */
  place(camera: CameraMatrices, width: number, height: number): void {
    if (!this.active) return;
    const w = this.world;
    worldToViewInto(this.view, camera, w.x, w.y + QUEST_DIRECTION_LIFT, w.z);
    const pe = camera.projection;
    const p = placeDirection(this.view.x, this.view.y, this.view.z, pe[0]!, pe[5]!, width, height, this.look.inset, this.out, QUEST_DIRECTION_EDGE_INSET);
    this.apply(p, this.dist + this.beyond);
  }

  private ensureDom(): boolean {
    if (this.root) return true;
    const d = this.doc;
    if (!d || !d.body) return false;
    const root = d.createElement('div');
    root.id = this.look.id;
    root.style.cssText = `position:absolute;left:0;top:0;width:0;height:0;pointer-events:none;z-index:${zLayer(ZLayer.QUEST_DIRECTION)};display:none;`
      + `opacity:${OPACITY};will-change:transform;user-select:none;`;
    const style = d.createElement('style');
    style.textContent = QUEST_DIRECTION_CSS;
    root.appendChild(style);
    const mk = (path: string, px: number, cls: string, animateSvg: boolean): SVGSVGElement => {
      const s = d.createElementNS(SVG_NS, 'svg');
      s.setAttribute('viewBox', '-10 -10 20 20');
      s.setAttribute('width', String(px));
      s.setAttribute('height', String(px));
      s.style.cssText = `position:absolute;left:${-px / 2}px;top:${-px / 2}px;pointer-events:none;overflow:visible;display:none;`;
      // The arrow svg is rotated (inline transform), so its animation goes on the path inside it: the slide then follows the pointing direction.
      // The diamond svg is never rotated, so it bobs as a whole, in screen px.
      if (animateSvg) s.setAttribute('class', cls);
      const p = d.createElementNS(SVG_NS, 'path');
      p.setAttribute('d', path);
      p.setAttribute('fill', this.look.color);
      p.setAttribute('stroke', OUTLINE);
      p.setAttribute('stroke-width', '2');
      p.setAttribute('stroke-linejoin', 'round');
      if (!animateSvg) p.setAttribute('class', cls);
      s.appendChild(p);
      root.appendChild(s);
      return s;
    };
    this.diamond = mk('M0 -9 L7 0 L0 9 L-7 0 Z', QUEST_DIAMOND_PX, QUEST_DIAMOND_CLASS, true);
    this.arrow = mk('M9 0 L-6 -8 L-2 0 L-6 8 Z', QUEST_ARROW_PX, QUEST_ARROW_CLASS, false);
    this.text = d.createElement('div');
    this.text.style.cssText = `position:absolute;left:-40px;top:${QUEST_ARROW_PX / 2 + 1}px;width:80px;text-align:center;`
      + `font:600 ${QUEST_LABEL_FONT_PX}px/1.1 sans-serif;color:${this.look.color};text-shadow:0 0 2px ${OUTLINE},0 0 2px ${OUTLINE},1px 1px 1px ${OUTLINE};pointer-events:none;`;
    root.appendChild(this.text);
    this.attach(root);
    this.root = root;
    return true;
  }

  /** Put the root where the caller says (default document.body). */
  private attach(root: HTMLDivElement): void {
    if (this.mount) this.mount(root); else this.doc!.body.appendChild(root);
  }

  private apply(p: QuestDirectionPlacement, dist: number): void {
    if (!this.ensureDom()) return;
    const root = this.root!;
    // GameUI clears its HUD container (innerHTML) on every showGame, which detaches the root: mount it again.
    if (!root.isConnected) this.attach(root);
    if (!this.shown) { root.style.display = 'block'; this.shown = true; }
    if (this.lastKind !== p.kind) {
      this.lastKind = p.kind;
      this.diamond.style.display = p.kind === 'inview' ? 'block' : 'none';
      this.arrow.style.display = p.kind === 'edge' ? 'block' : 'none';
    }
    const tx = Math.round(p.x), ty = Math.round(p.y);
    if (tx !== this.lastTx || ty !== this.lastTy) { this.lastTx = tx; this.lastTy = ty; root.style.transform = `translate(${tx}px,${ty}px)`; }
    if (p.kind === 'edge') {
      const rot = Math.round(p.angle * 100) / 100;
      if (rot !== this.lastRot) { this.lastRot = rot; this.arrow.style.transform = `rotate(${rot}rad)`; }
    }
    const dr = Math.round(dist);
    if (dr !== this.lastDist) { this.lastDist = dr; this.text.textContent = formatPinDistance(dr); }
  }
}

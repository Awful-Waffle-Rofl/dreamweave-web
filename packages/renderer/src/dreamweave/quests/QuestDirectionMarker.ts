/**
 * DreamWeave quest direction marker: a screen-space (DOM, not depth-tested) marker for the tracked quest pin, so the player still
 * sees which way to go when the beam is behind a wall or door. In view: a gold diamond with the distance under it. Off-screen or
 * behind the camera: an arrow on an inset edge pointing toward the target (questDirectionMath.ts). Takes no pointer events.
 *
 * It follows the SAME pin the beam draws (effectiveQuestPin, so routeWaypoint / gated redirection is already in the pin's
 * coordinates) and the same visibility rule as the radar (questPinDecision.radar: false for unreachable, an indoor pin seen from
 * outside, or a landblock mismatch). Per frame it allocates nothing: reused vectors and result, and DOM writes only on change.
 */
import * as THREE from 'three';
import type { TrackerPin } from './questTracker.js';
import { QUEST_PIN_COLOR, questPinDecision } from './questPin.js';
import { formatPinDistance, pinWorld, type Vec3 } from '../pins/pinPlacement.js';
import {
  QUEST_DIRECTION_EDGE_INSET, QUEST_DIRECTION_LIFT, makePlacement, placeDirection, questDirectionWanted,
  type QuestDirectionPlacement,
} from './questDirectionMath.js';

export const QUEST_DIRECTION_ROOT_ID = 'dw-quest-direction';
const MARKER_PX = 20;
const OPACITY = '0.85';
const OUTLINE = '#1a1206';
const SVG_NS = 'http://www.w3.org/2000/svg';

/** Whether the marker may show for this pin and viewer: the radar's rule, so beam, radar and marker agree. */
export function questDirectionTargetVisible(pin: TrackerPin | null, viewerIndoors: boolean, viewerCellId: number): boolean {
  return pin !== null && questPinDecision(pin, viewerIndoors, viewerCellId).radar;
}

export class QuestDirectionMarker {
  private root: HTMLDivElement | null = null;
  private diamond!: SVGSVGElement;
  private arrow!: SVGSVGElement;
  private text!: HTMLDivElement;
  private shown = false;
  private lastKind = '';
  private lastTransform = '';
  private lastText = '';
  private lastRot = NaN;
  private pin: TrackerPin | null = null;
  private world: Vec3 = { x: 0, y: 0, z: 0 };
  private readonly view = new THREE.Vector3();
  private readonly out: QuestDirectionPlacement = makePlacement();

  constructor(private readonly doc: Document | null = typeof document === 'undefined' ? null : document) {}

  /** True while the marker is on screen (tests). */
  get visible(): boolean { return this.shown; }
  get element(): HTMLElement | null { return this.root; }

  hide(): void {
    if (!this.shown || !this.root) { this.shown = false; return; }
    this.root.style.display = 'none';
    this.shown = false;
  }

  /**
   * Each frame. `pin` is the EFFECTIVE quest pin (null: none), `enabled` the Options toggle, `viewer` the player's world position,
   * `width`/`height` the viewport in CSS pixels.
   */
  update(
    enabled: boolean, pin: TrackerPin | null, viewer: Vec3, viewerIndoors: boolean, viewerCellId: number,
    camera: THREE.PerspectiveCamera, width: number, height: number,
  ): void {
    if (!enabled || !questDirectionTargetVisible(pin, viewerIndoors, viewerCellId)) { this.hide(); return; }
    if (this.pin !== pin) { this.pin = pin; this.world = pinWorld(pin!); }
    const w = this.world;
    const dist = Math.hypot(w.x - viewer.x, w.y - viewer.y, w.z - viewer.z);
    if (!questDirectionWanted(dist)) { this.hide(); return; }
    camera.updateMatrixWorld();
    this.view.set(w.x, w.y + QUEST_DIRECTION_LIFT, w.z).applyMatrix4(camera.matrixWorldInverse);
    const pe = camera.projectionMatrix.elements;
    const p = placeDirection(this.view.x, this.view.y, this.view.z, pe[0]!, pe[5]!, width, height, QUEST_DIRECTION_EDGE_INSET, this.out);
    this.apply(p, dist);
  }

  private ensureDom(): boolean {
    if (this.root) return true;
    const d = this.doc;
    if (!d || !d.body) return false;
    const root = d.createElement('div');
    root.id = QUEST_DIRECTION_ROOT_ID;
    root.style.cssText = 'position:fixed;left:0;top:0;width:0;height:0;pointer-events:none;z-index:30;display:none;'
      + `opacity:${OPACITY};will-change:transform;user-select:none;`;
    const mk = (path: string): SVGSVGElement => {
      const s = d.createElementNS(SVG_NS, 'svg');
      s.setAttribute('viewBox', '-10 -10 20 20');
      s.setAttribute('width', String(MARKER_PX));
      s.setAttribute('height', String(MARKER_PX));
      s.style.cssText = `position:absolute;left:${-MARKER_PX / 2}px;top:${-MARKER_PX / 2}px;pointer-events:none;overflow:visible;display:none;`;
      const p = d.createElementNS(SVG_NS, 'path');
      p.setAttribute('d', path);
      p.setAttribute('fill', QUEST_PIN_COLOR);
      p.setAttribute('stroke', OUTLINE);
      p.setAttribute('stroke-width', '2');
      p.setAttribute('stroke-linejoin', 'round');
      s.appendChild(p);
      root.appendChild(s);
      return s;
    };
    this.diamond = mk('M0 -9 L7 0 L0 9 L-7 0 Z');
    this.arrow = mk('M9 0 L-6 -8 L-2 0 L-6 8 Z');
    this.text = d.createElement('div');
    this.text.style.cssText = `position:absolute;left:-40px;top:${MARKER_PX / 2 + 1}px;width:80px;text-align:center;`
      + `font:600 11px/1.1 sans-serif;color:${QUEST_PIN_COLOR};text-shadow:0 0 2px ${OUTLINE},0 0 2px ${OUTLINE},1px 1px 1px ${OUTLINE};pointer-events:none;`;
    root.appendChild(this.text);
    d.body.appendChild(root);
    this.root = root;
    return true;
  }

  private apply(p: QuestDirectionPlacement, dist: number): void {
    if (!this.ensureDom()) return;
    const root = this.root!;
    if (!this.shown) { root.style.display = 'block'; this.shown = true; }
    if (this.lastKind !== p.kind) {
      this.lastKind = p.kind;
      this.diamond.style.display = p.kind === 'inview' ? 'block' : 'none';
      this.arrow.style.display = p.kind === 'edge' ? 'block' : 'none';
    }
    const tx = Math.round(p.x), ty = Math.round(p.y);
    const tf = `translate(${tx}px,${ty}px)`;
    if (tf !== this.lastTransform) { this.lastTransform = tf; root.style.transform = tf; }
    if (p.kind === 'edge') {
      const rot = Math.round(p.angle * 100) / 100;
      if (rot !== this.lastRot) { this.lastRot = rot; this.arrow.style.transform = `rotate(${rot}rad)`; }
    }
    const t = formatPinDistance(dist);
    if (t !== this.lastText) { this.lastText = t; this.text.textContent = t; }
  }
}

/**
 * DreamWeave debug (black-frame watcher): which full-screen DOM overlays show and hide, and when.
 *
 * A black DOM overlay (the portal tunnel's opaque backdrop, the loading curtain, a modal scrim) is NOT in the WebGL buffer, so
 * the canvas luminance cannot see it. What the player sees as "one black frame" could be one of those flashing for a frame.
 * This logs their mount, unmount and style changes into the watcher's event log, so an incident's timeline says which
 * overlay was up around it, and `shown()` lists those up at the moment of an incident.
 *
 * It watches DIRECT children of document.body (every overlay in this client is appended there) that are fixed or absolute
 * positioned and either full-size by their inline style or covering most of the viewport by their box. Attribute changes
 * (style, class, hidden) on a tracked overlay are logged only when its effective display, visibility or opacity changed.
 * Installed only with the watcher; with it off no observer exists.
 */

export interface OverlayEnv {
  doc: {
    body: { children: ArrayLike<unknown>; nodeType?: number } | null;
  };
  /** The MutationObserver constructor (absent: the overlay log is simply off). */
  MutationObserver?: new (cb: (records: MutationRecordLike[]) => void) => MutationObserverLike;
  getComputedStyle?: (el: unknown) => { display?: string; visibility?: string; opacity?: string } | null;
  viewport: () => { w: number; h: number };
}

export interface MutationRecordLike {
  type: string;
  target: unknown;
  addedNodes: ArrayLike<unknown>;
  removedNodes: ArrayLike<unknown>;
}
export interface MutationObserverLike {
  observe(target: unknown, init: { childList?: boolean; attributes?: boolean; attributeFilter?: string[] }): void;
  disconnect(): void;
}

interface ElementLike {
  nodeType?: number;
  id?: string;
  tagName?: string;
  className?: unknown;
  style?: { position?: string; width?: string; height?: string; display?: string; visibility?: string; opacity?: string };
  getBoundingClientRect?: () => { width: number; height: number };
}

/** `tag#id.class` of an element, short. */
export function describeElement(el: unknown): string {
  const e = el as ElementLike;
  const tag = (e.tagName ?? 'node').toLowerCase();
  const cls = typeof e.className === 'string' && e.className ? '.' + e.className.trim().split(/\s+/).slice(0, 2).join('.') : '';
  return `${tag}${e.id ? '#' + e.id : ''}${cls}`.slice(0, 80);
}

export class OverlayWatcher {
  private observer: MutationObserverLike | null = null;
  private attrObserver: MutationObserverLike | null = null;
  private readonly tracked = new Map<unknown, string>();

  constructor(
    private readonly env: OverlayEnv,
    private readonly log: (kind: string, detail: unknown) => void,
  ) {}

  /** Whether `el` is an overlay worth logging: a fixed or absolute element that fills the viewport. */
  isOverlay(el: unknown): boolean {
    const e = el as ElementLike;
    if (!e || e.nodeType !== 1 || !e.style) return false;
    const pos = e.style.position;
    if (pos !== 'fixed' && pos !== 'absolute') return false;
    if (e.style.width === '100%' && e.style.height === '100%') return true;
    const r = e.getBoundingClientRect?.();
    const vp = this.env.viewport();
    return !!r && vp.w > 0 && vp.h > 0 && r.width >= vp.w * 0.9 && r.height >= vp.h * 0.9;
  }

  private state(el: unknown): string {
    const cs = this.env.getComputedStyle?.(el) ?? (el as ElementLike).style ?? {};
    return `${cs.display ?? ''}|${cs.visibility ?? ''}|${cs.opacity ?? ''}`;
  }

  private track(el: unknown, kind: string): void {
    const state = this.state(el);
    this.tracked.set(el, state);
    this.attrObserver?.observe(el, { attributes: true, attributeFilter: ['style', 'class', 'hidden'] });
    this.log(kind, { overlay: describeElement(el), state });
  }

  start(): boolean {
    const MO = this.env.MutationObserver;
    const body = this.env.doc.body;
    if (!MO || !body || this.observer) return false;
    this.attrObserver = new MO((records) => {
      for (const r of records) {
        if (r.type !== 'attributes' || !this.tracked.has(r.target)) continue;
        const next = this.state(r.target);
        if (next === this.tracked.get(r.target)) continue;
        this.tracked.set(r.target, next);
        this.log('overlay-style', { overlay: describeElement(r.target), state: next });
      }
    });
    this.observer = new MO((records) => {
      for (const r of records) {
        if (r.type !== 'childList') continue;
        for (let i = 0; i < r.removedNodes.length; i++) {
          const n = r.removedNodes[i];
          if (this.tracked.delete(n)) this.log('overlay-removed', { overlay: describeElement(n) });
        }
        for (let i = 0; i < r.addedNodes.length; i++) {
          const n = r.addedNodes[i];
          if (this.isOverlay(n)) this.track(n, 'overlay-added');
        }
      }
    });
    this.observer.observe(body, { childList: true });
    for (let i = 0; i < body.children.length; i++) {
      const n = body.children[i];
      if (this.isOverlay(n)) this.track(n, 'overlay-present');
    }
    return true;
  }

  /** The tracked overlays now in the page, with their effective display|visibility|opacity (an incident's snapshot). */
  shown(): Array<{ overlay: string; state: string }> {
    const out: Array<{ overlay: string; state: string }> = [];
    for (const el of this.tracked.keys()) out.push({ overlay: describeElement(el), state: this.state(el) });
    return out;
  }

  stop(): void {
    this.observer?.disconnect();
    this.attrObserver?.disconnect();
    this.observer = null;
    this.attrObserver = null;
    this.tracked.clear();
  }
}

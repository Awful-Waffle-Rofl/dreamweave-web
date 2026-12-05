/**
 * DreamWeave UI window snapping: the guide overlay. One thin line per guide rect, drawn in HUD
 * design px on top of the windows while a drag is near a snap. Never takes the pointer.
 */
import { ZLayer, zLayer } from '../../../ui/ZIndexRegistry.ts';
import type { Rect } from './snapModel.ts';

const GUIDE_COLOR = 'rgba(255, 215, 0, 0.9)';

export interface SnapGuides {
  show(guides: Rect[]): void;
  clear(): void;
}

export function createSnapGuides(host: HTMLElement): SnapGuides {
  let lines: HTMLElement[] = [];
  const clear = (): void => {
    for (const el of lines) el.remove();
    lines = [];
  };
  const show = (guides: Rect[]): void => {
    clear();
    const doc = host.ownerDocument;
    for (const g of guides) {
      const el = doc.createElement('div');
      Object.assign(el.style, {
        position: 'absolute', left: `${g.x}px`, top: `${g.y}px`, width: `${g.w}px`, height: `${g.h}px`,
        background: GUIDE_COLOR, pointerEvents: 'none', zIndex: zLayer(ZLayer.TOOLTIP),
      });
      el.dataset.snapGuide = '1';
      host.appendChild(el);
      lines.push(el);
    }
  };
  return { show, clear };
}

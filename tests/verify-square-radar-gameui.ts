/**
 * The square radar as GameUI wires it (real GameUI in happy-dom): the end-of-retail era builds the
 * square window, the 1999 era keeps the DAT disc; lock, geometry persistence, zoom persistence, hover
 * and click-to-select all go through the same GameUI hooks the disc radar used.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { loadDomWindow, installDomGlobals, restoreDomGlobals } from './_harness/dom.js';
import { eraClientRules } from '../packages/renderer/src/era/EraFeatures.js';
import { eraProfile } from '../packages/renderer/src/era/EraProfiles.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const domWindow: any = await loadDomWindow({ innerWidth: 1024, innerHeight: 768 });
const DOM_GLOBALS = ['window', 'document', 'localStorage', 'HTMLElement', 'Node', 'Event', 'MouseEvent'] as const;

// happy-dom has no real canvas: every context is a permissive no-op recorder of drawImage calls.
const noop = (): void => undefined;
function stubCtx() {
  const target: Record<string, unknown> = { drawn: 0 };
  return new Proxy(target, {
    get: (t, k) => (k === 'drawImage' ? () => { (t.drawn as number)++; } : k in t ? t[k as string] : noop),
    set: (t, k, v) => { t[k as string] = v; return true; },
  });
}

describe('square radar wiring in GameUI', () => {
  const saved: Partial<Record<(typeof DOM_GLOBALS)[number], unknown>> = {};
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let GameUICtor: any;
  const realGetContext = domWindow.HTMLCanvasElement.prototype.getContext;

  beforeAll(async () => {
    installDomGlobals(domWindow, DOM_GLOBALS, saved);
    domWindow.HTMLCanvasElement.prototype.getContext = function () {
      if (!this.__ctx) this.__ctx = stubCtx();
      return this.__ctx;
    };
    const mod = await import('../packages/renderer/src/ui/GameUI.js');
    GameUICtor = mod.GameUI;
  });
  afterAll(() => {
    domWindow.HTMLCanvasElement.prototype.getContext = realGetContext;
    restoreDomGlobals(DOM_GLOBALS, saved);
  });

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function makeUI(rules?: any) {
    domWindow.localStorage.clear();
    const container = domWindow.document.createElement('div');
    domWindow.document.body.appendChild(container);
    const ui = new GameUICtor(container);
    if (rules) ui.setClientRules(rules);
    ui.showGame();
    return { ui, container, q: (sel: string) => container.querySelector(sel) as HTMLElement | null };
  }
  const mouse = (type: string, x: number, y: number) => new domWindow.MouseEvent(type, { clientX: x, clientY: y, bubbles: true, cancelable: true });

  it('era rules: square for end of retail, round for the 1999 client', () => {
    expect(eraClientRules(null).squareRadar).toBe(true);
    expect(eraClientRules(eraProfile('eor')).squareRadar).toBe(true);
    expect(eraClientRules(eraProfile('ac1999-retail')).squareRadar).toBe(false);
  });

  it('a classic (Dark Majesty) profile gets the round disc: the square radar is end of retail alone', () => {
    expect(eraClientRules(eraProfile('classic-dereth')).squareRadar).toBe(false);
    const { q } = makeUI(eraClientRules(eraProfile('classic-dereth')));
    expect(q('#radar-resize-grip')).toBeNull();
    expect(q('#radar-compass-n')).toBeTruthy();
    expect(q('#hud-radar')!.style.width).toBe('120px');
  });

  it('end of retail builds the square window at the upper right with a grip, and no disc art or DOM compass', () => {
    const { ui, q } = makeUI();
    const root = q('#hud-radar')!;
    expect(root).toBeTruthy();
    expect(ui.radarContainer).toBe(root);
    expect(root.style.top).toBe('0px');
    expect(root.style.right).toBe('0px');
    expect(root.style.width).toBe('310px');
    expect(q('#radar-canvas')!.parentElement).toBe(root);
    expect(q('#radar-resize-grip')).toBeTruthy();
    expect(q('#radar-lock-button')).toBeTruthy();
    expect(q('#radar-drag-button')).toBeTruthy();
    expect(q('#radar-compass-n')).toBeNull();
    expect(root.style.background).not.toContain('url(');
  });

  it('the 1999 era keeps the round 120 px disc exactly: no grip, DOM compass tokens, 120x140 window', () => {
    const { q } = makeUI(eraClientRules(eraProfile('ac1999-retail')));
    const root = q('#hud-radar')!;
    expect(root.style.width).toBe('120px');
    expect(root.style.height).toBe('140px');
    expect(q('#radar-resize-grip')).toBeNull();
    expect(q('#radar-compass-n')).toBeTruthy();
    expect((q('#radar-canvas') as HTMLCanvasElement).width).toBe(120);
  });

  it('rebuilding the HUD leaves one radar window', () => {
    const { ui, container } = makeUI();
    ui.renderHUD();
    expect(container.querySelectorAll('#hud-radar').length).toBe(1);
  });

  it('lock hides the grip and move icon (zoom still works); the padlock toggles LockUI', () => {
    const { ui, q } = makeUI();
    ui.optionsSettings.lockUI = true;
    ui.updateRadarLockedStatus();
    expect(q('#radar-resize-grip')!.style.display).toBe('none');
    expect(q('#radar-drag-button')!.style.display).toBe('none');
    const wheel = new domWindow.WheelEvent('wheel', { deltaY: 100, bubbles: true, cancelable: true });
    q('#radar-canvas')!.dispatchEvent(wheel);
    expect(wheel.defaultPrevented).toBe(true);
    ui.optionsSettings.lockUI = false;
    ui.updateRadarLockedStatus();
    expect(q('#radar-resize-grip')!.style.display).toBe('');
    q('#radar-lock-button')!.dispatchEvent(new domWindow.MouseEvent('click', { bubbles: true }));
    expect(ui.optionsSettings.lockUI).toBe(true);
    expect(q('#radar-resize-grip')!.style.display).toBe('none');
  });

  it('a grip drag persists x/y/w/h under the radar WindowID 14, keeping the top-right corner', () => {
    const { ui, q } = makeUI();
    const grip = q('#radar-resize-grip')!;
    grip.dispatchEvent(mouse('mousedown', 500, 300));
    domWindow.document.dispatchEvent(mouse('mousemove', 440, 310));
    domWindow.document.dispatchEvent(mouse('mouseup', 440, 310));
    // 1024 px wide screen: the default right-anchored window sat at left 714; 370 wide keeps right 1024.
    expect(ui.getFloatyWindowGeometry(14)).toEqual({ x: 654, y: 0, w: 370, h: 370 });
    expect(q('#hud-radar')!.style.left).toBe('654px');
    expect(q('#hud-radar')!.style.width).toBe('370px');
  });

  it('a browser resize re-clamps the square radar on screen, and its next drag starts from the clamped place', () => {
    const { ui, q } = makeUI();
    ui.persistFloatyWindowGeometry(14, { x: 800, y: 0, w: 180, h: 198 });
    ui.squareRadar.applyGeometry();
    expect(q('#hud-radar')!.style.left).toBe('800px');
    domWindow.innerWidth = 900;
    try {
      ui.reclampFloatyWindowsToScreen();
      expect(q('#hud-radar')!.style.left).toBe('720px');
      q('#radar-drag-button')!.dispatchEvent(mouse('mousedown', 500, 300));
      domWindow.document.dispatchEvent(mouse('mousemove', 490, 300));
      domWindow.document.dispatchEvent(mouse('mouseup', 490, 300));
      expect(q('#hud-radar')!.style.left).toBe('710px');
    } finally {
      domWindow.innerWidth = 1024;
    }
  });

  it('the zoom persists in localStorage under dw.radar.viewRadius', () => {
    const { q } = makeUI();
    q('#radar-canvas')!.dispatchEvent(new domWindow.WheelEvent('wheel', { deltaY: 100, bubbles: true, cancelable: true }));
    expect(parseFloat(domWindow.localStorage.getItem('dw.radar.viewRadius'))).toBeCloseTo(86.25, 9);
  });

  it('radarObjectUnderMouse and a click select the blip the last draw put there (canvas CSS px)', () => {
    const { ui, q } = makeUI();
    const clicked: number[] = [];
    ui.callbacks.onRadarObjectClick = (g: number) => clicked.push(g);
    ui.hudState.headingDegrees = 0;
    ui.hudState.radarDots = [{ dx: 30, dz: -20, dy: 0, color: '#ff0000', guid: 0x50001234, shape: 0, name: 'Drudge' }];
    ui.updateHUD();
    // zoom 75, size 310: 1.2 px per metre (the scale at any size), centre (155, 155)
    expect(ui.radarObjectUnderMouse(155 + 36, 155 - 24)).toBe(0x50001234);
    expect(ui.radarObjectUnderMouse(10, 10)).toBe(0);
    q('#radar-canvas')!.dispatchEvent(mouse('mouseup', 155 + 36, 155 - 24));
    expect(clicked).toEqual([0x50001234]);
  });

  it('the strip stays hidden with Show Coordinates off, and when the era has no radar coordinates', () => {
    const off = makeUI();
    off.ui.optionsSettings.showCoordinatesByTheRadar = false;
    off.ui.setPlayerMapCell(1019, 1019, true);
    off.ui.updateHUD();
    expect(off.q('#radar-coord')!.style.display).toBe('none');
    off.ui.optionsSettings.showCoordinatesByTheRadar = true;
    off.ui.updateHUD();
    expect(off.q('#radar-coord')!.style.display).not.toBe('none');
    const noFeature = makeUI();
    noFeature.ui.setUnsupportedFeatures(new Set(['radarCoordinates']));
    noFeature.ui.setPlayerMapCell(1019, 1019, true);
    noFeature.ui.updateHUD();
    expect(noFeature.q('#radar-coord')!.style.display).toBe('none');
  });

  it('the coordinate strip shows the InqPlayerCoords text outdoors and hides indoors', () => {
    const { ui, q } = makeUI();
    ui.setPlayerMapCell(1019, 1019, true);
    ui.updateHUD();
    expect(ui.lastCoordText).toBe('0.0,0.0');
    expect(q('#radar-coord')!.style.display).not.toBe('none');
    ui.setPlayerMapCell(1019, 1019, false);
    ui.updateHUD();
    expect(q('#radar-coord')!.style.display).toBe('none');
  });
});

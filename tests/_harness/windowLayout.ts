/**
 * The real GameUI with a stand-in layout renderer, for the window fit and web layout suites. renderPanel behaves as
 * LayoutRenderer.renderPanel does where it matters: the wrapper gets a place and no size, the caller sizes it.
 */
import { mountGameUI, type GameUIFixture } from './gameui.js';
import { setEdition } from '../../packages/renderer/src/dreamweave/edition.js';
import { PANELS_WINDOW } from '../../packages/renderer/src/ui/PanelsWindow.js';
import { EXAMINATION_WINDOW } from '../../packages/renderer/src/ui/examine/ExaminationWindow.js';
import { wireWindowSnap, type WindowSnapWiring } from '../../packages/renderer/src/dreamweave/ui/snap/wireWindowSnap.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

/** The examine window's bottom-right corner handle in this stand-in (the DAT's 0x1000067d). */
export const EXAMINE_CORNER = 0x1000067d;
export const PANELS_BOTTOM_BAR = 0x77;
export const PANELS_TITLE_BAR = 0x78;

const E = EXAMINATION_WINDOW;

const int = (valueInt: number): Any => ({ valueInt });
const flag: Any = { valueBool: true };

/** Root limits (p63/p62/p61/p60) plus the drag / resize borders. */
function descs(root: number, min: [number, number], max: [number, number], bars: Array<[number, number, number[]]>): Map<number, Any> {
  const out = new Map<number, Any>([[root, { properties: new Map([[63, int(min[0])], [62, int(min[1])], [61, int(max[0])], [60, int(max[1])]]) }]]);
  for (const [id, type, dirs] of bars) out.set(id, { type, properties: new Map(dirs.map((d) => [d, flag])), states: new Map() });
  return out;
}

export function stubRenderer(win: Any): Any {
  const doc = win.document;
  const handle = (parent: HTMLElement, ids: number[], d: Map<number, Any>): Any => {
    const root = doc.createElement('div');
    parent.appendChild(root);
    const elements = new Map<number, HTMLElement>();
    for (const id of ids) {
      const el = doc.createElement('div');
      root.appendChild(el);
      elements.set(id, el);
    }
    return {
      root, elements, descs: d, layout: {},
      setText() {}, setVisible() {}, setFill() {}, setState() {}, setPalette() {}, setInteractive() {}, setTexture() {}, onClick() {},
      setScrollable() { return {}; }, setDraggable() {}, setDropTarget() {}, resizeSubtree() {}, bringToFront() {}, destroy() { root.remove(); },
      close: () => { parent.remove(); },
    };
  };
  return {
    renderPanel(layoutId: number, parent: HTMLElement, opts: { x?: number; y?: number } = {}) {
      const wrapper = doc.createElement('div');
      Object.assign(wrapper.style, { position: 'absolute', left: `${opts.x ?? 0}px`, top: `${opts.y ?? 0}px` });
      parent.appendChild(wrapper);
      if (layoutId !== E.layout) return handle(wrapper, [], new Map());
      const ids = [E.title, E.pages.item, E.pages.creature, E.pages.spell, E.item.body, E.item.scrollbar,
        E.item.inscriptionBlock, E.item.inscription, E.item.inscriptionScrollbar, E.item.signature, EXAMINE_CORNER];
      return handle(wrapper, ids, descs(E.root, [E.minW, E.minH], [E.maxW, E.maxH], [[EXAMINE_CORNER, 9, [44, 42]]]));
    },
    render(layoutId: number, parent: HTMLElement) {
      const P = PANELS_WINDOW;
      if (layoutId !== P.windowLayout) return handle(parent, [], new Map());
      return handle(parent, [PANELS_BOTTOM_BAR, PANELS_TITLE_BAR], descs(P.window, [P.width, P.minHeight], [P.width, P.maxHeight],
        [[PANELS_BOTTOM_BAR, 9, [42]], [PANELS_TITLE_BAR, 2, []]]));
    },
  };
}

export interface LayoutFixture extends GameUIFixture {
  /** Every message the window layout wiring sent. */
  sent: Uint8Array[];
  wire(): WindowSnapWiring;
  resizeScreen(w: number, h: number): void;
  /** A press on `el`, moved by (dx, dy), released. */
  drag(el: HTMLElement, dx: number, dy: number): void;
  /** The panels window, showing the Vitae panel; returns its wrapper. */
  openPanels(): HTMLElement;
  /** The toolbar window as the HUD builds it, at the screen's bottom-right. */
  toolbar(): HTMLElement;
  examine(): HTMLElement;
}

export async function mountLayout(size: { w: number; h: number }): Promise<LayoutFixture> {
  const H = await mountGameUI({ size: { innerWidth: size.w, innerHeight: size.h } });
  setEdition({ edition: 'dreamweave', features: { automation: false } });
  const ui = H.ui;
  ui.setChatHistoryScope('acct', 'Fitter');
  ui.layoutRenderer = stubRenderer(H.win);
  ui.vitaePanelSource = () => ({ vitaePenalty: 0.95, vitaeXpPool: 0, level: 10 });
  const sent: Uint8Array[] = [];
  const mouse = (type: string, x: number, y: number): Any => new H.win.MouseEvent(type, { clientX: x, clientY: y, bubbles: true, cancelable: true });
  return {
    ...H,
    sent,
    wire: () => wireWindowSnap({ gameUI: ui, hudContainer: ui.hudContainer, send: (b) => { sent.push(b); }, log: () => {} }),
    resizeScreen: (w, h) => {
      H.win.happyDOM.setWindowSize({ width: w, height: h });
      ui.reclampFloatyWindowsToScreen();
      ui.windowSnap?.screenResized();
    },
    drag: (el, dx, dy) => {
      el.dispatchEvent(mouse('mousedown', 500, 500));
      if (dx !== 0 || dy !== 0) H.win.document.dispatchEvent(mouse('mousemove', 500 + dx, 500 + dy));
      H.win.document.dispatchEvent(mouse('mouseup', 500 + dx, 500 + dy));
    },
    openPanels: () => {
      ui.vitaePanelVisible = true;
      ui.renderVitaePanel();
      return ui.vitaePanel;
    },
    toolbar: () => {
      const el = H.win.document.createElement('div');
      el.id = 'hud-toolbar-window';
      Object.assign(el.style, {
        position: 'absolute', left: `${H.win.innerWidth - 310}px`, top: `${H.win.innerHeight - 100}px`, width: '310px', height: '100px',
      });
      ui.hudContainer.appendChild(el);
      return el;
    },
    examine: () => {
      ui.showExaminationWindow({
        guid: 0x800009e4, title: 'Apple', page: 'item',
        item: { value: '', burden: '', runs: [], text: '', paragraphs: [], lines: [{ text: 'Value: 7', color: 0 }] },
        inscription: { visible: false, text: '', signature: '' },
      });
      return ui.examinePanel;
    },
  };
}

/** An element's drawn rect from its inline style. */
export const rectOf = (el: HTMLElement): { x: number; y: number; w: number; h: number } => ({
  x: parseInt(el.style.left, 10), y: parseInt(el.style.top, 10), w: parseInt(el.style.width, 10), h: parseInt(el.style.height, 10),
});

/** A PlayerModule as PlayerDescription carries it. */
export function desktopBlob(windows: Array<[number, Record<string, unknown>]>): Any {
  return { chatWindows: new Map(windows.map(([id, w]) => [id, { ...w }])) };
}

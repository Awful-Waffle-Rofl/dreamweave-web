/**
 * DreamWeave Pins: the map-pin button in the square radar's bottom-right corner, which opens and closes the Pins window. It
 * holds only whether that window is open (the window says so), so a rebuilt radar's fresh button shows the current state.
 */
import { mountRadarCornerButton, setRadarButtonPressed } from '../ui/radarCornerButton.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

export interface RadarPinsButton {
  /** Mounts a fresh button on this radar root. */
  attachRadar(root: HTMLElement): void;
  /** The Pins window opened or closed. */
  setOpen(open: boolean): void;
}

export function createRadarPinsButton(toggle: () => void): RadarPinsButton {
  let button: HTMLButtonElement | null = null;
  let open = false;
  const sync = (): void => {
    if (!button) return;
    const label = open ? 'Hide pins' : 'Show pins';
    button.title = label;
    button.setAttribute('aria-label', label);
    setRadarButtonPressed(button, open);
  };
  return {
    attachRadar(root) {
      button?.remove();
      const b = mountRadarCornerButton(root, 6, () => {
        toggle();
        b.blur(); // Enter and the movement keys stay with the game
      });
      b.dataset.pinsButton = '';
      b.style.display = 'flex';
      b.style.alignItems = 'center';
      b.style.justifyContent = 'center';
      b.appendChild(pinIcon(root.ownerDocument));
      button = b;
      sync();
    },
    setOpen(v) { open = v; sync(); },
  };
}

function pinIcon(doc: Document): SVGElement {
  const svg = doc.createElementNS(SVG_NS, 'svg');
  for (const [k, v] of [['viewBox', '0 0 24 24'], ['width', '14'], ['height', '14'], ['fill', 'none'], ['stroke', 'currentColor'], ['stroke-width', '2.2'], ['stroke-linejoin', 'round'], ['aria-hidden', 'true']]) svg.setAttribute(k!, v!);
  const path = doc.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', 'M12 22s7-6.4 7-12.5A7 7 0 0 0 5 9.5C5 15.6 12 22 12 22z');
  const dot = doc.createElementNS(SVG_NS, 'circle');
  for (const [k, v] of [['cx', '12'], ['cy', '9.5'], ['r', '2.5']]) dot.setAttribute(k!, v!);
  svg.append(path, dot);
  return svg as SVGElement;
}

/**
 * Mounts the button on every radar GameUI builds from now on, after whatever already mounts there, and on `mounted`
 * (the radar that exists now, or null).
 */
export function hookRadarPinsButton(ui: { onSquareRadarBuilt?: (root: HTMLElement) => void }, button: RadarPinsButton, mounted: HTMLElement | null): void {
  const others = ui.onSquareRadarBuilt;
  ui.onSquareRadarBuilt = (root) => { others?.(root); button.attachRadar(root); };
  if (mounted) button.attachRadar(mounted);
}

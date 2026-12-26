/** The Random button of the Quest List and of Quests & Pins: a die showing five, with this text as its tooltip and its accessible name. */
export const RANDOM_QUEST_TEXT = 'Pick a random quest';

const SVG_NS = 'http://www.w3.org/2000/svg';
const PIPS: ReadonlyArray<readonly [number, number]> = [[5, 5], [11, 5], [8, 8], [5, 11], [11, 11]];

/** Turns a window's own (empty) button into the Random button. */
export function asRandomQuestButton(button: HTMLButtonElement): HTMLButtonElement {
  const doc = button.ownerDocument;
  const add = (parent: Element, tag: string, attrs: Record<string, string>): Element => {
    const e = doc.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
    parent.appendChild(e);
    return e;
  };
  // The bottom alignment and the 16 px box keep the button as tall as its text neighbours.
  const svg = add(button, 'svg', { viewBox: '0 0 16 16', width: '16', height: '16', fill: 'none', 'aria-hidden': 'true', style: 'display:inline-block;vertical-align:bottom' });
  add(svg, 'rect', { x: '1.5', y: '1.5', width: '13', height: '13', rx: '3', stroke: 'currentColor', 'stroke-width': '1.4' });
  for (const [cx, cy] of PIPS) add(svg, 'circle', { cx: String(cx), cy: String(cy), r: '1.35', fill: 'currentColor' });
  button.title = RANDOM_QUEST_TEXT;
  button.setAttribute('aria-label', RANDOM_QUEST_TEXT);
  return button;
}

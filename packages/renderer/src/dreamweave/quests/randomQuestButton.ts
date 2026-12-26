/** The Random button of the Quest List and of Quests & Pins: a gold die seen from a corner, with this text as its tooltip and its accessible name. */
export const RANDOM_QUEST_TEXT = 'Pick a random quest';

const SVG_NS = 'http://www.w3.org/2000/svg';
const PIP = '#16140a'; // the button's own background, so a pip reads as a hole
/** The three faces that show, each a unit square laid on the cube by its matrix (owner's pick, 2026-12-26). Pips are in that square. */
const FACES: ReadonlyArray<{ fill: string; matrix: string; pips: ReadonlyArray<readonly [number, number]> }> = [
  { fill: '#f3dfa0', matrix: '8.31 4.8 -8.31 4.8 9 0.4', pips: [[0.5, 0.5]] },
  { fill: '#d0a84f', matrix: '8.31 4.8 0 9.6 0.69 5.2', pips: [[0.25, 0.25], [0.75, 0.75]] },
  { fill: '#94742f', matrix: '8.31 -4.8 0 9.6 9 10', pips: [[0.25, 0.25], [0.5, 0.5], [0.75, 0.75]] },
];

/** Turns a window's own (empty) button into the Random button. */
export function asRandomQuestButton(button: HTMLButtonElement, text = RANDOM_QUEST_TEXT): HTMLButtonElement {
  const doc = button.ownerDocument;
  const add = (parent: Element, tag: string, attrs: Record<string, string>): Element => {
    const e = doc.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
    parent.appendChild(e);
    return e;
  };
  // 20 px tall in a 16 px line: the margins keep the button as tall as its text neighbours.
  const svg = add(button, 'svg', { viewBox: '0 0 18 20', width: '18', height: '20', 'aria-hidden': 'true', style: 'display:inline-block;vertical-align:bottom;margin:-2px 0' });
  for (const { fill, matrix, pips } of FACES) {
    const face = add(svg, 'g', { transform: `matrix(${matrix})` });
    add(face, 'rect', { width: '1', height: '1', fill });
    for (const [cx, cy] of pips) add(face, 'circle', { cx: String(cx), cy: String(cy), r: '0.14', fill: PIP });
  }
  button.title = text;
  button.setAttribute('aria-label', text);
  return button;
}

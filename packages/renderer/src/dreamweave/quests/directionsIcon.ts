/**
 * The Directions icon: a stem from the bottom forking into two branches (up-left, up-right), each ending in an arrowhead. Shape data only, so the quest step's Directions
 * button and a player pin's route button draw the same glyph; each window turns it into an <svg> with its own helper. Replaces the
 * compass-and-needle glyph the Nav button used (it read as a clock).
 */
export const DIRECTIONS_ICON_ATTRS: ReadonlyArray<readonly [string, string]> = [
  ['viewBox', '0 0 16 16'], ['width', '15'], ['height', '15'], ['fill', 'none'], ['stroke', 'currentColor'],
  ['stroke-width', '1.3'], ['stroke-linecap', 'round'], ['stroke-linejoin', 'round'],
];

export const DIRECTIONS_ICON_SHAPES: ReadonlyArray<readonly [string, ReadonlyArray<readonly [string, string]>]> = [
  ['path', [['d', 'M8 14.5V9']]],
  ['path', [['d', 'M8 9L4 5']]],
  ['path', [['d', 'M8 9L12 5']]],
  ['path', [['d', 'M6.5 4.5H3.5V7.5']]],
  ['path', [['d', 'M9.5 4.5H12.5V7.5']]],
];

/** The label on a Directions button: "Directions to <where>" off, "Stop directions to <where>" on. */
export function directionsLabel(active: boolean, where: string): string {
  return `${active ? 'Stop directions to' : 'Directions to'} ${where}`;
}

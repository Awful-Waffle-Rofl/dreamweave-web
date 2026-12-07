/**
 * The Directions icon: a signpost with two boards pointing opposite ways (a crossroads). Shape data only, so the quest step's Directions
 * button and a player pin's route button draw the same glyph; each window turns it into an <svg> with its own helper. Replaces the
 * compass-and-needle glyph the Nav button used (it read as a clock).
 */
export const DIRECTIONS_ICON_ATTRS: ReadonlyArray<readonly [string, string]> = [
  ['viewBox', '0 0 16 16'], ['width', '15'], ['height', '15'], ['fill', 'none'], ['stroke', 'currentColor'],
  ['stroke-width', '1.3'], ['stroke-linecap', 'round'], ['stroke-linejoin', 'round'],
];

export const DIRECTIONS_ICON_SHAPES: ReadonlyArray<readonly [string, ReadonlyArray<readonly [string, string]>]> = [
  ['path', [['d', 'M8 1.5V14.5']]],
  ['path', [['d', 'M3.5 3.5h7l2 1.75-2 1.75h-7z']]],
  ['path', [['d', 'M12.5 8.5h-7l-2 1.75 2 1.75h7z']]],
];

/** The label on a Directions button: "Directions to <where>" off, "Stop directions to <where>" on. */
export function directionsLabel(active: boolean, where: string): string {
  return `${active ? 'Stop directions to' : 'Directions to'} ${where}`;
}

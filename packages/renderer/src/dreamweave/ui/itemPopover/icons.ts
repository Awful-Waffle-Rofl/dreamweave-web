/**
 * Item hover popover: inline SVG icons, drawn by the client (nothing is downloaded), following `tips/art.ts`.
 *
 * The element paths are the approved canvas's `ElementIcon` paths, unchanged. Every function returns a constant
 * markup string built only from this file's literals and a numeric size, never from item text, so it is safe to
 * assign to `innerHTML`. `label` becomes the SVG's accessible name and is escaped here.
 */
import type { ElementKind } from './popoverModel.js';

export type IconName = ElementKind | 'speed' | 'shield';

/** Stroke colour of each icon (canvas `ElementIcon`). */
export const ICON_COLOR: Readonly<Record<IconName, string>> = {
  fire: '#ff5b45', cold: '#7cc8ff', acid: '#8fdc5a', electric: '#f2d64b', nether: '#b48cff',
  slash: '#d9d2c3', pierce: '#d9d2c3', bludgeon: '#d9d2c3', speed: '#c9bea9', shield: '#d9c79f',
};

/** Colour of a headline value beside its element icon (canvas `EL`); physical types share one neutral. */
export const VALUE_COLOR: Readonly<Record<ElementKind, string>> = {
  fire: '#ff5b45', cold: '#7cc8ff', acid: '#8fdc5a', electric: '#f2d64b', nether: '#b48cff',
  slash: '#e6dfd0', pierce: '#e6dfd0', bludgeon: '#e6dfd0',
};

export const DEFAULT_LABEL: Readonly<Record<IconName, string>> = {
  fire: 'Fire', cold: 'Cold', acid: 'Acid', electric: 'Electric', nether: 'Nether',
  slash: 'Slashing', pierce: 'Piercing', bludgeon: 'Bludgeoning', speed: 'Speed', shield: 'Shield',
};

const PATH: Readonly<Record<IconName, string>> = {
  fire: '<path d="M8 1.5c.6 2.6 3.6 4 3.6 7.6a3.6 3.6 0 0 1-7.2 0c0-1.7.8-2.7 1.7-3.5.2 1.3.9 2 1.6 2.2C7.4 6 7.2 3.8 8 1.5z"></path>',
  cold: '<path d="M8 1.5v13M2.4 4.8l11.2 6.4M2.4 11.2l11.2-6.4M6.3 2.6 8 4.2l1.7-1.6M6.3 13.4 8 11.8l1.7 1.6"></path>',
  acid: '<path d="M8 1.8C6 4.8 4 7.1 4 9.9a4 4 0 0 0 8 0c0-2.8-2-5.1-4-8.1z"></path>',
  electric: '<path d="M9.2 1.2 3.6 9h4.2l-1 5.8L12.4 7H8.2l1-5.8z"></path>',
  nether: '<path d="M13 8a5 5 0 1 1-5-5M10.6 8A2.6 2.6 0 1 1 8 5.4M8 8h.01"></path>',
  slash: '<path d="M2.5 13.5 12 4M9.5 2.5h4v4M4.5 9.5l2 2"></path>',
  pierce: '<path d="M2.5 13.5 13 3M8.5 3H13v4.5"></path>',
  bludgeon: '<path d="M3 13l5.5-5.5M7 3.5l5.5 5.5M8.8 1.8l5.4 5.4M7 3.5l1.8-1.7M12.5 9l1.7-1.8"></path>',
  speed: '<path d="M6.4 1.6h3.2M8 1.6v2M8 9.2V6.4M12.2 4.8l1-1"></path><circle cx="8" cy="9.2" r="5.2"></circle>',
  shield: '<path d="M8 1.6 13 3.4v4.2c0 3.2-2.2 5.6-5 6.8-2.8-1.2-5-3.6-5-6.8V3.4L8 1.6z"></path>',
};

const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function stroke(inner: string, size: number, color: string, label: string, width = 1.6): string {
  return `<svg width="${size}" height="${size}" viewBox="0 0 16 16" fill="none" stroke="${color}" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round" role="img" aria-label="${esc(label)}">${inner}</svg>`;
}

/** An element icon (eight damage types), the stopwatch (`speed`) or the shield. */
export function iconSvg(name: IconName, size: number, label: string = DEFAULT_LABEL[name]): string {
  return stroke(PATH[name], size, ICON_COLOR[name], label);
}

export const stopwatchSvg = (size = 14): string => iconSvg('speed', size);
export const shieldSvg = (size = 16): string => iconSvg('shield', size);

/** The requirement marks: met (green check) and unmet (red cross). */
export const CHECK_COLOR = '#7fe08c';
export const CROSS_COLOR = '#ff8a7a';
export const checkSvg = (size = 11): string => stroke('<path d="M3 8.5 6.6 12 13 4.5"></path>', size, CHECK_COLOR, 'Met', 2);
export const crossSvg = (size = 11): string => stroke('<path d="M4 4l8 8M12 4l-8 8"></path>', size, CROSS_COLOR, 'Not met', 2);

/** Buff marks (filled triangles): green up raised the stat, red down lowered it. */
export const UP_COLOR = '#7fe08c';
export const DOWN_COLOR = '#ff8a7a';
export const triangleSvg = (dir: 'up' | 'down', size = 9): string => {
  const color = dir === 'up' ? UP_COLOR : DOWN_COLOR;
  const pts = dir === 'up' ? '8,3 14,13 2,13' : '2,3 14,3 8,13';
  return `<svg width="${size}" height="${size}" viewBox="0 0 16 16" fill="${color}" stroke="none" role="img" aria-label="${dir === 'up' ? 'Raised' : 'Lowered'}"><polygon points="${pts}"></polygon></svg>`;
};

/** The cantrip marker: a diamond, filled. */
export const CANTRIP_COLOR = '#f0c869';
export const diamondSvg = (size = 9): string =>
  `<svg width="${size}" height="${size}" viewBox="0 0 16 16" fill="${CANTRIP_COLOR}" stroke="${CANTRIP_COLOR}" stroke-width="1" stroke-linejoin="round" role="img" aria-label="Cantrip"><polygon points="8,1 15,8 8,15 1,8"></polygon></svg>`;

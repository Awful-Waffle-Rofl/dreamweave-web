/** Release check: where a Nav-to route ends, compared with a map coordinate or a landblock. Pure. */
import { globalOf } from '../../lever-doors.ts';
import { mapCoordsText } from '../../../../packages/renderer/src/dreamweave/autoplay/mapCoords.ts';

export interface RouteStep { cell: number; x: number; y: number; z: number; toCell: number; toX: number; toY: number; toZ: number; label: string }

/** `at`: the last outdoor point of the route. `endsIn`: the landblock of the last step. `via`: a landblock the route passes through. */
export type Expected = { at: string } | { endsIn: number; via?: number };

/** Map units (one unit is 240 m) a route's end may be from the place the case names: its coordinates are rounded to 0.1 and worked out from data. */
export const TOLERANCE_UNITS = 0.3;

export const outdoor = (cell: number): boolean => { const low = cell & 0xffff; return low >= 1 && low <= 0x40; };

/** Global metres of every outdoor point of the route, in order: each step's start, and where it lands. */
export function outdoorPoints(steps: readonly RouteStep[]): Array<{ x: number; y: number }> {
  const out: Array<{ x: number; y: number }> = [];
  for (const s of steps) {
    if (outdoor(s.cell)) out.push(globalOf({ cell: s.cell, x: s.x, y: s.y, z: s.z }));
    if (s.toCell !== 0 && outdoor(s.toCell)) out.push(globalOf({ cell: s.toCell, x: s.toX, y: s.toY, z: s.toZ }));
  }
  return out;
}

export function parseCoords(text: string): { x: number; y: number } {
  const m = /([\d.]+)\s*([NS])[,\s]+([\d.]+)\s*([EW])/i.exec(text);
  if (!m) throw new Error(`not a map coordinate: ${text}`);
  const ns = Number(m[1]) * (m[2]!.toUpperCase() === 'S' ? -1 : 1);
  const ew = Number(m[3]) * (m[4]!.toUpperCase() === 'W' ? -1 : 1);
  return { x: (ew + 101.95) * 240, y: (ns + 101.95) * 240 };
}

const lb = (n: number): string => `0x${n.toString(16).toUpperCase().padStart(4, '0')}`;

export function checkRoute(steps: readonly RouteStep[], expect: Expected): { ok: boolean; evidence: string } {
  if (steps.length === 0) return { ok: false, evidence: 'the route has no step' };
  if ('at' in expect) {
    const points = outdoorPoints(steps);
    const last = points.at(-1);
    if (!last) return { ok: false, evidence: `expected ${expect.at}, but the route has no outdoor point` };
    const want = parseCoords(expect.at);
    const units = Math.hypot(last.x - want.x, last.y - want.y) / 240;
    return { ok: units <= TOLERANCE_UNITS, evidence: `last outdoor point ${mapCoordsText(last)}, expected ${expect.at}, ${units.toFixed(2)} map units apart (allowed ${TOLERANCE_UNITS})` };
  }
  const end = steps.at(-1)!;
  const endLb = (end.toCell !== 0 ? end.toCell : end.cell) >>> 16;
  const visits = steps.flatMap((s) => [s.cell >>> 16, s.toCell >>> 16]);
  const viaOk = expect.via === undefined || visits.includes(expect.via);
  return { ok: endLb === expect.endsIn && viaOk, evidence: `ends in landblock ${lb(endLb)}, expected ${lb(expect.endsIn)}${expect.via !== undefined ? `, through ${lb(expect.via)}: ${viaOk ? 'yes' : 'no'}` : ''}` };
}

export const routeSummary = (steps: readonly RouteStep[]): string => steps.map((s, i) => `${i + 1}/${steps.length} ${s.label}`).join(', ');

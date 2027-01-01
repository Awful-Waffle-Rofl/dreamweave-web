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

/** The longest walk a route may end with: a longer one means the planner found no way near the place (an island's shore, across the sea). */
export const MAX_FINAL_WALK_M = 3000;

/** Metres between two spots: by map position outdoors, by local position inside one landblock; null when they are in different spaces. */
function metres(a: { cell: number; x: number; y: number; z: number }, b: { cell: number; x: number; y: number; z: number }): number | null {
  if (outdoor(a.cell) && outdoor(b.cell)) { const p = globalOf(a); const q = globalOf(b); return Math.hypot(p.x - q.x, p.y - q.y); }
  return a.cell >>> 16 === b.cell >>> 16 ? Math.hypot(a.x - b.x, a.y - b.y) : null;
}

/** The walk the route ends with: from where the step before lands to the last step's point (and on to where that step leads, if it says). */
export function finalWalkMetres(steps: readonly RouteStep[]): number | null {
  const last = steps.at(-1);
  if (!last) return null;
  const prev = steps.at(-2);
  const from = prev ? (prev.toCell !== 0 ? { cell: prev.toCell, x: prev.toX, y: prev.toY, z: prev.toZ } : prev) : null;
  const walked = from ? metres(from, last) : null;
  const on = last.toCell !== 0 ? metres(last, { cell: last.toCell, x: last.toX, y: last.toY, z: last.toZ }) : null;
  return walked === null && on === null ? null : (walked ?? 0) + (on ?? 0);
}

function checkEnd(steps: readonly RouteStep[], expect: Expected): { ok: boolean; evidence: string } {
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

/** The route ends at the named place AND does not end with a walk longer than MAX_FINAL_WALK_M. */
export function checkRoute(steps: readonly RouteStep[], expect: Expected): { ok: boolean; evidence: string } {
  const end = checkEnd(steps, expect);
  const walk = finalWalkMetres(steps);
  const text = walk === null ? 'final walk: length unknown (it starts in another space or where the asker stood)' : `final walk ${(walk / 1000).toFixed(2)} km (allowed ${MAX_FINAL_WALK_M / 1000})`;
  return { ok: end.ok && (walk === null || walk <= MAX_FINAL_WALK_M), evidence: `${end.evidence}; ${text}` };
}

export const routeSummary = (steps: readonly RouteStep[]): string => steps.map((s, i) => `${i + 1}/${steps.length} ${s.label}`).join(', ');

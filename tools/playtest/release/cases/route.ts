/** Release check: where a Nav-to route ends, compared with a map coordinate or a landblock. Pure. */
import { globalOf } from '../../lever-doors.ts';
import { mapCoordsText } from '../../../../packages/renderer/src/dreamweave/autoplay/mapCoords.ts';

export interface RouteStep { cell: number; x: number; y: number; z: number; toCell: number; toX: number; toY: number; toZ: number; label: string; /** NavStep.distance: metres to walk for this step (0 for a step with no walk). */ distance?: number }

/** `at`: the last outdoor point of the route. `endsIn`: the landblock of the last step. `via`: a landblock the route passes through. */
export type Expected = { at: string } | { endsIn: number; via?: number };

/** Map units (one unit is 240 m) a route's end may be from the place the case names: its coordinates are rounded to 0.1 and worked out from data. */
export const TOLERANCE_UNITS = 0.3;

export const outdoor = (cell: number): boolean => { const low = cell & 0xffff; return low >= 1 && low <= 0x40; };

/** Whether a landblock is a dungeon (./../dat.ts isDungeonLandblock). */
export type IsDungeon = (landblock: number) => boolean;

/**
 * Global metres of every point of the route that is on the map, in order: each step's start, and where it lands. A dungeon is a property of the
 * landblock, not of the cell (ACE PinPlaceRule.IsDungeonCell): a portal inside a building has an indoor cell and a real map position.
 */
export function outdoorPoints(steps: readonly RouteStep[], isDungeon: IsDungeon): Array<{ x: number; y: number }> {
  const out: Array<{ x: number; y: number }> = [];
  const take = (s: { cell: number; x: number; y: number; z: number }): void => {
    if (outdoor(s.cell) || !isDungeon(s.cell >>> 16)) out.push(globalOf(s));
  };
  for (const s of steps) {
    take(s);
    if (s.toCell !== 0) take({ cell: s.toCell, x: s.toX, y: s.toY, z: s.toZ });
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
/** The longest walk before the last step (to a portal that a good route really uses can be some km). */
export const MAX_LEG_WALK_M = 8000;

const lengthOf = (s: RouteStep | undefined): number | null => (s && typeof s.distance === 'number' && Number.isFinite(s.distance) ? s.distance : null);

/** The server's own length of the last step; null when the route does not say. */
export const finalWalkMetres = (steps: readonly RouteStep[]): number | null => lengthOf(steps.at(-1));

/** Whether every walk of the route is short enough; a step without a length is not ok. */
export function walkCheck(steps: readonly RouteStep[]): { ok: boolean; text: string } {
  const lengths = steps.map(lengthOf);
  const km = (m: number): string => (m / 1000).toFixed(2);
  if (lengths.length === 0 || lengths.some((m) => m === null)) return { ok: false, text: 'a step of the route gives no walking length' };
  const last = lengths.at(-1)!;
  const longest = Math.max(0, ...(lengths.slice(0, -1) as number[]));
  return {
    ok: last <= MAX_FINAL_WALK_M && longest <= MAX_LEG_WALK_M,
    text: `final walk ${km(last)} km (allowed ${MAX_FINAL_WALK_M / 1000}), longest leg before it ${km(longest)} km (allowed ${MAX_LEG_WALK_M / 1000})`,
  };
}

function checkEnd(steps: readonly RouteStep[], expect: Expected, isDungeon: IsDungeon): { ok: boolean; evidence: string } {
  if (steps.length === 0) return { ok: false, evidence: 'the route has no step' };
  if ('at' in expect) {
    const points = outdoorPoints(steps, isDungeon);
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

/** The route ends at the named place AND none of its walks is too long. */
export function checkRoute(steps: readonly RouteStep[], expect: Expected, isDungeon: IsDungeon): { ok: boolean; evidence: string } {
  const end = checkEnd(steps, expect, isDungeon);
  const walk = walkCheck(steps);
  return { ok: end.ok && walk.ok, evidence: `${end.evidence}; ${walk.text}` };
}

export const routeSummary = (steps: readonly RouteStep[]): string => steps.map((s, i) => `${i + 1}/${steps.length} ${s.label}`).join(', ');

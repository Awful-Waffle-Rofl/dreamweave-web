/**
 * The hover highlight record: which object the pointer is over and how acgl2 should mark it, as three-free data. The host's hover find (main.ts `hoverWorldAt`, through
 * dreamweave/hover/hoverTarget.ts) WRITES `guid`; the settings module and the gfx debug values (dreamweave/hover/hoverHighlightHost.ts) write the look; the adopter
 * (dreamweave/acgl2/hoverHighlightAdopter.ts) READS it once per drawn frame and hands acgl2 the object handles. 0 = nothing is hovered.
 *
 * Imports nothing: tools/check-acgl2-boundary.ts and tests/verify-world-geom-records-three-free.ts keep three out of this directory. No allocation after construction.
 */
export interface HoverHighlightRecord {
  /** The guid of the hovered object (a held item counts as itself), or 0. */
  guid: number;
  /** Also mark the held copies the hovered object carries (its weapon, its shield). */
  withHeld: boolean;
  /** 0 off, 1 tint. Only tint ships (owner ruling: no glow or rim); acgl2's setHighlight numbering also has 2 glow and 3 rim, which the host never sends. */
  style: number;
  r: number;
  g: number;
  b: number;
  strength: number;
  /** Pulse rate in Hz, passed through as a number (the core may ignore it); 0 = steady. */
  pulseHz: number;
  /** Diagnostic, written by the adopter: how many handles it gave acgl2 on its last frame. */
  handleCount: number;
}

export function createHoverHighlightRecord(): HoverHighlightRecord {
  return { guid: 0, withHeld: false, style: 0, r: 1, g: 0.85, b: 0.2, strength: 0.35, pulseHz: 0, handleCount: 0 };
}

/** The shared record the hover find writes and the adopter reads. */
export const hoverHighlightRecord: HoverHighlightRecord = createHoverHighlightRecord();

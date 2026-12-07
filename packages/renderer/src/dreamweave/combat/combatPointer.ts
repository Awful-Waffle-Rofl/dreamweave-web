/**
 * Feeds the mouse position over the game canvas to the combat overlay, for the debuff icon hover names. Install-once by
 * design (the canvas lives as long as the page and `getWiring` reads the live variable), so there is no teardown.
 * Positions are client px, the same space as the overlay's fixed root, so a canvas offset in the page needs no adjusting.
 */
export interface CombatPointerSink { setPointer(x: number, y: number): void; clearPointer(): void }

export function bindCombatPointer(canvas: HTMLElement, getWiring: () => CombatPointerSink | null): void {
  canvas.addEventListener('mousemove', (e) => { getWiring()?.setPointer(e.clientX, e.clientY); });
  canvas.addEventListener('mouseleave', () => { getWiring()?.clearPointer(); });
}

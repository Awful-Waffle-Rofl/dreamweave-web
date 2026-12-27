/**
 * DreamWeave: a button in the square radar's bottom-right corner (Lock is top-left, Move top-right, the resize grip
 * bottom-left). The radar is rebuilt on every HUD render, so each owner mounts a fresh button per radar root.
 */
export function mountRadarCornerButton(radarRoot: HTMLElement, rightPx: number, onClick: () => void): HTMLButtonElement {
  const b = radarRoot.ownerDocument.createElement('button');
  b.type = 'button';
  b.setAttribute('aria-pressed', 'false');
  b.style.cssText = `position:absolute;right:${rightPx}px;bottom:6px;z-index:12;pointer-events:auto;min-width:27px;height:20px;padding:0 5px;`
    + 'border:1px solid #6b5326;background:linear-gradient(#4a3a1f,#2d2311);color:#f1e2b8;font:700 11px Tahoma,Verdana,sans-serif;border-radius:3px;cursor:pointer;';
  // The radar's own move/resize and the camera listen on press and click: none of them may see this one.
  const stop = (e: Event): void => e.stopPropagation();
  b.addEventListener('mousedown', stop);
  b.addEventListener('pointerdown', stop);
  b.addEventListener('click', (e) => { e.stopPropagation(); onClick(); });
  radarRoot.appendChild(b);
  return b;
}

export function setRadarButtonPressed(b: HTMLButtonElement, pressed: boolean): void {
  b.setAttribute('aria-pressed', String(pressed));
  b.style.filter = pressed ? 'brightness(1.5)' : '';
}

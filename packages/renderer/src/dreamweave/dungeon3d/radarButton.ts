/**
 * Dungeon 3D View: the "3D" button on the square radar's bottom-right corner (Lock is top-left, Move top-right, the resize
 * grip bottom-left). The radar is rebuilt on every HUD render, so the controller mounts a fresh button per radar root.
 */
export interface Dungeon3dButton { setVisible(v: boolean): void; setPressed(v: boolean): void; dispose(): void }

export function mountDungeon3dButton(radarRoot: HTMLElement, onClick: () => void): Dungeon3dButton {
  const b = document.createElement('button');
  b.type = 'button';
  b.textContent = '3D';
  b.title = 'Toggle dungeon 3D view';
  b.dataset.dungeon3dButton = '';
  b.setAttribute('aria-pressed', 'false');
  b.style.cssText = 'position:absolute;right:6px;bottom:6px;z-index:12;display:none;pointer-events:auto;min-width:27px;height:20px;padding:0 5px;'
    + 'border:1px solid #6b5326;background:linear-gradient(#4a3a1f,#2d2311);color:#f1e2b8;font:700 11px Tahoma,Verdana,sans-serif;border-radius:3px;cursor:pointer;';
  // The radar's own move/resize and the camera listen on press and click: none of them may see this one.
  const stop = (e: Event): void => e.stopPropagation();
  b.addEventListener('mousedown', stop);
  b.addEventListener('pointerdown', stop);
  b.addEventListener('click', (e) => { e.stopPropagation(); onClick(); });
  radarRoot.appendChild(b);
  return {
    setVisible: (v) => { b.style.display = v ? 'block' : 'none'; },
    setPressed: (v) => { b.setAttribute('aria-pressed', String(v)); b.style.filter = v ? 'brightness(1.5)' : ''; },
    dispose: () => { b.remove(); },
  };
}

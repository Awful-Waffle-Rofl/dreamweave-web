/**
 * Dungeon 3D View: the "3D" button in the square radar's bottom-right corner, left of the pin button. The radar is rebuilt
 * on every HUD render, so the controller mounts a fresh button per radar root.
 */
import { mountRadarCornerButton, setRadarButtonPressed } from '../ui/radarCornerButton.js';

export interface Dungeon3dButton { setVisible(v: boolean): void; setPressed(v: boolean): void; dispose(): void }

export function mountDungeon3dButton(radarRoot: HTMLElement, onClick: () => void): Dungeon3dButton {
  const b = mountRadarCornerButton(radarRoot, 37, onClick);
  b.textContent = '3D';
  b.title = 'Toggle dungeon 3D view';
  b.dataset.dungeon3dButton = '';
  b.style.display = 'none';
  return {
    setVisible: (v) => { b.style.display = v ? 'block' : 'none'; },
    setPressed: (v) => setRadarButtonPressed(b, v),
    dispose: () => { b.remove(); },
  };
}

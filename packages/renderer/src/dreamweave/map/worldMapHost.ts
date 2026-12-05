/**
 * Glue between the game (main.ts, GameUI) and the pop-out World Map window, kept here so the upstream files
 * carry only a few call lines: the cell-space conversions the feeds need, and the install that builds the
 * window and registers its toggle.
 */
import {
  MAP_HOUSE_ICON_MEDIA, gidToLcoord, getOutsideCellId, houseMarkerPosition, positionIsValid, type CellPosition,
} from '../../ui/MapMarkers.ts';
import { enhancedMapActive } from './enhancedMapSetting.ts';
import { houseToMapHouse } from './mapCells.ts';
import type { MapHouse } from './MapView.ts';
import { WorldMapWindow, type WorldMapWindowDeps } from './WorldMapWindow.ts';
import { worldMapImage } from './worldMapImage.ts';
import { loadWorldMapMarkers } from './worldMapMarkers.ts';

/**
 * A house's outdoor cell as the map's house marker, through the shared mapCells.houseToMapHouse (the centre of its
 * landscape cell, view cells with y running south); null for an apartment or no valid position.
 */
export function worldMapHouse(houseType: number, position: CellPosition | null | undefined): MapHouse | null {
  const p = houseMarkerPosition(houseType, position);
  if (!p || !positionIsValid(p)) return null;
  const l = gidToLcoord(getOutsideCellId(p));
  return l ? { cell: houseToMapHouse(l.x, l.y), iconId: MAP_HOUSE_ICON_MEDIA } : null;
}

/** Client px per HUD design px (the HUD scales uniformly below 800x600), as GameUI's designScale computes it. */
export function hudDesignScale(hud: Pick<HTMLElement, 'offsetWidth' | 'offsetHeight' | 'getBoundingClientRect'>): { x: number; y: number } {
  const r = hud.getBoundingClientRect();
  return { x: hud.offsetWidth > 0 ? r.width / hud.offsetWidth : 1, y: hud.offsetHeight > 0 ? r.height / hud.offsetHeight : 1 };
}

/** The session ended (main.ts teardown): the HUD is rebuilt, so close the window and forget the house. */
export function worldMapSessionEnd(win: WorldMapWindow | null): void {
  if (!win) return;
  win.close();
  win.setHouse(null);
}

export interface WorldMapInstallDeps extends Omit<WorldMapWindowDeps, 'store' | 'loadMarkers' | 'image'> {
  /** The active era id (the window opens only on the era the enhanced map serves). */
  era: () => string | null;
  /** An icon's URL by portal.dat id (the house icon); null while unavailable. */
  textureUrl: (id: number) => string | null;
  /** The house tooltip text (the panel's: getString(MAP_HOUSE_ICON_TOOLTIP_STRING) ?? 'Your House'). */
  houseLabel: () => string;
  /** GameUI.registerWorldMap. */
  register: (toggle: () => void) => void;
}

/** Build the window, point the image store at the configured host, and register the toggle. */
export function installWorldMap(d: WorldMapInstallDeps): WorldMapWindow {
  const images = new Map<number, HTMLImageElement>();
  const win: WorldMapWindow = new WorldMapWindow({
    ...d,
    store: worldMapImage,
    loadMarkers: loadWorldMapMarkers,
    image: (id) => {
      let img = images.get(id);
      if (!img) {
        const url = d.textureUrl(id);
        if (!url) return null;
        img = new Image();
        img.onload = () => { if (win.isOpen) win.setHouse(win.currentHouse); };
        img.src = url;
        images.set(id, img);
      }
      return img.complete && img.naturalWidth > 0 ? img : null;
    },
  });
  d.register(() => {
    // Closing is always allowed; opening needs the enhanced map (DreamWeave, the EoR era, the setting on).
    if (win.isOpen) { win.close(); return; }
    if (!enhancedMapActive({ era: d.era() })) return;
    win.open();
  });
  return win;
}

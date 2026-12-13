/**
 * DreamWeave map icons by portal.dat id (the house icon), shared by the Map panel and the pop-out World Map window.
 *
 * Both used to ask the host for the icon's URL on each draw and, when the answer was null, say nothing more: the map is
 * redrawn only when it is marked dirty, so an icon whose texture was not resident at that draw (a streamed portal.dat, local
 * dat streaming phase 2: Textures are read from the player's file on demand) stayed missing until the player next moved
 * the view. The icon source asks again when the streamed files that missed arrive (`onDatMissResolved`, the same signal
 * the HUD's item icons repaint on) and redraws once. With whole dats the signal never fires and nothing changes.
 */
import { onDatMissResolved } from '@ac/dat-parser/streaming/DatMiss.js';

export interface MapIconDeps {
  /** The host's icon URL (`GameUI.getTexURL`): null while the file is not available. */
  textureUrl: (id: number) => string | null;
  /** Draw the map again (the house marker is re-set, which marks the view dirty). */
  redraw: () => void;
  /** Test seams. */
  onArrival?: (listener: () => void) => () => void;
  makeImage?: () => HTMLImageElement;
}

/**
 * `(id) => the icon when it is loaded, else null`. A null answer that came from a missing URL arms ONE arrival listener
 * (however many draws asked), which redraws and disarms itself; a URL that exists loads as an image and redraws on load.
 */
export function createMapIconSource(deps: MapIconDeps): (id: number) => HTMLImageElement | null {
  const images = new Map<number, HTMLImageElement>();
  const onArrival = deps.onArrival ?? onDatMissResolved;
  const makeImage = deps.makeImage ?? (() => new Image());
  let off: (() => void) | null = null;
  const armArrival = (): void => {
    if (off) return;
    off = onArrival(() => {
      off?.();
      off = null;
      deps.redraw();
    });
  };
  return (id) => {
    let img = images.get(id);
    if (!img) {
      const url = deps.textureUrl(id);
      if (!url) { armArrival(); return null; }
      img = makeImage();
      img.onload = () => deps.redraw();
      img.src = url;
      images.set(id, img);
    }
    return img.complete && img.naturalWidth > 0 ? img : null;
  };
}

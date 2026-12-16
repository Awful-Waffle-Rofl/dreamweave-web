/**
 * The shadow gate's backdrop question as the env's `indoorBackdrop` source: does the indoor view's landscape backdrop draw this frame? It is the record's own test
 * (@ac/world-geom records/cellVisibility.ts backdropVisible, the one the cell feed's `landscape` source applies) on this frame's camera arrays, and null when there is no
 * indoor view (outdoors). The camera and the arrays writer are passed in, so this file stays three-free: main.ts hands it `sceneManager.cameraRecord` (the world camera record,
 * published once per frame before anything reads it) and a CellCameraArrays. It is not free (a portal frustum test, nine cell lookups), so ask once per frame.
 */
import { backdropVisible, type CellCamera, type IndoorViewRecord } from '@ac/world-geom/records/cellVisibility.js';

export function createIndoorBackdropSource<C>(
  record: IndoorViewRecord,
  camera: () => C | null | undefined,
  arrays: { write(camera: C): CellCamera },
): () => boolean | null {
  return () => {
    if (!record.active) return null;
    const cam = camera();
    return cam ? backdropVisible(record, arrays.write(cam)) : null;
  };
}

/**
 * The world map's marker table (end of retail's, the 'eol' era table) for every MapView: one loader the Map panel and
 * the pop-out share. ubMapHost is imported statically on purpose: main.ts already pulls it in, so a dynamic import
 * would split nothing.
 */
import type { LandscapeMarker } from '../../ui/maps/landscapeMapModel.ts';
import { loadMapTable } from '../../ui/maps/ubMapHost.ts';

export async function loadWorldMapMarkers(): Promise<readonly LandscapeMarker[]> {
  return (await loadMapTable('eol')).markers;
}

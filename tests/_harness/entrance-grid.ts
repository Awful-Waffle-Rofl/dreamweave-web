/**
 * Pins the entrance check to its grid search for the describe it is called in (GeoPlan M2 W6): the tests there describe the grid search's own contract
 * (its box, its budget, its meter, its kept answers, and the doorways a finite fixture wall shuts from the planner's box). The geometry planner is exact where
 * the grid is boxed, so a fixture wall that ends in the open is walked round in the geo state and the answer differs by design; tests/verify-entrance-geo.ts
 * holds the geo state's side of each difference. Restored afterwards, so the switch state of the run (GEO_ROUTE) is whatever it was.
 */
import { afterAll, beforeAll } from 'vitest';
import { entranceGeo } from '../../packages/renderer/src/agent/cellPath.ts';

export function pinEntranceGrid(): void {
  let was = true;
  beforeAll(() => { was = entranceGeo.enabled; entranceGeo.enabled = false; });
  afterAll(() => { entranceGeo.enabled = was; });
}

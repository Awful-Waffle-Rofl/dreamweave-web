/**
 * Vitest setup file (vitest.config.ts setupFiles): GEO_ROUTE=0 in the environment switches the walker's geometry-route tier off (AgentApi.GEO_ROUTE) for every
 * test file of that run, so the walk family can be run in both switch states from the same tree (GeoPlan M2). Unset or any other value: the static default
 * (on), and AgentApi is not loaded here at all (every other test file would pay for it). Only the static default changes; a test that sets AgentApi.GEO_ROUTE
 * itself still wins, because it runs after this.
 */
if (process.env.GEO_ROUTE === '0') {
  const { AgentApi } = await import('../../packages/renderer/src/agent/AgentApi.ts');
  AgentApi.GEO_ROUTE = false;
  // The entrance check's own switch (cellPath.entranceGeo): the same off position, so OFF is the grid search for every walkFeasible caller too.
  const { entranceGeo } = await import('../../packages/renderer/src/agent/cellPath.ts');
  entranceGeo.enabled = false;
}

export {};

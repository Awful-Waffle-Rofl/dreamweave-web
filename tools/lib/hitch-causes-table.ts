/**
 * The ranked cause table of docs/perf-pass-2026-11-15.md: a cause is the inclusive time of its entry function, matched against a profile key
 * `<name> <file>:<line>` in the hitch-probe label shape (`src/...` for the renderer package, `deps/three...` for three.js). tools/hitch-causes.ts
 * prints it; tools/mapview-hitch.ts reuses it (after normalizeKey in tools/lib/mapview-hitch-lib.ts maps symbolicated build keys into this shape).
 */
export const CAUSES: Array<[string, RegExp]> = [
  ['three.js draw list + submission (renderScene)', /^renderScene deps\/three/],
  ['three.js cull / list build (projectObject)', /^projectObject deps\/three/],
  ['scene-graph matrices (updateMatrixWorldSkippingHidden)', /^updateMatrixWorldSkippingHidden /],
  ['camera boom collision (surfaceViewerDistance)', /^surfaceViewerDistance /],
  ['hover find under cursor (runHoverFind)', /^runHoverFind /],
  ['creature / NPC animation (updateAnimations)', /^updateAnimations src\/world\/ServerObjectManager/],
  ['degrade LOD (DegradeLod.updateParts)', /^updateParts src\/models\/DegradeLod/],
  ['DAT light pool (DatLightBudget.update)', /^update src\/effects\/DatLightBudget/],
  ['particles / spell effects (SpellEffects.update)', /^update src\/effects\/SpellEffects/],
  ['player movement + collision (stepPlayerMovement)', /^stepPlayerMovement /],
  ['HUD per frame (GameUI.updateHUD)', /^updateHUD src\/ui\/GameUI/],
  ['dungeon cell streaming (DungeonRenderer.updateStream)', /^updateStream src\/world\/DungeonRenderer/],
  ['landblock object streaming (streamAround / pump)', /^(streamAround|pump) src\/world\/LandblockObjectStreamer/],
  ['terrain rebuild on block crossing (TerrainRenderer.update)', /^update src\/terrain\/TerrainRenderer/],
  ['server messages (onSessionEvent)', /^onSessionEvent /],
  // PERF.play-warm-batch: the warm-up's play-time compile + upload draw of newly streamed subtrees (frame phase 'warmup').
  // Before that fix it ran one compileAsync per subtree and was the 0.25-3.4 s block-crossing hitch, missing from this table.
  ['renderer warm-up during play (RendererWarmup.warmAddedDuringPlay)', /^warmAddedDuringPlay src\/scene\/RendererWarmup/],
  ['renderer warm-up, all (RendererWarmup.tick; parent of the row above)', /^tick src\/scene\/RendererWarmup/],
  ['three.js compileAsync, any caller (WebGLRenderer.compileAsync)', /^WebGLRenderer\.compileAsync /],
  // Arrival causes (perf-login-hitch / arrival world-load design): the pieces of the frozen frame under the portal tunnel.
  // TerrainRenderer.update above is the terrain grid build startGame and teleports run synchronously. startGame contains the
  // terrain, feedTerrainCollision and loadNow rows: it is a parent, not a sibling, like onSessionEvent is of startGame.
  ['arrival: startGame (parent of the arrival rows below)', /^startGame /],
  ['arrival: landblock objects built synchronously (LandblockObjectStreamer.loadNow)', /^loadNow src\/world\/LandblockObjectStreamer/],
  ['arrival: terrain grid manager (TerrainManager.update)', /^update src\/terrain\/TerrainManager/],
  ['arrival: terrain collision height feed (feedTerrainCollision)', /^feedTerrainCollision /],
  ['arrival: DXT texture decode (decompressDxt1Block / decompressDxt5Block)', /^decompressDxt[15]Block /],
  ['native / browser (program)', /^\(program\) /],
  ['garbage collection', /^\(garbage collector\) /],
];

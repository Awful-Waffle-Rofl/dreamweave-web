# Doorway-rectangle cull of clipped interior cell walls - design (2026-12-03)

Architect pass on d3be09f, orchestrator decisions applied. Line refs are pointers; confirm on read.

## Decisions
- PR 1 = doorway-rectangle cull of clipped cell WALL meshes only. Furniture unchanged (clipping furniture to the punch is a fidelity change - owner question, not in this PR).
- DreamWeave-gated: the module lives under packages/renderer/src/dreamweave/world/, called from main.ts behind isDreamWeave() (CLAUDE.md hard rule: minimal upstream diffs, guarded hook points). Default ON via pagePerfSwitch('doorwaycull', true).
- Second PR candidate (not this one): merge all open punches into one mark + one erase mesh per frame (16-28 draws).

## Mechanism (today)
- buildingCells.ts registers each building's doorway stab cells, one gate per doorway (:41-55, :246-278); gateOpen when the camera is on the doorway's open side and the doorway sphere touches the view (:285-305).
- applySurfaceCellVisibility sets each cell group's visible per frame from open gates and asks the clip to hold the cell's walls to the doorway when the gate has a complete punch (:341-380); main.ts calls it with cameraGateView (~main.ts:2932-2990; call site ~:22346).
- setCellStencilClip: stencil Equal on bit 0x80 for the cell's wall/floor/ceiling meshes only; furniture unclipped (PortalPunch.ts:96-116). Punch draws mark + far-depth erase right after terrain (:192-215, :36-39). Bit 0x80 is SHARED by all punches (:34).
- Indoor view: camera inside a cell force-shows PVS cells (main.ts:3038-3041) and clears stencil to the punch bit, so the clip has no effect there (IndoorView.ts:673-690).

## Why it is zero-pixel
A clipped cell's walls can only pass the stencil test on pixels some punch marked, which lie inside the union of open punches' screen rectangles. If the cell's projected world box misses that union (widened by a margin) and all 8 box corners are in front of the camera, the walls write no colour, depth or stencil.

## Probe (classic LDD 8, census Node world, no server objects)
h6/h7/h8: cells drawn 64/65/60, all clipped; cells whose box misses every open punch 37/41/38 = 85/94/93 wall draws removable. Expected census wall draws after: 65/64/57 [drv].

## Plan
1. Pure module packages/renderer/src/dreamweave/world/doorwayRectCull.ts: per gate the punch's world vertices; per cell a world AABB, computed once (cells are frozen, EnvCellRenderer.ts:491-493). Per frame: NDC rect of each open complete punch via existing portalClipRect (IndoorView.ts:232-256), parent = full view; hide a cell's WALL meshes (not the group) when clipped && all 8 corners in front && box rect misses the union widened ~0.02 NDC. Allocation-free.
2. main.ts hook after updateIndoorView() (~main.ts:22510), enabled = isDreamWeave() && switch on && sceneManager.indoorView === null && surfaceCellClipEnabled. Releasing restores every mesh (like releaseSurfaceCellClips). acDebug.setDoorwayRectCull(on) re-applies the decision immediately (pixelAB calls sm.render() directly, tools/lib/inline-ab.ts:19-24).
3. Census mirror in tools/lib/draw-census/frame.ts after the surface pass, citing the main.ts line. --check shows the fall; --update-baseline; diff in PR body.
4. tests/verify-perf-doorway-rect-cull.ts, mutation-proved (remove margin; remove clip check): culled vs kept; unclipped cell never culled; corner behind camera keeps the cell; closed gate's punch adds no rect; disable restores every mesh; dat-backed Holtburg case at h7 pose rasterizing punch pixel centres and asserting no triangle of a culled cell covers one.
5. tools/probe-doorway-cull-ab.ts modeled on tools/probe-cell-merge-ab.ts: pixelAB with __abSet = the debug toggle; yaws 150/180/210/240/270 + one camera-inside-a-building pose; Classic and High. Pass: diff 0, sameModeRepeatDiff 0, callsB < callsA. Orchestrator runs it live, then re-runs draw-census-live calibration.

## Risks
- Shared stencil bit: test against the UNION of all open punches, not the cell's own doorway.
- Must be off on indoor-view frames (rooms would vanish).
- Skipped draws can defer a shader compile (hitch timing, not pixels).
- High's gfx scene target has stencil (GfxPipeline.ts:463); A/B on High confirms.
- Collision does not read mesh visibility; picking filters server-object meshes only.

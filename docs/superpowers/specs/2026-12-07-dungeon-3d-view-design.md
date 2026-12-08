# Radar: 3D dungeon view - design

Status: approved by the owner 2026-12-07 ("Approve as shown", against the interactive mockup).
Reading copies: design doc https://claude.ai/artifact/Agr1WeaL71mDb73dj4UCxc, mockup
https://claude.ai/artifact/EVWR1eKNeiC9eFNQGZTnAX (source kept outside the repo at
`/home/danie/repos/dw-dungeon3d-mockup/index.html`).

## Intent

Inside a dungeon, the square radar gets a **3D** button that pops out a floaty window showing the whole
dungeon as a 3D model, with the player and any pin in this dungeon marked. The player rotates, zooms and pans
it with the mouse. Why: the radar is a flat top-down slice, so multi-floor dungeons (stairs, ramps, stacked
rooms) are hard to read, and a pin on another floor looks as if it is right under you.

## Goals, non-goals, anti-goals

- Goals: see where you are and where the pin is in 3D, across floors, with simple mouse controls.
- Non-goals (v1): monsters, NPCs, other players or items in the view; click-to-travel; outdoor or
  house/shop-interior 3D; fog of war (the radar already shows the whole dungeon, so this does too); a
  textured "real look" style.
- Anti-goals: any per-frame cost while closed; a hitch on entering a big dungeon; a second independent build
  of the dungeon map; touching client files.

## Approaches considered

- **A. Schematic model from the radar's own geometry (chosen).** Floors and stairs as flat-shaded surfaces,
  walls as vertical panels at their true height, ceilings removed. Cheap, readable, consistent with the radar.
- B. Real textured dungeon meshes from an orbit camera. Harder to read, doubles GPU work while open, lands on
  the renderer during the perf round. Possible later as a style toggle.
- C. Wireframe only. Stacked floors become a tangle of lines.

## What exists today (dreamweave-web origin/main cea65f2d)

- `ui/radar/DungeonRadarLayer.ts` draws the radar's dungeon map; `ui/radar/radarDungeonTracker.ts` decides
  which landblock gets a map (dungeon cells only, `isDungeonCell`) and builds it off-frame in time slices.
- `ui/maps/dungeonMapModel.ts` reads each EnvCell's physics polygons, places them in landblock space and
  classifies them floor / stairs / wall / inner / ramped, dropping ceilings. Floors are UB's 6 m layers
  (`layerOf`). It FLATTENS: `DungeonMapPoly` keeps x,y pairs and one z, so 3D needs the placed vertices kept.
- `dreamweave/pins/pinRadar.ts` decides which pins show while indoors (same landblock only); quest tracker
  pins and the Nav To waypoint feed the same radar dot list.
- `dreamweave/map/WorldMapWindow.ts` is the pop-out window pattern: SquareRadar frame look, localStorage-only
  persistence per character scope, everything disposed on close.

## Behaviour (as shown in the mockup)

- **Open / close:** a 3D button on the radar's bottom strip, shown only while the radar has a dungeon map
  ready. An unbound keybind "Toggle dungeon 3D view". The window closes itself when the player leaves the
  dungeon landblock; it is not reopened automatically.
- **Window:** floaty, draggable by its title bar, resizable, SquareRadar frame look; title "Dungeon View".
  A sub-header shows "Floor N of M" (radar layer buckets) and a pin note. A footer holds Follow me, My floor
  only, Reset view. Position, size and camera remembered per character in localStorage only (never a
  server-saved window id). Default 520 x 440.
- **Camera:** opens behind and above the player at 45 degrees, facing the heading, distance 48 m. Left-drag
  orbits (pitch clamped 10 to 89 degrees), wheel zooms (10 to 180 m; toward the cursor when not following),
  right-drag or shift-drag pans, double-click recentres and turns Follow back on.
- **Follow me** (default on): the camera target tracks the player. Panning turns it off.
- **Player:** a teal arrow with a ground ring, pointing along the heading, drawn on top of everything
  (visible through walls), labelled "You".
- **Pins:** each pin the radar shows in this dungeon (world pins, tracked quest pin, Nav To waypoint) is a
  beam with a diamond on top in its radar colour, drawn through walls, labelled with name, 3D distance and
  "(above)" / "(below)" when on another floor. Pins stay visible when their floor is hidden. A tracked quest
  pin outside this dungeon shows only as a sub-header note ("Quest pin is outside this dungeon").
- **Floors:** current floor solid, other floors ghosted; "My floor only" hides the others.
- **Compass:** a small N marker in the view's corner, rotating with the camera.
- **Input isolation:** pointer and wheel input inside the window never reaches the game (no camera turn,
  no target selection, no radar zoom).
- **Era:** end-of-retail square radar only, DreamWeave edition, code under `dreamweave/` behind
  `isDreamWeave()` hook points.

## How it gets built (outline; the plan carries the steps)

1. Model: keep each polygon's placed 3D vertices in the dungeon map (or emit merged per-kind triangle
   buffers in the same slices); the radar's 2D bake is unchanged.
2. Mesh: merged geometry per kind per floor, built lazily on first open (sliced), disposed on close or
   landblock change.
3. Window + renderer: its own small WebGL renderer, rendering only when something changed (drag, zoom,
   resize, player moved or turned, pin changed), at most 30 fps, zero work while closed.
4. Camera controller: pure orbit/zoom/pan math, unit-tested.
5. Markers fed from the same pin decisions the radar uses, so the two never disagree.
6. Radar button, keybind, auto-close on leaving the dungeon.
7. Verification: unit tests for model, camera math and pin filtering; draw-census check; live check in a
   multi-floor dungeon (Holtburg Dungeon 0x01F6) with a pin on another floor, and frame time with the window
   open vs closed.

## Left to the builder

Exact colours (start from the radar layer tints), mesh batching details, and where the button sits in the
strip, provided the behaviour above holds.

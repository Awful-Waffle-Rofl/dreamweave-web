# Rynth's own windows in DreamWeave Web

Status: built and released (`RYNTH_WINDOWS_RELEASED` in `packages/renderer/src/dreamweave/edition.ts`), checked with Rynth
2026.12.28.1. The owner chose on 2026-12-26 to add them, and on 2026-12-28 to build them before a Rynth release had the
fixes they needed. The link itself is `2026-12-21-rynthlink-phase1-design.md`; this is its Phase 2 capability `ui`.

## What it is

Rynth draws its windows with ImGui inside `rynth-host` and sends the triangles. The page draws them on a see-through canvas
and sends the player's mouse and keys back. Rynth's code does not run in the page.

| File (`packages/renderer/src/dreamweave/rynthlink/`) | Part |
|---|---|
| `windows/rynthPanels.ts` | RynthLink's own browser module (MIT, NOTICE.md): reads the pictures, draws them, carries the input. Our changes are marked `DreamWeave:` |
| `windows/rynthWindows.ts` | When the windows are shown, and whose each click and key is |
| `runtime.ts` | Offers `ui`, and hands the frames over |
| `controller.ts`, `actions.ts` | Shows them in the world only; a click in them is the player's command |
| `stripIcon.ts` | While linked, a click shows or hides them and a right-click asks to disconnect |

## Rules

- **One layer.** All of Rynth's windows are one picture, so they cannot be mixed with ours one by one. The layer is inside
  `#game-hud` (`ZLayer.RYNTH_WINDOWS`): over the world, the HUD bars, the radar and the docked windows (Quests, Kill Tasks,
  Pins, chat, the Auto Play strip), under every window the player opens (panels, vendor and loot bar, world map and dungeon
  view, the Quest List, the random offer box, an open Auto Play tray), dialogs, tooltips and menus (owner, 2026-12-30).
- **Only while they show.** A player without Rynth's windows on the screen sees no change of order: a link alone
  moves nothing, only a picture that draws something does. While they show, a
  style sheet moves the windows that have to, each marked with `data-dw-tier` (`dreamweave/ui/rynthTiers.ts`): the docked
  windows go below the layer (those on the body go under the whole HUD, so the HUD's bars and windows lie over them then),
  and the world map, dungeon view and vendor and loot bar come above it. Floaty chat windows keep their order among
  themselves under it.
- **Stated exception.** A tooltip or list that a docked window draws inside itself (the chat's talk-focus list, a Quests
  tooltip) is part of that window, so Rynth's windows lie over it.
- **Size.** 150% of the display's own scale, 125% on a page lower than 900 px and 100% below 750, so that RynthAi's
  Settings window fits (`rynthScale`). Rynth is asked for at most 3. Rynth's own setting, Interface Text Size, is on top.
- **Clicks.** The mouse is Rynth's where Rynth has drawn something and what lies under the pointer is the world or is
  painted below the layer (decided by stacking, not by a list of windows: inside the HUD by z-index, outside it against
  the HUD's own). Rynth's own claim on the mouse is not enough: it
  also covers windows with nothing in them. Anything painted above keeps its clicks. Rynth hears of any other click as one
  outside its area, so its menus close. A lifted finger leaves no pointer behind. Over a docked window the canvas takes the pointer while it is on something of
  Rynth's, so that window shows no hover or tooltip and gets no wheel or drag. A drag of ours passes over Rynth's windows;
  a drag that began in a Rynth window is Rynth's to its end.
- **Keys.** A Rynth text box takes the keys while it has the keyboard, but never from a focused field of ours. A press in a
  Rynth window takes the focus from our field; a press on a window of ours takes the keyboard from Rynth. A held key
  stays with the side that had its press, so that side hears the release.
- **World only.** The link outlives the world, and the sign-in has a password field. Outside the world there are no windows
  and, before the first time, no canvas and no listener.
- **Threads.** A left click on something Rynth has drawn counts as a typed Rynth command: after a Thread it lets Rynth act
  again. Inside one it changes nothing.
- **Raising and training** (`0x0044` to `0x0047`) is accepted only during such a click or for 3 seconds after. It cannot be
  undone, and only Rynth's own windows send it. This stops Rynth from raising by itself. It cannot stop a program that
  draws a button, or something see-through, and then does something else with the click; the player runs that program and trusts it with the character.
- **Limits.** One picture is read per drawn frame: 4 MiB, 256 lists and 8192 draws at most. Textures are kept up to 1024 and
  128 MiB in all.

## The route

RynthAi's route, its lines and a ring on each waypoint (from Rynth 2026.12.28.1 also a guide line from the character to
the active waypoint and waypoint labels, both on by default), drawn in our 3D world so that hills and walls hide it
(RynthLink capability `draw3d`: DRAW3D `0xC0` in, CAMERA `0x0D` out). It has no switch of its own: `draw3d` is offered
exactly where `ui` is, so the route never goes live without the windows (owner ruling).

| File (`packages/renderer/src/dreamweave/rynthlink/route/`) | Part |
|---|---|
| `rynthShapes.ts` | RynthLink's own module (MIT, NOTICE.md): DRAW3D into triangles, and the CAMERA body. Our changes are marked `DreamWeave:` |
| `rynthRoute.ts` | When a set is built and shown, and when the camera is told. It writes into the marker record |

### Rules

- **Placed** by one rule outdoors and in dungeons: the set's corner is `(XX * 192, 0, YY * 192)`. Drawn under pins, Nav
  and Patrol's markers, blended, both faces, depth tested and not written, with a small depth offset.
- **Rebuilt only on a real change.** Coordinates are kept in centimetres, and a set whose numbers are all within one
  centimetre of the built one is the same set: RynthAi works each point out from the player's position, so the bytes
  change on nearly every tick while the player moves. Triangles sent in both windings are drawn once.
- **Only the changed end is rebuilt.** The guide line moves with every step (about 20 sets a second while running) and
  comes last in the set. The built set is kept in two parts with meshes of their own, a front and an end: a change after
  the split builds the end alone. A change before it (a waypoint reached) moves the split there and builds both, the next
  step moves it on to the guide line with one more full build, and then only the end is built again. A small set (up to
  1024 numbers before the guide line) is not split: all of it is built again, which is as cheap. A see-through triangle
  whose two windings fall on either side of the split is drawn twice; RynthAi's flat rings are not see-through.
- **Paced.** Built in a drawn frame, at most one a frame and only of the newest set, no sooner after the last than 50 ms
  or 20 times what the last one took.
- **Shown** only while linked, in the world, with the gate open and the windows wanted (the strip icon hides both), and
  while the set's landblock is at most one from the player's. Otherwise it is kept and comes back without a resend. So
  in a Thread nothing shows until the player next gives Rynth a command.
- **Cleared** at logout and when the link closes. A set that comes at character select is kept for the next world.
- **Camera.** Sent while the windows are drawn and the gate is open, whether or not there is a route: it is how Rynth
  places labels over things in the world, and they need not be in a set. On change, at most 30 a second, relative to the
  landblock of the last POSE, with the size of the last UI_VIEW. When it stops while the link stays up, one all-zero
  matrix goes, so that no label stays where it last was.

### Limits

A body of 512 KiB at most. 512 lines, 256 rings and 8192 triangles (the protocol's). A shape with a number that is not
finite, a point more than 4000 m from its landblock's corner, a radius over 200 m, a half-width over 10 m, a height
over 50 m or a negative size is left out and the rest is drawn. A body that cannot be read keeps the last set and the
link.

### Not done

- A set is shown by the landblock rule alone: after a teleport to a neighbouring landblock the old set shows until
  Rynth sends the next one.
- After a relog the route returns when Rynth next sends a set. rynth-host sends one only when the bytes differ from the
  last; with 2026.12.28.1 it came back by itself (step `M` of the live check).

## Checked before the release

The live checks of the windows and the route are steps `U` and `M` of `tools/rynthlink-real.ts`.

- The full real check with Rynth 2026.12.28.1 ran 27 of 28 steps clean on 2026-12-30; the 28th (frame rate after a
  five-minute fight) passed when repeated.
- Typing into Rynth's Find a Feature box works, the game's keys stay quiet meanwhile, and our chat box and walking get
  the keyboard back after a click.
- The route was looked at by day, at midnight, behind a hill, in a dungeon and with 50 waypoints.
- Rynth's bar of window buttons is remembered since that release.
- An older `rynth-host` cannot be told apart, so the player guide says to update Rynth first.
- The first release asked for a scale of 1.25 at most. Checked later on 2026-12-30 with 2026.12.28.1: up to 3 the link
  stays up, above 1.5 Rynth shrinks its own font picture to fit one frame.
- The owner ruling of 2026-12-30 to leave Rynth's main window under our Quests panel is superseded the same day by the
  owner's request that Rynth's windows lie over it.

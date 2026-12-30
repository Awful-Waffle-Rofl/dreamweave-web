# Rynth's own windows in DreamWeave Web

Status: built, switched off (`RYNTH_WINDOWS_RELEASED` in `packages/renderer/src/dreamweave/edition.ts`). The owner chose on
2026-12-26 to add them, and on 2026-12-28 to build them before a Rynth release has the fixes they need. The link itself is
`2026-12-21-rynthlink-phase1-design.md`; this is its Phase 2 capability `ui`.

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

- **One layer.** All of Rynth's windows are one picture, so they cannot be mixed with ours. They are over the world and under
  every window of ours (`ZLayer.RYNTH_WINDOWS`).
- **Clicks.** The mouse is Rynth's only where the world would have had it. What lies on top of Rynth's windows keeps its
  clicks. There it takes them where Rynth has drawn something, and nowhere else: Rynth's own claim on the mouse also
  covers windows with nothing in them. Rynth hears of any other click as one outside its area, so its menus close. A
  drag that began in a Rynth window is Rynth's to its end.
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
  last; step `M` of the live check shows whether that is enough with the real Rynth.

## Trying it before the release

An agent test build (`ACJS_AGENT_TEST_BUILD=1`) with `rynthwindows=1` in the address. A player build has neither
(`tools/check-built-assets.mjs`). The live checks are steps `U` (the windows) and `M` (the route) of
`tools/rynthlink-real.ts`, run with `--windows`.

## Releasing it

1. A Rynth release has RynthCore PR 7 (branch `rynthhost`, 5a5e7b8). Before it, `rynth-host` can stop when a page with
   windows connects again, and drops the link when its font passes 16 MiB.
2. Run `tools/rynthlink-real.ts --windows` with that release.
3. See RynthAi's dashboard with its contents, and type into one of its text boxes, on a Windows PC with a player's own
   Rynth. In the Linux sandbox of 2026-12-28 every window of RynthAi said only "Waiting for RynthAi...", cause unknown, so
   the live check used windows without contents.
4. Rynth's bar of window buttons starts at 12, 12, under our own icons at the top left, and rynth-host does not remember
   where the player puts it (`RemoteWindows.DrawBar`). It needs a place the player can reach.
5. Decide what a player with an older `rynth-host` gets: the page cannot tell the version before it offers `ui`.
6. Set `RYNTH_WINDOWS_RELEASED` to true, and say in `docs/rynthlink.md` what the icon's click and right-click do.
7. `maxScale` in `windows/rynthPanels.ts` (1.25) can then go up, for sharper text on a sharp display.
8. The same switch releases the route. Before that, look at it by day and by night, behind a hill, in a dungeon, and
   with a route of about 50 waypoints.
9. Rynth's main window opens under our Quests panel, and the two texts overlap (seen 2026-12-29).

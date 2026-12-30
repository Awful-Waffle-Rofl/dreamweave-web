# Connect Rynth (DreamWeave Web)

Rynth is a bot program that you run on your own PC. It is a separate program: DreamWeave does not ship it, host it
or run it for you. **Connect Rynth** lets DreamWeave Web talk to it. Nothing happens until you connect.

## Before you connect

**Any program listening on Rynth's port on your PC (`127.0.0.1:9191`) gets the same power as Rynth over your
character: moving and fighting, your items, chat, and server commands.** Connect only while you run Rynth, and do
not use it on a staff account.

One setting covers every character you play in this browser.

The server can switch Connect Rynth off for everybody; the link then closes at once, and your setting is kept.

Browsers: connecting was tried with a stand-in program in place of Rynth, and works, in Chromium 148 (the engine of
Chrome) and in a test build of Firefox 150. Edge and Safari were not tried.

## Connecting

The program to run is **RynthHost**. It is installed with RynthCore, in the folder `RynthHost`.

**Update Rynth first, to 2026.12.28.1 or newer.** An older RynthHost can stop when you connect a second time.

1. Start RynthHost on your PC.
2. In the game, click the Rynth icon at the top left, between the burden icon and the gold X.
3. Your browser may ask whether this site may access apps and services on this device: choose **Allow**. Chrome
   remembers your answer. With nothing listening on the port it shows no question.
4. When the icon turns yellow, click it and answer **Yes** to log out to character select. Rynth connects there, so
   that it sees your login.

## The icon's colours

| Colour | Means | A click |
|---|---|---|
| Dull | Not connected, and Rynth was not heard from. | Looks for Rynth again. |
| Yellow | Rynth is on this PC, but not connected yet. | Offers to log out to character select, where it connects. |
| Green | Connected. | Hides Rynth's windows and its route, or shows them again. A right-click offers to disconnect. |

Point at the icon to read what is going on. Once you have clicked it, the page checks in the game whether RynthHost is
there, at world entry and every half minute while the page is on screen: it opens the connection and closes it again
without sending anything.

## Using it

- Type Rynth's commands in the chat box, for example `/ra help`. While Rynth is connected, the command words it
  uses (such as `/ra`, `/rynth`, `/vt`, `/mt` and `/ub`) go to Rynth. Everything else is typed to the game as always.
- Lines that Rynth prints in chat start with `[Rynth`.
- Automations are off while Rynth is connected, and the Automations button shows as off.
- Inside Threads Rynth cannot act, because automation is not allowed there. It still receives what the server sends.
  After you leave a Thread it stays off, and its route stays hidden, until you type a Rynth command (such as `/ra help`),
  click in one of its windows or log out.
- While connected, Rynth receives what the server sends your character, chat you receive included. It also gets your
  account name, your character list, your character's position, what you have selected, and what kinds of action your
  character takes. While its windows are shown it also gets where your mouse pointer is over the game, your presses of
  Shift, Ctrl, Alt and the Windows key, what you type in its windows, and where your camera looks.

## Rynth's windows

While Rynth is connected and you are in the world, its own windows show over the game.

- Click, drag and scroll in them as in any window. They lie over the things that are always on screen (the Quests,
  Kill Tasks and Pins windows, chat, radar, toolbar, vitals, the Auto Play icons) and under windows you open, such as
  your inventory or the map. If one covers what you need, move it. A short list that opens inside one of those, such as
  the chat's list of who to talk to, can end up under a Rynth window: move the Rynth window then.
- To make their text larger or smaller, use Interface Text Size in Rynth's own Settings.
- Click a text box of Rynth's to type in it. Your keys then go to Rynth, so your character stays still. Click the world
  or the chat box to get the keyboard back.
- For a new character RynthAi opens a setup window, "How do you fight?". Skip it if you like: `/ra setup` opens it again.
- `/ra find` opens a search over everything RynthAi can do.
- Click the green icon to hide all of Rynth's windows, and again to show them. Rynth keeps running while they are hidden.

## Rynth's route

When RynthAi has a route loaded, for example with `/ra nav load <name>`, you see it on the ground: blue lines, a ring on
each waypoint (green for the one it goes to next), a yellow line from you to that waypoint, and labels with the number
and the distance. Hills and walls hide the lines. The orange line is the trail you walked.

- `/ra navoverlay off` hides the route, `/ra navoverlay on` shows it again.
- `/ra navtrail off` hides the trail.
- The green icon hides both, together with Rynth's windows.

## What the icon says

Point at the icon. The first line of its text is one of these:

| It says | What to do |
|---|---|
| Not connected. | Start RynthHost, then click the icon. |
| Rynth is turned off by the server right now. | Nothing. When it is allowed again, log out to character select. |
| Rynth connects at the next character select. | Log out to character select. A yellow icon does it with a click. |
| Connecting to Rynth... | Wait. If your browser asks, choose Allow. |
| Waiting for your browser... | Choose Allow if asked. If no question is showing, click the icon. |
| Connected. | Nothing. |
| No answer from Rynth. or Rynth was not found on this PC. | Start RynthHost, then click the icon. At character select, starting it is enough where your browser has already allowed it. |
| Your browser is blocking Rynth... | See below. |
| Rynth disconnected... or Rynth connected too late... | Log out to character select. |
| Rynth did not answer as expected... | Update Rynth, then log out to character select. |

## Turning it off

Right-click the green icon and answer Yes. While it is not connected, right-click the icon: the page then stops looking for
Rynth, and stops saying at each login that it is not connected.

## If your browser blocks it

You chose Block, or closed the question three times. In Chrome, click the icon left of the web address and turn on
**Apps on device**. Other browsers word this differently.

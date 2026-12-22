# Connect Rynth (DreamWeave Web)

Rynth is a bot program that you run on your own PC. It is a separate program: DreamWeave does not ship it, host it
or run it for you. **Connect Rynth** lets DreamWeave Web talk to it. It is off until you turn it on.

## Before you tick the box

**Any program listening on Rynth's port on your PC (`127.0.0.1:9191`) gets the same power as Rynth over your
character: moving and fighting, your items, chat, and server commands.** Tick the box only while Rynth is running,
and do not use it on a staff account.

One setting covers every character you play in this browser.

The server can switch Connect Rynth off for everybody; the link then closes at once, and your box stays ticked.

Browsers: connecting was tried with a stand-in program in place of Rynth, and works, in Chromium 148 (the engine of
Chrome) and in a test build of Firefox 150. Edge and Safari were not tried.

## Turning it on

1. Start Rynth and its browser bridge. The bridge must be started with our page's origin,
   `https://play.acdreamweave.com`, as its allowed origin.
2. In the game, open Settings and tick **Connect Rynth**.
3. Chrome asks whether this site may access apps and services on this device: choose **Allow**. With Rynth
   running, Chrome asks right then and remembers your answer. With Rynth not running it does not ask.
4. Log out to character select. Rynth connects there, so that it sees your login.

## Using it

- Type Rynth's commands in the chat box, for example `/ra help`. While Rynth is connected, the command words it
  uses (such as `/ra`, `/rynth`, `/vt`, `/mt` and `/ub`) go to Rynth. Everything else is typed to the game as always.
- Lines that Rynth prints in chat start with `[Rynth`.
- Auto Fight and Patrol are off while Rynth is connected.
- After a short jump that lands close by, Rynth may ignore monsters that were already near you. Move out of their
  sight for about half a minute and come back. Monsters you walk up to, and those there when you log in, are fine.
- Inside Threads Rynth cannot act, because automation is not allowed there. It still receives what the server sends.
  After you leave a Thread it stays off until you type a Rynth command (such as `/ra help`) or log out.
- While connected, Rynth receives what the server sends your character, chat you receive included. It also gets your
  account name, your character list, your character's position, what you have selected, and what kinds of action your
  character takes.

## What the line under the box says

| It says | What to do |
|---|---|
| Off. | Tick the box to use Rynth. |
| Rynth is turned off by the server right now. | Nothing. When it is allowed again, log out to character select. |
| On. Rynth connects at the next character select. | Log out to character select. |
| Connecting to Rynth... | Wait. If your browser asks, choose Allow. |
| Waiting for your browser... | Choose Allow. If no question is showing, untick and tick the box. |
| Connected. | Nothing. |
| No answer from Rynth... | Start Rynth and its bridge, then untick and tick the box. |
| Your browser is blocking Rynth... | See below. |
| Rynth was not found... or Could not reach Rynth... | Start Rynth and its bridge. In the game, also log out to character select. |
| Rynth disconnected... or Rynth connected too late... | Log out to character select. |
| Rynth did not answer as expected... | Update Rynth, then log out to character select. |

## If your browser blocks it

You chose Block, or closed the question three times. In Chrome, click the icon left of the web address and turn on
**Apps on device**. Other browsers word this differently.

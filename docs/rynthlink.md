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

The program to run is **RynthHost**. It is installed with RynthCore, in the folder `RynthHost`. Its browser bridge is
being built into it by its author.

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
| Yellow | Rynth is on this PC, but not connected yet. With today's separate bridge: the bridge answered. | Offers to log out to character select, where it connects. |
| Green | Connected. | Offers to disconnect. |

Point at the icon to read what is going on. Once you have clicked it, the page checks in the game whether RynthHost is
there, at world entry and every half minute while the page is on screen: it opens the connection and closes it again
without sending anything.

## Using it

- Type Rynth's commands in the chat box, for example `/ra help`. While Rynth is connected, the command words it
  uses (such as `/ra`, `/rynth`, `/vt`, `/mt` and `/ub`) go to Rynth. Everything else is typed to the game as always.
- Lines that Rynth prints in chat start with `[Rynth`.
- Automations are off while Rynth is connected, and the Automations button shows as off.
- After a short jump that lands close by, Rynth may ignore monsters that were already near you. Move out of their
  sight for about half a minute and come back. Monsters you walk up to, and those there when you log in, are fine.
- Inside Threads Rynth cannot act, because automation is not allowed there. It still receives what the server sends.
  After you leave a Thread it stays off until you type a Rynth command (such as `/ra help`) or log out.
- While connected, Rynth receives what the server sends your character, chat you receive included. It also gets your
  account name, your character list, your character's position, what you have selected, and what kinds of action your
  character takes.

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

Click the green icon and answer Yes. While it is not connected, right-click the icon: the page then stops looking for
Rynth, and stops saying at each login that it is not connected.

## If your browser blocks it

You chose Block, or closed the question three times. In Chrome, click the icon left of the web address and turn on
**Apps on device**. Other browsers word this differently.

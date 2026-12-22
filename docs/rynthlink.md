# Connect Rynth (DreamWeave Web)

Rynth is a bot program that you run on your own PC. It is a separate program: DreamWeave does not ship it, host it
or run it for you. **Connect Rynth** lets DreamWeave Web talk to it, so that Rynth can steer your character.

## What it does

- While Rynth is connected, the client passes it what the server sends your character, chat you receive included,
  and carries out what Rynth asks: moving, jumping, selecting and your character's actions.
- The setting covers whichever character you play in this browser.
- The connection stays on your PC: the page only ever dials `ws://127.0.0.1:9191`, where Rynth's browser bridge
  listens.
- **Any program listening on that port gets the same as Rynth, so tick the box only while you run Rynth.**
- Auto Fight and Patrol are off while Rynth is connected.
- Inside Threads Rynth cannot act, because automation is not allowed there. It still receives what the server sends.

## Turning it on

It is off until you turn it on.

1. Start Rynth and its browser bridge. The bridge must be started with our page's origin,
   `https://play.acdreamweave.com`, as its allowed origin.
2. In the game, open Settings and tick **Connect Rynth**.
3. If your browser asks whether this site may access apps and services on this device, choose **Allow**. It asks
   when you tick the box, or at the next character select.
4. Log out to character select. Rynth connects there, so that it sees your login.

The line under the checkbox says what the connection is doing. Untick the box to disconnect.

## If your browser blocks it

You chose Block, or closed the question three times. In Chrome, click the icon left of the web address and turn on
**Apps on device**. Other browsers word this differently.

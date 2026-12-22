# Connect Rynth (DreamWeave Web)

Rynth is a bot program that you run on your own PC. It is a separate program: DreamWeave does not ship it, host it
or run it for you. **Connect Rynth** lets DreamWeave Web talk to it, so that Rynth can steer your character.

## What it does

- While Rynth is connected, the client passes it what the server sends your character, chat you receive included,
  and carries out what Rynth asks: moving, jumping, selecting and your character's actions.
- The connection stays on your PC: the page only ever dials `ws://127.0.0.1:9191`, where Rynth's browser bridge
  listens.
- Auto Fight and Patrol are off while Rynth is connected.
- It does nothing inside Threads. Automation is not allowed there.

## Turning it on

It is off until you turn it on.

1. Start Rynth and its browser bridge.
2. In the game, open Settings and tick **Connect Rynth**.
3. If your browser asks to let the site reach this device, choose Allow.
4. Log out to character select. Rynth connects there, so that it sees your login.

The line under the checkbox says what the connection is doing. Untick the box to disconnect.

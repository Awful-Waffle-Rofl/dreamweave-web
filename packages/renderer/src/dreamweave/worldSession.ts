/**
 * DreamWeave fork: whether a world session is up, kept where it always exists.
 *
 * The lost-graphics notice (ui/ContextLostNotice.ts) says "you are still connected" only in the world, and read that
 * from WorldReporter.inWorld. With diagnostics off (dreamweave/diagnostics.ts) there is no WorldReporter, so the
 * notice would always take the pre-world wording. main.ts now tells this object about every world entry and exit,
 * and it passes them on to the reporter when there is one: `inWorld` has the reporter's meaning (entered at
 * gameStarted, out at any exit) whether or not the reporter exists.
 */
import type { WorldReporter } from '../telemetry/WorldReporter.js';

type WorldExit = Parameters<WorldReporter['left']>[0];
type WorldDrop = Parameters<WorldReporter['left']>[1];

/** What this needs of WorldReporter. */
export type WorldSessionReporter = Pick<WorldReporter, 'enteredWorld' | 'left'>;

export class WorldSession {
  private entered = false;

  /** `reporter`: the world reporter now (null with diagnostics off). */
  constructor(private readonly reporter: () => WorldSessionReporter | null) {}

  /** A world session is up (the character is in the game). */
  get inWorld(): boolean { return this.entered; }

  /** The world is up (gameStarted). `resumed`: the auto-resume after a drop. */
  enteredWorld(resumed = false): void {
    this.entered = true;
    this.reporter()?.enteredWorld(resumed);
  }

  /** The world session ended, by any exit. */
  left(exit: WorldExit, drop?: WorldDrop): void {
    this.entered = false;
    this.reporter()?.left(exit, drop);
  }
}

/**
 * RynthLink client: may Rynth act now (design "Threads"). Rynth is off outside the world, paused while a teleport runs
 * or the server has not said whether this is a Thread (autoplay/threadZone.ts), and off inside one. After a Thread it
 * stays off until the player types a Rynth command outside, or leaves the world. Pure apart from the injected reads.
 */
import type { ThreadZoneState } from '../autoplay/threadZone.js';
import type { GateState } from './contracts.js';

/** An unknown zone this long, in the world, is told to the player once. */
const SLOW_MS = 10_000;

export interface GateDeps {
  inWorld(): boolean;
  teleporting(): boolean;
  zone(): ThreadZoneState;
  now(): number;
  onSlow(): void;
}

export interface Gate {
  /** The state now. */
  state(): GateState;
  /** Once a frame: watches the zone and reports changes. */
  tick(): void;
  /** The player typed a Rynth command. */
  playerCommand(): void;
  /** Called from tick() and playerCommand() when the state differs from the one last reported. */
  onChange: ((s: GateState) => void) | null;
}

export function createGate(deps: GateDeps): Gate {
  let latched = false;
  let reported: GateState = 'offline';
  let unknownSince: number | null = null;
  let slowSaid = false;

  const state = (): GateState => {
    if (!deps.inWorld()) { latched = false; return 'offline'; }
    const zone = deps.zone();
    if (zone === 'inside') latched = true;
    if (deps.teleporting() || zone === 'unknown') return 'wait';
    return latched ? 'thread' : 'open';
  };

  const report = (): void => {
    const s = state();
    if (s === reported) return;
    reported = s;
    gate.onChange?.(s);
  };

  const gate: Gate = {
    onChange: null,
    state,
    tick() {
      if (deps.inWorld() && deps.zone() === 'unknown') {
        unknownSince ??= deps.now();
        if (!slowSaid && deps.now() - unknownSince >= SLOW_MS) { slowSaid = true; deps.onSlow(); }
      } else {
        unknownSince = null;
        slowSaid = false;
      }
      report();
    },
    playerCommand() {
      // Read first, so an inside not seen by a tick yet still latches.
      state();
      if (deps.inWorld() && deps.zone() === 'outside') latched = false;
      report();
    },
  };
  return gate;
}

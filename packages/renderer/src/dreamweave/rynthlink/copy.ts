/**
 * DreamWeave fork, RynthLink: every player-facing line, one place (the owner sees them with the last PR). Said as
 * System chat lines. ASCII only.
 */
import type { CloseReason } from './session.js';

export const RYNTH_COPY = {
  connected: 'Rynth is connected. Type /ra help for its commands.',
  closed: 'Rynth disconnected.',
  late: 'Rynth connected too late to see your login. Log out to character select, then connect again.',
  unexpected: 'Rynth did not answer as expected. Check that it is up to date.',
  thread: 'Rynth is off inside Threads.',
  zoneSlow: 'Rynth is waiting for the server to say whether you are in a Thread.',
  autoPlayStopped: 'Auto Fight and Patrol stopped: Rynth is connected.',
  autoPlayBlocked: 'Auto Fight and Patrol are off while Rynth is connected.',
} as const;

/** The line a closed link says. */
export function closeLine(why: CloseReason): string {
  switch (why) {
    case 'late': case 'overflow': return RYNTH_COPY.late;
    case 'timeout': case 'protocol': case 'bad-ack': return RYNTH_COPY.unexpected;
    default: return RYNTH_COPY.closed;
  }
}

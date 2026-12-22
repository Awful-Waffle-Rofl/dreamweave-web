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
  printCut: 'Rynth printed more than is shown here. Some lines were left out.',
  thread: 'Rynth is off inside Threads.',
  zoneSlow: 'Rynth is waiting for the server to say whether you are in a Thread.',
  autoPlayStopped: 'Auto Fight and Patrol stopped: Rynth is connected.',
  autoPlayBlocked: 'Auto Fight and Patrol are off while Rynth is connected.',
  rowLabel: 'Connect Rynth',
  rowHint: 'Links this character to the Rynth program running on this PC. It connects at character select. Your browser may ask to reach this device: choose Allow.',
  statusOff: 'Off.',
  statusConnecting: 'Connecting to Rynth. If your browser asks to reach this device, choose Allow.',
  statusWaiting: 'On. Rynth connects at the next character select.',
  statusConnected: 'Connected.',
  notFound: 'Rynth was not found on this PC. Start Rynth and its browser bridge, or check that your browser may reach this device.',
  lost: 'Rynth disconnected. Log out to character select to connect again.',
  notConnected: 'Rynth is not connected. Start it, then log out to character select and back in.',
  notConnectedUnexpected: 'Rynth is running but did not answer as expected. Check that it is up to date, then log out to character select.',
  notFoundWorld: 'Rynth was not found on this PC. Start Rynth and its browser bridge, or check that your browser may reach this device, then log out to character select.',
  unexpectedWorld: 'Rynth did not answer as expected. Check that it is up to date, then log out to character select.',
} as const;

/** The line a closed link says, in the world or for a link that was made. */
export function closeLine(why: CloseReason): string {
  switch (why) {
    case 'late': case 'overflow': return RYNTH_COPY.late;
    case 'timeout': case 'protocol': case 'bad-ack': return RYNTH_COPY.unexpectedWorld;
    default: return RYNTH_COPY.closed;
  }
}

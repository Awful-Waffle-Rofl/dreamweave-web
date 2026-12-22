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
  rowHint: 'Links the characters you play in this browser to the Rynth program running on this PC. It connects at character select. Your browser may ask to reach this device: choose Allow. Any program on that port could take Rynth\'s place, so tick this only while you run Rynth.',
  statusOff: 'Off.',
  statusConnecting: 'Connecting to Rynth. If your browser asks to reach this device, choose Allow.',
  statusWaiting: 'On. Rynth connects at the next character select.',
  statusConnected: 'Connected.',
  // The server's switch (policy.ts): the row and the chat line.
  serverOff: 'Rynth is turned off by the server right now.',
  serverOnAgain: 'Rynth is allowed again. Log out to character select to connect.',
  // What the browser says about reaching this PC picks the line (permission.ts).
  asking: 'Waiting for your browser. Choose Allow when it asks to access apps on this device. If no question is showing, untick and tick this box.',
  blocked: 'Your browser is blocking Rynth. Click the icon left of the web address and allow apps on this device.',
  // Not answered, and the attempt is over: the question was closed, or Rynth is not running (then none is asked).
  noAnswer: 'No answer from Rynth. Start Rynth and its browser bridge, then untick and tick this box. If your browser asks to access apps on this device, choose Allow.',
  notFoundAllowed: 'Rynth was not found on this PC. Start Rynth and its browser bridge.',
  notFoundAllowedWorld: 'Rynth was not found on this PC. Start Rynth and its browser bridge. Then log out to character select.',
  // The browser does not say (not Chrome, or an older one).
  notFound: 'Could not reach Rynth. Start Rynth and its browser bridge, and allow this site to reach your device if your browser asks.',
  lost: 'Rynth disconnected. Log out to character select to connect again.',
  notConnected: 'Rynth is not connected. Start it and let your browser reach it, then log out to character select and back in.',
  notConnectedAllowed: 'Rynth is not connected. Start it, then log out to character select and back in.',
  notConnectedWaiting: 'Rynth is not connected: your browser is waiting for your answer. Choose Allow, then log out to character select and back in.',
  notConnectedNoAnswer: 'Rynth is not connected. Start it, untick and tick Connect Rynth in Settings, and choose Allow if your browser asks. Then log out to character select and back in.',
  notConnectedBlocked: 'Rynth is not connected: your browser is blocking it. Click the icon left of the web address and allow apps on this device, then log out to character select and back in.',
  notConnectedUnexpected: 'Rynth is running but did not answer as expected. Check that it is up to date, then log out to character select.',
  notFoundWorld: 'Could not reach Rynth. Start Rynth and its browser bridge, and allow this site to reach your device if your browser asks. Then log out to character select.',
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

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
  iconLabel: 'Connect Rynth',
  statusOff: 'Not connected.',
  statusConnecting: 'Connecting to Rynth. If your browser asks to reach this device, choose Allow.',
  statusWaiting: 'Rynth connects at the next character select.',
  statusConnected: 'Connected.',
  // The status strip icon (stripIcon.ts): what a click does, and what it asks first.
  iconOn: 'Start RynthHost on this PC, then click to connect. Your browser may ask for access: choose Allow.',
  // The setting is off while the server or the browser refuses: the click still turns it on.
  iconOnRefused: 'Click to turn on Connect Rynth. It connects once Rynth is allowed again.',
  iconLook: 'Click to look for Rynth.',
  iconLookAgain: 'Start RynthHost, then click to look again.',
  // The status line on the icon's hover, where the full one also says what to do: the icon's next line says that.
  iconNotFound: 'Rynth was not found on this PC.',
  iconNoAnswer: 'No answer from Rynth.',
  iconAbout: 'Links the characters you play in this browser to the Rynth program running on this PC. It connects at character select. Any program on that port could take Rynth\'s place, so connect only while you run Rynth.',
  iconLogOut: 'Click to log out to character select and connect.',
  iconDisconnect: 'Click to disconnect.',
  // Where Rynth's own windows are allowed (edition.ts), the click is theirs.
  iconHideWindows: 'Click to hide Rynth\'s windows.',
  iconShowWindows: 'Click to show Rynth\'s windows.',
  iconDisconnectRight: 'Right-click to disconnect.',
  // While it is on and not connected: the only way to stop the looks and the chat line of each login.
  iconOff: 'Right-click to turn Connect Rynth off.',
  askLogOut: 'Log out to character select to connect Rynth?',
  askDisconnect: 'Disconnect Rynth?',
  // The server's switch (policy.ts): the icon's status line and the chat line.
  serverOff: 'Rynth is turned off by the server right now.',
  serverOnAgain: 'Rynth is allowed again. Log out to character select to connect.',
  // What the browser says about reaching this PC picks the line (permission.ts).
  asking: 'Waiting for your browser. If it asks to access apps on this device, choose Allow. If no question is showing, click the Rynth icon at the top left.',
  blocked: 'Your browser is blocking Rynth. Click the icon left of the web address and allow apps on this device.',
  // Not answered, and the attempt is over: the question was closed, or Rynth is not running (then none is asked).
  noAnswer: 'No answer from Rynth. Start RynthHost, then click the Rynth icon at the top left to look again. If your browser asks to access apps on this device, choose Allow.',
  notFoundAllowed: 'Rynth was not found on this PC. Start RynthHost.',
  notFoundAllowedWorld: 'Rynth was not found on this PC. Start RynthHost, then click the Rynth icon at the top left to look again.',
  // The browser does not say (not Chrome, or an older one).
  notFound: 'Rynth was not found on this PC. Start RynthHost. If your browser asks for access, choose Allow.',
  lost: 'Rynth disconnected. Log out to character select to connect again.',
  notConnected: 'Rynth is not connected. Start RynthHost, then log out to character select and back in. If your browser asks for access, choose Allow.',
  notConnectedAllowed: 'Rynth is not connected. Start RynthHost, then log out to character select and back in.',
  notConnectedWaiting: 'Rynth is not connected: your browser is waiting for your answer. Choose Allow, then log out to character select and back in.',
  notConnectedNoAnswer: 'Rynth is not connected. Start RynthHost, then click the Rynth icon at the top left. If your browser asks for access, choose Allow. Then log out to character select and back in.',
  notConnectedBlocked: 'Rynth is not connected: your browser is blocking it. Click the icon left of the web address and allow apps on this device, then log out to character select and back in.',
  notConnectedUnexpected: 'Rynth is running but did not answer as expected. Check that it is up to date, then log out to character select.',
  notFoundWorld: 'Rynth was not found on this PC. Start RynthHost, then click the Rynth icon at the top left to look again. If your browser asks for access, choose Allow.',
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

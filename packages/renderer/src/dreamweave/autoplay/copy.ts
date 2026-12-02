/**
 * DreamWeave fork, auto-play: every chat line Auto Fight and Patrol say, in one place (initial wording; the owner may
 * reword any of them). Each is a whole System chat line, `[Auto]` prefix included.
 */
export const AUTO_COPY = {
  thread: '[Auto] Auto Fight and Patrol are off inside Threads.',
  zoneUnknown: '[Auto] Auto-play is waiting for the server to say where you are. Try again in a moment.',
  takeover: '[Auto] You took control: Auto Fight is off.',
  teleport: '[Auto] Auto Fight is off after the portal.',
  died: '[Auto] Auto Fight is off: you died.',
  noWeapon: '[Auto] Nothing to fight with: carry a weapon or caster you are trained in.',
  fault: '[Auto] Auto Fight stopped after an error.',
} as const;

/** The prefix the engine's own warnings are said with (once each per run). */
export const AUTO_PREFIX = '[Auto]';

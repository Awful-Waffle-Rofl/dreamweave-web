/** Guides & news: every player-facing string of the shared panel, the Start screen's video and character select. */
import { HEADER_COPY } from '../frontdoor/copy.js';

export const GUIDES_COPY = {
  title: 'Guides & news',
  close: 'Close',
  tabLevels: 'Level guides',
  tabFeatures: 'DreamWeave features',
  tabPatches: 'Patch notes',
  level: 'Level {n}',
  levelRange: 'Level {min} to {max}',
  forYourLevel: 'For your level',
  newBadge: 'New',
  read: 'Read',
  watch: 'Watch',
  watchLength: 'Watch ({length})',
  youtube: 'YouTube channel',
  youtubeHref: 'https://www.youtube.com/@acdreamweave',
  wiki: 'Wiki',
  wikiHref: 'https://wiki.acdreamweave.com/',
  discord: 'Ask on Discord',
  discordHref: HEADER_COPY.discordHref,
  // TODO(owner copy): the design has no drawing of the panel before its list is there.
  loading: 'Loading guides',
  unavailable: 'The guides are not available right now.',
  // The Start screen, while the files download.
  startHeading: "New to Asheron's Call? Start here while you wait",
  startTitle: 'Getting started',
  allGuides: 'All guides',
  playStart: 'Play Getting started, {minutes} minutes',
  videoAlt: "Video: Asheron's Call Level 0, Getting Started",
  // Character select.
  nextGuide: 'Your next guide',
  hideGuides: 'Hide guides here',
  patchLine: 'New patch notes, {date}',
  dismiss: 'Dismiss',
} as const;

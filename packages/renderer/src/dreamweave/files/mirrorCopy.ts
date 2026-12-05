/**
 * Player-facing wording for the two download mirrors (mega.nz and the archive.org copy). Orchestrator-owned, verbatim.
 * One definition: the worker's error text (mirrorFallback.ts) and both screens (frontdoor/copy.ts, files/firstRun.ts) use it.
 */
export const MIRROR_COPY = {
  /** The download button on the downloading card, when archive.org is not the source. */
  switchToArchive: 'Download from archive.org instead',
  switchToMega: 'Download from mega.nz instead',
  sourceMega: 'Downloading from mega.nz',
  sourceArchive: 'Downloading from archive.org',
  probingArchive: 'mega.nz is slow, checking archive.org...',
  switchedToArchive: 'mega.nz wasn\'t working, so the download moved to archive.org.',
  bothMirrorsFailed: 'The download failed on both mega.nz and archive.org. Check your connection and try again, or use game files you already have.',
  /** The choose card, after mega stopped working and no switch happened. */
  archiveRetryButton: 'Try archive.org',
} as const;

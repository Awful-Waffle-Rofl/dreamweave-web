/**
 * Debug counters for the inline colour grade: how many frames the host drew in each grade mode. tools/gfx-ab reads the delta around every timed chunk (the `gradeFrames` report,
 * gradeHost.ts) so a cost row can prove the chunk drew graded (inline) and not with the twins still compiling, failed, or staged as a chain stage. Three-free data, no allocation per frame.
 *
 * - `inline`: the twins were linked and the frame drew the grade inside its programs.
 * - `pending`: the grade was wanted inline but a twin was still compiling; the frame drew today's canvas frame with no grade.
 * - `failed`: a twin failed to link (or the state was unknown); the frame drew without the grade and the chain takes it over from the next frame.
 * - `staged`: a post chain ran (the grade as one of its stages, or another stage).
 * - `none`: no post chain ran.
 */
export type GradeFrameMode = 'none' | 'inline' | 'pending' | 'failed' | 'staged';

export const gradeFrames: Record<GradeFrameMode, number> = { none: 0, inline: 0, pending: 0, failed: 0, staged: 0 };

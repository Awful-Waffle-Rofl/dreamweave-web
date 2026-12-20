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

/**
 * What `Acgl2.beginFrame` really did (copied from `Acgl2.gradeStats` after each frame's beginFrame), as against `gradeFrames` above, which is what frame.ts decided: `graded` = the twins were bound and
 * a picture size was packed (the frame drew graded), `twinsNoSize` = twins bound with no size (drawn ungraded, which a viewport does and a frame never should), `plain` = the plain programs.
 */
export const gradeDrawn = { graded: 0, twinsNoSize: 0, plain: 0 };

/** Set by the first copy into `gradeDrawn`: a host whose acgl2 reports no `gradeStats` never copies, so its `gradeDrawn` report stays absent (null) instead of reading as zeros. */
export const gradeDrawnSeen = { on: false };

/**
 * Ultra's `linearLight` effect in the CHOSEN preset (U1f): written by the grade installer whenever the controller's effects change (`GfxRuntime.onEffects`, which also hears the state at install), and
 * read by the acgl2 install when it builds the instance, so a player already on Ultra starts in linear light. It is not the per-frame grade record (`GradeRecord.linear`): that record is written by the
 * frame hook and is false whenever no frame is running, which is when the instance is built.
 */
export const gradeChosen = { linear: false };

/**
 * When each program of a context first became usable (`performance.now()` ms): a timing record for the live tools, the same with the link queue on and off. A program that
 * failed has no entry. Written once per program, never per frame.
 */
const marks = new WeakMap<WebGL2RenderingContext, Record<string, number>>();

export function markReady(gl: WebGL2RenderingContext, name: string): void {
  let m = marks.get(gl);
  if (m === undefined) marks.set(gl, m = {});
  if (m[name] === undefined && typeof performance !== 'undefined') m[name] = Math.round(performance.now());
}

/** The context's record so far (empty before the first program). */
export function readyMarks(gl: WebGL2RenderingContext): Readonly<Record<string, number>> { return marks.get(gl) ?? {}; }

/** The context was restored: its programs are linked anew. */
export function clearReadyMarks(gl: WebGL2RenderingContext): void { marks.delete(gl); }

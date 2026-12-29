/**
 * Uniform locations read ahead. A location is an answer from the graphics side, so a pass that asks for one on the first use of a program would wait for any link in flight
 * (gl/LinkQueue.ts). A program linked through the queue has every uniform its sources declare looked up right after its own link, when nothing is in flight; `uniformOf`
 * answers from that. A program linked the usual way has nothing read ahead and `uniformOf` asks GL, as before.
 */
const read = new WeakMap<WebGLProgram, Map<string, WebGLUniformLocation | null>>();

/** The names of the uniforms (not the blocks) the sources declare: every `u_...` word of a `uniform <type> ...;` declaration. */
export function declaredUniforms(...sources: string[]): Set<string> {
  const names = new Set<string>();
  for (const src of sources) for (const decl of src.match(/\buniform\s+[^;{]+;/g) ?? []) for (const name of decl.match(/\bu_\w+/g) ?? []) names.add(name);
  return names;
}

export function readLocationsAhead(gl: WebGL2RenderingContext, program: WebGLProgram, ...sources: string[]): void {
  const map = new Map<string, WebGLUniformLocation | null>();
  for (const name of declaredUniforms(...sources)) map.set(name, gl.getUniformLocation(program, name));
  read.set(program, map);
}

export function uniformOf(gl: WebGL2RenderingContext, program: WebGLProgram, name: string): WebGLUniformLocation | null {
  const map = read.get(program);
  if (map === undefined) return gl.getUniformLocation(program, name);
  return map.get(name) ?? null; // a name no source declares has no location
}

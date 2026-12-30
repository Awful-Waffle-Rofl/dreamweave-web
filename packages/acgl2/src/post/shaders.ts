/** GLSL for the post chain: the fullscreen-triangle vertex shader every stage shares, the copy fragment (identity stage, composite) and its depth-writing variant. */
import { markReady } from '../gl/ReadyMarks.js';
import { GLSL_PRECISION, GLSL_VERSION } from '../shaders/common.js';
import type { LinkJob, LinkQueue } from '../gl/LinkQueue.js';
import { readLocationsAhead } from '../gl/Locations.js';
import { peekProgramBank, type BankedProgram } from '../gl/ProgramBank.js';

/** One triangle that covers the viewport, from `gl_VertexID` alone (no vertex buffer): `v_uv` runs 0..1 across the viewport. */
export const POST_VERTEX = `${GLSL_VERSION}${GLSL_PRECISION}out vec2 v_uv;
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  v_uv = p;
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}
`;

/** An exact pixel copy: `texelFetch` at the fragment's own pixel, no filtering, so a copy of a copy is byte-identical. */
export const POST_COPY_FRAGMENT = `${GLSL_VERSION}${GLSL_PRECISION}uniform sampler2D u_color;
out vec4 o_color;
void main() {
  o_color = texelFetch(u_color, ivec2(gl_FragCoord.xy), 0);
}
`;

/** The copy that also writes the scene depth into the default framebuffer, so the markers drawn after the composite are tested against the world they stand in. */
export const POST_COPY_DEPTH_FRAGMENT = `${GLSL_VERSION}${GLSL_PRECISION}uniform sampler2D u_color;
uniform sampler2D u_depth;
out vec4 o_color;
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  o_color = texelFetch(u_color, p, 0);
  gl_FragDepth = texelFetch(u_depth, p, 0).r;
}
`;

function issuePost(gl: WebGL2RenderingContext, fragment: string): { vs: WebGLShader; fs: WebGLShader; program: WebGLProgram } {
  const vs = gl.createShader(gl.VERTEX_SHADER)!, fs = gl.createShader(gl.FRAGMENT_SHADER)!;
  gl.shaderSource(vs, POST_VERTEX); gl.compileShader(vs);
  gl.shaderSource(fs, fragment); gl.compileShader(fs);
  const program = gl.createProgram()!;
  gl.attachShader(program, vs); gl.attachShader(program, fs);
  gl.linkProgram(program);
  return { vs, fs, program };
}

/** Compile and link a post program (the shared vertex shader + `fragment`). Throws with the driver's log on failure; the shaders are freed after the link. */
export function compilePostProgram(gl: WebGL2RenderingContext, fragment: string): WebGLProgram {
  const banked = peekProgramBank(gl)?.claimPost(POST_VERTEX, fragment, null) ?? null; // made ahead (gl/ProgramBank.ts)
  const { vs, fs, program } = banked !== null ? { vs: banked.vs!, fs: banked.fs!, program: banked.program! } : issuePost(gl, fragment);
  const ok = gl.getProgramParameter(program, gl.LINK_STATUS) === true;
  const log = ok ? '' : `vertex: ${(gl.getShaderInfoLog(vs) ?? '').trim()} fragment: ${(gl.getShaderInfoLog(fs) ?? '').trim()} ${(gl.getProgramInfoLog(program) ?? '').trim()}`;
  gl.deleteShader(vs); gl.deleteShader(fs);
  if (!ok) { gl.deleteProgram(program); throw new Error(`acgl2 post: program failed to link: ${log}`); }
  return program;
}

/** A post program on its way through the context's link queue (gl/LinkQueue.ts): `program` once it has linked, `failure` (the compile and link logs) once it has not. */
export interface PostLink {
  program: WebGLProgram | null;
  failure: string | null;
  /** Delete the program, or take the link back if it has not finished. */
  drop(): void;
}

/** `compilePostProgram` through the queue: nothing is asked of the context until the link has finished, and the uniform locations are read right then. */
export function queuePostProgram(gl: WebGL2RenderingContext, links: LinkQueue, name: string, fragment: string): PostLink {
  let vs: WebGLShader | null = null, fs: WebGLShader | null = null, made: WebGLProgram | null = null;
  const free = (): void => { if (vs) gl.deleteShader(vs); if (fs) gl.deleteShader(fs); vs = fs = null; };
  const abandon = (): void => { free(); if (made) gl.deleteProgram(made); made = null; };
  const link: PostLink = { program: null, failure: null, drop: () => { links.cancel(job); abandon(); link.program = null; } };
  const linked = (): void => {
    if (gl.getProgramParameter(made!, gl.LINK_STATUS) === true) { readLocationsAhead(gl, made!, POST_VERTEX, fragment); link.program = made; markReady(gl, `post:${name}`); free(); return; }
    link.failure = `acgl2 post: program failed to link: vertex: ${(gl.getShaderInfoLog(vs!) ?? '').trim()} fragment: ${(gl.getShaderInfoLog(fs!) ?? '').trim()} ${(gl.getProgramInfoLog(made!) ?? '').trim()}`;
    abandon();
  };
  const failed = (why: string): void => { link.failure = `acgl2 post: program failed to link: ${why}`; abandon(); };
  const adopt = (b: BankedProgram): void => { vs = b.vs; fs = b.fs; made = b.program; };
  const banked = peekProgramBank(gl)?.claimPost(POST_VERTEX, fragment, (error) => { adopt(banked!); if (error === null) linked(); else failed(error); }) ?? null;
  let job: LinkJob;
  if (banked !== null) {
    job = banked.job;
    if (banked.read) {
      adopt(banked);
      if (banked.why === null) { link.program = made; free(); } else { link.failure = banked.why; abandon(); }
    }
  } else {
    job = links.submit({
      name: `post:${name}`,
      issue: () => { ({ vs, fs, program: made } = issuePost(gl, fragment)); },
      linked,
      failed,
      abandon,
    });
  }
  return link;
}

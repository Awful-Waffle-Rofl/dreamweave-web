/**
 * Programs made ahead of the instance that will draw with them (the front door links them while the player signs in). One bank per GL context, holding ONLY programs.
 *
 * A program is keyed by everything that decides the result: its kind, its exact shader source texts and, for a scene program, its name (block bindings and sampler units go by it,
 * gl/ProgramRegister.ts). A scene program that captures (`feedback`) is linked with its transform feedback varyings, and their names are part of its key: equal texts with
 * different lists are different programs. No program made here uses bound attribute locations (the sources use layout qualifiers); one that did would add them to the
 * key too. `ProgramSet` and the post programs ask the bank first: a hit claims the program, a miss compiles as always, so a wrong guess costs time and never correctness.
 * A claimed program belongs to its claimer and leaves the bank; `dispose` deletes what nobody claimed.
 *
 * With a queue (no parallel compile) the bank reads a finished link itself, at once, with nothing else in flight, so a later claim asks the graphics side nothing.
 */
import { linkQueueFor, type LinkJob, type LinkQueue } from './LinkQueue.js';
import { registerProgram } from './ProgramRegister.js';
import { readLocationsAhead } from './Locations.js';
import { markReady } from './ReadyMarks.js';
import type { LinkedProgram } from './ProgramSet.js';
import type { ProgramSource } from '../shaders/index.js';
import type { ProgramBankSpec } from '../programPlan.js';

export interface BankedProgram {
  /** Null until the link has been issued (queue mode: its turn has not come). */
  vs: WebGLShader | null;
  fs: WebGLShader | null;
  program: WebGLProgram | null;
  /** The link's answer has been read: `why` (null when it linked) and, for a scene program that linked, `record`. */
  read: boolean;
  why: string | null;
  record: LinkedProgram | null;
  job: LinkJob;
}

interface Entry extends BankedProgram {
  /** Claimed while its link was unfinished: who reads it (`error`: the job threw, so there is no link to read). */
  consumer: LinkedBy | null;
}

export type LinkedBy = (error: string | null) => void;

const sceneKey = (s: { name: string; vertex: string; fragment: string; feedback?: readonly string[] }): string =>
  `scene\0${s.name}\0${s.vertex}\0${s.fragment}${s.feedback?.length ? `\0${s.feedback.join(',')}` : ''}`;
const postKey = (vertex: string, fragment: string): string => `post\0${vertex}\0${fragment}`;

export class ProgramBank {
  private readonly entries = new Map<string, Entry>();
  /** `dispose` ran: the context's instance has drawn (or gone), nothing more is taken in. */
  closed = false;
  /** Programs claimed so far, for tests and reports. */
  claims = 0;

  constructor(private readonly gl: WebGL2RenderingContext, private readonly queue: LinkQueue) {}

  /** Programs held and unclaimed. */
  get size(): number { return this.entries.size; }

  /** Start (or queue) the link of one program. A program already held is left alone. */
  add(spec: ProgramBankSpec): void {
    const key = spec.kind === 'post' ? postKey(spec.vertex, spec.fragment) : sceneKey(spec);
    if (this.closed || this.entries.has(key)) return;
    const gl = this.gl;
    const e: Entry = { vs: null, fs: null, program: null, read: false, why: null, record: null, job: null!, consumer: null };
    this.entries.set(key, e);
    const drop = (): void => { gl.deleteShader(e.vs); gl.deleteShader(e.fs); gl.deleteProgram(e.program); };
    e.job = this.queue.submit({
      name: spec.name,
      owned: false,
      issue: () => {
        const vs = gl.createShader(gl.VERTEX_SHADER)!, fs = gl.createShader(gl.FRAGMENT_SHADER)!;
        gl.shaderSource(vs, spec.vertex); gl.compileShader(vs);
        gl.shaderSource(fs, spec.fragment); gl.compileShader(fs);
        const program = gl.createProgram()!;
        gl.attachShader(program, vs); gl.attachShader(program, fs);
        if (spec.feedback?.length) gl.transformFeedbackVaryings(program, spec.feedback, gl.INTERLEAVED_ATTRIBS);
        gl.linkProgram(program);
        e.vs = vs; e.fs = fs; e.program = program;
      },
      linked: () => { if (e.consumer !== null) e.consumer(null); else this.read(spec, e); },
      // The job threw. Claimed: the claimer fails as for a link of its own. Unclaimed: forgotten, so the set makes its own.
      failed: (why) => {
        if (e.consumer !== null) e.consumer(why);
        else if (this.entries.get(key) === e) { this.entries.delete(key); drop(); }
      },
      abandon: () => {
        drop();
        if (this.entries.get(key) === e) this.entries.delete(key);
      },
    });
  }

  /**
   * Take the scene program of `src` out of the bank; null when it is not held. `linked` is called when a claimed, unfinished link finishes (queue mode, with nothing in
   * flight). Null: the caller cannot wait for a turn in the queue, so only a program whose link is issued is handed out.
   */
  claim(src: ProgramSource, linked: LinkedBy | null): BankedProgram | null {
    return this.take(sceneKey(src), linked);
  }

  /** `claim` for a post program. */
  claimPost(vertex: string, fragment: string, linked: LinkedBy | null): BankedProgram | null {
    return this.take(postKey(vertex, fragment), linked);
  }

  private take(key: string, linked: LinkedBy | null): BankedProgram | null {
    const e = this.entries.get(key);
    if (e === undefined) return null;
    if (e.job.state === 'cancelled') { this.entries.delete(key); return null; } // the queue was reset: the context was lost
    if (linked === null && e.program === null) return null;
    this.entries.delete(key);
    this.queue.claim(e.job);
    if (!e.read) e.consumer = linked;
    this.claims++;
    return e;
  }

  private read(spec: ProgramBankSpec, e: Entry): void {
    const gl = this.gl;
    if (gl.getProgramParameter(e.program!, gl.LINK_STATUS)) {
      if (spec.kind === 'scene') e.record = registerProgram(gl, spec as ProgramSource, e.program!, true);
      else { readLocationsAhead(gl, e.program!, spec.vertex, spec.fragment); markReady(gl, spec.name); } // nothing may ask later, with a link in flight
    } else {
      e.why = `${spec.kind === 'post' ? 'acgl2 post:' : `program ${spec.name}`} failed to link: vertex: ${(gl.getShaderInfoLog(e.vs!) ?? '').trim()} fragment: ${(gl.getShaderInfoLog(e.fs!) ?? '').trim()} ${(gl.getProgramInfoLog(e.program!) ?? '').trim()}`;
    }
    e.read = true;
  }

  /** Delete every program nobody claimed, and take no more. */
  dispose(): void {
    this.closed = true;
    const gl = this.gl;
    for (const e of [...this.entries.values()]) {
      if (e.job.state === 'done') { gl.deleteShader(e.vs); gl.deleteShader(e.fs); gl.deleteProgram(e.program); }
      this.queue.cancel(e.job); // waiting: nothing was made; issued and unread: `abandon` deletes it
    }
    this.entries.clear();
  }

  /** The context was lost: every program is gone. No GL call. */
  clear(): void { this.entries.clear(); }
}

const banks = new WeakMap<WebGL2RenderingContext, ProgramBank>();

/** The context's bank, made on first ask (and its link queue with it, when there is none yet). */
export function programBankFor(gl: WebGL2RenderingContext): ProgramBank {
  let b = banks.get(gl);
  if (b === undefined) banks.set(gl, b = new ProgramBank(gl, linkQueueFor(gl)));
  return b;
}

/** The context's bank if one was made. */
export function peekProgramBank(gl: WebGL2RenderingContext): ProgramBank | null { return banks.get(gl) ?? null; }

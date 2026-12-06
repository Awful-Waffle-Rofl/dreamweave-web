/**
 * DreamWeave perf - doorway occlusion rule 2, the query hysteresis and the query manager
 * (packages/renderer/src/dreamweave/world/doorwayQuery.ts): a doorway is hidden only after HIDE_AFTER_ZEROS zero results in a row, reopens on the first
 * nonzero one, a camera cut forgets every answer (and drops the results in flight), a mesh three never drew answers zero without a query, and a result
 * that is too old is dropped. The GL is a fake that holds each query's result back until the test releases it, as a real context does.
 */
import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import {
  CUT_DEGREES, CUT_METRES, DoorwayQueries, HIDE_AFTER_ZEROS, MAX_AGE_FRAMES, applyQueryResult, cameraCut, newQueryState, type QueryGL,
} from '../packages/renderer/src/dreamweave/world/doorwayQuery.js';

class FakeGL implements QueryGL {
  readonly ANY_SAMPLES_PASSED_CONSERVATIVE = 0x8d6a;
  readonly QUERY_RESULT_AVAILABLE = 0x8867;
  readonly QUERY_RESULT = 0x8866;
  readonly CURRENT_QUERY = 0x8865;
  private next = 1;
  active: object | null = null;
  readonly made: Array<{ id: number; available: boolean; result: number }> = [];
  readonly deleted: unknown[] = [];
  begins = 0;
  /** Another tool's query already open on the target (the census wraps every draw in one). */
  foreignActive = false;
  createQuery(): unknown { const q = { id: this.next++, available: false, result: 0 }; this.made.push(q); return q; }
  deleteQuery(q: unknown): void { this.deleted.push(q); }
  beginQuery(_t: number, q: unknown): void {
    if (this.active) throw new Error('INVALID_OPERATION');
    const x = q as { available: boolean; result: number };
    x.available = false; x.result = 0; // a reused query starts over, as a real one does
    this.active = q as object; this.begins++;
  }
  endQuery(): void { this.active = null; }
  getQuery(): unknown { return this.foreignActive ? { foreign: true } : this.active; }
  getQueryParameter(q: unknown, pname: number): unknown {
    const x = q as { available: boolean; result: number };
    return pname === this.QUERY_RESULT_AVAILABLE ? x.available : x.result;
  }
  /** Finish every query made so far with `result`. */
  finishAll(result: number): void { for (const q of this.made) if (!q.available) { q.available = true; q.result = result; } }
}

const mesh = (): THREE.Mesh => new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1));
const callHook = (m: THREE.Mesh, name: 'onBeforeRender' | 'onAfterRender', camera: THREE.Camera): void => {
  (m[name] as unknown as (...a: unknown[]) => void)({}, {}, camera, {}, {}, {});
};
/** A render: the mesh's two hooks around a draw by `camera`. */
const draw = (m: THREE.Mesh, camera: THREE.Camera): void => { callHook(m, 'onBeforeRender', camera); callHook(m, 'onAfterRender', camera); };

function rig(opts: { hideAfter?: number } = {}) {
  const gl = new FakeGL();
  const camera = new THREE.PerspectiveCamera();
  const q = new DoorwayQueries(gl, () => camera);
  if (opts.hideAfter) q.hideAfter = opts.hideAfter;
  q.setOn(true);
  const key = {};
  const m = mesh();
  q.attach(key, m);
  /** One update then one render of the mesh, then `result` finishes before the next update. */
  const frame = (result: number | null, drawn = true): void => {
    q.beginFrame();
    q.poll();
    q.note(key);
    if (drawn) draw(m, camera);
    if (result !== null) gl.finishAll(result);
  };
  return { gl, camera, q, key, m, frame };
}

describe('applyQueryResult: the hysteresis', () => {
  it('HIDE_AFTER_ZEROS zero results hide a doorway, a nonzero result reopens it at once and resets the count', () => {
    expect(HIDE_AFTER_ZEROS).toBe(2);
    const s = newQueryState();
    applyQueryResult(s, 0);
    expect(s).toMatchObject({ zeros: 1, hidden: false });
    applyQueryResult(s, 0);
    expect(s).toMatchObject({ zeros: 2, hidden: true });
    applyQueryResult(s, 0);
    expect(s.hidden).toBe(true);
    applyQueryResult(s, 1);
    expect(s).toMatchObject({ zeros: 0, hidden: false, last: 1 });
    applyQueryResult(s, 0);
    expect(s.hidden).toBe(false); // one zero after a reopen is not enough
  });

  it('a nonzero result between two zeros breaks the run', () => {
    const s = newQueryState();
    applyQueryResult(s, 0); applyQueryResult(s, 1); applyQueryResult(s, 0);
    expect(s.hidden).toBe(false);
  });
});

describe('cameraCut', () => {
  const v = (x: number, y: number, z: number): THREE.Vector3 => new THREE.Vector3(x, y, z);
  it('a jump of CUT_METRES or a turn of CUT_DEGREES between two updates is a cut; a smaller move is not', () => {
    const d0 = v(0, 0, -1);
    expect(cameraCut(v(0, 0, 0), d0, v(CUT_METRES - 0.1, 0, 0), d0)).toBe(false);
    expect(cameraCut(v(0, 0, 0), d0, v(CUT_METRES + 0.1, 0, 0), d0)).toBe(true);
    const turn = (deg: number): THREE.Vector3 => v(Math.sin((deg * Math.PI) / 180), 0, -Math.cos((deg * Math.PI) / 180));
    expect(cameraCut(v(0, 0, 0), d0, v(0, 0, 0), turn(CUT_DEGREES - 2))).toBe(false);
    expect(cameraCut(v(0, 0, 0), d0, v(0, 0, 0), turn(CUT_DEGREES + 2))).toBe(true);
  });
});

describe('DoorwayQueries', () => {
  it('a result is read a frame late: two zero results hide the doorway, the first nonzero one reopens it', () => {
    const r = rig();
    r.frame(0);              // frame 1 draws, its query finishes zero before the next update
    expect(r.q.stateOf(r.key)!.hidden).toBe(false);
    r.frame(0);              // frame 2: reads frame 1's zero (1), draws
    expect(r.q.stateOf(r.key)).toMatchObject({ zeros: 1, hidden: false });
    r.frame(0);              // frame 3: reads frame 2's zero (2)
    expect(r.q.stateOf(r.key)).toMatchObject({ zeros: 2, hidden: true });
    r.frame(1);              // frame 4: reads frame 3's zero; this frame's query answers nonzero
    expect(r.q.stateOf(r.key)!.hidden).toBe(true);
    r.frame(1);              // frame 5: reads the nonzero one
    expect(r.q.stateOf(r.key)).toMatchObject({ zeros: 0, hidden: false, last: 1 });
    expect(r.q.stats.issued).toBe(5);
  });

  it('a result that has not finished is not read, and a mesh keeps at most a few queries in flight', () => {
    const r = rig();
    for (let i = 0; i < 6; i++) r.frame(null); // nothing ever finishes
    expect(r.q.stateOf(r.key)).toMatchObject({ zeros: 0, hidden: false, last: -1 });
    expect(r.q.stats.issued).toBe(3);
    expect(r.q.stats.skippedBusy).toBe(3);
    r.gl.finishAll(0);
    r.frame(null);
    expect(r.q.stateOf(r.key)!.zeros).toBe(3);
    expect(r.q.stateOf(r.key)!.hidden).toBe(true);
  });

  it('a mesh three did not draw, though its punch was visible, answers zero without a query (another hooked mesh did draw: a render happened)', () => {
    const r = rig();
    const other = {}, om = mesh();
    r.q.attach(other, om);
    const f = (drawn: boolean, result: number | null): void => {
      r.q.beginFrame(); r.q.poll(); r.q.note(r.key); r.q.note(other);
      draw(om, r.camera); // the render happened: the other mesh drew
      if (drawn) draw(r.m, r.camera);
      if (result !== null) r.gl.finishAll(result);
    };
    f(false, null);
    f(false, null); // reads the previous update's undrawn mesh
    expect(r.q.stateOf(r.key)).toMatchObject({ zeros: 1 });
    f(false, null);
    expect(r.q.stateOf(r.key)!.hidden).toBe(true);
    expect(r.q.stats.undrawn).toBe(2);
    f(true, 1);   // it draws again
    f(true, 1);
    expect(r.q.stateOf(r.key)!.hidden).toBe(false);
  });

  it('updates with no render between them (no hooked mesh drew) are not evidence: nothing is judged undrawn', () => {
    const r = rig();
    for (let i = 0; i < 6; i++) { r.q.beginFrame(); r.q.poll(); r.q.note(r.key); } // the cull re-ran, nothing was drawn
    expect(r.q.stateOf(r.key)).toMatchObject({ zeros: 0, hidden: false });
    expect(r.q.stats.undrawn).toBe(0);
  });

  it('a mesh that was not noted (its punch was not visible) is not an undrawn zero', () => {
    const r = rig();
    r.q.beginFrame(); r.q.poll();
    r.q.beginFrame(); r.q.poll();
    expect(r.q.stateOf(r.key)!.zeros).toBe(0);
  });

  it('a reset (a camera cut) forgets every answer and drops the results in flight', () => {
    const r = rig();
    r.frame(0); r.frame(0); r.frame(0);
    expect(r.q.stateOf(r.key)!.hidden).toBe(true);
    r.q.reset();
    expect(r.q.stateOf(r.key)).toMatchObject({ zeros: 0, hidden: false });
    r.frame(null); // the answer to the draw made before the reset is read now, and dropped
    expect(r.q.stats.droppedEpoch).toBe(1);
    expect(r.q.stateOf(r.key)).toMatchObject({ zeros: 0, hidden: false });
    r.gl.finishAll(0);
    r.frame(null); // the answer to the draw made after it counts, once
    expect(r.q.stateOf(r.key)).toMatchObject({ zeros: 1, hidden: false });
  });

  it('a result older than MAX_AGE_FRAMES is dropped', () => {
    const r = rig();
    r.frame(null);
    for (let i = 0; i < MAX_AGE_FRAMES + 1; i++) { r.q.beginFrame(); }
    r.gl.finishAll(0);
    r.q.poll();
    expect(r.q.stats.droppedStale).toBe(1);
    expect(r.q.stateOf(r.key)!.zeros).toBe(0);
  });

  it('only the main camera\'s draws are queried (a mirror or shadow camera is not)', () => {
    const r = rig();
    const other = new THREE.PerspectiveCamera();
    r.q.beginFrame(); r.q.poll(); r.q.note(r.key);
    draw(r.m, other);
    expect(r.gl.begins).toBe(0);
    draw(r.m, r.camera);
    expect(r.gl.begins).toBe(1);
  });

  it('a draw is not queried while another query is open on the target', () => {
    const r = rig();
    r.gl.foreignActive = true;
    r.q.beginFrame(); r.q.poll(); r.q.note(r.key);
    draw(r.m, r.camera);
    expect(r.gl.begins).toBe(0);
    expect(r.q.stats.skippedBusy).toBe(1);
  });

  it('while off it issues nothing, and switching off drops every state', () => {
    const r = rig();
    r.frame(0); r.frame(0); r.frame(0);
    expect(r.q.stateOf(r.key)!.hidden).toBe(true);
    r.q.setOn(false);
    expect(r.q.stateOf(r.key)!.hidden).toBe(false);
    const begins = r.gl.begins;
    r.q.beginFrame(); draw(r.m, r.camera);
    expect(r.gl.begins).toBe(begins);
  });

  it('keeps an existing hook on the mesh, and attach is idempotent', () => {
    const gl = new FakeGL();
    const camera = new THREE.PerspectiveCamera();
    const q = new DoorwayQueries(gl, () => camera);
    q.setOn(true);
    const m = mesh();
    let own = 0;
    m.onBeforeRender = () => { own++; };
    const k1 = {}, k2 = {};
    q.attach(k1, m); q.attach(k1, m); q.attach(k2, m);
    q.beginFrame(); draw(m, camera);
    expect(own).toBe(1);
  });

  it('no context, no queries: unsupported and silent', () => {
    const q = new DoorwayQueries(null, () => null);
    q.setOn(true);
    expect(q.supported).toBe(false);
    const m = mesh();
    q.attach({}, m);
    expect(() => { q.beginFrame(); q.poll(); draw(m, new THREE.PerspectiveCamera()); }).not.toThrow();
  });
});

/**
 * DreamWeave perf - doorway occlusion rule 2, the query hysteresis and the query manager
 * (packages/renderer/src/dreamweave/world/doorwayQuery.ts): a doorway is hidden only after HIDE_AFTER_ZEROS zero results in a row, reopens on the first
 * nonzero one, a camera cut forgets every answer (and drops the results in flight), a mesh three never drew answers zero without a query, and a result
 * that is too old is dropped. The GL is a fake that holds each query's result back until the test releases it, as a real context does.
 */
import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import {
  CUT_DEGREES, CUT_METRES, DoorwayQueries, HIDE_AFTER_ZEROS, MAX_AGE_FRAMES, WATCHDOG_FRAMES, WATCHDOG_ISSUED, applyQueryResult, applyQuerySuspension, cameraCut, newQueryState, wireQueryResets,
} from '../packages/renderer/src/dreamweave/world/doorwayQuery.js';
import { FakeQueryGL } from './_harness/fakeQueryGl.js';

const mesh = (): THREE.Mesh => new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1));
/** The renderer three passes to the hooks: one object per test, whose `renderBufferDirect` a tool may replace (the census does). */
let renderer: { renderBufferDirect: unknown } = { renderBufferDirect: () => undefined };
const callHook = (m: THREE.Mesh, name: 'onBeforeRender' | 'onAfterRender', camera: THREE.Camera): void => {
  (m[name] as unknown as (...a: unknown[]) => void)(renderer, {}, camera, {}, {}, {});
};
/** A render: the mesh's two hooks around a draw by `camera`. */
const draw = (m: THREE.Mesh, camera: THREE.Camera): void => { callHook(m, 'onBeforeRender', camera); callHook(m, 'onAfterRender', camera); };

function rig(opts: { hideAfter?: number } = {}) {
  renderer = { renderBufferDirect: () => undefined };
  const gl = new FakeQueryGL();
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

  it('a mesh three did not draw, though its punch was visible, is UNKNOWN (open), never a zero (another hooked mesh did draw: a render happened)', () => {
    const r = rig();
    const other = {}, om = mesh();
    r.q.attach(other, om);
    const f = (drawn: boolean, result: number | null): void => {
      r.q.beginFrame(); r.q.poll(); r.q.note(r.key); r.q.note(other);
      draw(om, r.camera); // the render happened: the other mesh drew
      if (drawn) draw(r.m, r.camera);
      if (result !== null) r.gl.finishAll(result);
    };
    f(true, 0); f(true, 0); // two real zeros: hidden
    expect(r.q.stateOf(r.key)).toMatchObject({ zeros: 1 });
    f(true, 0);
    expect(r.q.stateOf(r.key)!.hidden).toBe(true);
    f(false, null); // three skips it: the next update reads that as unknown and the doorway opens
    f(false, null);
    expect(r.q.stateOf(r.key)).toMatchObject({ zeros: 0, hidden: false, last: -1 });
    expect(r.q.stats.undrawn).toBeGreaterThanOrEqual(1);
    f(false, null); f(false, null); f(false, null); // never hidden by being undrawn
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

  it('a draw is not queried while another tool\'s query is open (on either target: one occlusion slot)', () => {
    for (const target of [0x8c2f, 0x8d6a]) {
      const r = rig();
      r.gl.foreignActive = target;
      r.q.beginFrame(); r.q.poll(); r.q.note(r.key);
      draw(r.m, r.camera);
      expect(r.gl.begins).toBe(0);
      expect(r.gl.errors).toBe(0); // it never tried
      expect(r.q.stats).toMatchObject({ skippedForeign: 1, issued: 0 });
    }
  });

  it('a begin that failed (a driver that hides the other tool\'s query) is not counted: nothing is issued or left in flight, and the slot works once it is free', () => {
    const r = rig();
    r.gl.foreignActive = r.gl.ANY_SAMPLES_PASSED; r.gl.hideForeign = true;
    for (let i = 0; i < 5; i++) r.frame(0);
    expect(r.gl.errors).toBeGreaterThan(0);
    expect(r.q.stats).toMatchObject({ issued: 0, results: 0 });
    expect(r.q.stats.skippedForeign).toBe(5);
    expect(r.q.stateOf(r.key)).toMatchObject({ zeros: 0, hidden: false });
    r.gl.foreignActive = 0;
    r.frame(0); r.frame(0); r.frame(0);
    expect(r.q.stats.issued).toBe(3);
    expect(r.q.stateOf(r.key)!.zeros).toBeGreaterThan(0);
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
    const gl = new FakeQueryGL();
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

  describe('suspension (another tool holds the occlusion-query slot)', () => {
    it('explicit: entering it RESETS every state (nothing stays hidden), no query is issued or read while it lasts, and resuming starts from nothing', () => {
      const r = rig();
      r.frame(0); r.frame(0); r.frame(0);
      expect(r.q.stateOf(r.key)).toMatchObject({ zeros: 2, hidden: true });
      const issued = r.q.stats.issued;
      r.q.setSuspended(true);
      expect(r.q.suspended).toBe(true);
      expect(r.q.stateOf(r.key)).toMatchObject({ zeros: 0, hidden: false, last: -1 });
      for (let i = 0; i < 4; i++) r.frame(0);
      expect(r.q.stats.issued).toBe(issued);
      expect(r.q.stats.suspendedDraws).toBe(4);
      expect(r.q.stateOf(r.key)).toMatchObject({ zeros: 0, hidden: false });
      r.q.setSuspended(false);
      expect(r.q.stateOf(r.key)!.hidden).toBe(false);
      r.frame(0); r.frame(0);
      expect(r.q.stateOf(r.key)!.hidden).toBe(false); // the answers from before the suspension were dropped, so it takes fresh evidence
      expect(r.q.stats.issued).toBeGreaterThan(issued);
    });

    it('a DRY rule (freezeOnSuspend) keeps its states through entering a suspension (the census\'s tags survive its run), and leaving it resets', () => {
      const r = rig();
      r.q.freezeOnSuspend = true;
      r.frame(0); r.frame(0); r.frame(0);
      expect(r.q.stateOf(r.key)!.hidden).toBe(true);
      r.q.setSuspended(true);
      for (let i = 0; i < 3; i++) r.frame(1);
      expect(r.q.stateOf(r.key)).toMatchObject({ zeros: 2, hidden: true });
      r.q.setSuspended(false);
      expect(r.q.stateOf(r.key)!.hidden).toBe(false);
    });

    it('automatic: when the renderer\'s renderBufferDirect is not the one the first query saw, states reset, nothing is issued or read, and it resumes (from nothing) when it is put back', () => {
      const r = rig();
      const original = renderer.renderBufferDirect;
      r.frame(0); r.frame(0); r.frame(0);
      expect(r.q.stateOf(r.key)!.hidden).toBe(true);
      const issued = r.q.stats.issued;
      renderer.renderBufferDirect = () => undefined; // a tool wraps every draw
      r.frame(0);
      for (let i = 0; i < 4; i++) r.frame(0);
      expect(r.q.suspended).toBe(true);
      expect(r.q.stats.issued).toBe(issued);
      expect(r.q.stateOf(r.key)).toMatchObject({ zeros: 0, hidden: false, last: -1 });
      renderer.renderBufferDirect = original; // the tool restores it
      r.frame(0);
      expect(r.q.suspended).toBe(false);
      expect(r.q.stateOf(r.key)!.hidden).toBe(false);
      r.frame(0); r.frame(0); r.frame(0);
      expect(r.q.stateOf(r.key)!.hidden).toBe(true); // fresh evidence hides it again
    });

    it('a draw by a renderer with no renderBufferDirect is never auto-suspended', () => {
      const r = rig();
      renderer = {} as { renderBufferDirect: unknown };
      r.frame(0);
      expect(r.q.suspended).toBe(false);
      expect(r.q.stats.issued).toBe(1);
    });
  });
});

// ---- the review of rule 2 (docs: /home/danie/repos/dw-web-dooroccl-review.md, F1-F9): every way the evidence can be missing, stale or about another view leaves the doorway OPEN ----

describe('DoorwayQueries: unknown means open (review F1-F9)', () => {
  const at = (q: DoorwayQueries, x: number, yawDeg = 0): void => {
    const a = (yawDeg * Math.PI) / 180;
    q.setCamera({ x, y: 0, z: 0 }, { x: Math.sin(a), y: 0, z: -Math.cos(a) });
  };
  /** One update at camera x, the render of the mesh, and the answer. `note` false = the doorway is off screen (its punch not visible). */
  const step = (r: ReturnType<typeof rig>, x: number, result: number | null, note = true): void => {
    r.q.beginFrame(); at(r.q, x); r.q.poll();
    if (note) { r.q.note(r.key); draw(r.m, r.camera); }
    if (result !== null) r.gl.finishAll(result);
  };

  describe('F1: a gap clears the state and drops the results issued before it', () => {
    it('a hidden doorway that was off screen for one or more updates comes back open', () => {
      const r = rig();
      for (let i = 0; i < 5; i++) step(r, 0, 0);
      expect(r.q.stateOf(r.key)!.hidden).toBe(true);
      for (let i = 0; i < 3; i++) step(r, 0, 0, false); // turned away: the punch is not visible, nothing is noted or drawn
      step(r, 0, null);                                  // back: the first visible update
      expect(r.q.stateOf(r.key)).toMatchObject({ zeros: 0, hidden: false, last: -1 });
    });

    it('a zero issued before the gap and read after it is dropped, never applied', () => {
      const r = rig();
      step(r, 0, null);            // issues a query, unanswered yet
      step(r, 0, null, false);     // gap
      r.gl.finishAll(0);           // the pre-gap answer is ready now
      step(r, 0, null);            // visible again: reads it
      step(r, 0, null);
      expect(r.q.stats.droppedGap).toBeGreaterThanOrEqual(1);
      expect(r.q.stateOf(r.key)!.zeros).toBe(0);
    });

    it('a doorway noted every update still hides after two zeros', () => {
      const r = rig();
      for (let i = 0; i < 4; i++) step(r, 0, 0);
      expect(r.q.stateOf(r.key)!.hidden).toBe(true);
    });
  });

  describe('F2: a zero counts only while the camera is near the pose it was issued at', () => {
    it('a camera walking 0.2 m per update still hides a doorway (the answers are about nearly the same view)', () => {
      const r = rig();
      for (let i = 0; i < 6; i++) step(r, i * 0.2, 0);
      expect(r.q.stateOf(r.key)!.hidden).toBe(true);
    });

    it('a zero read after the camera moved past EVIDENCE_METRES is not counted: the doorway stays open (3.0 m is under the cut, 0.6 m is over the evidence radius)', () => {
      const r = rig();
      step(r, 0, 0);      // issued at x=0
      step(r, 0.6, 0);    // reads it at x=0.6
      step(r, 1.2, 0);
      step(r, 1.8, 0);
      expect(r.q.stateOf(r.key)).toMatchObject({ hidden: false });
      expect(r.q.stats.droppedMoved).toBeGreaterThanOrEqual(2);
    });

    it('a turn of more than EVIDENCE_DEGREES between the draw and the read leaves it open', () => {
      const r = rig();
      for (let i = 0; i < 4; i++) { r.q.beginFrame(); at(r.q, 0, i * 4); r.q.poll(); r.q.note(r.key); draw(r.m, r.camera); r.gl.finishAll(0); }
      expect(r.q.stateOf(r.key)!.hidden).toBe(false);
    });

    it('a hidden doorway reopens the moment the camera leaves the pose of its latest zero, with no nonzero answer needed', () => {
      const r = rig();
      for (let i = 0; i < 5; i++) step(r, 0, 0);
      expect(r.q.stateOf(r.key)!.hidden).toBe(true);
      step(r, 0, null);   // the answers in flight are read; this update's own query stays unanswered
      expect(r.q.stateOf(r.key)!.hidden).toBe(true);
      step(r, 0.9, null); // under the 3 m cut, over the 0.5 m evidence radius, and nothing to read: only the pose says it
      expect(r.q.stateOf(r.key)!.hidden).toBe(false);
      expect(r.q.stats.reopenedMoved).toBe(1);
    });

    it('the latency histogram counts the updates between a query\'s draw and the read', () => {
      const r = rig();
      step(r, 0, null); step(r, 0, null); // two updates before the answer
      r.gl.finishAll(1);
      step(r, 0, null);                   // reads the first draw: age 2
      expect(r.q.stats.latency[2]).toBe(1);
      expect(r.q.stats.latency.length).toBe(MAX_AGE_FRAMES + 2);
    });
  });

  describe('F3: silence reopens a hidden doorway, and a manager nothing answers latches off', () => {
    it('a hidden doorway with no answer for MAX_AGE_FRAMES updates opens, and a late answer older than that leaves it open', () => {
      const r = rig();
      for (let i = 0; i < 5; i++) step(r, 0, 0);
      expect(r.q.stateOf(r.key)!.hidden).toBe(true);
      for (let i = 0; i < MAX_AGE_FRAMES + 2; i++) step(r, 0, null); // the ring fills, nothing finishes
      expect(r.q.stateOf(r.key)!.hidden).toBe(false);
      expect(r.q.stats.expired).toBe(1);
      r.gl.finishAll(0);
      step(r, 0, null);
      expect(r.q.stateOf(r.key)!.hidden).toBe(false); // the zeros that arrive now are older than MAX_AGE_FRAMES
    });

    it('the watchdog: queries issued, not one answer in WATCHDOG_FRAMES updates, switches the manager off for the session', () => {
      renderer = { renderBufferDirect: () => undefined };
      const gl = new FakeQueryGL();
      const camera = new THREE.PerspectiveCamera();
      const q = new DoorwayQueries(gl, () => camera);
      q.setOn(true);
      const keys = [0, 1, 2, 3, 4].map(() => ({}));
      const meshes = keys.map(() => mesh());
      keys.forEach((k, i) => q.attach(k, meshes[i]));
      for (let f = 0; f < WATCHDOG_FRAMES + 2; f++) {
        q.beginFrame(); q.poll();
        keys.forEach((k, i) => { q.note(k); draw(meshes[i], camera); });
      }
      expect(q.stats.issued).toBeGreaterThanOrEqual(WATCHDOG_ISSUED);
      expect(q.stats.watchdog).toBe(true);
      expect(q.supported).toBe(false);
      for (const k of keys) expect(q.stateOf(k)!.hidden).toBe(false);
      const issued = q.stats.issued;
      gl.finishAll(0);
      q.beginFrame(); q.poll(); draw(meshes[0], camera);
      expect(q.stats.issued).toBe(issued); // latched: no more queries
    });

    it('answers that do arrive keep the watchdog quiet', () => {
      const r = rig();
      for (let i = 0; i < WATCHDOG_FRAMES + 5; i++) step(r, 0, 1);
      expect(r.q.stats.watchdog).toBe(false);
      expect(r.q.supported).toBe(true);
    });
  });

  describe('F4/F9: standing down, and a draw that threw', () => {
    it('off then on again: nothing issued while off, and the answers from before never count', () => {
      const r = rig();
      for (let i = 0; i < 5; i++) step(r, 0, 0);
      expect(r.q.stateOf(r.key)!.hidden).toBe(true);
      r.q.setOn(false);
      const issued = r.q.stats.issued;
      step(r, 0, 0); step(r, 0, 0);
      expect(r.q.stats.issued).toBe(issued);
      r.q.setOn(true);
      step(r, 500, null); // the first update from far away
      expect(r.q.stateOf(r.key)).toMatchObject({ zeros: 0, hidden: false });
    });

    it('a query left open by a draw that threw before its after-hook is ended at the next update, and the slot works again', () => {
      const r = rig();
      r.q.beginFrame(); r.q.poll(); r.q.note(r.key);
      callHook(r.m, 'onBeforeRender', r.camera); // the draw throws here: no after-hook
      expect(r.gl.openQueries).toBe(1);
      r.q.beginFrame();
      expect(r.gl.openQueries).toBe(0);
      expect(r.q.stats.recoveredOpen).toBe(1);
      r.q.poll(); r.q.note(r.key); draw(r.m, r.camera);
      expect(r.q.stats.issued).toBe(1);
    });

    it('a mesh attached to a second key is re-pointed: the new key gets the answers and the old key is forgotten', () => {
      const gl = new FakeQueryGL();
      renderer = { renderBufferDirect: () => undefined };
      const camera = new THREE.PerspectiveCamera();
      const q = new DoorwayQueries(gl, () => camera);
      q.setOn(true);
      const m = mesh(), k1 = {}, k2 = {};
      q.attach(k1, m); q.attach(k2, m);
      expect(q.stateOf(k1)).toBeUndefined();
      for (let i = 0; i < 4; i++) { q.beginFrame(); q.poll(); q.note(k2); draw(m, camera); gl.finishAll(0); }
      expect(q.stateOf(k2)!.hidden).toBe(true);
    });
  });

  describe('F5: a forgotten key frees its queries and stops', () => {
    it('forget deletes every GL query the slot made, drops its state and stops its hooks', () => {
      const r = rig();
      step(r, 0, 0); step(r, 0, 0); step(r, 0, null);
      const made = r.gl.made.length;
      expect(made).toBeGreaterThan(0);
      r.q.forget(r.key);
      expect(r.q.keyCount).toBe(0);
      expect(r.gl.deleted.length).toBe(made);
      const begins = r.gl.begins;
      r.q.beginFrame(); draw(r.m, r.camera);
      expect(r.gl.begins).toBe(begins);
    });

    it('dispose frees everything and ends an open query', () => {
      const r = rig();
      step(r, 0, null);
      r.q.beginFrame(); callHook(r.m, 'onBeforeRender', r.camera);
      r.q.dispose();
      expect(r.q.keyCount).toBe(0);
      expect(r.gl.openQueries).toBe(0);
    });
  });

  describe('F8: a change of the view makes every answer about another view', () => {
    const sizedRenderer = (w: number, h: number, ratio: number) => {
      const o = { w, h, ratio, renderBufferDirect: (() => undefined) as unknown };
      return Object.assign(o, { getDrawingBufferSize: (t: THREE.Vector2) => t.set(o.w, o.h), getPixelRatio: () => o.ratio });
    };
    const hidden = (): ReturnType<typeof rig> => {
      const r = rig();
      for (let i = 0; i < 5; i++) step(r, 0, 0);
      expect(r.q.stateOf(r.key)!.hidden).toBe(true);
      return r;
    };

    it('a resize, a pixel-ratio change (dynamic resolution) and a projection change each reset the states', () => {
      for (const change of ['size', 'ratio', 'projection'] as const) {
        const rend = sizedRenderer(1920, 1080, 1);
        renderer = rend as unknown as { renderBufferDirect: unknown };
        const gl = new FakeQueryGL();
        const camera = new THREE.PerspectiveCamera();
        const q = new DoorwayQueries(gl, () => camera);
        q.setOn(true);
        const key = {}, m = mesh();
        q.attach(key, m);
        const one = (p5 = 1.5): void => { q.beginFrame(); at(q, 0); q.noteProjection(1.2, p5); q.poll(); q.note(key); draw(m, camera); gl.finishAll(0); };
        for (let i = 0; i < 5; i++) one();
        expect(q.stateOf(key)!.hidden).toBe(true);
        if (change === 'size') rend.w = 1280;
        if (change === 'ratio') rend.ratio = 0.75;
        if (change === 'projection') { q.beginFrame(); at(q, 0); q.noteProjection(1.2, 1.6); expect(q.stateOf(key)!.hidden).toBe(false); continue; }
        one(); // the draw sees the new size
        expect(q.stateOf(key)!.hidden).toBe(false);
      }
    });

    it('an unchanged view resets nothing', () => {
      const r = hidden();
      expect(r.q.stats.resets).toBe(0);
    });
  });
});

describe('DoorwayQueries: the re-review (N1, N2, N3)', () => {
  it('N1: the watchdog counts from the first query, so a quiet field first is not silence (a town entered cold with 12 doorways and a 2-update first latency stays supported)', () => {
    renderer = { renderBufferDirect: () => undefined };
    const gl = new FakeQueryGL();
    const camera = new THREE.PerspectiveCamera();
    const q = new DoorwayQueries(gl, () => camera);
    q.setOn(true);
    const keys = Array.from({ length: WATCHDOG_ISSUED }, () => ({}));
    const meshes = keys.map(() => mesh());
    keys.forEach((k, i) => q.attach(k, meshes[i]));
    for (let f = 0; f < WATCHDOG_FRAMES + 20; f++) { q.beginFrame(); q.poll(); } // no doorway on screen
    q.beginFrame(); q.poll();
    keys.forEach((k, i) => { q.note(k); draw(meshes[i], camera); });
    expect(q.stats.issued).toBe(WATCHDOG_ISSUED);
    q.beginFrame(); q.poll(); // none has finished yet
    expect(q.stats.watchdog).toBe(false);
    expect(q.supported).toBe(true);
  });

  it('N2: freezeOnSuspend going true to false while suspended resets the states a dry rule kept frozen', () => {
    const r = rig();
    r.q.freezeOnSuspend = true;
    r.frame(0); r.frame(0); r.frame(0);
    r.q.setSuspended(true);
    expect(r.q.stateOf(r.key)!.hidden).toBe(true);
    r.q.freezeOnSuspend = false; // the rule went live
    expect(r.q.stateOf(r.key)).toMatchObject({ zeros: 0, hidden: false });
    r.q.freezeOnSuspend = true;  // and a no-op set (true to true) or a set while not suspended resets nothing
    r.q.setSuspended(false);
    const resets = r.q.stats.resets;
    r.q.freezeOnSuspend = false;
    expect(r.q.stats.resets).toBe(resets);
  });

  it('N3: a settings change resets the states through the wiring main.ts installs, and the unsubscribe it returns is the controller\'s', () => {
    const r = rig();
    r.frame(0); r.frame(0); r.frame(0);
    expect(r.q.stateOf(r.key)!.hidden).toBe(true);
    let fire: (() => void) | null = null;
    let unsubscribed = 0;
    const un = wireQueryResets((fn) => { fire = fn; return () => { unsubscribed++; }; }, () => r.q);
    fire!();
    expect(r.q.stateOf(r.key)).toMatchObject({ zeros: 0, hidden: false });
    un();
    expect(unsubscribed).toBe(1);
    expect(() => wireQueryResets((fn) => { fn(); return () => undefined; }, () => null)).not.toThrow();
  });

  it('N3: the suspension the page asks for is the acDebug override when set, else the page switch, and no manager is fine', () => {
    const r = rig();
    applyQuerySuspension(r.q, null, true);
    expect(r.q.suspended).toBe(true);
    applyQuerySuspension(r.q, false, true);
    expect(r.q.suspended).toBe(false);
    applyQuerySuspension(r.q, true, false);
    expect(r.q.suspended).toBe(true);
    applyQuerySuspension(r.q, null, false);
    expect(r.q.suspended).toBe(false);
    expect(() => applyQuerySuspension(null, true, true)).not.toThrow();
  });
});

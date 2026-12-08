/**
 * `tools/perf-soak.ts --blackframe`: what the soak adds when the black-frame watcher is asked for (tools/perf-soak-lib.ts).
 * The browser part is not run here (a live soak is the owner's call); these pin the decisions: the URL flag the tool adds, how
 * incidents are attributed to a stop, and the summary the run prints, including the "the page has no watcher" line (a soak that
 * silently printed nothing would read as "no black frames").
 */
import { describe, it, expect } from 'vitest';
import { BLACKFRAME_PARAM, RENDERADAPT_PARAM, blackFrameLines, incidentStops } from '../tools/perf-soak-lib.ts';
import { withParams } from '../tools/lib/game-session.ts';

describe('perf-soak --blackframe', () => {
  it('adds ?blackframe=1 to the login URL, once, whatever the URL already carries', () => {
    expect(withParams('http://localhost:3000/?ace&account=a', [BLACKFRAME_PARAM])).toBe('http://localhost:3000/?ace&account=a&blackframe=1');
    expect(withParams('http://localhost:3000/?blackframe=0&ace', [BLACKFRAME_PARAM])).toBe('http://localhost:3000/?ace&blackframe=1');
  });

  it('--renderadapt adds ?renderAdapt=1 (the param name the page reads), so dynamic resolution runs under automation', () => {
    expect(withParams('http://localhost:3000/?ace', [BLACKFRAME_PARAM, RENDERADAPT_PARAM])).toBe('http://localhost:3000/?ace&blackframe=1&renderAdapt=1');
  });

  it('attributes an incident to the first sample that held it', () => {
    const samples = [
      { stop: 'start', phase: 'idle', blackFrames: 0 },
      { stop: 'Holtburg', phase: 'running', blackFrames: 0 },
      { stop: 'Holtburg', phase: 'combat', blackFrames: 1 },
      { stop: 'Shoushi', phase: 'arrived', blackFrames: 2 },
    ];
    expect(incidentStops(samples, 3)).toEqual(['Holtburg/combat', 'Shoushi/arrived', 'after the last sample']);
    expect(incidentStops([], 1)).toEqual(['after the last sample']);
  });

  it('prints a headline with the counters and the watcher cost, then one line per incident with its stop and flags', () => {
    const lines = blackFrameLines({
      stats: { frames: 5400, lumaResults: 5392, incidents: 1, dropped: 0, sampleCostUs: { avg: 41.2, p99: 77, max: 130.5, n: 240 } },
      incidents: [{ id: 1, kind: 'black-frame', frame: 3001, at: '2026-12-08T12:00:00.000Z', why: 'mean luminance 0.0000', before: [{ flags: ['canvasVisible', 'RESIZED_AFTER_DRAW'] }] }],
    }, [{ stop: 'Holtburg', phase: 'running', blackFrames: 1 }]);
    expect(lines[0]).toBe('black frames: 1 incident(s) in 5400 frames (5392 sampled); watcher cost per frame avg 41.2 us, p99 77 us, max 130.5 us (page-measured, ring window); informational, not a soak budget');
    expect(lines[1]).toBe('  #1 black-frame at frame 3001 near Holtburg/running (2026-12-08T12:00:00.000Z): mean luminance 0.0000 [canvasVisible,RESIZED_AFTER_DRAW]');
    expect(lines).toHaveLength(2);
  });

  it('says plainly when the page has no watcher (never silence), and counts dropped incidents', () => {
    expect(blackFrameLines(null)[0]).toMatch(/^black frames: the page has no watcher/);
    expect(blackFrameLines({})[0]).toMatch(/no watcher/);
    const l = blackFrameLines({ stats: { frames: 10, lumaResults: 9, incidents: 0, dropped: 3 }, incidents: [] });
    expect(l).toEqual(['black frames: 0 incident(s) in 10 frames (9 sampled, 3 older incident(s) dropped); informational, not a soak budget']);
  });
});

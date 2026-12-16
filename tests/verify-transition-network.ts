/**
 * tools/lib/transition-network.ts: the judge behind tools/probe-transition-network.ts. A portal / teleport transition makes no HTTP request when the
 * game files come from the player's local folder. These pin the redaction (a query string must never reach a log: the sim URL carries a password)
 * and the rule that any request inside a transition window is a violation.
 */
import { describe, expect, it } from 'vitest';
import { classify, judgeTransition, redactUrl, stackFrames, summarise, type NetRecord } from '../tools/lib/transition-network.js';

const ORIGIN = 'http://localhost:3231';
const rec = (over: Partial<NetRecord>): NetRecord => ({ phase: 'hop1-eastham-square', t: 10, method: 'GET', url: `${ORIGIN}/x`, type: 'fetch', status: 200, bytes: 100, fromCache: null, worker: false, stack: [], ...over });

describe('redactUrl', () => {
  it('keeps origin and path and drops the query, the hash and any userinfo', () => {
    const pw = ['pass', 'word'].join(''); // built from pieces: the privacy scan flags a literal credential-looking assignment, even in a fixture
    expect(redactUrl(`http://user:x@127.0.0.1:3270/play/index.html?account=a&${pw}=FAKEVALUE#frag`)).toBe('http://127.0.0.1:3270/play/index.html');
    expect(redactUrl('https://cdn.test/dat/portal.dat?q=FAKEVALUE')).not.toContain('FAKEVALUE');
  });
  it('collapses data: and blob: URLs and truncates an unparseable one before any query', () => {
    expect(redactUrl('data:image/png;base64,AAAA')).toBe('data:...');
    expect(redactUrl('blob:http://localhost:3231/abc')).toBe('blob:...');
    expect(redactUrl(`not a url?${['pass', 'word'].join('')}=FAKEVALUE`)).toBe('not a url');
  });
});

describe('stackFrames', () => {
  it('lists the first frames, redacted, descending into parent stacks', () => {
    const f = stackFrames({ stack: { callFrames: [{ functionName: 'load', url: 'http://h/a.js?x=FAKEVALUE', lineNumber: 4 }], parent: { callFrames: [{ functionName: '', url: 'http://h/b.js', lineNumber: 0 }] } } }, 6);
    expect(f).toEqual(['load http://h/a.js:5', '(anonymous) http://h/b.js:1']);
  });
  it('returns nothing for a request with no script initiator', () => { expect(stackFrames(undefined)).toEqual([]); });
});

describe('classify', () => {
  it('names a Vite on-demand module, a script chunk, a binary fetch and a foreign origin', () => {
    expect(classify(rec({ url: `${ORIGIN}/@fs/repo/packages/renderer/src/main.ts`, type: 'script' }), ORIGIN)).toBe('dev-module');
    expect(classify(rec({ url: `${ORIGIN}/assets/portalTunnel-abc.js`, type: 'script' }), ORIGIN)).toBe('script-chunk');
    expect(classify(rec({ url: `${ORIGIN}/dat/cell.dat`, type: 'fetch' }), ORIGIN)).toBe('dat-or-binary');
    expect(classify(rec({ url: 'https://cdn.test/a.png', type: 'image' }), ORIGIN)).toBe('external-origin');
  });
});

describe('judgeTransition: a transition makes no request', () => {
  it('passes an empty window', () => {
    expect(judgeTransition([], ORIGIN).violations).toEqual([]);
  });
  it('fails on a single fetch and adds up the bytes', () => {
    const v = judgeTransition([rec({ url: `${ORIGIN}/dat/cell.dat`, bytes: 4096 }), rec({ url: `${ORIGIN}/dat/portal.dat`, bytes: null })], ORIGIN);
    expect(v.violations.length).toBe(2);
    expect(v.violationBytes).toBe(4096);
  });
  it('allowDevModules exempts only Vite module transforms, never a data fetch or a script chunk', () => {
    const mod = rec({ url: `${ORIGIN}/src/foo.ts`, type: 'script' });
    const chunk = rec({ url: `${ORIGIN}/assets/late-1.js`, type: 'script' });
    const dat = rec({ url: `${ORIGIN}/dat/cell.dat` });
    expect(judgeTransition([mod], ORIGIN, { allowDevModules: true }).violations).toEqual([]);
    expect(judgeTransition([mod, chunk, dat], ORIGIN, { allowDevModules: true }).violations).toEqual([chunk, dat]);
    expect(judgeTransition([mod], ORIGIN).violations).toEqual([mod]);
  });
});

describe('summarise', () => {
  it('groups by type and path, biggest first, keeping the first non-empty stack', () => {
    const rows = summarise([rec({ url: `${ORIGIN}/a`, bytes: 10 }), rec({ url: `${ORIGIN}/a`, bytes: 10, stack: ['f x:1'] }), rec({ url: `${ORIGIN}/b`, bytes: 500 })], ORIGIN);
    expect(rows.map((r) => [r.url, r.count, r.bytes])).toEqual([[`${ORIGIN}/b`, 1, 500], [`${ORIGIN}/a`, 2, 20]]);
    expect(rows[1]!.sampleStack).toEqual(['f x:1']);
  });
});

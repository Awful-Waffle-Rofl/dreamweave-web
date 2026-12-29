#!/usr/bin/env python3
"""perf-cull-report: paired off-minus-on table for perf-ablate runs of the cull rows (tools/lib/ablations.ts: doorway.cull.off, doorway.planes.off,
backdrop.clip.off, interiors.far.off, doorway.query.off, dungeoncells.flood.off).

  python3 tools/perf-cull-report.py <run dir> [<run dir> ...] [--json out.json]

A run dir holds ablate.json and records.json (perf-ablate's output). Every ablated slice is paired with the base slice recorded immediately before it, as perf-ablate-lib
does, so the delta is (rule OFF) minus (rule ON) per cycle; a positive CPU or GPU delta is the time the rule SAVES. Per cycle and per arm the slice statistic is the mean of
the frames' work (the phases summed; the clock is 0.1 ms, so a median would round), the mean and the median of gpuMs (frames that carry it), the mean of render.acgl2, of the
acgl2 draw and GL-call counts, and the median over frames of the rAF interval. The 95% interval is a t interval over the paired cycles. The noise floor is the same interval
over the base-base slice pairs of the same run (only the pairs where one cycle ends and the next begins with a base slice, so n is cycles - 1). A delta is SIG only when its
interval excludes 0 AND its size exceeds both its own interval half-width and the base-base interval half-width; anything else reads as neutral.
A row perf-ablate refused (a control that did not see the effect, a vacuous base, a revert that did not restore) prints REFUSED with its reason and no numbers.
Meter keys (the cull-rules meter, an untimed probe taken at the end of each slice) are per World.cull call; they are shown for both arms.
Stdlib only.
"""
import json
import math
import statistics
import sys
from pathlib import Path

T95 = {1: 12.706, 2: 4.303, 3: 3.182, 4: 2.776, 5: 2.571, 6: 2.447, 7: 2.365, 8: 2.306, 9: 2.262, 10: 2.228, 11: 2.201, 12: 2.179, 13: 2.160, 14: 2.145, 15: 2.131,
       16: 2.120, 17: 2.110, 18: 2.101, 19: 2.093, 20: 2.086, 25: 2.060, 30: 2.042, 40: 2.021, 60: 2.000}
SUBKEYS = {'render.matrix', 'render.submit'}
FRAME_PHASES = ['creates', 'nav', 'tags', 'agent', 'routine', 'ub', 'mag', 'physics', 'sweep', 'anim', 'sync', 'camera', 'fx', 'stream', 'radar', 'hud', 'lod', 'warmup', 'render']


def tq(df):
    """Two-sided 95% t for df: the largest listed df <= the given one (the larger, conservative t); 1.96 beyond the table."""
    if df > 60:
        return 1.96
    best = None
    for k in sorted(T95):
        if k <= df:
            best = k
    return T95[best] if best is not None else T95[1]


def ci(xs):
    n = len(xs)
    if n < 2:
        return (xs[0] if xs else float('nan'), float('nan'), n)
    m = statistics.fmean(xs)
    sd = statistics.stdev(xs)
    return (m, tq(n - 1) * sd / math.sqrt(n), n)


def slice_stats(rec, phases):
    fr = rec['frames']
    work = [sum(f['cost'].get(p, 0) for p in phases) for f in fr]
    gpu = [f['cost']['gpuMs'] for f in fr if 'gpuMs' in f['cost']]
    out = {
        'cpu': statistics.fmean(work) if work else float('nan'),
        'acgl2Cpu': statistics.fmean([f['cost'].get('render.acgl2', 0) for f in fr if 'render.acgl2' in f['cost']] or [float('nan')]),
        'gpuMean': statistics.fmean(gpu) if gpu else float('nan'),
        'gpuMed': statistics.median(gpu) if gpu else float('nan'),
        'gpuN': len(gpu), 'frames': len(fr),
        'draws': statistics.fmean([f['context'].get('acgl2Draws', float('nan')) for f in fr]),
        'glCalls': statistics.fmean([f['context'].get('acgl2GlCalls', float('nan')) for f in fr]),
        'raf': statistics.median([f['cost'].get('rafIntervalMs', float('nan')) for f in fr]),
        'meter': (rec.get('meters') or {}),
    }
    return out


def fmt(m, h, d=2):
    if m != m:
        return 'n/a'
    return f'{m:+.{d}f} +/- {h:.{d}f}' if h == h else f'{m:+.{d}f}'


def run(dirp):
    ab = json.load(open(dirp / 'ablate.json'))
    recs = json.load(open(dirp / 'records.json'))
    # `phases` exists only on a row perf-ablate measured (a refused row has none): take the first row that has them, else the lib's own list.
    first = next((r for r in (ab.get('ablations') or {}).values() if r.get('phases')), None)
    phases = [p for p in first['phases'].keys() if p not in SUBKEYS] if first else list(FRAME_PHASES)
    sl = [(r['step'], slice_stats(r, phases)) for r in recs]
    res = {'label': ab.get('label'), 'scenario': ab.get('scenario'), 'renderer': ab.get('renderer', {}).get('gpu'), 'rows': {}}
    bb = []
    for i in range(1, len(sl)):
        if sl[i][0]['kind'] == 'base' and sl[i - 1][0]['kind'] == 'base':
            bb.append((sl[i - 1][1], sl[i][1]))
    names = sorted({s['ablation'] for s, _ in sl if s['kind'] == 'ablation'})
    for name in names:
        pairs = [(sl[i - 1][1], sl[i][1]) for i in range(1, len(sl)) if sl[i][0]['kind'] == 'ablation' and sl[i][0]['ablation'] == name and sl[i - 1][0]['kind'] == 'base']
        row = ab['ablations'].get(name, {})
        out = {'cycles': len(pairs), 'refused': bool(row.get('refused')), 'reason': row.get('reason') or row.get('control', {}).get('reason'),
               'control': {k: row.get('control', {}).get(k) for k in ('ok', 'reason', 'quantity')}, 'metrics': {}, 'meter': {}}
        if out['refused']:
            res['rows'][name] = out
            continue
        for key in ('cpu', 'acgl2Cpu', 'gpuMean', 'gpuMed', 'draws', 'glCalls', 'raf'):
            d = [b[key] - a[key] for a, b in pairs]  # OFF (b, the ablated arm) minus ON (a, base)
            nb = [y[key] - x[key] for x, y in bb]
            m, h, n = ci(d)
            nm, nh, nn = ci(nb) if len(nb) > 1 else (float('nan'), float('nan'), 0)
            floor = max(h if h == h else 0.0, nh if nh == nh else 0.0)
            out['metrics'][key] = {'offMinusOn': m, 'ci95': h, 'n': n, 'on': statistics.fmean([a[key] for a, _ in pairs]), 'off': statistics.fmean([b[key] for _, b in pairs]),
                                   'baseBaseMean': nm, 'baseBaseCi95': nh, 'baseBaseN': nn, 'significant': bool(n > 1 and h == h and abs(m) > floor)}
        # Pair first, then drop a pair with a missing reading in either arm (a null meter reading must not misalign the arms).
        def mv(rec, k):
            return ((rec.get('meter') or {}).get('cull-rules') or {}).get(k)
        mk = sorted({k for a, b in pairs for rec in (a, b) for k, v in (((rec.get('meter') or {}).get('cull-rules')) or {}).items() if isinstance(v, (int, float))})
        for k in mk:
            both = [(mv(a, k), mv(b, k)) for a, b in pairs]
            both = [(x, y) for x, y in both if isinstance(x, (int, float)) and isinstance(y, (int, float))]
            d = [y - x for x, y in both]
            m, h, n = ci(d) if len(d) > 1 else (float('nan'), float('nan'), 0)
            out['meter'][k] = {'on': statistics.fmean([x for x, _ in both]) if both else None, 'off': statistics.fmean([y for _, y in both]) if both else None, 'offMinusOn': m, 'ci95': h}
        g = out['metrics']['gpuMean']['offMinusOn']
        dr = out['metrics']['draws']['offMinusOn']
        out['gpuPerDrawUs'] = (g / dr * 1000.0) if dr == dr and abs(dr) > 0.5 and g == g else None
        res['rows'][name] = out
    return res


def clean(x):
    """NaN and inf are not JSON: write them as null."""
    if isinstance(x, float) and (x != x or x in (float('inf'), float('-inf'))):
        return None
    if isinstance(x, dict):
        return {k: clean(v) for k, v in x.items()}
    if isinstance(x, list):
        return [clean(v) for v in x]
    return x


def main(argv):
    js = None
    if '--json' in argv:
        i = argv.index('--json')
        js = argv[i + 1]
        argv = argv[:i] + argv[i + 2:]
    allres = []
    for p in argv:
        r = run(Path(p))
        allres.append(r)
        print(f"== {r['label']}  scenario={r['scenario']}  gpu={r['renderer']}")
        for name, o in r['rows'].items():
            print(f"-- {name}  cycles={o['cycles']}  control={o['control']}")
            if o['refused']:
                print(f"   REFUSED ({o['reason']}): no numbers are valid for this row")
                continue
            for k, v in o['metrics'].items():
                bbs = f"  base/base {fmt(v['baseBaseMean'], v['baseBaseCi95'], 3)} (n={v['baseBaseN']})" if v['baseBaseN'] else ''
                print(f"   {k:9s} on={v['on']:.3f} off={v['off']:.3f}  off-on {fmt(v['offMinusOn'], v['ci95'], 3)} (n={v['n']}){' SIG' if v['significant'] else ''}{bbs}")
            if o['gpuPerDrawUs'] is not None:
                print(f"   GPU per draw (off-on gpuMean / off-on draws): {o['gpuPerDrawUs']:.3f} us")
            for k, v in o['meter'].items():
                if v['on'] is None and v['off'] is None:
                    continue
                on = 'n/a' if v['on'] is None else f"{v['on']:.4f}"
                off = 'n/a' if v['off'] is None else f"{v['off']:.4f}"
                print(f"   meter {k}: on={on} off={off}")
    if js:
        json.dump(clean(allres), open(js, 'w'), indent=1, allow_nan=False)


if __name__ == '__main__':
    main(sys.argv[1:])

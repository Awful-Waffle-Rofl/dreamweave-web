/**
 * parallel-probe: open N sessions the way `run-guides --sessions N` does (one browser, one served bundle, a tab and a daemon per account), walk each character
 * around with the agent for a while, and log the process tree's PSS and CPU. For measuring what a parallel run costs; it plays no guide and needs no `/test`.
 *
 *   AC_ACCOUNT, AC_ACCOUNT_2..N (+ AC_PASSWORD[_k], AC_CHARACTER[_k])   the logins, as for run-guides
 *   AC_BRIDGE (ws://...)  the bridge to the game server        AC_DW_FILES_DIR  the client dats (imported once per profile and origin)
 *   AC_BROWSER_PROFILE_DIR  one persistent profile folder
 *   npx tsx tools/playtest/parallel-probe.ts [--sessions 3] [--seconds 300] [--out <dir>] [--sample-s 15] [--viewport WxH] [--render] [--dist <dir>] [--walk]
 *
 * Writes `<out>/samples.jsonl` (the sampler's lines), `<out>/probe.json` (per-session boot seconds, the characters, the totals) and prints the same.
 * Stops adding sessions when MemAvailable would drop under 6000 MB. Exit 0 when every session reached the world and stayed up for the whole window.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { TOOL_BY_NAME } from '../ac-agent/tools.ts';
import { effectiveViewport, parseSessionLogins, parseViewport, sessionProfile } from './parallel.ts';
import { openAllSessions } from './parallel-open.ts';
import { attachBrowserSampling, parseMeminfo, startSampler } from './sampler.ts';
import { playtestUrlParams, SessionResources } from './session.ts';

const argv = process.argv.slice(2);
const flag = (name: string, dflt: string): string => { const i = argv.indexOf(`--${name}`); return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt; };
const n = Number(flag('sessions', '3'));
const seconds = Number(flag('seconds', '300'));
const sampleS = Number(flag('sample-s', '15'));
const walk = argv.includes('--walk');
const out = resolve(flag('out', join('verification', 'playtest', `probe-${new Date().toISOString().replace(/[:.]/g, '-')}`)));
const MIN_AVAILABLE_MB = 6000;

const availableMb = (): number | null => { try { return parseMeminfo(readFileSync('/proc/meminfo', 'utf8')).availableMb; } catch { return null; } };

async function main(): Promise<number> {
  const avail = availableMb();
  if (avail !== null && avail < MIN_AVAILABLE_MB) { console.error(`MemAvailable ${avail} MB is under ${MIN_AVAILABLE_MB} MB: not starting`); return 2; }
  const logins = parseSessionLogins(process.env, n, process.env.AC_CHARACTER ?? null);
  const vp = flag('viewport', '');
  const viewport = effectiveViewport(vp ? parseViewport(vp) : null, n);
  mkdirSync(out, { recursive: true });
  const shared = new SessionResources();
  const sessionRes = logins.map(() => new SessionResources());
  const specs = logins.map((l) => ({ k: l.session, profile: sessionProfile('parallel-probe', l.session, n), login: n > 1 ? l : null }));
  const sampler = startSampler({ file: join(out, 'samples.jsonl'), everyMs: sampleS * 1000 });
  const t0 = Date.now();
  try {
    const all = await openAllSessions({
      specs, character: logins[0].character, attach: undefined, port: 3231, viewport, dist: flag('dist', '') || null, rebuild: false, urlParams: playtestUrlParams(n, process.argv.includes('--render') ? true : null), chatSource: 'daemon', command: '@test', shared, sessionRes,
    });
    if (!all.ok) { console.error(`open failed, exit ${all.exit}`); return all.exit; }
    await attachBrowserSampling(sampler, { tabs: all.sessions.map((s) => ({ session: s.spec.k, page: s.session.page })), attach: undefined });
    const readyS = (Date.now() - t0) / 1000;
    const boots = all.sessions.map((s) => ({ session: s.spec.k, character: s.session.character, bootS: Math.round(s.bootMs / 100) / 10 }));
    console.log(`[probe] ${n} session(s) in the world after ${readyS.toFixed(0)} s: ${boots.map((b) => `s${b.session} ${b.bootS} s (${b.character})`).join(', ')}; MemAvailable ${availableMb()} MB`);
    const end = Date.now() + seconds * 1000;
    const moves: string[] = [];
    for (let leg = 0; Date.now() < end; leg++) {
      if (walk) {
        await Promise.all(all.sessions.map(async (s, i) => {
          const target = (leg + i) % 2 === 0 ? '30m east' : '30m west';
          const o = await TOOL_BY_NAME.get('ac_walk_to')!.run({ target, within: 3, timeout_s: 40, profile: s.spec.profile } as never).catch((e: Error) => ({ text: `ERR ${e.message}` }));
          moves.push(`s${s.spec.k} ${target}: ${String(o.text ?? '').slice(0, 100).replace(/\n/g, ' | ')}`);
        }));
      } else await new Promise((r) => setTimeout(r, 5000));
      const a = availableMb();
      if (a !== null && a < MIN_AVAILABLE_MB) { console.error(`MemAvailable ${a} MB fell under ${MIN_AVAILABLE_MB} MB: stopping early`); break; }
    }
    // Still in the world at the end?
    const alive = await Promise.all(all.sessions.map((s) => s.session.page.evaluate('(() => { const c = window.acDebug && window.acDebug.collisionState && window.acDebug.collisionState(); return !!(c && c.x > 0); })()').catch(() => false)));
    await sampler.stop();
    const samples = sampler.samples();
    const peak = samples.reduce((m, s) => Math.max(m, s.pssMb), 0);
    const steady = samples.filter((s) => s.elapsedS >= readyS + 30 && s.cpuCores !== null);
    const mean = (xs: number[]): number | null => (xs.length ? Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 100) / 100 : null);
    const summary = {
      sessions: n, viewport: viewport ?? 'default', boots, readyS, peakPssMb: peak, steadyPssMb: mean(steady.map((s) => s.pssMb)), steadyCpuCores: mean(steady.map((s) => s.cpuCores!)),
      perSessionPssMb: mean(steady.map((s) => s.pssMb / n)), alive, walks: moves.length, lastRoles: samples[samples.length - 1]?.roles ?? {},
    };
    writeFileSync(join(out, 'probe.json'), JSON.stringify(summary, null, 2) + '\n');
    writeFileSync(join(out, 'moves.txt'), moves.join('\n') + '\n');
    console.log(`[probe] ${JSON.stringify(summary)}`);
    return alive.every(Boolean) ? 0 : 1;
  } finally {
    for (let i = 0; i < specs.length; i++) await sessionRes[i].close(specs[i].profile);
    await shared.closeShared();
  }
}

main().then((c) => process.exit(c), (e) => { console.error(e); process.exit(2); });

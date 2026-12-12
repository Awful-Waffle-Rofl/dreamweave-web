/**
 * tools/acgl2-live-twin.sh (the live acgl2 check, reused by the M1-8 measurement): it parses, stops Vite by PID and never by pattern, bounds
 * its readiness wait, and its default run names a scenario that exists and the acgl2 requirement of the pixel-twin tool.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const SCRIPT = resolve('tools/acgl2-live-twin.sh');
const text = readFileSync(SCRIPT, 'utf8');

describe('tools/acgl2-live-twin.sh', () => {
  it('is valid bash', () => {
    const r = spawnSync('bash', ['-n', SCRIPT], { encoding: 'utf8' });
    expect(r.status, r.stderr).toBe(0);
  });

  it('stops Vite by its PID, never by a pattern, and bounds the readiness wait', () => {
    expect(text).toContain('kill "$VP"');
    expect(text).not.toMatch(/pkill|killall/);
    expect(text).toMatch(/for _ in \$\(seq 1 \d+\)/);
    expect(text).not.toMatch(/while true|until /);
  });

  it('its default run asks for the acgl2 arm on a scenario that has a file, in a runs dir the job can pull', () => {
    expect(text).toContain('--require-acgl2');
    const m = /--scenario (\S+)/.exec(text);
    expect(m).not.toBeNull();
    expect(existsSync(resolve('perf-lab', 'scenarios', `${m![1]}.json`))).toBe(true);
    expect(text).toContain('--runs-dir runs-acgl2');
  });

  it('runs perf-pixel-twin for -- arguments and any other command as given, both with AC_BASE set', () => {
    expect(text).toContain('if [ "${1#--}" != "$1" ]; then set -- npx tsx tools/perf-pixel-twin.ts "$@"; fi');
    expect(text).toContain('AC_BASE="http://localhost:$PORT/" "$@"');
  });

  it('serves the worktree as AC_BASE and reports the tool exit code on its last line', () => {
    expect(text).toContain('AC_BASE="http://localhost:$PORT/"');
    expect(text).toMatch(/echo "LIVE_EXIT=\$rc"\nexit "\$rc"\n$/);
  });
});

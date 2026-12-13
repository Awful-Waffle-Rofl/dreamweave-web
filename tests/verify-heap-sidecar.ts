import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseArgs, outDirProblem, cdpSend } from '../tools/playtest/heap-sidecar.js';

describe('heap-sidecar: arguments, output directory, bounded DevTools calls', () => {
  it('rejects a non-numeric, zero or negative interval (the loop would spin hot on setTimeout(NaN))', () => {
    expect(parseArgs(['--out', 'x', '--every', '15']).everyS).toBe(15);
    for (const bad of ['abc', '0', '-5']) expect(() => parseArgs(['--out', 'x', '--every', bad]), bad).toThrow(/--every/);
    expect(() => parseArgs(['--out', 'x', '--max-min', 'NaN'])).toThrow(/--max-min/);
    expect(() => parseArgs(['--out', 'x', '--profile-every', '0'])).toThrow(/--profile-every/);
    expect(() => parseArgs(['--out', 'x', '--snap', '4,foo'])).toThrow(/--snap/);
    expect(parseArgs(['--out', 'x', '--shot-every', '0']).shotEveryS).toBe(0);
    expect(() => parseArgs(['--out', 'x', '--shot-every', '-1'])).toThrow(/--shot-every/);
  });

  it('refuses an --out inside a git checkout that does not ignore it, allows an ignored one and one outside', () => {
    const repo = mkdtempSync(join(tmpdir(), 'heap-sidecar-repo-'));
    try {
      execFileSync('git', ['init', '-q', repo]);
      writeFileSync(join(repo, '.gitignore'), 'kept/\n');
      const inRepo = outDirProblem('snaps', repo);
      expect(inRepo).not.toBeNull();
      expect(inRepo).toMatch(/does not ignore/);
      expect(outDirProblem(join(repo, 'nested', 'deeper'), tmpdir())).toMatch(/does not ignore/); // an absolute path is judged the same
      expect(outDirProblem('kept/run1', repo)).toBeNull(); // every file the tool writes there is ignored
      expect(outDirProblem(join(tmpdir(), 'heap-sidecar-elsewhere'), repo)).toBeNull(); // outside the checkout
    } finally { rmSync(repo, { recursive: true, force: true }); }
  });

  it('a DevTools call that never answers ends with a timeout instead of hanging the loop', async () => {
    const hung = { send: () => new Promise(() => undefined) } as never;
    await expect(cdpSend(hung, 'Runtime.getHeapUsage', undefined, 20)).rejects.toThrow(/timed out/);
    const ok = { send: async (m: string) => ({ m }) } as never;
    await expect(cdpSend(ok, 'Memory.getDOMCounters')).resolves.toEqual({ m: 'Memory.getDOMCounters' });
  });
});

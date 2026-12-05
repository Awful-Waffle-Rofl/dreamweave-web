/**
 * tools/build-world-map.ts refuses what it must refuse, with no DATs. Each case
 * spawns the real tool and expects exit 2 and the specific message. The --out
 * cases pass a --dats directory that does not exist, so even if the refusal under
 * test were removed the tool could not write anything into the repository.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const REPO = resolve(__dirname, '..');
const TSX = join(REPO, 'node_modules', '.bin', 'tsx');
let tmp: string;

beforeAll(() => { tmp = mkdtempSync(join(tmpdir(), 'wm-tool-test-')); });
afterAll(() => { rmSync(tmp, { recursive: true, force: true }); });

function run(args: string[]): { status: number | null; stderr: string; stdout: string } {
  const r = spawnSync(TSX, [join(REPO, 'tools', 'build-world-map.ts'), ...args], { cwd: REPO, encoding: 'utf8', timeout: 120_000 });
  return { status: r.status, stderr: r.stderr, stdout: r.stdout };
}

describe('tools/build-world-map.ts refusals', () => {
  it('refuses an --out inside the repository, and writes nothing there', () => {
    const out = join(REPO, 'zz-world-map-test-out');
    const r = run(['--dats', join(tmp, 'no-such-dats'), '--out', out]);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('inside a git work tree');
    expect(existsSync(out)).toBe(false);
  }, 130_000);

  it('refuses an --out reached through a symlink into the repository', () => {
    const link = join(tmp, 'link-to-repo');
    symlinkSync(join(REPO, 'tools'), link);
    const r = run(['--dats', join(tmp, 'no-such-dats'), '--out', join(link, 'zz-world-map-test-out')]);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('inside a git work tree');
    expect(existsSync(join(REPO, 'tools', 'zz-world-map-test-out'))).toBe(false);
  }, 130_000);

  it('refuses an --out whose worldmap directory is a symlink', () => {
    const out = join(tmp, 'out-with-link');
    const elsewhere = join(tmp, 'elsewhere');
    mkdirSync(out);
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, join(out, 'worldmap'));
    const r = run(['--dats', join(tmp, 'no-such-dats'), '--out', out]);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('is a symlink');
    expect(existsSync(join(elsewhere, 'v1'))).toBe(false);
  }, 130_000);

  it('refuses DATs that are not the pinned ones', () => {
    const dats = join(tmp, 'fake-dats');
    mkdirSync(dats);
    writeFileSync(join(dats, 'client_cell_1.dat'), 'x');
    writeFileSync(join(dats, 'client_portal.dat'), 'x');
    const out = join(tmp, 'out-fake');
    const r = run(['--dats', dats, '--out', out]);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('is not DAT_PINS');
    expect(existsSync(join(out, 'worldmap'))).toBe(false);
  }, 130_000);
});

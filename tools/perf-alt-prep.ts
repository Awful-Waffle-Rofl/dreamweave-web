/**
 * perf-alt-prep - the prep step of the alt-PC lab (tools/perf-lab-alt.ts): build the synced tree's sha through the lab's build cache, serve it, log the
 * perf account in (the dat import runs on first entry), create the character if the account has none, leave The Loom if a new character starts there,
 * and exit. Everything it needs comes from flags and the environment the alt command sets (AC_ACCOUNT, AC_BRIDGE, AC_ATTACH, AC_DW_FILES_DIR and the
 * browser spelling of it). It holds no password: game-session logs in with AC_PASSWORD when the caller's environment has one, else with the account name.
 *
 *   npx tsx tools/perf-alt-prep.ts --sha <rev> --character <name> --town <town>
 *
 * A new character starts in The Loom (realm 2), where @teleloc is refused: the way out is the Figure of Light, then the object named exactly
 * "DreamWeave", which lands in the training hall. Exit 0 in the world and out of the Loom; non-zero otherwise.
 */
import { spawn } from 'node:child_process';
import { ensureBuild, buildDirOf, DEFAULT_BUILDS_DIR, type Exec } from './lib/build-cache.ts';
import { startStaticServer } from './lib/static-server.ts';
import { closeOwnPageWithBrowser, createCharacterIfNeeded, enterWorld, gameUrl, sessionArgs, withToolDiagnostics } from './lib/game-session.ts';

export const PREP_PORT = 3291;
/** Landblock id (cell >>> 16) of The Loom, where a new character starts. */
export const LOOM_LANDBLOCK = 0x526a;
/** The two objects that lead out of The Loom, in order: found by name, used, then 25 s for the scene to finish. */
export const LOOM_EXIT_NAMES = ['figure of light', '^dreamweave$'] as const;
export const LOOM_STEP_WAIT_MS = 25_000;
export const EXIT_USAGE = 64;

export interface PrepArgs { sha: string; character: string; town: string }

export function parsePrepArgs(argv: string[]): PrepArgs {
  const o: Partial<PrepArgs> = {};
  for (let i = 0; i < argv.length; i += 2) {
    const f = argv[i], v = argv[i + 1];
    if (v === undefined) throw new Error(`${f} needs a value`);
    if (f === '--sha') o.sha = v; else if (f === '--character') o.character = v; else if (f === '--town') o.town = v;
    else throw new Error(`unknown argument ${JSON.stringify(f)}`);
  }
  if (!o.sha || !/^[0-9a-f]{7,64}$/.test(o.sha)) throw new Error('--sha <hex revision> is required');
  if (!o.character) throw new Error('--character <name> is required');
  if (!o.town) throw new Error('--town <town> is required');
  return o as PrepArgs;
}

/** True when a cell id (the 32-bit cell the client reports) is in The Loom's landblock. */
export function inLoom(cellId: number): boolean { return cellId >>> 16 === LOOM_LANDBLOCK; }

const exec: Exec = (cmd, args, o) => new Promise((res, rej) => {
  const c = spawn(cmd, args, { cwd: o.cwd, env: { ...process.env, ...(o.env ?? {}) }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  c.stdout.on('data', (d: Buffer) => { out += d.toString(); });
  c.stderr.on('data', (d: Buffer) => { out += d.toString(); });
  c.once('error', rej);
  c.once('close', (code) => res({ code: code ?? 1, stdout: out }));
});

async function main(argv: string[]): Promise<number> {
  let a: PrepArgs;
  try { a = parsePrepArgs(argv); } catch (e) { console.error(`[prep] ${(e as Error).message}\nusage: perf-alt-prep --sha <rev> --character <name> --town <town>`); return EXIT_USAGE; }
  const t0 = Date.now();
  const b = await ensureBuild(a.sha, { repoRoot: process.cwd(), cacheDir: DEFAULT_BUILDS_DIR, exec, log: (l) => console.log(l), lowPriority: { nice: true, ionice: true } });
  console.log(`[prep] build ${b.sha.slice(0, 9)} cached=${b.cached} ${Math.round((Date.now() - t0) / 1000)} s`);
  const server = await startStaticServer(PREP_PORT, buildDirOf(b.sha));
  const env = { ...process.env, AC_BASE: server.url };
  const url = gameUrl({ role: 'perf', cb: 'altchar', params: withToolDiagnostics(gameUrl({ role: 'perf', cb: 'altchar', params: [], env }), [['debug', '1']]), env });
  console.log(`[prep] account ${process.env.AC_ACCOUNT}, character ${a.character}, town ${a.town}`);
  const t1 = Date.now();
  const { browser, page } = await enterWorld({ url, role: 'perf', cb: 'altchar', needsStaff: true, timing: true, timeoutMs: 1_800_000, onPoll: createCharacterIfNeeded(a.character, { town: a.town }), ...sessionArgs() });
  console.log(`[prep] in world after ${Math.round((Date.now() - t1) / 1000)} s`);
  let code = 0;
  try {
    const where = async (): Promise<string> => String(await page.evaluate(`JSON.stringify(window.acDebug.collisionState())`)).slice(0, 200);
    console.log(`[prep] collisionState ${await where()}`);
    const cell = (await page.evaluate(`window.acDebug.collisionState().cellId`)) as number;
    if (inLoom(cell)) {
      console.log('[prep] character is in the Loom: speaking to the Figure of Light, then using the DreamWeave object');
      for (const part of LOOM_EXIT_NAMES) {
        const pick = await page.evaluate(`(() => { const re = new RegExp(${JSON.stringify(part)}, 'i'); const o = window.acDebug.getObjects().find((x) => re.test(x.name || '')); return o ? o.guid : null; })()`);
        console.log(`[prep] '${part}' picked ${pick}`);
        if (pick) { await page.evaluate(`window.acDebug.useObject(${pick})`); await page.waitForTimeout(LOOM_STEP_WAIT_MS); }
        console.log(`[prep] after '${part}': ${await where()}`);
      }
      for (let i = 0; i < 6; i++) {
        await page.waitForTimeout(5000);
        if (!inLoom((await page.evaluate(`window.acDebug.collisionState().cellId`)) as number)) break;
      }
      const after = (await page.evaluate(`window.acDebug.collisionState().cellId`)) as number;
      if (inLoom(after)) { console.error('[prep] still in the Loom after the exit sequence: the character cannot be used for runs'); code = 2; }
    }
  } finally {
    closeOwnPageWithBrowser(browser, page);
    await browser.close().catch(() => {});
    await server.close();
  }
  console.log(code === 0 ? '[prep] done' : '[prep] failed');
  return code;
}

if (process.argv[1] && /perf-alt-prep\.ts$/.test(process.argv[1])) {
  main(process.argv.slice(2)).then((c) => process.exit(c), (e) => { console.error(e); process.exit(2); });
}

/**
 * Main PC: write pack.json from a folder holding the MySQL tarball, the ACE server tarball and the world dump, and put
 * the pack on the spare PCs (one pinned queue job each; a PC that has it already returns at once).
 *
 *   npx tsx tools/playtest/realm/push-pack.ts --from <folder> [--ace <commit>] [--machines alt,midrange1] [--manifest-only]
 *
 * The queue only syncs git worktrees, so the files are hard-linked into <folder>/stage, a throwaway repository of its
 * own, and that folder is the job's source.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, createReadStream, linkSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { packHash, type Pack, type PackFile } from './lib.ts';
import { HERE, PACK } from './stack.ts';

const arg = (n: string): string | undefined => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : undefined; };

async function fileSha(path: string): Promise<string> {
  const h = createHash('sha256');
  for await (const chunk of createReadStream(path)) h.update(chunk as Buffer);
  return h.digest('hex');
}

function only(dir: string, re: RegExp, what: string): string {
  const found = readdirSync(dir).filter((f) => re.test(f)).sort();
  if (found.length !== 1) throw new Error(`${dir} must hold exactly one ${what} (${re}); found ${found.join(', ') || 'none'}`);
  return found[0];
}

async function main(): Promise<void> {
  const from = arg('from');
  if (!from) throw new Error('--from <pack folder> is required');
  const dir = resolve(from);
  const mysql = only(dir, /^mysql-.*-minimal\.tar\.xz$/, 'MySQL tarball');
  const aceServer = only(dir, /^ace-server-.*\.tar\.xz$/, 'ACE server tarball');
  const worldDump = only(dir, /ace_world.*\.sql\.gz$/, 'world dump');
  const files: PackFile[] = [];
  for (const name of [mysql, aceServer, worldDump]) files.push({ name, sha256: await fileSha(join(dir, name)), size: statSync(join(dir, name)).size });
  const aceCommit = arg('ace') ?? /ace-server-([0-9a-f]+)/.exec(aceServer)?.[1] ?? PACK.aceCommit;
  const pack: Pack = { aceCommit, worldDump, mysql, aceServer, files };
  writeFileSync(join(HERE, 'pack.json'), `${JSON.stringify(pack, null, 1)}\n`);
  const hash = packHash(pack);
  console.log(`pack ${hash}: ${files.map((f) => `${f.name} (${Math.round(f.size / 1e6)} MB)`).join(', ')}; pack.json written`);
  if (process.argv.includes('--manifest-only')) return;

  const stage = join(dir, 'stage');
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(stage);
  for (const f of files) linkSync(join(dir, f.name), join(stage, f.name));
  copyFileSync(join(HERE, 'fill.sh'), join(stage, 'fill.sh'));
  writeFileSync(join(stage, 'SHA256SUMS'), files.map((f) => `${f.sha256}  ${f.name}\n`).join(''));
  const git = spawnSync('git', ['init', '-q', stage], { stdio: 'inherit' });
  if (git.status !== 0) throw new Error('git init of the staging folder failed');

  // One at a time: jobs from one source folder run one after the other anyway.
  for (const machine of (arg('machines') ?? 'alt,midrange1').split(',')) {
    console.log(`filling ${machine}...`);
    // A work job: no game stack (a live job would look for the bridge in the staging folder), and never offloaded to a
    // public runner, which would publish the pack.
    const r = spawnSync('sim', ['submit', '--class', 'work', '--caps', 'node', '--mem', '1', '--no-offload', '--machine', machine,
      '--source', `worktree:${stage}`, '--label', `realm-fill-${machine}`, '--budget', '20m', '--',
      'bash', 'fill.sh', hash, mysql, aceServer, worldDump], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`sim submit for ${machine} failed: ${r.stderr}`);
    console.log(`  job ${r.stdout.trim()} (sim wait ${r.stdout.trim()})`);
  }
}

main().catch((e) => { console.error((e as Error).message); process.exit(1); });

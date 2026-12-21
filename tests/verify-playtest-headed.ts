/**
 * run-guides --headed: the request to the job manager. Fakes only: a fake manager that answers over the real BrowserCtl file protocol in a temp directory, with a simulated clock (no real delay).
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BrowserCtl, ctlEnv, type CtlReply } from '../tools/lib/browser-ctl.ts';
import { headedForRun, HeadedError, requestHeaded, type HeadedDeps } from '../tools/playtest/headed.ts';
import { parseArgs } from '../tools/playtest/run-guides.ts';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

interface Rig { deps: HeadedDeps; dir: string; requests: () => unknown[]; clock: { t: number } }

/** A fake manager: when the tool sleeps (waits for a reply) the manager answers the pending request with `answer`. */
function rig(caps: string, answer: (n: number) => Record<string, unknown>): Rig {
  const dir = mkdtempSync(join(tmpdir(), 'headed-ctl-'));
  dirs.push(dir);
  const env = ctlEnv({ SIM_BROWSER_CTL: dir, SIM_BROWSER_CAPS: caps, SIM_BROWSER_WAIT_S: '30' });
  const clock = { t: 0 };
  const ctl = new BrowserCtl(dir, {
    waitS: env.waitS, now: () => clock.t,
    sleep: async (ms) => {
      clock.t += ms;
      for (const f of readdirSync(dir)) {
        const m = /^request-(\d+)\.json$/.exec(f);
        if (m && !existsSync(join(dir, `reply-${m[1]}.json`))) writeFileSync(join(dir, `reply-${m[1]}.json`), JSON.stringify(answer(Number(m[1]))));
      }
    },
  });
  const requests = (): unknown[] => readdirSync(dir).filter((f) => /^request-\d+\.json$/.test(f)).map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')));
  return { deps: { env, request: (spec) => ctl.request(spec) }, dir, requests, clock };
}

const okReply = (n: number): Record<string, unknown> => ({ v: 1, n, ok: true, launch: { mode: 'headed', dsf: null }, pid: 4242, renderer: 'ANGLE (fake gpu)', flags: [] });

describe('run-guides --headed', () => {
  it('sends exactly one headed request and waits for the reply', async () => {
    const r = rig('headless,headed', okReply);
    const reply: CtlReply = await requestHeaded(r.deps);
    expect(reply.pid).toBe(4242);
    expect(r.requests()).toEqual([{ v: 1, n: 1, launch: { mode: 'headed', dsf: null } }]);
    expect(r.clock.t).toBeGreaterThan(0); // it slept until the reply: it waited, it did not fire and forget
  });

  it('fails with the refusal text when the manager refuses', async () => {
    const r = rig('headless,headed', (n) => ({ v: 1, n, ok: false, refused: 'headed: this job is not exclusive', launch: { mode: 'headless', dsf: null }, pid: 0, renderer: '', flags: [] }));
    const e = await requestHeaded(r.deps).then(() => null, (x: unknown) => x);
    expect(e).toBeInstanceOf(HeadedError);
    expect((e as Error).message).toContain('headed: this job is not exclusive');
    expect((e as Error).message).toContain('--class exclusive');
    expect(r.requests()).toHaveLength(1);
  });

  it('fails before any request when the caps lack headed', async () => {
    const r = rig('headless', okReply);
    const e = await requestHeaded(r.deps).then(() => null, (x: unknown) => x);
    expect(e).toBeInstanceOf(HeadedError);
    expect((e as Error).message).toContain('SIM_BROWSER_CAPS lacks headed');
    expect(r.requests()).toEqual([]);
  });

  it('fails before any request when there is no browser control at all', async () => {
    const deps: HeadedDeps = { env: ctlEnv({}), request: () => { throw new Error('must not be called'); } };
    await expect(requestHeaded(deps)).rejects.toThrow(/SIM_BROWSER_CTL unset/);
  });

  it('a reply that never comes fails (timeout), it does not fall back', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'headed-ctl-'));
    dirs.push(dir);
    const env = ctlEnv({ SIM_BROWSER_CTL: dir, SIM_BROWSER_CAPS: 'headed', SIM_BROWSER_WAIT_S: '5' });
    const clock = { t: 0 };
    const ctl = new BrowserCtl(dir, { waitS: env.waitS, now: () => clock.t, sleep: async (ms) => { clock.t += ms; } });
    await expect(requestHeaded({ env, request: (s) => ctl.request(s) })).rejects.toThrow(/no reply to request 1 within 5 s/);
  });

  it('no flag sends no request and never reads the environment', async () => {
    const r = rig('headless,headed', okReply);
    expect(await headedForRun(false, () => { throw new Error('deps must not be built'); })).toBeNull();
    expect(r.requests()).toEqual([]);
    expect(await headedForRun(true, () => r.deps)).not.toBeNull();
    expect(r.requests()).toHaveLength(1);
  });

  it('the flag is parsed', () => {
    expect(parseArgs(['--playbook', 'p.json', '--all', '--character', 'C', '--headed'], {}).headed).toBe(true);
    expect(parseArgs(['--playbook', 'p.json', '--all', '--character', 'C'], {}).headed).toBe(false);
  });
});

/** B-15: search engines (dreamweave-web #1006). Two plain GETs of each public address; no client, no identifying header. */
import type { CaseContext, HttpAnswer, ReleaseCase } from '../lib.ts';

const PLAY = 'https://play.acdreamweave.com';
const STAGE = 'https://web-stage.acdreamweave.com';

/** Whether a robots.txt answer shuts every crawler out: a `Disallow: /` in a `User-agent: *` group. */
export function disallowsAll(a: HttpAnswer): boolean {
  if (a.status !== 200) return false;
  let star = false;
  let inAgents = false;
  for (const raw of a.body.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '').trim();
    const agent = /^user-agent\s*:\s*(.*)$/i.exec(line);
    if (agent) { star = (inAgents && star) || agent[1]!.trim() === '*'; inAgents = true; continue; }
    if (line === '') continue;
    inAgents = false;
    if (star && /^disallow\s*:\s*\/\s*$/i.test(line)) return true;
  }
  return false;
}

/** Whether a robots.txt answer holds any non-empty `Disallow:` line, in any group: "allows all" has none. */
export const anyDisallow = (a: HttpAnswer): boolean => a.status === 200 && a.body.split(/\r?\n/).some((l) => /^\s*disallow\s*:\s*[^\s#]/i.test(l));

const robotsText = (a: HttpAnswer): string => `status ${a.status}: ${a.body.replace(/\s+/g, ' ').trim().slice(0, 120) || '(empty)'}`;

async function site(ctx: CaseContext, name: string, base: string, open: boolean): Promise<void> {
  let page: HttpAnswer;
  let robots: HttpAnswer;
  try {
    page = await ctx.http(`${base}/`, { method: 'HEAD' });
    robots = await ctx.http(`${base}/robots.txt`);
  } catch (e) {
    ctx.skip(name, `${base} could not be reached: ${(e as Error).message}`);
    return;
  }
  const tag = page.headers['x-robots-tag'];
  const header = `GET ${base}/ status ${page.status}, X-Robots-Tag: ${tag ?? '(absent)'}`;
  if (open) {
    // A redirect or an error is not the page: its headers say nothing about it.
    if (page.status === 200) ctx.check(`${name}: no X-Robots-Tag`, tag === undefined, header);
    else ctx.skip(`${name}: no X-Robots-Tag`, `the page itself was not seen: ${header}`);
    if (robots.status === 200 || robots.status === 404) ctx.check(`${name}: robots.txt allows all`, !anyDisallow(robots), robotsText(robots));
    else ctx.skip(`${name}: robots.txt allows all`, robotsText(robots));
  } else {
    ctx.check(`${name}: noindex`, /noindex/i.test(tag ?? ''), header);
    ctx.check(`${name}: robots.txt disallows all`, disallowsAll(robots), robotsText(robots));
  }
}

export const b15: ReleaseCase = {
  id: 'B-15',
  title: 'Search engines',
  needs: {},
  timeLimitS: 90,
  async run(ctx: CaseContext) {
    await site(ctx, 'play', PLAY, true);
    await site(ctx, 'stage', STAGE, false);
  },
};

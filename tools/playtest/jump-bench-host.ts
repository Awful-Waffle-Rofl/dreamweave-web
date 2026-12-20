/**
 * jump-bench-host: the bench's `BenchHost` over a live page (the agent TEST build: `window.__acAgent` and `window.acDebug`). The page seam is `evaluate`
 * of an expression string only, so a test hands it a fake page and reads back the expressions it was given.
 *
 * Commands go out as chat lines through `acDebug.sendChat` (the path the chat box uses): `__acAgent.say` refuses `@` lines on purpose.
 * `@modifyskill` acts on the LAST APPRAISED creature, so the host appraises the character first, every time.
 */
import type { JumpMode } from '../../packages/renderer/src/agent/jumpCalc.ts';
import type { JumpRecord } from '../../packages/renderer/src/agent/jumpDrive.ts';
import type { BenchBody, BenchHost } from '../../packages/renderer/src/agent/jumpBench.ts';
import { fill, teleportCommand, type BenchConfig } from './jump-bench-lib.ts';

export interface EvalPage { evaluate(expression: string): Promise<unknown> }

export interface HostClock { now(): number; sleep(ms: number): Promise<void>; after(ms: number, fn: () => void): () => void }

const js = (v: unknown): string => JSON.stringify(v);

export function makePageHost(page: EvalPage, cfg: BenchConfig, clock: HostClock): BenchHost {
  const send = async (text: string): Promise<void> => {
    const ok = await page.evaluate(`(() => { const d = window.acDebug; if (!d || typeof d.sendChat !== 'function') return false; d.sendChat(${js(text)}); return true; })()`);
    if (ok !== true) throw new Error('window.acDebug.sendChat is not on this page: the bench needs the agent TEST build (?agent=1&debug=1)');
  };
  return {
    now: () => clock.now(),
    sleep: (ms) => clock.sleep(ms),
    after: (ms, fn) => clock.after(ms, fn),
    // The ground rings (agent/walkRoute.ts bench*): `walkRoute` is on the agent surface, and each call is a no-op when the page's route switch is off.
    rings: {
      async row(source, target, tolM) { await page.evaluate(`window.__acAgent.walkRoute.benchRow(${js(source)}, ${js(target)}, ${js(tolM)})`); },
      async plan(target) { await page.evaluate(`window.__acAgent.walkRoute.benchPlan(${js(target)})`); },
      async landed(at, ok) { await page.evaluate(`window.__acAgent.walkRoute.benchLanded(${js(at)}, ${js(ok)})`); },
      async end() { await page.evaluate('window.__acAgent.walkRoute.benchEnd()'); },
    },

    async jumpSkill() {
      const v = await page.evaluate(`(() => { const a = window.__acAgent; if (!a || typeof a.skills !== 'function') return null; const k = a.skills().find((s) => s.name === 'Jump'); return k ? { base: k.base, current: k.buffed } : null; })()`) as { base?: unknown; current?: unknown } | null;
      return v && typeof v.base === 'number' && typeof v.current === 'number' ? { base: v.base, current: v.current } : null;
    },

    async modifySkill(delta) {
      // The server's command acts on the creature last appraised: appraise yourself first. The page clears its cached appraisal of the guid when it sends
      // the request (main.ts host.appraise: examined.delete) and answers only when the server's NEW reply is in, so ok is a reply that came after this request.
      const ok = await page.evaluate(`(async () => { const a = window.__acAgent; const me = a.self(); if (!me) return 'not in the world'; const r = await a.appraise(me.guid, { quiet: true }); return r && r.ok === true && r.message ? 'ok' : String(r && r.message || 'no reply'); })()`);
      if (ok !== 'ok') throw new Error(`could not appraise the character before @modifyskill: ${String(ok)}`);
      await send(fill(cfg.commands.modifySkill, { delta }));
    },

    async restore() {
      const max = await page.evaluate(`(() => { const s = window.__acAgent.self(); return s ? s.stamina.max : null; })()`);
      await send(cfg.commands.heal);
      if (typeof max === 'number') await send(fill(cfg.commands.stamina, { max }));
    },

    teleportToPad: () => send(teleportCommand(cfg)),

    async face(headingDeg) {
      await page.evaluate(`window.__acAgent.turn(${js(headingDeg)})`);
    },

    async body(): Promise<BenchBody | null> {
      const v = await page.evaluate(`(() => { const a = window.__acAgent, d = window.acDebug; const w = a.where(); if (!w) return null; const c = d && d.collisionState ? d.collisionState() : null; const s = a.self();
        return { x: w.x, y: w.y, z: w.z, headingDeg: w.heading, cell: w.cell >>> 0, onGround: !c || (c.onGround !== false && c.loginComplete !== false), dead: !!(s && s.dead), animAirborne: !!(c && c.animAirborne) }; })()`);
      return v as BenchBody | null;
    },

    async jump(mode: JumpMode, power: number): Promise<JumpRecord> {
      const r = await page.evaluate(`(async () => { const r = await window.__acAgent.jumpDriven({ dir: ${js(mode.dir)}, walk: ${js(mode.pace === 'walk')}, power: ${js(power)} }); return r; })()`) as { ok?: boolean; message?: string; record?: JumpRecord } | null;
      if (!r || !r.record) throw new Error(r?.message ?? 'the page returned no jump record');
      return r.record;
    },

    async abortJump() {
      await page.evaluate('window.__acAgent.stopMoving()');
    },
  };
}

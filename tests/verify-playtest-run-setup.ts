/**
 * tools/playtest/run-setup.ts: the run setup a strict playtest does before its first guide (clear the Training Academy's RecallsDisabled flag, hold the Facility Hub Portal
 * Gem), and ShardControl.admin, the one way the runner sends an ordinary ACE command. Simulated clock, fake chat, fake agent port: no browser, no server, no daemon.
 * The executor half (the gem give reaching a real attempt's setup) is in verify-playtest-strict.ts.
 */
import { describe, expect, it } from 'vitest';
import { applyRunSetup, clearFlagCommand, loadRunSetup, parseRunSetup, RunSetupError, runSetupActions, withRunSetup, type RunSetup, type RunSetupPorts } from '../tools/playtest/run-setup.ts';
import { parseArgs } from '../tools/playtest/run-guides.ts';
import { BufferChatSource, ShardControl } from '../tools/playtest/shard-control.ts';

const CFG: RunSetup = { items: [{ wcid: 49563, name: 'Facility Hub Portal Gem' }], clearFlags: [{ property: 'PropertyBool.RecallsDisabled', id: 107 }] };
const SET_OK = 'Simb Two (0x50000003): PropertyBool.RecallsDisabled = false';

/** A character the fake server answers for: `held` is its pack; `setproperty` the chat line the server prints for @setproperty (null: it prints nothing). */
function rig(o: { held?: number[]; setproperty?: string | null; appraiseOk?: boolean } = {}) {
  const chat = new BufferChatSource();
  const sent: string[] = [];
  const logs: string[] = [];
  const appraised: string[] = [];
  let t = 0;
  const control = new ShardControl({
    chat, seqPrefix: 'g', pollMs: 50, timeoutMs: 1000,
    now: () => t, sleep: async (ms) => { t += ms; },
    send: async (line) => {
      sent.push(line);
      const m = /#(\S+) assert item (\d+)/.exec(line);
      if (m) chat.push(`@@T1 ${m[1]} assert-item ${(o.held ?? []).includes(Number(m[2])) ? 'PASS' : 'FAIL'} have=0`);
      else if (line.startsWith('@setproperty') && o.setproperty !== null) chat.push(o.setproperty ?? SET_OK);
    },
  });
  const ports: RunSetupPorts = {
    control, log: (l) => logs.push(l),
    appraise: async (target) => { appraised.push(target); sent.push(`<appraise ${target}>`); return o.appraiseOk === false ? { ok: false, text: 'no appraisal reply for you' } : { ok: true, text: 'Simb Two' }; },
  };
  return { ports, sent, logs, appraised };
}

describe('the config', () => {
  it('the tracked run-setup.json names the gem and the Academy flag, so the runner holds no literal of its own', () => {
    expect(loadRunSetup()).toEqual({ items: [{ wcid: 49563, name: 'Facility Hub Portal Gem' }], clearFlags: [{ property: 'PropertyBool.RecallsDisabled', id: 107 }] });
  });

  it('rejects a misspelt key, a bad wcid and a flag that is not a PropertyBool, instead of silently doing nothing', () => {
    expect(() => parseRunSetup('{"item":[]}')).toThrow(/unknown key "item"/);
    expect(() => parseRunSetup('{"items":[{"wcid":0}]}')).toThrow(/positive integer wcid/);
    expect(() => parseRunSetup('{"clearFlags":[{"property":"PropertyInt.Level","id":25}]}')).toThrow(/PropertyBool/);
    expect(() => parseRunSetup('{"clearFlags":[{"property":"PropertyBool.X"}]}')).toThrow(/numeric id/);
    expect(() => parseRunSetup('[]')).toThrow(RunSetupError);
    expect(parseRunSetup('{}')).toEqual({ items: [], clearFlags: [] });
  });

  it('the per-attempt actions are give-if-missing for each configured item, and the kit keeps its own', () => {
    expect(runSetupActions(CFG)).toEqual([{ kind: 'shard', verb: 'give 49563', ifMissing: true }]);
    const kit = { extraSetup: [{ kind: 'shard' as const, verb: 'give 307' }], kitEquip: [{ wcid: 307, name: 'Shortbow' }] };
    expect(withRunSetup(kit, CFG)).toEqual({ extraSetup: [{ kind: 'shard', verb: 'give 49563', ifMissing: true }, { kind: 'shard', verb: 'give 307' }], kitEquip: kit.kitEquip });
    expect(withRunSetup(null, CFG)).toEqual({ extraSetup: [{ kind: 'shard', verb: 'give 49563', ifMissing: true }], kitEquip: [] });
    expect(withRunSetup(kit, { items: [], clearFlags: CFG.clearFlags })).toBe(kit);
    expect(withRunSetup(null, { items: [], clearFlags: [] })).toBeNull();
  });
});

describe('ShardControl.admin', () => {
  it('sends the line and returns the server\'s confirmation; chat that was there before the send is never the answer', async () => {
    const chat = new BufferChatSource();
    chat.push(SET_OK); // an older identical line
    let t = 0;
    const sent: string[] = [];
    const c = new ShardControl({ chat, send: async (l) => { sent.push(l); }, now: () => t, sleep: async (ms) => { t += ms; }, timeoutMs: 500, pollMs: 100 });
    const r = await c.admin('@setproperty PropertyBool.RecallsDisabled false', { expect: /\): PropertyBool\.RecallsDisabled = false\s*$/ });
    expect(r.ok).toBe(false); // only the old line was in the chat: no confirmation of THIS send
    expect(r.text).toMatch(/no confirmation .* within 500 ms/);
    expect(sent).toEqual(['@setproperty PropertyBool.RecallsDisabled false']);
  });

  it('a confirmation that arrives after the send is returned, with the daemon log timestamp stripped', async () => {
    const chat = new BufferChatSource();
    const c = new ShardControl({ chat, send: async () => { chat.push(`2026-12-20T10:00:00.000Z ${SET_OK}`); }, now: () => 0, sleep: async () => undefined });
    expect(await c.admin('@setproperty PropertyBool.RecallsDisabled false', { expect: /\): PropertyBool\.RecallsDisabled = false\s*$/ })).toEqual({ ok: true, text: SET_OK });
  });

  it('a server refusal line is reported with its text; a line that is not a command is refused before anything is sent', async () => {
    const chat = new BufferChatSource();
    const sent: string[] = [];
    const c = new ShardControl({ chat, send: async (l) => { sent.push(l); chat.push('GetLastAppraisedObject() - no appraisal target'); }, now: () => 0, sleep: async () => undefined });
    const r = await c.admin('@setproperty PropertyBool.RecallsDisabled false', { expect: /confirmed/, fail: /GetLastAppraisedObject\(\)/ });
    expect(r).toEqual({ ok: false, text: 'the server answered: GetLastAppraisedObject() - no appraisal target' });
    await expect(c.admin('setproperty x', { expect: /./ })).rejects.toThrow(/must start with @/);
    await expect(c.admin('@a\nb', { expect: /./ })).rejects.toThrow(/one line/);
    expect(sent).toHaveLength(1);
  });
});

describe('applyRunSetup', () => {
  it('a character with the flag to clear and no gem: appraises itself, clears the flag with @setproperty, and logs one line per action', async () => {
    const r = rig();
    await applyRunSetup(CFG, r.ports);
    expect(r.sent.filter((l) => !l.includes('assert item'))).toEqual(['<appraise self>', '@setproperty PropertyBool.RecallsDisabled false']);
    expect(r.appraised).toEqual(['self']);
    expect(r.logs).toHaveLength(2);
    expect(r.logs[0]).toMatch(/holds no Facility Hub Portal Gem \(49563\).*gives one/);
    expect(r.logs[1]).toMatch(/cleared PropertyBool\.RecallsDisabled \(id 107\).*RecallsDisabled = false/);
  });

  it('a character that already holds the gem is only logged as holding it; the flag is still cleared (a flag cannot be read, and clearing a clear one is harmless)', async () => {
    const r = rig({ held: [49563] });
    await applyRunSetup(CFG, r.ports);
    expect(r.logs[0]).toMatch(/holds Facility Hub Portal Gem \(49563\); every attempt's setup gives one only when none is held/);
    expect(r.sent).toContain('@setproperty PropertyBool.RecallsDisabled false');
  });

  it('an empty config sends and logs nothing at all', async () => {
    const r = rig();
    await applyRunSetup({ items: [], clearFlags: [] }, r.ports);
    expect(r.sent).toEqual([]);
    expect(r.logs).toEqual([]);
  });

  it('a config with only an item never appraises or sends a command', async () => {
    const r = rig({ held: [49563] });
    await applyRunSetup({ items: CFG.items, clearFlags: [] }, r.ports);
    expect(r.sent.filter((l) => !l.includes('assert item'))).toEqual([]);
  });

  it('a clear the server never confirms fails the setup, with the command in the message', async () => {
    const r = rig({ setproperty: null });
    await expect(applyRunSetup(CFG, r.ports)).rejects.toThrow(/@setproperty PropertyBool\.RecallsDisabled false was not confirmed .*no confirmation/);
  });

  it('a clear the server refuses fails the setup with the server\'s own words', async () => {
    const r = rig({ setproperty: 'Couldn\'t find PropertyBool.RecallsDisabled' });
    await expect(applyRunSetup(CFG, r.ports)).rejects.toThrow(/the server answered: Couldn't find PropertyBool\.RecallsDisabled/);
  });

  it('a confirmation for a DIFFERENT property or value is not a confirmation', async () => {
    for (const line of ['Simb Two (0x50000003): PropertyBool.RecallsDisabled = true', 'Simb Two (0x50000003): PropertyBool.IsAdmin = false']) {
      await expect(applyRunSetup(CFG, rig({ setproperty: line }).ports), line).rejects.toThrow(RunSetupError);
    }
  });

  it('a failed self appraisal fails the setup before any @setproperty is sent; a port with no appraise fails the same way', async () => {
    const r = rig({ appraiseOk: false });
    await expect(applyRunSetup(CFG, r.ports)).rejects.toThrow(/appraising the character failed/);
    expect(r.sent.some((l) => l.startsWith('@setproperty'))).toBe(false);
    const r2 = rig();
    await expect(applyRunSetup(CFG, { ...r2.ports, appraise: undefined })).rejects.toThrow(/no appraise/);
    expect(r2.sent.some((l) => l.startsWith('@setproperty'))).toBe(false);
  });

  it('a pack read that errors fails the setup instead of guessing', async () => {
    const r = rig();
    const bad: RunSetupPorts = { ...r.ports, control: { call: async () => { throw new Error('boom'); }, admin: r.ports.control.admin.bind(r.ports.control) } };
    await expect(applyRunSetup(CFG, bad)).rejects.toThrow(/cannot read the pack .*boom/);
  });

  it('the command text comes from the configured property name, not from a literal', () => {
    expect(clearFlagCommand({ property: 'PropertyBool.SomethingElse', id: 9 }).line).toBe('@setproperty PropertyBool.SomethingElse false');
    expect(clearFlagCommand(CFG.clearFlags[0]).expect.test(SET_OK)).toBe(true);
  });
});

describe('the flags', () => {
  it('--run-setup takes a file, --no-run-setup is a switch, and both default off', () => {
    const base = ['--playbook', 'p.json', '--guide', 'G', '--character', 'A', '--strict'];
    expect(parseArgs(base, {})).toMatchObject({ runSetup: null, noRunSetup: false });
    expect(parseArgs([...base, '--run-setup', 'x.json', '--no-run-setup'], {})).toMatchObject({ runSetup: 'x.json', noRunSetup: true });
  });
});

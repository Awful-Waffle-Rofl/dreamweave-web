/**
 * tools/playtest/run-setup.ts: the run setup a strict playtest does before its first guide (clear the Training Academy's RecallsDisabled flag, hold the Facility Hub Portal
 * Gem), and ShardControl.admin, the one way the runner sends an ordinary ACE command. Simulated clock, fake chat, fake agent port: no browser, no server, no daemon.
 * The executor half (the gem give reaching a real attempt's setup) is in verify-playtest-strict.ts.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildReport, renderSummary } from '../tools/playtest/report.ts';
import { applyRunSetup, clearFlagCommand, loadRunSetup, parseRunSetup, RunSetupError, runSetupActions, withRunSetup, type RunSetup, type RunSetupPorts } from '../tools/playtest/run-setup.ts';
import { parseArgs, prepareRunSetup, readCharacters, UsageError } from '../tools/playtest/run-guides.ts';
import { EXIT } from '../tools/playtest/runner-core.ts';
import { BufferChatSource, ShardControl } from '../tools/playtest/shard-control.ts';

const CFG: RunSetup = { items: [{ wcid: 49563, name: 'Facility Hub Portal Gem' }], clearFlags: [{ property: 'PropertyBool.RecallsDisabled', id: 107 }] };
const SET_OK = 'Simb Two (50000003): PropertyBool.RecallsDisabled = false';
const MONSTER = 'Drudge Slave (7A000123): PropertyBool.RecallsDisabled = false';

/** A character the fake server answers for: `held` is its pack; `setproperty` the chat line the server prints for @setproperty (null: it prints nothing). */
function rig(o: { held?: number[]; setproperty?: string | null | string[]; appraiseOk?: boolean; assertStatus?: string; after?: string } = {}) {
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
      if (m) chat.push(o.assertStatus !== undefined ? `@@T1 ${m[1]} assert-item ${o.assertStatus} loading` : `@@T1 ${m[1]} assert-item ${(o.held ?? []).includes(Number(m[2])) ? 'PASS' : 'FAIL'} have=0`);
      else if (line.startsWith('@setproperty') && o.setproperty !== null) {
        // The server's own answer to this line, unless the test scripts one.
        const own = `Simb Two (50000003): ${line.split(' ')[1]} = ${line.split(' ')[2]}`;
        chat.push(Array.isArray(o.setproperty) ? (o.setproperty.shift() ?? own) : o.setproperty ?? own);
        if (o.after !== undefined) chat.push(o.after); // the audit-channel line the server queues after the player's own reply
      }
    },
  });
  const ports: RunSetupPorts = {
    control, who: 'Simb Two', log: (l) => logs.push(l),
    appraise: async (target) => { appraised.push(target); sent.push(`<appraise ${target}>`); return o.appraiseOk === false ? { ok: false, text: 'no appraisal reply for you' } : { ok: true, text: 'Simb Two' }; },
  };
  return { ports, sent, logs, appraised };
}

describe('the config', () => {
  it('the tracked run-setup.json names the gem, the K\'nath Key and the Academy flag, so the runner holds no literal of its own', () => {
    expect(loadRunSetup()).toEqual({ items: [{ wcid: 49563, name: 'Facility Hub Portal Gem' }, { wcid: 31222, name: 'K\'nath Key' }], clearFlags: [{ property: 'PropertyBool.RecallsDisabled', id: 107 }], money: { wcid: 273, name: 'Pyreal', perBuy: 10500 } });
  });

  it('every attempt is given the K\'nath Key (a 25 percent drop, granted), never the master key nothing in the game gives (597)', () => {
    const gives = runSetupActions(loadRunSetup());
    expect(gives).toContainEqual({ kind: 'shard', verb: 'give 31222', ifMissing: true });
    expect(gives.map((a) => (a.kind === 'shard' ? a.verb : ''))).not.toContain('give 597');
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
    expect(withRunSetup({ ...kit, kitFallback: [{ wcid: 331, name: 'Mace' }] }, CFG)?.kitFallback).toEqual([{ wcid: 331, name: 'Mace' }]);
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

describe('ShardControl.admin cancel', () => {
  it('a cancel that arrives while it waits stops the wait', async () => {
    const chat = new BufferChatSource();
    let t = 0;
    let cancel = false;
    const c = new ShardControl({ chat, send: async () => undefined, now: () => t, sleep: async (ms) => { t += ms; if (t >= 300) cancel = true; }, timeoutMs: 60_000, pollMs: 100 });
    await expect(c.admin('@setproperty PropertyBool.X false', { expect: /./, cancelled: () => cancel })).rejects.toThrow(/cancelled/);
    expect(t).toBeLessThan(1000);
  });
});

describe('clearFlagCommand: a leading + on a character name (admin names print with it)', () => {
  const flag = CFG.clearFlags[0];
  it.each([
    ['+Simb Five', 'Simb Five (50000019): PropertyBool.RecallsDisabled = false'],
    ['+Simb Five', '+Simb Five (50000019): PropertyBool.RecallsDisabled = false'],
    ['Simb Five', 'Simb Five (50000019): PropertyBool.RecallsDisabled = false'],
    ['Simb Five', '+Simb Five (50000019): PropertyBool.RecallsDisabled = false'],
  ])('who %s confirms the line "%s"', (who, line) => {
    expect(clearFlagCommand(flag, who).expect.test(line)).toBe(true);
  });

  it('a + does not let another name through: a different object, or a name that only ends in the character\'s, still fails', () => {
    for (const line of ['Drudge (50000019): PropertyBool.RecallsDisabled = false', '++Simb Five (50000019): PropertyBool.RecallsDisabled = false', 'Not Simb Five (50000019): PropertyBool.RecallsDisabled = false']) {
      expect(clearFlagCommand(flag, '+Simb Five').expect.test(line), line).toBe(false);
    }
  });
});

describe('the server\'s real line format: ObjectGuid prints WITHOUT 0x (ACE ObjectGuid.ToString is Full.ToString("X8"))', () => {
  const flag = CFG.clearFlags[0];
  const REAL = '+Simb Five (50000019): PropertyBool.RecallsDisabled = false'; // copied from the live run 7 ACE log
  const AUDIT = '+Simb Five changed a property for +Simb Five (50000019): PropertyBool.RecallsDisabled = false'; // PlayerManager.BroadcastToAuditChannel, after the player's own reply
  const AUDIT_OTHER = '+Simb Five changed a property for Drudge Slave (7A000123): PropertyBool.RecallsDisabled = false';

  it('the line the live server printed confirms, with and without a leading 0x on the guid', () => {
    const { expect: ok } = clearFlagCommand(flag, '+Simb Five');
    expect(ok.test(REAL)).toBe(true);
    expect(ok.test('+Simb Five (0x50000019): PropertyBool.RecallsDisabled = false')).toBe(true);
    expect(ok.test('+Simb Five (): PropertyBool.RecallsDisabled = false')).toBe(false);
    expect(ok.test('+Simb Five (50000019x): PropertyBool.RecallsDisabled = false')).toBe(false);
  });

  it('a monster\'s line in the real format is still the wrong object', () => {
    const c = clearFlagCommand(flag, '+Simb Five');
    expect(c.expect.test('Drudge Slave (7A000123): PropertyBool.RecallsDisabled = false')).toBe(false);
    expect(c.other.test('Drudge Slave (7A000123): PropertyBool.RecallsDisabled = false')).toBe(true);
  });

  it('the audit-channel line is never a confirmation, for the character or for another object (it starts with the ISSUER\'s name)', () => {
    const c = clearFlagCommand(flag, '+Simb Five');
    expect(c.expect.test(AUDIT)).toBe(false);
    expect(c.expect.test(AUDIT_OTHER)).toBe(false);
    expect(c.other.test(AUDIT_OTHER)).toBe(true); // it names another object: wrong-object evidence, repeated once at most
  });

  it('the player\'s own reply comes first and the audit line after it, so the clear confirms on the first try with no repeat', async () => {
    const r = rig({ setproperty: [REAL], after: AUDIT });
    await applyRunSetup(CFG, { ...r.ports, who: '+Simb Five' });
    expect(r.sent.filter((l) => l.startsWith('@setproperty'))).toHaveLength(1);
    expect(r.logs[r.logs.length - 1]).toContain(REAL);
  });

  it('an audit line for ANOTHER object alone (no reply of the character\'s own) does not confirm; it repeats the pair once and then fails', async () => {
    const r = rig({ setproperty: [AUDIT_OTHER, AUDIT_OTHER] });
    await expect(applyRunSetup(CFG, { ...r.ports, who: '+Simb Five' })).rejects.toThrow(/was not confirmed .*Drudge Slave \(7A000123\)/);
    expect(r.sent.filter((l) => l.startsWith('@setproperty'))).toHaveLength(2);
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
    for (const line of ['Simb Two (50000003): PropertyBool.RecallsDisabled = true', 'Simb Two (50000003): PropertyBool.IsAdmin = false']) {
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

  it('a confirmation that names ANOTHER object (@setproperty acts on the last appraised one) is not a confirmation: a monster\'s line fails the setup', async () => {
    const r = rig({ setproperty: MONSTER });
    await expect(applyRunSetup(CFG, { ...r.ports, who: 'Simb Two' })).rejects.toThrow(/was not confirmed .*Drudge Slave \(7A000123\)/);
    expect(r.sent.filter((l) => l.startsWith('@setproperty'))).toHaveLength(2); // the pair is repeated once, and this rig answers the monster both times
  });

  it('a name that merely CONTAINS the character\'s, or a line that quotes it, does not confirm', async () => {
    for (const line of ['Not Simb Two (50000019): PropertyBool.RecallsDisabled = false', 'Simb Twofold (50000019): PropertyBool.RecallsDisabled = false', 'Simb Two says, "Simb Two (50000019): PropertyBool.RecallsDisabled = false"']) {
      await expect(applyRunSetup(CFG, rig({ setproperty: line }).ports), line).rejects.toThrow(RunSetupError);
    }
    expect(clearFlagCommand(CFG.clearFlags[0], 'Simb Two').expect.test(SET_OK)).toBe(true);
    expect(clearFlagCommand(CFG.clearFlags[0], 'simb two').expect.test(SET_OK)).toBe(true); // the server's case is not a contract
  });

  it('when the target moved between the appraisal and the set, the pair is repeated ONCE: appraise, set, appraise, set, then the character\'s own line confirms', async () => {
    const r = rig({ setproperty: [MONSTER, SET_OK] });
    await applyRunSetup(CFG, r.ports);
    expect(r.sent.filter((l) => !l.includes('assert item'))).toEqual(['<appraise self>', '@setproperty PropertyBool.RecallsDisabled false', '<appraise self>', '@setproperty PropertyBool.RecallsDisabled false']);
    expect(r.logs.some((l) => /reached another object .*Drudge Slave/.test(l))).toBe(true);
    expect(r.logs[r.logs.length - 1]).toMatch(/cleared PropertyBool\.RecallsDisabled/);
  });

  it('a second wrong-object line, or a session that does not know the character\'s name, fails the setup', async () => {
    await expect(applyRunSetup(CFG, rig({ setproperty: [MONSTER, MONSTER] }).ports)).rejects.toThrow(/was not confirmed .*Drudge Slave/);
    const r = rig();
    await expect(applyRunSetup(CFG, { ...r.ports, who: '' })).rejects.toThrow(/does not know the character's name/);
    expect(r.sent.some((l) => l.startsWith('@setproperty'))).toBe(false);
  });

  it('a pack read answered PEND or ERR is a warning, not a failure: the flag is still cleared and the run goes on', async () => {
    for (const assertStatus of ['PEND', 'ERR']) {
      const r = rig({ assertStatus });
      await applyRunSetup(CFG, r.ports);
      expect(r.logs[0], assertStatus).toMatch(new RegExp(`WARNING: could not read whether the character holds Facility Hub Portal Gem \\(49563\\): assert item ${assertStatus}`));
      expect(r.sent, assertStatus).toContain('@setproperty PropertyBool.RecallsDisabled false');
      expect(r.logs[r.logs.length - 1], assertStatus).toMatch(/cleared PropertyBool/);
    }
  });

  it('a pack read that errors fails the setup instead of guessing', async () => {
    const r = rig();
    const bad: RunSetupPorts = { ...r.ports, control: { call: async () => { throw new Error('boom'); }, admin: r.ports.control.admin.bind(r.ports.control) } };
    await expect(applyRunSetup(CFG, bad)).rejects.toThrow(/cannot read the pack .*boom/);
  });

  it('the command text comes from the configured property name, not from a literal', () => {
    expect(clearFlagCommand({ property: 'PropertyBool.SomethingElse', id: 9 }, 'Simb Two').line).toBe('@setproperty PropertyBool.SomethingElse false');
    expect(clearFlagCommand(CFG.clearFlags[0], 'Simb Two').expect.test(SET_OK)).toBe(true);
  });
});

describe('the flags', () => {
  it('--run-setup takes a file, --no-run-setup is a switch, and both default off', () => {
    const base = ['--playbook', 'p.json', '--guide', 'G', '--character', 'A', '--strict'];
    expect(parseArgs(base, {})).toMatchObject({ runSetup: null, noRunSetup: false });
    expect(parseArgs([...base, '--run-setup', 'x.json', '--no-run-setup'], {})).toMatchObject({ runSetup: 'x.json', noRunSetup: true });
  });

  it('--run-setup without --strict is a usage error, so a misspelt file is never silently ignored', () => {
    const plain = ['--playbook', 'p.json', '--guide', 'G', '--character', 'A'];
    expect(() => parseArgs([...plain, '--run-setup', 'x.json'], {})).toThrow(UsageError);
    expect(() => parseArgs([...plain, '--run-setup', 'x.json'], {})).toThrow(/needs --strict/);
    expect(parseArgs([...plain, '--run-setup', 'x.json', '--strict'], {})).toMatchObject({ runSetup: 'x.json' });
  });
});

describe('prepareRunSetup (the wiring main() uses)', () => {
  const kitA = { extraSetup: [{ kind: 'shard' as const, verb: 'give 307' }], kitEquip: [{ wcid: 307, name: 'Shortbow' }] };
  const sessions = (rigs: Array<ReturnType<typeof rig>>, tags: string[] = rigs.map(() => '')) => rigs.map((r, i) => ({ control: r.ports.control, appraise: r.ports.appraise, who: 'Simb Two', tag: tags[i] }));
  const io = () => { const out: string[] = []; const err: string[] = []; return { out, err, io: { log: (l: string) => out.push(l), error: (l: string) => err.push(l) } }; };
  const args = (o: { strict?: boolean; noRunSetup?: boolean; runSetup?: string | null } = {}) => ({ strict: true, noRunSetup: false, runSetup: null, ...o });

  it('a plain (non-strict) run sends nothing, logs nothing and returns the kits as they were, even with a config named', async () => {
    const r = rig();
    const o = io();
    const out = await prepareRunSetup(args({ strict: false, runSetup: 'x.json' }), sessions([r]), [kitA], o.io, () => CFG);
    expect(out).toEqual({ kits: [kitA] });
    expect(r.sent).toEqual([]);
    expect(o.out).toEqual([]);
  });

  it('--no-run-setup leaves the kits and the file\'s flags alone, and still protects the character', async () => {
    const r = rig();
    const o = io();
    expect(await prepareRunSetup(args({ noRunSetup: true }), sessions([r]), [kitA, null], o.io, () => CFG)).toEqual({ kits: [kitA, null] });
    expect(r.sent).toEqual(['<appraise self>', '@setproperty PropertyBool.Attackable false']);
    expect(o.out.some((l) => l.includes('cleared PropertyBool.Attackable (id 19)'))).toBe(true);
  });

  it('a strict run makes the character untargetable; --attackable sets it targetable instead', async () => {
    const r = rig();
    await prepareRunSetup(args(), sessions([r]), [null], io().io, () => CFG);
    expect(r.sent).toContain('@setproperty PropertyBool.Attackable false');
    const on = rig();
    const o = io();
    await prepareRunSetup({ ...args(), attackable: true }, sessions([on]), [null], o.io, () => CFG);
    expect(on.sent).toContain('@setproperty PropertyBool.Attackable true');
    expect(on.sent).not.toContain('@setproperty PropertyBool.Attackable false');
    expect(o.out.some((l) => l.includes('set PropertyBool.Attackable'))).toBe(true);
  });

  it('--attackable is a switch, off by default, and only for a strict run', () => {
    const base = ['--playbook', 'p.json', '--guide', 'G', '--character', 'A'];
    expect(parseArgs([...base, '--strict'], {})).toMatchObject({ attackable: false });
    expect(parseArgs([...base, '--strict', '--attackable'], {})).toMatchObject({ attackable: true });
    expect(() => parseArgs([...base, '--attackable'], {})).toThrow(/needs --strict/);
  });

  it('the summary says the character was protected', () => {
    const header = { runId: 'r', label: 'l', startedAt: 's', guidesSha: null, playbookSha: 'p', clientSha: 'c', character: 'A', strict: true, protection: 'protected' as const };
    expect(renderSummary(buildReport(header, [], null, []))).toContain('- character protection: protected, monsters did not target it (PropertyBool.Attackable false)');
  });

  it('a strict run clears the flag of every session and adds the gem give to every kit, a session with no kit included; the input is not changed', async () => {
    const r1 = rig();
    const r2 = rig({ held: [49563] });
    const o = io();
    const kits = [kitA, null];
    const out = await prepareRunSetup(args(), sessions([r1, r2], ['[s1]', '[s2]']), kits, o.io, () => CFG);
    expect(out).toEqual({ kits: [
      { extraSetup: [{ kind: 'shard', verb: 'give 49563', ifMissing: true }, { kind: 'shard', verb: 'give 307' }], kitEquip: kitA.kitEquip },
      { extraSetup: [{ kind: 'shard', verb: 'give 49563', ifMissing: true }], kitEquip: [] },
    ] });
    expect(kits).toEqual([kitA, null]);
    for (const r of [r1, r2]) expect(r.sent).toContain('@setproperty PropertyBool.RecallsDisabled false');
    expect(o.out.some((l) => l.startsWith('[s1] [run] setup: cleared'))).toBe(true);
    expect(o.out.some((l) => l.startsWith('[s2] [run] setup: cleared'))).toBe(true);
  });

  it('the default config is the tracked run-setup.json', async () => {
    const r = rig();
    const out = await prepareRunSetup(args(), sessions([r]), [null], io().io);
    expect(out).toEqual({ kits: [{ extraSetup: [{ kind: 'shard', verb: 'give 49563', ifMissing: true }, { kind: 'shard', verb: 'give 31222', ifMissing: true }], kitEquip: [], purse: { wcid: 273, name: 'Pyreal', perBuy: 10500 } }] });
  });

  it('a clear the server did not confirm returns exit 2 with the session tag and the reason, and no kit', async () => {
    const r = rig({ setproperty: MONSTER });
    const o = io();
    const out = await prepareRunSetup(args(), sessions([r], ['[s1]']), [null], o.io, () => CFG);
    expect(out).toEqual({ exit: EXIT.SETUP });
    expect(EXIT.SETUP).toBe(2);
    expect(o.err).toHaveLength(1);
    expect(o.err[0]).toMatch(/^\[s1\] run setup failed: .*was not confirmed/);
  });

  it('a config that does not load returns exit 2 before any command is sent', async () => {
    const r = rig();
    const o = io();
    const out = await prepareRunSetup(args({ runSetup: 'missing.json' }), sessions([r]), [null], o.io, () => { throw new RunSetupError('cannot read the run setup missing.json'); });
    expect(out).toEqual({ exit: EXIT.SETUP });
    expect(o.err).toEqual(['cannot read the run setup missing.json']);
    expect(r.sent).toEqual([]);
  });
});

describe('god mode (`@god`), sent for every strict run', () => {
  /** A session whose shard chat answers `@god` with `answer`; its sheet shows the god level only after a success line, and after `staleReads` more reads. */
  const session = (o: { answer?: string; who?: string; tag?: string; godLevel?: number; staleReads?: number } = {}) => {
    const chat = new BufferChatSource();
    const events: string[] = [];
    let t = 0;
    let god = false;
    let stale = o.staleReads ?? 0;
    const answer = o.answer ?? 'You are now a god!!!';
    const control = new ShardControl({
      chat, now: () => t, sleep: async (ms) => { t += ms; }, timeoutMs: 500, pollMs: 100,
      send: async (line) => { events.push(line); if (answer !== '') chat.push(answer); god = /god!!!|already a god/.test(answer); },
    });
    const who = o.who ?? 'Simb Two';
    const agent = { characterSheet: async () => { events.push('sheet'); const seen = god && stale-- <= 0; return `${who}  level ${seen ? o.godLevel ?? 999 : 9}  Aluvian`; } };
    return { control, agent, who, tag: o.tag ?? '', events };
  };
  const io = () => { const out: string[] = []; const err: string[] = []; return { out, err, io: { log: (l: string) => out.push(l), error: (l: string) => err.push(l) } }; };
  const noSleep = async (): Promise<void> => undefined;

  it.each(['You are now a god!!!', 'You are already a god.'])('sends `@god` before the sheet is read, and what follows sees level 999 (%s)', async (answer) => {
    const s = session({ answer });
    const o = io();
    const got = await readCharacters(true, [s], o.io, noSleep);
    expect(s.events).toEqual(['@god', 'sheet']);
    expect(got).toEqual({ sheets: [{ sheet: 'Simb Two  level 999  Aluvian' }] });
    expect(o.out).toContain('[run] setup: god mode: ' + answer);
    expect(o.out).toContain('[run] character: Simb Two (level 999), god mode');
    expect(o.err).toEqual([]);
  });

  it.each(['Error saving player. Godmode not available.', 'Godmode is not available at this time.'])('a failure line is a setup failure with the server\'s words: %s', async (answer) => {
    const s = session({ answer });
    const o = io();
    expect(await readCharacters(true, [s], o.io, noSleep)).toEqual({ exit: EXIT.SETUP });
    expect(o.err.join('\n')).toContain(`the server answered: ${answer}`);
    expect(s.events).toEqual(['@god']);
  });

  it('no answer is a setup failure, and another player\'s words are no answer', async () => {
    const s = session({ answer: 'Someone says, "You are now a god!!!"' });
    const o = io();
    expect(await readCharacters(true, [s], o.io, noSleep)).toEqual({ exit: EXIT.SETUP });
    expect(o.err.join('\n')).toMatch(/@god was not confirmed: no confirmation of "@god"/);
  });

  it('a sheet that lags is read again until it shows level 999; one that never does is a setup failure', async () => {
    const lag = session({ staleReads: 2 });
    expect(await readCharacters(true, [lag], io().io, noSleep)).toEqual({ sheets: [{ sheet: 'Simb Two  level 999  Aluvian' }] });
    expect(lag.events).toEqual(['@god', 'sheet', 'sheet', 'sheet']);
    const o = io();
    expect(await readCharacters(true, [session({ godLevel: 275 })], o.io, noSleep)).toEqual({ exit: EXIT.SETUP });
    expect(o.err.join('\n')).toContain('the page does not show level 999: level 275');
  });

  it('every session is made a god: a new session sends its own `@god`', async () => {
    const a = session({ tag: '[s1]' });
    const b = session({ tag: '[s2]', who: 'Simb Three', answer: 'You are already a god.' });
    const o = io();
    await readCharacters(true, [a, b], o.io, noSleep);
    expect(a.events).toEqual(['@god', 'sheet']);
    expect(b.events).toEqual(['@god', 'sheet']);
    expect(o.out).toContain('[s2] [run] character: Simb Three (level 999), god mode');
  });

  it('a run that is not strict sends nothing and reads the sheet once', async () => {
    const s = session();
    const o = io();
    expect(await readCharacters(false, [s], o.io, noSleep)).toEqual({ sheets: [{ sheet: 'Simb Two  level 9  Aluvian' }] });
    expect(s.events).toEqual(['sheet']);
    expect(o.out).toEqual([]);
  });

  it('main() makes the characters gods before it chooses the kit, sets the run up or gives anything, and marks the report', () => {
    const src = readFileSync(new URL('../tools/playtest/run-guides.ts', import.meta.url), 'utf8');
    const main = src.slice(src.indexOf('async function main()'));
    const at = (text: string): number => { const i = main.indexOf(text); expect(i, text).toBeGreaterThanOrEqual(0); return i; };
    const god = at('await readCharacters(args.strict,');
    expect(at('senderProblem')).toBeLessThan(god);
    expect(god).toBeLessThan(at('if (args.strict) header.godMode = true;'));
    expect(god).toBeLessThan(at('decideKit(sheetReads[i]'));
    expect(god).toBeLessThan(at('await prepareRunSetup(args,'));
    expect(main).not.toContain('readSheetWithin(');
  });

  it('the summary says god mode', () => {
    const header = { runId: 'r', label: 'l', startedAt: 's', guidesSha: null, playbookSha: 'p', clientSha: 'c', character: 'A', characterLevel: 999, strict: true, godMode: true };
    const text = renderSummary(buildReport(header, [], null, [])).join('\n');
    expect(text).toContain('- character: A (level 999)');
    expect(text).toContain('- god mode: every run character was a god');
    expect(renderSummary(buildReport({ ...header, godMode: false }, [], null, [])).join('\n')).not.toContain('god mode');
  });
});

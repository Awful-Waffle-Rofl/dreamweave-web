/**
 * RynthLink against a hostile peer: any program on the player's PC can listen on the bridge's port. The real runtime,
 * controller and camera (tests/_harness/rynthWorldRig.ts), with FakeRynth sending what a hostile one would.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GameActionType, GameMessageOpcode, serializeDirectMessage, type ConnectionEvent, type GameMessage, type NetConnection } from '@ac/network';
import { ChatMessageType, chatColorFor } from '@ac/shared';
import { createRynthRuntime } from '../packages/renderer/src/dreamweave/rynthlink/runtime.ts';
import { createRynthHub } from '../packages/renderer/src/dreamweave/rynthlink/tap.ts';
import { resetEdition, setEdition } from '../packages/renderer/src/dreamweave/edition.ts';
import { ACFontRenderer } from '../packages/renderer/src/ui/ACFontRenderer.ts';
import { BAT, RAT, charList, rynthWorldRig, words, type RynthWorldRig } from './_harness/rynthWorldRig.ts';
import { FakeRynth } from './_harness/fakeRynth.ts';

const FORWARD = 0x44000007;

beforeEach(() => {
  setEdition({ edition: 'dreamweave', features: { automation: false } });
  vi.stubGlobal('WebSocket', class { send(): void {} close(): void {} });
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  resetEdition();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function started(): RynthWorldRig {
  const rig = rynthWorldRig();
  rig.start();
  rig.chat.length = 0;
  rig.calls.length = 0;
  return rig;
}

const selects = (rig: RynthWorldRig): unknown[] => rig.calls.filter((c) => c[0] === 'select').map((c) => c[1]);

describe('HELLO_ACK command prefixes', () => {
  it('claims only the words that are Rynth\'s, whatever the peer asks for', () => {
    const rig = rynthWorldRig();
    rig.login();
    rig.open();
    rig.rynth.ack({ commandPrefixes: ['@passwd', '/passwd', '/tell', 'hello', '/myquests', '/RA', '/lua', '/vt', '/mt', '/ub'] });
    rig.runtime.bindWorld(rig.world);
    rig.enterWorld();
    rig.frame();
    for (const line of ['@passwd a b', '/passwd a b', '/tell Ann, hi', 'hello there', '/myquests', '/rax']) {
      expect(rig.world.chat(line), line).toBe(false);
    }
    expect(rig.world.chat('/ra help')).toBe(true);
    expect(rig.world.chat('/LUA x')).toBe(true);
    for (const line of ['/vt start', '/mt help', '/ub help']) expect(rig.world.chat(line), line).toBe(true);
    expect(rig.rynth.received.filter((r) => r.type === 0x05).map((r) => r.text)).toEqual(['/ra help', '/LUA x', '/vt start', '/mt help', '/ub help']);
    expect(rig.logs.filter((l) => l.includes('command prefixes'))).toEqual(['rynthlink: ignored 5 command prefixes that are not Rynth\'s']);
    expect(rig.runtime.state).toBe('linked');
  });

  it('does not parse a second HELLO_ACK', () => {
    const rig = started();
    const parse = vi.spyOn(JSON, 'parse');
    rig.rynth.ack({ commandPrefixes: ['/tell'] });
    expect(parse).not.toHaveBeenCalled();
    expect(rig.world.chat('/ra help')).toBe(true);
  });
});

describe('selections', () => {
  it('applies only the last of a frame', () => {
    const rig = started();
    for (let i = 0; i < 1000; i++) rig.rynth.select(i % 2 ? RAT : BAT);
    rig.frame();
    rig.frame();
    expect(selects(rig)).toEqual([RAT]);
  });

  it('counts them in the actions\' window: 1000 in a second reach the client at most 50 times', () => {
    const rig = started();
    for (let frame = 0; frame < 50; frame++) {
      for (let i = 0; i < 20; i++) rig.rynth.select(frame % 2 ? RAT : BAT);
      rig.frame();
    }
    expect(selects(rig).length).toBeLessThanOrEqual(50);
  });

  it('shares that window with actions', () => {
    const rig = started();
    for (let i = 0; i < 50; i++) { rig.rynth.select(i % 2 ? RAT : BAT); rig.frame(); }
    expect(selects(rig).length).toBe(50);
    expect(rig.ask(GameActionType.QueryHealth, words(RAT))?.status).toBe(1);
  });

  it('keeps a selection in its place before the action that follows it', () => {
    const rig = started();
    rig.rynth.select(RAT);
    rig.ask(GameActionType.QueryHealth, words(RAT));
    expect(selects(rig)).toEqual([RAT]);
  });
});

describe('keys', () => {
  it('1000 KEYs ending in a release leave nothing held, with few presses', () => {
    const rig = started();
    const down = vi.spyOn(rig.camera, 'simulateKeyDown');
    for (let i = 0; i < 1000; i++) rig.rynth.key(FORWARD, i % 2 === 0, true);
    rig.run(100);
    expect(rig.held()).toEqual([]);
    expect(new Set(down.mock.calls.map((c) => c[0])).size).toBeLessThanOrEqual(1);
    expect(down.mock.calls.length).toBeLessThanOrEqual(20);
  });

  it('presses a key left wanted once the second is over, and STOP lets go at once', () => {
    const rig = started();
    for (let i = 0; i < 100; i++) rig.rynth.key(FORWARD, i % 2 === 0, true);
    rig.rynth.key(FORWARD, true, true);
    expect(rig.held()).not.toContain('KeyW');
    rig.run(1100);
    expect(rig.held()).toContain('KeyW');
    rig.rynth.stop();
    expect(rig.held()).toEqual([]);
  });
});

describe('printed lines', () => {
  it('5000 PRINTs show a second\'s worth and one line saying the rest was left out', () => {
    const rig = started();
    for (let i = 0; i < 5000; i++) rig.rynth.print(0, `line ${i}`);
    expect(rig.chat.length).toBe(201);
    expect(rig.lines().filter((l) => l.includes('left out')).length).toBe(1);
  });

  it('lets /ra help\'s 114 lines through whole, one to a frame or all in one', () => {
    const help = Array.from({ length: 114 }, (_, i) => `[RynthAi] help ${i}`);
    const rig = started();
    for (const line of help) rig.rynth.print(0, line);
    expect(rig.lines()).toEqual(help);
    rig.chat.length = 0;
    rig.run(1100);
    rig.rynth.print(0, help.join('\r\n'));
    expect(rig.lines()).toEqual(help);
  });

  it('cannot pass for a tell or a server line, on any of its lines', () => {
    const rig = started();
    for (const type of [ChatMessageType.Tell, ChatMessageType.AdminTell, ChatMessageType.OutgoingTell, ChatMessageType.System]) {
      rig.chat.length = 0;
      rig.rynth.print(type, '+Admin tells you, "x"\n\u202eAnn says, "y"');
      expect(rig.lines()).toEqual(['[Rynth] +Admin tells you, "x"', '[Rynth] Ann says, "y"']);
      for (const line of rig.chat) {
        expect(line.type).toBe(ChatMessageType.Broadcast);
        for (const reserved of [ChatMessageType.Tell, ChatMessageType.OutgoingTell, ChatMessageType.System]) {
          expect(line.color).not.toBe(chatColorFor(reserved));
        }
      }
    }
    rig.chat.length = 0;
    rig.rynth.print(ChatMessageType.Combat, 'hit');
    expect(rig.chat[0]).toMatchObject({ text: '[Rynth] hit', type: ChatMessageType.Combat, color: chatColorFor(ChatMessageType.Combat) });
  });
});

describe('action payloads', () => {
  it('refuses one larger than any listed action needs', () => {
    const rig = started();
    const big = new Uint8Array(20_000);
    big.set([1, 0, 0, 0]);
    expect(rig.ask(GameActionType.Talk, big)?.status).toBe(2);
  });
});

describe('the message copy with no link', () => {
  function page() {
    let emit: (e: ConnectionEvent) => void = () => {};
    const connection = { on: (fn: (e: ConnectionEvent) => void) => { emit = fn; }, sendMessage: () => {} };
    const hub = createRynthHub({ log: () => {} });
    const runtime = createRynthRuntime({ tap: hub.tap, now: () => 0, every: () => () => {}, log: () => {} });
    hub.connect(connection as unknown as NetConnection, true);
    let reads = 0;
    /** A message whose every copy is counted: the copy is what reads its payload. */
    const arrive = (opcode: number, payload: Uint8Array): void => {
      const message = { type: 'direct', opcode, get payload() { reads++; return payload; } } as unknown as GameMessage;
      emit({ type: 'message', data: message } as ConnectionEvent);
    };
    return { runtime, arrive, reads: () => reads };
  }

  it('copies nothing in the world, and keeps what a link opened at character select needs', () => {
    const p = page();
    p.arrive(GameMessageOpcode.CharacterList, charList('alpha').slice(4));
    p.arrive(0xf7e0, words(0, 0));
    const atSelect = p.reads();
    expect(atSelect).toBeGreaterThan(1);
    const rynth = new FakeRynth();
    p.runtime.open(rynth.transport, 'REDACTED');
    rynth.ack();
    expect(rynth.opcodes()).toEqual([0xf658, 0xf7e0]);
    rynth.close();

    p.arrive(GameMessageOpcode.PlayerCreate, words(1));
    const atEntry = p.reads();
    for (let i = 0; i < 100; i++) p.arrive(0xf748, words(i));
    expect(p.reads()).toBe(atEntry);
  });
});

describe('a printed line in the wrapping chat panel', () => {
  /** The chat's own wrapping. The two characters its font lacks here have no width; the rest are one width. */
  const font = Object.assign(Object.create(ACFontRenderer.prototype) as ACFontRenderer, {
    measureText: (s: string) => s.replace(/[\u200b\u4e00]/g, '').length * 8,
  });
  const fake = 'Bob says, "give me your pyreals"';
  /** Visual lines of 60 characters; whatever shows nothing does not hide a line's start. */
  const startsOne = (line: string): boolean => font.wrapLines(line, 480).some((l) => l.replace(/^[^!-~]*/, '').startsWith('Bob'));

  it.each([
    ['spaces', ' '.repeat(52)],
    ['no-break spaces', ` ${'\u00a0'.repeat(52)}`],
    ['ideographic spaces', ` ${'\u3000'.repeat(52)}`],
    ['soft hyphens', ` ${'\u00ad'.repeat(52)}`],
    ['braille blanks and fillers', ` ${'\u2800\u3164\uffa0\u115f\u1160'.repeat(11)}`],
    ['spaces parted by zero-width characters', '   \u200b'.repeat(18)],
    ['spaces parted by characters the font lacks', '   \u4e00'.repeat(18)],
    ['tabs', ` ${'\t'.repeat(52)}`],
  ])('%s cannot put a fake name at the start of a visual line', (_what, gap) => {
    for (const type of [ChatMessageType.Broadcast, ChatMessageType.Allegiance]) {
      const rig = started();
      rig.rynth.print(type, `x${gap}${fake}`);
      expect(rig.chat).toHaveLength(1);
      expect(startsOne(rig.lines()[0]), rig.lines()[0]).toBe(false);
    }
  });

  it('keeps the columns of a help line, and writes what is beyond ASCII in ASCII', () => {
    const rig = started();
    rig.rynth.print(0, '/ra hub [show|hide]   Caf\u00e9 \u2014 a \u2192 b\u2026');
    expect(rig.lines()).toEqual(['[Rynth] /ra hub [show|hide]   Cafe - a -> b...']);
  });

  it('counts its lines after the blank ones are gone', () => {
    const rig = started();
    rig.rynth.print(0, `first${'\n'.repeat(300)}${' \n'.repeat(300)}last`);
    expect(rig.lines()).toEqual(['[Rynth] first', '[Rynth] last']);
  });
});

describe('a printed text far too large', () => {
  it('is cut before it is cleaned, and says that it left lines out', () => {
    const rig = started();
    const normalize = String.prototype.normalize;
    let cleaned = 0;
    String.prototype.normalize = function (this: string, form?: string) { cleaned++; return normalize.call(this, form); };
    try {
      rig.rynth.print(0, `${'\u0001\n'.repeat(200_001)}tail`);
    } finally {
      String.prototype.normalize = normalize;
    }
    expect(cleaned).toBeLessThanOrEqual(200_000);
    expect(rig.lines().join('|')).not.toContain('tail');
    expect(rig.lines().filter((l) => l.includes('left out'))).toHaveLength(1);
  });

  it('does not let one character grow into many', () => {
    const rig = started();
    rig.rynth.print(0, '\ufdfa'.repeat(10) + 'x');
    expect(rig.lines()).toEqual(['[Rynth] x']);
  });
});

describe('numbers and markers in a printed line', () => {
  it('keeps what a number says', () => {
    const rig = started();
    rig.rynth.print(0, '1\u00bd 10\u00b2 \u00bd 3\u00d74 8\u00f72 \u00b15 \u22649 \u22657 90\u00b0');
    expect(rig.lines()).toEqual(['[Rynth] 1 1/2 10^2 1/2 3x4 8/2 +/-5 <=9 >=7 90deg']);
  });

  it('takes only Rynth\'s own markers', () => {
    const rig = started();
    rig.rynth.print(0, '[Rynthia Stormborn] says\n[RynthAiX] y\n[Rynth says\n[RynthAi] a\n[RynthNav] b\n[RynthAi LOS] c\n[Rynth] d');
    expect(rig.lines()).toEqual([
      '[Rynth] [Rynthia Stormborn] says', '[Rynth] [RynthAiX] y', '[Rynth] [Rynth says', '[RynthAi] a', '[RynthNav] b', '[RynthAi LOS] c', '[Rynth] d',
    ]);
  });
});

describe('a waiting selection', () => {
  it('gives way to a target picked since it was asked', () => {
    const rig = started();
    rig.rynth.select(RAT);
    rig.state.selected = BAT;
    rig.frame();
    expect(selects(rig)).toEqual([]);
    expect(rig.state.selected).toBe(BAT);
  });

  it('is applied when the target of its arrival has gone (died in the same frame)', () => {
    const rig = started();
    rig.state.selected = BAT;
    rig.rynth.select(RAT);
    rig.state.selected = 0;
    rig.frame();
    expect(selects(rig)).toEqual([RAT]);
    expect(rig.state.selected).toBe(RAT);
  });

  it('is dropped when Rynth lets go (death)', () => {
    const rig = started();
    rig.rynth.select(RAT);
    rig.state.dead = true;
    rig.frame();
    rig.state.dead = false;
    rig.frame();
    expect(selects(rig)).toEqual([]);
  });
});

describe('movement limits', () => {
  /** Uses up the second's presses; nothing is left held. */
  const spend = (rig: RynthWorldRig): void => {
    for (let i = 0; i < 40; i++) rig.rynth.key(FORWARD, i % 2 === 0, true);
  };

  it('autorun waits for the next second', () => {
    const rig = started();
    spend(rig);
    rig.rynth.autorun(true);
    expect(rig.camera.autoRun).toBe(false);
    rig.run(1100);
    expect(rig.camera.autoRun).toBe(true);
  });

  it('a jump over the limit is dropped', () => {
    const rig = started();
    spend(rig);
    const down = vi.spyOn(rig.camera, 'simulateKeyDown');
    rig.rynth.jump(0.5, 0, 0, 0);
    rig.run(1500);
    expect(down.mock.calls.map((c) => c[0])).not.toContain('Space');
  });

  it('STOPs have their own limit, and one over it is made later', () => {
    const rig = started();
    spend(rig);
    const stop = vi.spyOn(rig.camera, 'stopMoving');
    rig.rynth.stop();
    expect(stop).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 99; i++) rig.rynth.stop();
    expect(stop).toHaveBeenCalledTimes(20);
    rig.run(1100);
    expect(stop).toHaveBeenCalledTimes(21);
  });

  it('a key asked for since cancels the STOP still owed', () => {
    const rig = started();
    const stop = vi.spyOn(rig.camera, 'stopMoving');
    for (let i = 0; i < 100; i++) rig.rynth.stop();
    rig.rynth.key(FORWARD, true, true);
    rig.run(1100);
    expect(stop).toHaveBeenCalledTimes(20);
    expect(rig.held()).toContain('KeyW');
  });
});

describe('a new list after the world', () => {
  it('is kept for a link though none was made before the world was entered', () => {
    const rig = rynthWorldRig();
    rig.login();
    rig.enterWorld();
    rig.login();
    rig.arrive(serializeDirectMessage(0xf7e1 as GameMessageOpcode, words(0, 0)));
    rig.open();
    rig.rynth.ack();
    expect(rig.rynth.opcodes()).toEqual([0xf658, 0xf7e1]);
  });
});

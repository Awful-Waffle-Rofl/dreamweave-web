/**
 * Release check B-16's pure half (tools/playtest/release/window-layout.ts): the desktop blob it writes, the comparison that must be
 * able to fail, the stored record and the rules a measured window has to meet.
 */
import { describe, expect, it } from 'vitest';
import { BinaryReader } from '../packages/network/src/MessageSerializer.ts';
import { parseGameplayOptions } from '../packages/network/src/PlayerModuleOptions.ts';
import { boxProblem, desktopBlob, desktopDiffs, DESKTOP, desktopTitle, fitProblem, flushProblem, fromHex, parseRecord, realmProblem, toHex, UNDRAWN_ID } from '../tools/playtest/release/window-layout.ts';
import { WEB_LAYOUT_WINDOW_IDS } from '../packages/renderer/src/dreamweave/ui/snap/webRects.ts';

describe('the desktop blob', () => {
  it('parses back to every window given, in the order the retail client loads, padded to four bytes', () => {
    const blob = desktopBlob();
    expect(blob.length % 4).toBe(0);
    const parsed = parseGameplayOptions(new BinaryReader(blob))!;
    expect(parsed.needsRepair).toBeUndefined();
    expect(Object.fromEntries(parsed.chatWindows)).toEqual(DESKTOP);
    expect(desktopDiffs(fromHex(toHex(blob)))).toEqual([]);
  });

  it('holds one window the web client does not draw', () => {
    expect(WEB_LAYOUT_WINDOW_IDS).not.toContain(UNDRAWN_ID);
    expect(DESKTOP[UNDRAWN_ID]).toBeDefined();
  });

  it('names one changed value, a lost window and a new one', () => {
    const blob = desktopBlob();
    expect(desktopDiffs(blob, { ...DESKTOP, 9: { ...DESKTOP[9]!, h: 999 } })).toEqual(['window 9 h: expected 999, stored 1000']);
    const without = { ...DESKTOP };
    delete without[UNDRAWN_ID];
    expect(desktopDiffs(blob, without)).toHaveLength(5);
    expect(desktopDiffs(desktopBlob(without))).toContain(`window ${UNDRAWN_ID} x: expected 123, stored undefined`);
  });

  it('says so when the column holds no blob', () => {
    expect(desktopDiffs(new Uint8Array([1, 2, 3]))).toEqual(['the stored blob does not parse']);
  });
});

describe('the stored record', () => {
  it('is read only as v2', () => {
    expect(parseRecord('{"v":2,"windows":{},"rects":{"9":{"h":680}}}')?.rects['9']).toEqual({ h: 680 });
    expect(parseRecord('{"v":1,"windows":{}}')).toBeNull();
    expect(parseRecord('not json')).toBeNull();
    expect(parseRecord(null)).toBeNull();
    expect(parseRecord('{"v":2,"windows":null,"rects":null}')).toBeNull();
  });
});

describe('a saved chat name', () => {
  it('is read from the blob by window id', () => {
    const named = desktopBlob({ ...DESKTOP, 5: { title: 'B16 tab' } });
    expect(desktopTitle(named, 5)).toBe('B16 tab');
    expect(desktopTitle(named, 2)).toBeUndefined();
    expect(desktopTitle(new Uint8Array([1, 2, 3]), 5)).toBeUndefined();
  });
});

describe('the realm the case may write to', () => {
  const shell = '/c/run/1/mysql.sh', info = '/c/run/1/realm.json', bridge = 'ws://127.0.0.1:5001';
  const env = { AC_REALM_MYSQL: shell, AC_REALM_INFO: info, AC_BRIDGE: bridge, AC_REALM_CONTROL: 'http://127.0.0.1:5002/s/1' };
  const script = "#!/bin/sh\nexec env LD_LIBRARY_PATH='/l' '/c/pack/mysql' --no-defaults --protocol=SOCKET --socket='/c/run/1/m.sock' -u root \"$@\"\n";
  const files = (sh = script, named = { mysqlShell: shell, bridge }) => (p: string) => (p === info ? JSON.stringify({ servers: [named] }) : sh);

  it('is the one whose info file names the shell and the bridge', () => {
    expect(realmProblem(env, files())).toBeNull();
  });
  it('is refused for anything else, without reading a database', () => {
    expect(realmProblem({}, files())).toMatch(/only inside the private realm/);
    expect(realmProblem({ ...env, AC_REALM_MYSQL: 'mysql' }, files())).toMatch(/not the one in the realm run folder/);
    expect(realmProblem({ ...env, AC_REALM_MYSQL: '/bin/false' }, files())).toMatch(/not the one in the realm run folder/);
    expect(realmProblem(env, files(script, { mysqlShell: '/c/run/2/mysql.sh', bridge }))).toMatch(/does not name/);
    expect(realmProblem(env, files(script, { mysqlShell: shell, bridge: 'ws://127.0.0.1:9090' }))).toMatch(/does not name/);
    expect(realmProblem(env, files('#!/bin/sh\nexec mysql -h 10.0.0.1 "$@"\n'))).toMatch(/not bound to a local socket/);
    expect(realmProblem({ ...env, AC_REALM_CONTROL: 'http://example.invalid/s/1' }, files())).toMatch(/not on this machine/);
  });
});

describe('measured windows', () => {
  const page = { w: 1500, h: 800 };
  it('passes a window inside the page and no taller than 95% of it', () => {
    expect(fitProblem({ x: 1190, y: 0, w: 310, h: 760 }, page)).toBeNull();
  });
  it('fails the desktop height, an edge off the page, a window with no size and a hidden one', () => {
    expect(fitProblem({ x: 1190, y: 0, w: 310, h: 1000 }, page)).toBe('bottom 1000 > 800, height 1000 > 760 (95% of 800)');
    expect(fitProblem({ x: -20, y: 10, w: 100, h: 100 }, page)).toBe('left -20 < 0');
    expect(fitProblem({ x: 1450, y: 10, w: 100, h: 100 }, page)).toBe('right 1550 > 1500');
    expect(fitProblem({ x: 0, y: 0, w: 0, h: 0 }, page)).toMatch(/not laid out/);
    expect(fitProblem(null, page)).toBe('not shown');
  });
  it('judges a dock edge within a pixel', () => {
    const box = { x: 1190, y: 0, w: 310, h: 500 };
    expect(flushProblem(box, 'right', 1500)).toBeNull();
    expect(flushProblem(box, 'right', 1501)).toBeNull();
    expect(flushProblem(box, 'right', 1900)).toBe('right edge at 1500, not 1900');
    expect(flushProblem(box, 'bottom', 500)).toBeNull();
    expect(flushProblem(null, 'top', 0)).toBe('not shown');
    expect(flushProblem(box, 'left', 1190)).toBeNull();
    expect(flushProblem(box, 'left', 0)).toBe('left edge at 1190, not 0');
    expect(flushProblem({ ...box, y: 40 }, 'top', 40)).toBeNull();
    expect(flushProblem({ ...box, y: 40 }, 'top', 0)).toBe('top edge at 40, not 0');
  });
  it('compares only the values asked for', () => {
    expect(boxProblem({ x: 300.4, y: 20, w: 460, h: 690 }, { x: 300, w: 460 })).toBeNull();
    expect(boxProblem({ x: 300, y: 20, w: 310, h: 400 }, { w: 460, h: 690 })).toBe('w 310, not 460, h 400, not 690');
  });
});

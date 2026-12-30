/**
 * In-memory stand-in for rynth-host, for the RynthLink tests. No sockets.
 *
 * It decodes the client's frames and builds Rynth's with its own DataView code and its own type numbers,
 * written from the protocol table and never taken from rynthlink/frames.ts, so a shared mistake shows.
 */
import type { LinkTransport } from '../../packages/renderer/src/dreamweave/rynthlink/transport.js';

export interface Received {
  type: number;
  body: Uint8Array;
  /** HELLO's JSON. */
  json?: unknown;
  /** COMMAND's line. */
  text?: string;
  /** POSE cell, SELECTION object, OWN_ACTION action type, ACTION_RESULT id, SERVER_MESSAGE opcode. */
  id?: number;
  /** SERVER_TIME. */
  time?: number;
  /** POSE x y z qw qx qy qz. */
  floats?: number[];
  onGround?: number;
  status?: number;
  code?: number;
  payload?: Uint8Array;
}

function decode(type: number, body: Uint8Array): Received {
  const copy = new Uint8Array(body);
  const v = new DataView(copy.buffer);
  const r: Received = { type, body: copy };
  const utf8 = (): string => new TextDecoder().decode(copy);
  if (type === 0x01) r.json = JSON.parse(utf8());
  else if (type === 0x02) r.id = v.getUint32(0, true);
  else if (type === 0x03) {
    r.id = v.getUint32(0, true);
    r.floats = [4, 8, 12, 16, 20, 24, 28].map((o) => v.getFloat32(o, true));
    r.onGround = v.getUint8(32);
  } else if (type === 0x04) r.time = v.getFloat64(0, true);
  else if (type === 0x05) r.text = utf8();
  else if (type === 0x06) { r.id = v.getUint32(0, true); r.payload = copy.slice(4); }
  else if (type === 0x07) r.id = v.getUint32(0, true);
  else if (type === 0x0c) { r.id = v.getUint32(0, true); r.status = v.getUint8(4); r.code = v.getUint32(5, true); }
  return r;
}

/** A little-endian body from `[kind, value]` fields. */
function pack(...fields: Array<['u8' | 'u32' | 'f32', number] | Uint8Array>): Uint8Array {
  const out: number[] = [];
  for (const f of fields) {
    if (f instanceof Uint8Array) { for (const b of f) out.push(b); continue; }
    const [kind, value] = f;
    const buf = new ArrayBuffer(kind === 'u8' ? 1 : 4);
    const v = new DataView(buf);
    if (kind === 'u8') v.setUint8(0, value);
    else if (kind === 'u32') v.setUint32(0, value, true);
    else v.setFloat32(0, value, true);
    out.push(...new Uint8Array(buf));
  }
  return Uint8Array.from(out);
}

/** One shape of a DRAW3D: its kind (1 line, 2 ring, 3 triangle), its colour 0xAARRGGBB and its floats. */
export type FakeShape = readonly [kind: number, argb: number, ...floats: number[]];
type Xyz = readonly [number, number, number];
export const lineShape = (argb: number, a: Xyz, b: Xyz, thickness: number): FakeShape => [1, argb, ...a, ...b, thickness];
export const ringShape = (argb: number, c: Xyz, radius: number, thickness: number, height: number): FakeShape => [2, argb, ...c, radius, thickness, height];
export const triangleShape = (argb: number, a: Xyz, b: Xyz, c: Xyz): FakeShape => [3, argb, ...a, ...b, ...c];

/** A DRAW3D body, from SPEC.md: u32 landblock, u32 count, then per shape u8 kind, u32 colour and f32s. */
export function draw3dBody(landblock: number, shapes: readonly FakeShape[], count = shapes.length): Uint8Array {
  const out = new Uint8Array(8 + shapes.reduce((n, s) => n + 5 + 4 * (s.length - 2), 0));
  const v = new DataView(out.buffer);
  v.setUint32(0, landblock, true);
  v.setUint32(4, count, true);
  let at = 8;
  for (const [kind, argb, ...floats] of shapes) {
    v.setUint8(at, kind);
    v.setUint32(at + 1, argb, true);
    at += 5;
    for (const f of floats) { v.setFloat32(at, f, true); at += 4; }
  }
  return out;
}

export class FakeRynth {
  readonly received: Received[] = [];
  /** send() returns false while set. */
  failSends = false;
  bufferedBytes = 0;
  /** While set, each accepted frame adds its size to bufferedBytes, as a socket that has drained nothing. */
  countBuffered = false;
  /** The client called transport.close(). */
  closed = false;
  readonly transport: LinkTransport;
  /** Runs inside send(), after a frame is accepted: what a transport can do synchronously. */
  onSent: ((type: number) => void) | null = null;
  /** Runs inside send(), before it returns false. */
  onRefused: (() => void) | null = null;

  constructor() {
    const host = this;
    this.transport = {
      send(type: number, body: Uint8Array): boolean {
        if (host.failSends || host.closed) { host.onRefused?.(); return false; }
        host.received.push(decode(type, body));
        if (host.countBuffered) host.bufferedBytes += body.length + 1;
        host.onSent?.(type);
        return true;
      },
      close(): void { host.closed = true; },
      get bufferedBytes(): number { return host.bufferedBytes; },
      onFrame: null,
      onClose: null,
    };
  }

  /** The types received, in order. */
  types(): number[] { return this.received.map((r) => r.type); }
  /** The opcodes of the SERVER_MESSAGE frames received, in order. */
  opcodes(): number[] { return this.received.filter((r) => r.type === 0x02).map((r) => r.id as number); }

  frame(type: number, body: Uint8Array = new Uint8Array(0)): void { this.transport.onFrame?.(type, body); }

  /** HELLO_ACK; `over` replaces keys, a string replaces the whole body. */
  ack(over: Record<string, unknown> | string = {}): void {
    const json = typeof over === 'string'
      ? over
      : JSON.stringify({ protocol: 1, commandPrefixes: ['/ra', '/rynth'], features: ['action_results'], ...over });
    this.frame(0x81, new TextEncoder().encode(json));
  }

  sendAction(type: number, payload: Uint8Array, id?: number): void {
    if (id === undefined) this.frame(0x82, pack(['u32', type], payload));
    else this.frame(0x84, pack(['u32', id], ['u32', type], payload));
  }
  print(chatType: number, text: string): void { this.frame(0x83, pack(['u32', chatType], new TextEncoder().encode(text))); }
  key(motion: number, down: boolean, run: boolean): void {
    this.frame(0x90, pack(['u32', motion], ['u8', down ? 1 : 0], ['u8', run ? 1 : 0]));
  }
  autorun(on: boolean): void { this.frame(0x91, pack(['u8', on ? 1 : 0])); }
  stop(): void { this.frame(0x92); }
  face(degrees: number): void { this.frame(0x93, pack(['f32', degrees])); }
  jump(extent: number, vx: number, vy: number, vz: number): void {
    this.frame(0x94, pack(['f32', extent], ['f32', vx], ['f32', vy], ['f32', vz]));
  }
  select(objectId: number): void { this.frame(0xa0, pack(['u32', objectId])); }
  draw3d(landblock: number, shapes: readonly FakeShape[]): void { this.frame(0xc0, draw3dBody(landblock, shapes)); }
  /** The CAMERAs received: u32 landblock, 16 x f32 by row, f32 width, f32 height. */
  cameras(): Array<{ landblock: number; m: number[]; width: number; height: number; bytes: number }> {
    return this.received.filter((r) => r.type === 0x0d).map((r) => {
      const v = new DataView(r.body.buffer, r.body.byteOffset, r.body.byteLength);
      return {
        landblock: v.getUint32(0, true), m: Array.from({ length: 16 }, (_, i) => v.getFloat32(4 + 4 * i, true)),
        width: v.getFloat32(68, true), height: v.getFloat32(72, true), bytes: r.body.length,
      };
    });
  }

  /** Rynth closes the connection. */
  close(why = 'closed'): void { this.closed = true; this.transport.onClose?.(why); }
}

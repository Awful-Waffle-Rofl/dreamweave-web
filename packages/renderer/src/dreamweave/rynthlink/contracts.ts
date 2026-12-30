/**
 * RynthLink client: the shapes its parts share (docs/superpowers/specs/2026-12-21-rynthlink-phase1-design.md).
 * Frame numbers are the RynthLink protocol's, version 1.
 */
export const FRAME = {
  hello: 0x01, serverMessage: 0x02, pose: 0x03, serverTime: 0x04, command: 0x05, ownAction: 0x06, selection: 0x07,
  actionResult: 0x0c, helloAck: 0x81, sendAction: 0x82, print: 0x83, sendActionTracked: 0x84, key: 0x90, autorun: 0x91,
  stop: 0x92, face: 0x93, jump: 0x94, select: 0xa0, uiTexture: 0xb0, uiFrame: 0xb1, draw3d: 0xc0,
} as const;
export const MAX_FRAME_BYTES = 16 * 1024 * 1024; // type byte and body
export const RESULT = { accepted: 0, busy: 1, refused: 2, failed: 3 } as const;
export type ResultStatus = (typeof RESULT)[keyof typeof RESULT];
export interface ActionOutcome { status: ResultStatus; code: number }
export const ERR_TOO_BUSY = 0x1d;
export type GateState = 'open' | 'wait' | 'thread' | 'offline';
export interface Pose { cell: number; x: number; y: number; z: number; qw: number; qx: number; qy: number; qz: number; onGround: boolean }
export interface TapSink {
  /** Asked before a message is copied: false and it is neither copied nor handed over. */
  wants?(opcode: number): boolean;
  serverMessage(bytes: Uint8Array): void;
  serverTime(ticks: number, atMs: number): void;
  ownAction(type: number, payload: Uint8Array): void;
  sessionEnded(): void;
}
export interface RynthTap {
  attach(sink: TapSink): void;
  detach(): void;
  asRynth<T>(fn: () => T): { value: T; sent: number[] };
}
export type RynthFrame =
  | { kind: 'helloAck'; protocol: number; commandPrefixes: string[]; features: string[] }
  | { kind: 'sendAction'; id: number | null; type: number; payload: Uint8Array }
  | { kind: 'print'; chatType: number; text: string }
  | { kind: 'key'; motion: number; down: boolean; run: boolean }
  | { kind: 'autorun'; on: boolean }
  | { kind: 'stop' }
  | { kind: 'face'; degrees: number }
  | { kind: 'jump'; extent: number; vx: number; vy: number; vz: number }
  | { kind: 'select'; objectId: number }
  /** Rynth's own windows, read by windows/rynthPanels.ts. */
  | { kind: 'ui'; type: number; body: Uint8Array }
  /** The shapes Rynth's plugins draw in the world, read by route/rynthShapes.ts. */
  | { kind: 'draw3d'; body: Uint8Array }
  | { kind: 'unknown'; type: number }
  | { kind: 'malformed'; type: number; id: number | null };

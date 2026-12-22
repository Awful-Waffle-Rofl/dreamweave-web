# RynthLink client Phase 1 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan
> task-by-task. Each task below is one pull request.

**Goal:** the client half of RynthLink inside DreamWeave Web, everything except the socket, pairing and Settings row.

**Architecture:** new code under `packages/renderer/src/dreamweave/rynthlink/`, reached from `main.ts` through small
guarded hooks. Rynth's requests run through the client's existing `AgentHost` operations. An in-memory transport
stands in for `rynth-host` in tests.

**Tech stack:** TypeScript, vitest, the repo's `tests/_harness`.

**Spec:** `docs/superpowers/specs/2026-12-21-rynthlink-phase1-design.md`. Read it first; this plan only adds
decisions the spec leaves open.

## Global Constraints

- Read `CLAUDE.md`, `tests/CLAUDE.md` and `packages/renderer/CLAUDE.md` before writing.
- All logic under `DW/rynthlink/`; upstream files (`main.ts` included) get the smallest possible hook.
- Rynth is switched by `rynthLinkAllowed()` in `edition.ts`, a code constant: true only in the agent test build until
  PR 7. Never a config value, never `isDreamWeave()` alone.
- Inside a Thread, Rynth controls nothing.
- No test reads `packages/**` source text (`tests/verify-test-suite-hygiene.ts`). No `Math.random`, comments included.
  No real delays: inject the clock.
- ASCII hyphens only. The repo is public: no home paths, private addresses, emails or credentials.
- Test files are named `tests/verify-dreamweave-rynthlink-<part>.ts`.
- `npx tsc -p tsconfig.json --noEmit` passes before every commit.

## Review Focus

1. A server chat line carrying the website sign-in code: it must never reach the transport, linked or buffered (PR 3).
2. The player presses the key Rynth is already holding, then lets go: the character stops when the player expects (PR 5).
3. Rynth asks for the same attack every tick while a swing is pending: accepted, one request sent (PR 4).
4. The player teleports with Rynth's keys down: nothing is held on arrival, and Rynth's later frames work (PR 5).
5. The account changes in the same tab while linked: the link closes, no message of the new account is sent (PR 1).

---

### Task P1: protocol, session, stand-in host

**Files:** create `DW/rynthlink/contracts.ts`, `frames.ts`, `transport.ts`, `session.ts`, `tests/_harness/fakeRynth.ts`,
`tests/verify-dreamweave-rynthlink-frames.ts`, `tests/verify-dreamweave-rynthlink-session.ts`. No upstream file changes.

**Produces** (frozen: P3, P4 and P5 build on these in parallel). `contracts.ts`:

```ts
export const FRAME = {
  hello: 0x01, serverMessage: 0x02, pose: 0x03, serverTime: 0x04, command: 0x05, ownAction: 0x06, selection: 0x07,
  actionResult: 0x0c, helloAck: 0x81, sendAction: 0x82, print: 0x83, sendActionTracked: 0x84, key: 0x90, autorun: 0x91,
  stop: 0x92, face: 0x93, jump: 0x94, select: 0xa0,
} as const;
export const MAX_FRAME_BYTES = 16 * 1024 * 1024; // type byte and body
export const RESULT = { accepted: 0, busy: 1, refused: 2, failed: 3 } as const;
export type ResultStatus = (typeof RESULT)[keyof typeof RESULT];
export interface ActionOutcome { status: ResultStatus; code: number }
export const ERR_TOO_BUSY = 0x1d;
export type GateState = 'open' | 'wait' | 'thread' | 'offline';
export interface Pose { cell: number; x: number; y: number; z: number; qw: number; qx: number; qy: number; qz: number; onGround: boolean }
export interface TapSink {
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
  | { kind: 'unknown'; type: number }
  | { kind: 'malformed'; type: number; id: number | null };
```

`transport.ts`: `LinkTransport` and `LinkPairing` exactly as in the spec. `frames.ts`:

```ts
export function encodeHello(h: { token: string; client: string; account: string; capabilities: readonly string[] }): Uint8Array;
export function encodePose(p: Pose): Uint8Array;          // 33 bytes
export function encodeServerTime(t: number): Uint8Array;  // f64
export function encodeCommand(line: string): Uint8Array;  // UTF-8
export function encodeOwnAction(type: number, payload: Uint8Array): Uint8Array;
export function encodeSelection(objectId: number): Uint8Array;
export function encodeActionResult(id: number, o: ActionOutcome): Uint8Array; // 9 bytes
export function decodeRynthFrame(type: number, body: Uint8Array): RynthFrame; // never throws
```

`session.ts`:

```ts
export type LinkState = 'idle' | 'waiting' | 'handshake' | 'linked';
export type CloseReason = 'late' | 'overflow' | 'timeout' | 'bad-ack' | 'protocol' | 'account-changed' | 'backpressure' | 'remote' | 'local';
export interface LinkSessionDeps {
  now(): number;                                   // ms
  client: string;
  capabilities: readonly string[];
  accountOf(bytes: Uint8Array): string | null;     // a CharacterList (opcode first); null: unreadable
  onFrame(f: RynthFrame): void;                    // linked only; never helloAck or unknown
  onState(s: LinkState, why: CloseReason | null): void;
  log(line: string): void;
}
export class LinkSession {
  constructor(deps: LinkSessionDeps);
  readonly state: LinkState;
  readonly commandPrefixes: readonly string[];     // [] unless linked
  readonly tracksResults: boolean;                 // features has 'action_results'
  open(transport: LinkTransport, token: string): void;
  close(): void;                                   // reason 'local'
  enteredWorld(): void;
  serverMessage(bytes: Uint8Array): void;
  serverTime(ticks: number): void;
  sessionEnded(): void;
  command(line: string): boolean;
  pose(p: Pose): boolean;
  selection(objectId: number): boolean;
  ownAction(type: number, payload: Uint8Array): boolean;
  actionResult(id: number, o: ActionOutcome): boolean;
  tick(): void;                                    // drives the 15 s timeout
}
```

**Decisions:**

- Capabilities are passed in, not fixed here; HELLO has no `datDir` and no `plugins` key.
- States: `idle` (no transport), `waiting` (transport, no account yet), `handshake` (HELLO sent), `linked`.
- Messages from the last CharacterList (opcode `0xF658`), or from the start of the session before the first one, are
  kept for the next link, at most 256 KiB, linked or not, and sent on the next `open()`. Past that, or at
  `enteredWorld()`, they are dropped and the session is late. `open()` while late closes the transport with `late`.
  A new CharacterList starts a new record and so ends the lateness.
- The session reads the account from every CharacterList with `accountOf`, before that message is kept or sent.
  `session.ts` exports `accountFromCharacterList` for it. Names compare case-insensitively. Another account than the
  open link's closes it with `account-changed` first. Null keeps the current account and is logged once.
- From `sessionEnded()` to the next CharacterList the account is unknown: nothing is sent on an open link (messages are
  held, within the accept caps; client frames return false) and `open()` waits instead of sending HELLO. That list then
  releases what is held, or closes the link. Before the first `sessionEnded()` none of this applies.
- If that first list is unreadable, the account is forgotten and a link that sent HELLO closes with `account-changed`.
  A waiting link keeps waiting.
- The latest ServerName (`0xF7E1`) is remembered until `sessionEnded()` and sent after the list on `open()` when the
  kept messages hold none.
- From `open()` to HELLO_ACK, at most 4 MiB, 8,000 messages and 15 s from `open()`; past one: `overflow` or `timeout`.
- On HELLO_ACK: `onState('linked')`, then the latest SERVER_TIME plus the seconds since it arrived, then the held messages in order, then live traffic.
- `protocol` other than 1: `protocol`. A HELLO_ACK that is not the documented JSON: `bad-ack`.
- `bufferedBytes` over 8 MiB: `backpressure`. `send` returning false with no more than that waiting, or the
  transport's own `onClose`: `remote`.
- A close changes nothing that is kept: a link lost at character select gets the list again, one lost in the world is
  late.
- `sessionEnded()` keeps a linked transport open and clears what is held and kept, the server time and the lateness.
- Frames other than HELLO_ACK that arrive before it are ignored. `malformed` ones reach `onFrame` (P6 answers refused).
- `decodeRynthFrame` ignores extra trailing bytes; short bodies and non-finite numbers are `malformed`; `print` text is
  decoded as UTF-8 with replacement; `extent` is clamped to 0..1.
- `fakeRynth.ts` decodes client frames with its own `DataView` code, not with `frames.ts`, so a shared mistake shows.
  It exposes `transport`, `received`, `ack(over?)`, one send method per Rynth frame, `close()`, `failSends` and
  `bufferedBytes`.

**Tests that must exist:** every encoder against bytes written out by hand from the protocol table; every decoder,
its short-body case and its NaN case; HELLO waits for the account; order across the ACK; each cap at the limit and one
past it; late, then a new CharacterList, then a successful link; account change, also as the first message after a
session end; link, drop, link again at character select; a flush of just under 4 MiB; session end while linked;
timeout with an injected clock.

### Task P2: the agent host without auto-play

**Files:** modify `packages/renderer/src/main.ts` (`startAgentImplCore`), `scene/CameraController.ts`
(`isCodeHeldElsewhere` becomes public); `tests/verify-*.ts` that cover them.

**Produces:** `ensureAgentHost()` in the scope of `startAgentImplCore`, memoized, returning `{ agentHost, examined,
agentCellGraph, agentCellGraphReady, carried, agentItemRecord }`. It builds no `AgentApi` and no routine engine.

**Decisions:** the body from `const examined` to the end of the `agentHost` literal moves, at its current indentation,
into a sibling function, so the diff is a function header, a `return`, a memo and a destructure. Nothing else moves. A
second call returns the same object. Auto-play and the test agent behave exactly as before.

**Checks:** existing agent and auto-play tests; `tests/verify-orphan-imports-dropped.ts`; then live check C2 (one Auto
Fight and one Patrol run), owned by the orchestrator.

### Task P3: message copy and the switch

**Files:** create `DW/rynthlink/tap.ts`, `tests/verify-dreamweave-rynthlink-tap.ts`; modify `DW/edition.ts`
(`rynthLinkAllowed(build = DW_AGENT_BUILD)`), `DW/automationEntry.ts` (`guardRynthLink<T>(make: () => T): T | null`),
`DW/frontdoor/doorSession.ts:128`, `main.ts:9313`, `tests/verify-dreamweave-edition.ts`.

**Produces:** `tapConnection(c: NetConnection): NetConnection` (returns `c` untouched when the switch is off) and
one page-level `rynthTap: RynthTap`, which follows the newest tapped connection. The tap registers its listener at
creation, so it sees every event first.

**Decisions:** as in the spec's "Copying server messages" and "The player's own actions". Both filters live in the
tap, so no later code can see a `[WEB] ` line. Excluded own actions: `0xF61B`, `0xF61C`, `0xF61E`, `0xF661`, `0xF752`,
`0xF753`, `0xF7C9`, `0x00A1`, `0x01E9`. Every reported action has an empty payload: only the type is ever sent.

### Task P4: actions

**Files:** create `DW/rynthlink/actions.ts`, `tests/verify-dreamweave-rynthlink-actions.ts`.

**Produces:** `createActions(deps: ActionDeps): { run(type: number, payload: Uint8Array): ActionOutcome }`, where
`ActionDeps` takes `gate(): GateState`, `asRynth`, `host: AgentHost`, `sendGameAction`, `inventoryPending(): boolean`,
`place(itemId: number, r: PlacementResult): boolean`, `releaseGroundObject()`, `openContainer(): number`,
`openVendor(): number`, `confirmation(): { type: number; context: number; answer(yes: boolean): void } | null`, `now()`.

**Decisions:** the spec's result table and type table, in that order. Use, use with target and both casts must send
inside `asRynth`; one test per type pins it.

### Task P5: movement, position, gate

**Files:** create `DW/rynthlink/movement.ts`, `pose.ts`, `gate.ts`, and one test file each.

**Produces:** `createMovement(deps)` with `frame(f: RynthFrame)`, `tick(nowMs)`, `playerMoved(nowMs)`, `releaseAll()`;
`createPoseFeed(deps)` with `tick(nowMs)` and `sendNow()`; `createGate(deps)` with `state(): GateState`,
`playerCommand()`, `onChange`.

**Decisions:** the spec's "Position, clock, selection", "Movement" and "Threads". Drive the real `CameraController`,
`ThreadZoneFeed` and `JumpDrive` in tests, not fakes of them.

### Task P6: wiring

**Files:** create `DW/rynthlink/controller.ts`, `copy.ts`, `tests/verify-dreamweave-rynthlink-exclusion.ts`; modify
`main.ts` (hook list in the spec's module and behaviour sections), `DW/autoplay/controller.ts` (`blocked`).

**Produces:** the controller, reachable only in the agent test build, and `window.__acAgent`-side access to open a
link with a test transport, so a live run can drive it before PR 7.

> Orchestrator decisions (2026-12-05): numbers are HEALTH ONLY; heal text is `+N`; no extra live perf-profile run (operation-count tests in Task 6 stand). Tasks run SERIALLY in this one worktree (no parallel fan-out). Execution: subagent-driven.

**Combat overlays (dreamweave-web half): implementation plan**

STAGE: design - the web-client plan for the combat overlays is written; nothing was edited or run.

## Interface flags (read first)

- **No wire change.** The coordinator's golden bytes decode exactly to the design table. I checked this with a `struct.unpack` run: Snapshot gives `(1,0,0,0,2)`, then `0x50000001 [(1234,30.0),(5000,12.5)]`, then `0x50000002 [(2,-1.0)]`, and all 48 bytes are used. Delta-clear and Disabled also decode as stated. The ACE-side rules (1)-(7) are built into Tasks 2, 3 and 7 below.
- **The header is a trap if you copy the quest feed.** Quest-status has a u16 count at offset 6, a `serverNowUnix` field at 8, and a length prefix on every entry (`questStatus.ts:72-90`). The debuff header has a u32 count at offset 8, and its entries have no length prefix. So a v1 entry can never grow; the frozen contract accepts that.
- **The removed floating-text modules cannot be recovered from git history.** `74ec6915` is the repo's root commit (`git rev-parse 74ec6915^` fails). `git log --all -- packages/renderer/src/effects/FloatingText.ts` finds nothing on any ref, upstream included. Every module is written fresh.
- **The design's line references have drifted.**
  - The XP-float comment is at `main.ts:12658` (design says 12657).
  - The attacker comment is at `:13136-13142` (design says 13141-13150).
  - `:13181` is the evade "no local sparkle" comment, not a floating-text one.
  - Two sites the design does not list: `GameUI.ts:1021-1023`, and `tools/probe-press-sounds-combat-text-sky-fog.ts:12-13,255-256`. The probe's world-text regex would count the new numbers as stray world text.
- **Debuff removal hooks the server `DeleteObject` handler only** (`main.ts:11357`, the quest-feed spot), not `serverObjectManager.onObjectDeleted`. That callback also fires on client-side `'maint'` and `'recreate'` removals (`ServerObjectManager.ts:1316,2563,1840-1852`). The server keeps sending Deltas for objects the client has only culled, so dropping them on a cull would lose state.

---

**Goal:** In the DreamWeave edition, show harmful-enchantment icons over nearby creatures (from the new ACE feed), and floating damage, heal, Evade and Resist text built from the existing combat events and chat lines. Two toggles control them, both on by default in every era. When both are off, the feature costs nothing.

**Architecture:** One fixed, `pointer-events:none` DOM layer at the new `ZLayer.COMBAT_OVERLAY`. Elements are pooled and placed with `translate3d` once per frame, after the camera has moved. Everything new lives under `packages/renderer/src/dreamweave/combat/`, as pure modules (wire, store, chat parser, anchor and name resolver) plus `CombatOverlay` (DOM) and `CombatOverlayWiring` (the session glue). `main.ts` gets one-line hooks only; `GameUI.ts` gets the options rows. The shape mirrors `QuestStatusFeed` (`dreamweave/quests/questStatusFeed.ts`).

**Tech stack:** TypeScript, three.js (`Vector3.project` with a scratch vector), happy-dom with vitest, and localStorage for settings, as `enhancedMapSetting.ts` does.

**Spec:** `/home/danie/repos/dreamweave-web-wt-combat-overlays/docs/superpowers/specs/2026-12-05-combat-overlays-design.md`

## Global constraints

- Colours: damage `#FF4A3D`, heal `#3DDC6A`, critical `#FFD23F` bold (a critical heal is yellow too). Evade and Resist are grey `#BDBDBD` (my default; can be tuned).
- Critical: 1.4x size, with a 120 ms scale pop (scale goes from 1.4x1.3 down to 1.4).
- Motion: rises about 60 px over 900 ms, linearly. Opacity is 1 until 450 ms (50%), then fades linearly to 0 at 900 ms, when the number is removed.
- Stacking: every new number starts at the origin with a z-index higher than every live number. Nothing is pushed sideways. Numbers follow their target's anchor every frame.
- At most 8 live numbers per target; the oldest is dropped. Elements are pooled; the global pool is 96 and recycles the oldest number anywhere when full.
- Sizes: base 18 px; "small" (DoT ticks, Evade, Resist) 14 px. Text has a 1 px dark outline: `text-shadow: -1px 0 #000,1px 0 #000,0 -1px #000,0 1px #000`. Font is `NAMETAG_FONT_FACE` (`scene/Nametags.ts:296`).
- Text: damage `N`, heal `+N`, `Evade`, `Resist`. This is player-facing wording, so the orchestrator owns it.
- Numbers come from the health vital only (open question 1).
- Debuff icons: 20 px, 2 px gap. Up to 6 are shown: the 6 newest, in wire order (oldest first, newest rightmost), then a `+N` chip for the rest.
- Icon blink: during the last 5 s an icon blinks at 4 Hz (250 ms on, 250 ms off). It is removed locally when it reaches 0, without waiting for a server Delta. `remainingSeconds` of -1, any other negative, or NaN means no expiry. 0 means already expired.
- Debuff rows: drawn for creatures within 35 m of the player, plus the current selection at any range, chosen 4 times a second. At most 24 rows, nearest first. Never over the player.
- Name to object: use the current selection if its name matches exactly. Otherwise use the nearest visible creature (`itemType & 0x10`, `game-types.ts:144`) with that exact name within 60 m. Otherwise draw no number. The player's own object is never chosen.
- Head anchor: the object's origin plus `nametagHeight(nametagObjectHeight(collisionHeight, drawnHeight), heritage)` (`Nametags.ts:208-217`), plus the nametag stack height when a nametag is shown (as `main.ts:21757` does). The debuff row's bottom sits on the anchor. When a row is shown, numbers spawn 24 px above it.
- First person: the player's numbers anchor at a fixed point, horizontally centred, 40% of the viewport height from the top.
- Off-screen or behind-camera anchors hide their elements. Numbers keep ageing while hidden.
- Wire: `0x44570012` DebuffSubscribe and `0x44570013` DebuffUpdate, sent on `GameMessageGroup.UIQueue`, little-endian. The header is 12 bytes: `u32 version, u8 kind, u8 reserved, u16 reserved, u32 count`. Each entry is `u32 guid, u16 n`, then `n` pairs of `u32 spellId, f32 remainingSeconds`. The parser's safety bound is 4096 entries per message (ACE's maximum is 256) and 256 spells per entry.
- Settings: localStorage key `dreamweave.combatOverlay.v1` holding `{v:1, debuffIcons, combatText}`; a missing or corrupt field reads ON. Option keys `dwDebuffIcons` and `dwCombatText`; labels `Debuff icons over enemies` and `Floating combat text`. They apply in every era, in the DreamWeave edition only.
- When a toggle is off: no subscribe (debuff off at login), no chat parse or name resolution (text off), no DOM built, and `frame()` returns immediately.
- Steady state: no new elements and no three.js math objects. When nothing has moved, no style writes. No `getBoundingClientRect` or `offset*` reads inside `frame()`.
- Z-order: `ZLayer.COMBAT_OVERLAY = 300`. That is above `GAME_CANVAS` 0 and below `PORTAL_TUNNEL` 450 (which covers world overlays) and `HUD_CONTENT` 500, the `#game-hud` stacking context (`ZIndexRegistry.ts:17,105,108`; `GameUI.ts:4085-4087`).
- ASCII hyphens only, everywhere.

## Review focus (five failure modes the code tests will not see by default)

1. **The layer swallows clicks on the world**, so selecting a target breaks. happy-dom does no hit-testing (repo `CLAUDE.md`). Test: `pointer events: root none, no descendant auto` in Task 6.
2. **Layout thrash or per-frame garbage.** A rect read after style writes forces a layout every frame. Tests in Task 6: `frame never reads layout`, `steady state makes nothing`, and `both toggles off: frame touches nothing`.
3. **The parser copies the quest-status header** (u16 count at 6, length-prefixed entries). Hand-built fixtures would agree with that wrong parser. Test: `golden snapshot / delta-clear / disabled` in Task 2, using the coordinator's bytes.
4. **Session lifecycle.** No re-subscribe after a relog, Disabled never re-enabling, an update arriving before subscribe, or an old server. Tests: `teardown re-arms subscribe`, `disabled then snapshot re-enables` and `server never answers` in Tasks 3 and 7.
5. **Chat regexes collide, or fixtures are hand-written to match the regex.** Examples: the acid line matching the echo line, a stamina drain read as health, "heal yourself" versus "heal Bob". Tests: `ordering collisions` in Task 4, plus Task 11 commits chat lines captured verbatim from a live run as a fixture (repo `CLAUDE.md` test-data rule).

## Execution notes for every task

- Worktree: `/home/danie/repos/dreamweave-web-wt-combat-overlays`, branch `feat/combat-overlays`. It has no `node_modules` or `dat` yet. Task 0 runs `npm ci` first.
- Only one agent writes to a worktree at a time. Tasks marked parallel each get their own worktree off `feat/combat-overlays` after Task 0's commit; the orchestrator merges them back. At most 3 agents run at once.
- Single-file test command (memory is capped by the repo config at 1.5 GB heap per worker, and `ACJS_TEST_WORKERS=1` limits workers; no test here loads dats):
  ```
  cd /home/danie/repos/dreamweave-web-wt-combat-overlays && ACJS_TEST_LOCK=0 ACJS_TEST_WORKERS=1 timeout -k 30 300 npx vitest run tests/<file>.ts
  ```
- Typecheck before every commit:
  ```
  NODE_OPTIONS=--max-old-space-size=4096 timeout -k 30 900 npx tsc -p tsconfig.json --noEmit
  ```
- Commit with explicit paths, never `git add -A`. Messages end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- New tests import real modules. They never read `packages/**/*.ts` as text (`tests/verify-test-suite-hygiene.ts`), and no comment may contain the `Math.random` token.

---

### Task 0: shared constants and types (worker, runs first)

**Files:** new `packages/renderer/src/dreamweave/combat/constants.ts` and `types.ts`; new test `tests/verify-dreamweave-combat-constants.ts`.

**Produces:**
```ts
// constants.ts
export const CT_COLOR = { damage: '#FF4A3D', heal: '#3DDC6A', crit: '#FFD23F', muted: '#BDBDBD' } as const;
export const CT_CRIT_SCALE = 1.4, CT_POP_MS = 120, CT_RISE_PX = 60, CT_LIFE_MS = 900, CT_HOLD_FRACTION = 0.5;
export const CT_MAX_PER_TARGET = 8, CT_POOL_MAX = 96, CT_FONT_PX = 18, CT_SMALL_FONT_PX = 14;
export const DEBUFF_ICON_PX = 20, DEBUFF_GAP_PX = 2, DEBUFF_MAX_ICONS = 6, DEBUFF_BLINK_MS = 5000, DEBUFF_BLINK_PERIOD_MS = 250;
export const DEBUFF_RANGE_M = 35, DEBUFF_MAX_ROWS = 24, NAME_RESOLVE_RANGE_M = 60, FIRST_PERSON_ANCHOR_Y = 0.40, CHOOSE_INTERVAL_MS = 250;
// types.ts
export type CombatTextKind = 'damage' | 'heal' | 'evade' | 'resist';
export interface CombatTextEvent { over: 'self' | 'named'; name: string | null; amount: number; kind: CombatTextKind; crit: boolean; small: boolean }
export interface Vec3Like { x: number; y: number; z: number }
export interface NamedObject { guid: number; name: string; itemType: number; x: number; y: number; z: number }
export interface DebuffSlot { spellId: number; expiresAtMs: number /* Infinity = no expiry */ }
```

**Steps:**
- [ ] `npm ci` (timeout 900 s).
- [ ] Write the failing test `combat overlay constants match the design`:
  ```ts
  expect(CT_COLOR).toEqual({damage:'#FF4A3D',heal:'#3DDC6A',crit:'#FFD23F',muted:'#BDBDBD'});
  expect([CT_CRIT_SCALE,CT_POP_MS,CT_RISE_PX,CT_LIFE_MS,CT_MAX_PER_TARGET]).toEqual([1.4,120,60,900,8]);
  expect([DEBUFF_ICON_PX,DEBUFF_GAP_PX,DEBUFF_MAX_ICONS,DEBUFF_BLINK_MS,DEBUFF_RANGE_M,NAME_RESOLVE_RANGE_M,FIRST_PERSON_ANCHOR_Y]).toEqual([20,2,6,5000,35,60,0.40]);
  ```
- [ ] Run it; expect it to fail on the missing module.
- [ ] Implement both files.
- [ ] Run it to pass, then typecheck.
- [ ] Commit `constants.ts`, `types.ts` and the test: `Combat overlays: shared constants and types`.

### Task 1: settings store (worker, parallel after Task 0)

**Files:** new `packages/renderer/src/dreamweave/combat/combatOverlaySettings.ts`, mirroring `dreamweave/map/enhancedMapSetting.ts:9-50`; new test `tests/verify-dreamweave-combat-overlay-settings.ts`.

**Produces:**
```ts
export const COMBAT_OVERLAY_STORE_KEY = 'dreamweave.combatOverlay.v1';
export const DEBUFF_ICONS_OPTION_KEY = 'dwDebuffIcons', DEBUFF_ICONS_OPTION_LABEL = 'Debuff icons over enemies';
export const COMBAT_TEXT_OPTION_KEY = 'dwCombatText', COMBAT_TEXT_OPTION_LABEL = 'Floating combat text';
export interface CombatOverlayToggles { debuffIcons: boolean; combatText: boolean }
export function readCombatOverlayToggles(): CombatOverlayToggles;
export function setDebuffIconsEnabled(on: boolean): void;
export function setCombatTextEnabled(on: boolean): void;
export function onCombatOverlayChange(fn: (t: CombatOverlayToggles) => void): () => void;
export function listenerCount(): number;
```

**Steps:**
- [ ] Failing tests, reusing the `MemStorage` and `useStorage` pattern from `tests/verify-dreamweave-map-setting.ts:12-27`:
  - `defaults both ON`: `expect(readCombatOverlayToggles()).toEqual({debuffIcons:true,combatText:true})`
  - `each toggle persists independently`: `setCombatTextEnabled(false)`, then `JSON.parse(mem.getItem(KEY))` equals `{v:1,debuffIcons:true,combatText:false}`, and reading back gives `combatText:false, debuffIcons:true`.
  - `corrupt storage reads ON`: for `['{x','null','7','{"v":2,"debuffIcons":false}','{"v":1,"combatText":"no"}']`, both toggles are true.
  - `throwing storage reads ON, write does not throw`.
  - `listeners fire with both values, unsubscribe works`; `listenerCount()` returns to 0.
- [ ] Run to fail, implement, run to pass, typecheck.
- [ ] Commit `Combat overlays: settings store (both toggles default on)`.

### Task 2: debuff wire parser (worker, parallel after Task 0)

**Files:** new `packages/renderer/src/dreamweave/combat/debuffWire.ts`, shaped like `quests/questStatus.ts:14-63` (typed results, never throws, `>>> 0` guids); new fixture `tests/fixtures/dreamweave-debuff-feed-v1-golden.hex`; new test `tests/verify-dreamweave-debuff-wire.ts`.

**Produces:**
```ts
export const DEBUFF_SUBSCRIBE = 0x44570012, DEBUFF_UPDATE = 0x44570013, DEBUFF_FEED_VERSION = 1;
export type DebuffUpdateKind = 'snapshot' | 'delta' | 'disabled';
export interface DebuffWireEntry { guid: number; spells: { spellId: number; remainingSeconds: number }[] }
export interface DebuffUpdate { version: 1; kind: DebuffUpdateKind; entries: DebuffWireEntry[] }
export type DebuffParseErrorReason = 'too_short' | 'version' | 'kind' | 'count' | 'truncated' | 'entry';
export type DebuffParse = { ok: true; msg: DebuffUpdate } | { ok: false; error: { reason: DebuffParseErrorReason; detail: string } };
export function buildDebuffSubscribe(version?: number): Uint8Array;        // 8 bytes: u32 version, u32 flags 0
export function buildDebuffSubscribeMessage(version?: number): Uint8Array; // buildOpcodeMessage(DEBUFF_SUBSCRIBE, body) from quests/feedMessage.ts:2
export function parseDebuffUpdate(bytes: Uint8Array): DebuffParse;
```

**Fixture file** (body bytes after the opcode, from the coordinator, decoded and checked this session). When ACE's `Docs/WebClient/debuff-feed-v1.md` lands, the orchestrator diffs these lines against the doc's golden block, as `tests/verify-dreamweave-quest-status.ts:3,16` does for quest status.
```
snapshot: 010000000000000002000000010000500200d20400000000f041881300000000484102000050010002000000000080bf
delta_clear: 010000000100000001000000010000500000
disabled: 010000000200000000000000
```

**Steps:**
- [ ] Failing tests:
  ```ts
  it('constants and subscribe', () => { expect(DEBUFF_SUBSCRIBE).toBe(0x44570012); expect(DEBUFF_UPDATE).toBe(0x44570013);
    expect([...buildDebuffSubscribe()]).toEqual([1,0,0,0,0,0,0,0]);
    expect([...buildDebuffSubscribeMessage()]).toEqual([0x12,0,0x57,0x44,1,0,0,0,0,0,0,0]); });
  it('golden snapshot', () => expect(ok(G.snapshot)).toEqual({version:1,kind:'snapshot',entries:[
    {guid:0x50000001,spells:[{spellId:1234,remainingSeconds:30},{spellId:5000,remainingSeconds:12.5}]},
    {guid:0x50000002,spells:[{spellId:2,remainingSeconds:-1}]}]}));
  it('golden delta clear', () => expect(ok(G.delta_clear)).toEqual({version:1,kind:'delta',entries:[{guid:0x50000001,spells:[]}]}));
  it('golden disabled; Disabled ignores count and any entries', () => { expect(ok(G.disabled).entries).toEqual([]);
    expect(ok(hex('010000000200000003000000ffffffff')).kind).toBe('disabled'); });
  it('typed errors, never throws', () => { /* version 2 -> 'version'; 11 bytes -> 'too_short'; kind 3 -> 'kind';
    count 4097 -> 'count'; n 257 -> 'entry'; every prefix of the snapshot from 12 to 47 bytes -> ok:false; non-Uint8Array -> ok:false */ });
  it('a guid with the top bit set stays unsigned; a view with byteOffset parses the same');
  it('f32 NaN and -5 parse through unchanged (the store decides)');
  ```
- [ ] Run to fail; expect "cannot find module".
- [ ] Implement `parseDebuffUpdate`. Read the version first whenever 4 bytes are readable, like `questStatus.ts:69-72`. Count is a u32 at offset 8; bytes 5-7 are ignored.
- [ ] Run to pass, typecheck.
- [ ] Commit `debuffWire.ts`, the fixture and the test: `Combat overlays: debuff feed v1 wire parser`.

### Task 3: debuff store and feed (worker, after Task 2)

**Files:** new `packages/renderer/src/dreamweave/combat/debuffStore.ts`; new `packages/renderer/src/dreamweave/combat/debuffFeed.ts` (a copy of `quests/questStatusFeed.ts:29-82` with the debuff wire swapped in); new test `tests/verify-dreamweave-debuff-store.ts`.

**Produces:**
```ts
export class DebuffStore {
  apply(msg: DebuffUpdate, nowMs: number): void; // snapshot: replace all and clear disabled; delta: replace each listed guid, n=0 deletes it; disabled: clear all and set disabled
  forget(guid: number): void; clear(): void; prune(nowMs: number): void; // prune drops expired slots and empty guids
  entriesOf(guid: number): readonly DebuffSlot[]; // internal array, wire order (newest last), no copy
  guids(): IterableIterator<number>;
  readonly size: number; readonly disabled: boolean; readonly version: number; // version bumps only on a real change
}
export interface DebuffFeedDeps { store: DebuffStore; send(bytes: Uint8Array): void; log(text: string): void; now(): number }
export class DebuffFeed { readonly isSubscribed: boolean; subscribeOnce(): boolean; onConnectionEvent(e: { type: string; data?: unknown }): boolean; forgetObject(guid: number): void; reset(): void }
```

**Steps:**
- [ ] Failing tests:
  - `snapshot expiry`: after `apply(snapshot, 1000)`, `entriesOf(0x50000001).map(s=>[s.spellId,s.expiresAtMs])` equals `[[1234,31000],[5000,13500]]`, and `entriesOf(0x50000002)[0].expiresAtMs` is `Infinity`.
  - `delta replaces one guid only; n=0 deletes it`: after the delta-clear, `size` is 1.
  - `snapshot then deltas in one flush`: a 256-entry snapshot followed by a delta adding guid 9 gives `size` 257.
  - `a later snapshot replaces everything, an empty snapshot clears`.
  - `disabled then snapshot re-enables`: after disabled, `disabled` is true and `size` is 0. After a snapshot, `disabled` is false.
  - `remaining 0 is not stored; NaN and negatives are Infinity`.
  - `prune keeps Infinity, drops expired, version unchanged when nothing changed`.
  - `forget normalises signed guids`: `forget(0x50000001|0)`.
  - Feed: `subscribe once, the exact bytes`; `an update before subscribe is ignored`; `disconnected resets and re-arms`; `a parse error logs once per session and keeps state`; `send throwing leaves it unsubscribed`; `server never answers: 100 unrelated messages leave size 0 and log uncalled`.
- [ ] Run to fail, implement, run to pass, typecheck.
- [ ] Commit `Combat overlays: debuff store and session feed`.

### Task 4: chat-line parser and notification mapping (worker, parallel after Task 0)

**Files:** new `packages/renderer/src/dreamweave/combat/combatChatParser.ts`; new `packages/renderer/src/dreamweave/combat/combatEvents.ts`; new test `tests/verify-dreamweave-combat-chat-parser.ts`.

**Produces:**
```ts
export const COMBAT_CHAT_TYPES: ReadonlySet<number>; // ChatMessageType Broadcast 0, Combat 6, Magic 7, CombatEnemy 0x15, CombatSelf 0x16 (shared enums/ChatMessageType.ts:11-33)
export function parseCombatChatLine(text: string, chatType: number): CombatTextEvent | null; // patterns tried in catalogue order; amounts accept thousands commas
// combatEvents.ts
export function fromAttackerNotification(d: { defenderName: string; damage: number; critical: boolean }): CombatTextEvent;
export function fromDefenderNotification(d: { damage: number; critical: boolean }): CombatTextEvent;
export function fromEvasionAttacker(targetName: string): CombatTextEvent; // named, 'evade', small
export function fromEvasionDefender(): CombatTextEvent;                   // self, 'evade', small
```

**Catalogue of ACE format strings.** Source is `origin/master` `a1bdf20a6`, read with `git show`. Paths are relative to `Source/ACE.Server/`. Each row is a test fixture: the ACE format string rendered with sample values, plus the expected event. Crit prefixes are any run of `Critical hit! `, `Overpower! `, `Sneak Attack! `, `Recklessness! `; crit is true when `Critical hit! ` is present. Verbs are single words (`Entity/Strings.cs:258-330`); the default verb is `hit`/`hits` (`:265-267`).

| # | Source | Example line (chat type) | Expected |
|---|---|---|---|
| A1 | `WorldObjects/SpellProjectile.cs:1783` (prefixes `:1773-1775`, suffix `:1781`) | `Critical hit! Overpower! Sneak Attack! You hit Drudge Skulker for 120 points with Flame Bolt VI. Your critical hit was avoided with their augmentation!` (7) | named Drudge Skulker, 120, damage, crit |
| A1b | same, with the ward suffix (`:1797`, `MonsterEffects/Effects/WardEffect.cs:223-228`) | `You hit Ward Golem for 45 points with Flame Bolt VII. (Ward: 1,234 remaining)` and `... (Ward shattered)` (7) | named, 45, not crit |
| A1c | same; target name contains " for " | `You hit Guard for Hire for 12 points with Flame Bolt I.` | name `Guard for Hire` |
| A2 | `SpellProjectile.cs:1808` (suffix `:1806`) | `Critical hit! Drudge Skulker hits you for 35 points with Flame Bolt II. Your augmentation allows you to avoid a critical hit!` (7) | self, 35, crit |
| A3 | `SpellProjectile.cs:1789` and `WorldObjects/WorldObject_Magic.cs:977` | `With Harm Other VI you drain 88 points of health from Drudge Skulker.` (7); the stamina form `With Drain Stamina Other I you drain 20 points of stamina from Drudge.` | named 88 damage; stamina form null |
| A4 | `SpellProjectile.cs:1813` and `WorldObject_Magic.cs:1004` | `Drudge Shaman casts Harm Other II and drains 40 points of your health.` (7); `mana` form | self 40 damage; mana form null |
| B1 | `WorldObject_Magic.cs:241` | `Drudge Skulker resists your spell` (7) | named, resist, small |
| B2 | `WorldObject_Magic.cs:248` | `You resist the spell cast by Drudge Shaman` (7) | null (not in the v1 table) |
| C1 | `WorldObject_Magic.cs:983` | `You cast Heal Self VI and restore 120 points of your health.`; `You cast Harm Self I and drain 10 points of your health.` (7) | self 120 heal; self 10 damage |
| C2 | `WorldObject_Magic.cs:1001` | `Aun Healer casts Heal Other VI and restores 150 points of your health.` | self 150 heal |
| C3 | `WorldObject_Magic.cs:975` | `With Heal Other VI you restore 150 points of health to Bob.` | null (heals given to others are out of scope) |
| C4 | `WorldObject_Magic.cs:2089` | `You gain 25 points of health due to Bob casting Drain Health Other V on Drudge Skulker` | self 25 heal |
| C5 | `WorldObject_Magic.cs:2131` (example taken verbatim from the ACE comment at `:2095`) | `You gain 52 points of health due to casting Drain Health Other I on Olthoi Warrior` | self 52 heal |
| C6 | `WorldObject_Magic.cs:2133` / `:2122` | `You gain 30 points of health due to Bob casting Infuse Health Other on you` / `You lose 52 points of health due to Drudge Shaman casting Drain Health Other I on you` | self heal 30 / self damage 52 |
| C7 | `WorldObject_Magic.cs:2120` | `You lose 40 points of health due to casting Infuse Health Other I on Bob` | null (a self-paid cost) |
| C8 | `WorldObject_Magic.cs:2113` | `You cast Stamina to Health Self VI on yourself and lose 100 points of stamina and also gain 80 points of health` | self 80 heal; the form with health as the lost vital is null |
| D1 | `WorldObjects/Healer.cs:294` (`expertly` `:293`, `yourself` `:250`, uses-left suffix `:241`) | `You expertly heal yourself for 87 Health points. Your Healing Kit has 4 uses left.` (0); `You heal Bob for 50 Health points.`; `You heal yourself for 30 Stamina points.` | self 87 heal crit; null; null |
| D2 | `Healer.cs:299` | `Bob heals you for 50 Health points.` (0) | self 50 heal |
| E1 | `WorldObjects/Managers/EnchantmentManager.cs:1726` | `You receive 12 points of periodic healing.` / `... periodic harm.` (0 or 6) | self heal small / self damage small |
| E2 | `WorldObjects/Player_Combat.cs:723` | `You receive 15 points of periodic damage.` (6); `... periodic nether damage.` (7) | self damage small |
| E3 | `WorldObjects/Monster_Combat.cs:484` | `You hit Drudge Skulker for 22 points of periodic nether damage!` (7) | named damage small |
| E4 | `Monster_Combat.cs:489` | `With Surge of Affliction you hit 30 points of health from Drudge Skulker!` (7) | named damage small |
| E5 | `Monster_Combat.cs:498` | `You bleed Drudge Skulker for 9 points of periodic health damage!` (0x16) | named damage small |
| E6 | `WorldObjects/Player_ClassAbilityBuffs.cs:1256` | `Your acid deals 1,204 points of periodic damage to Drudge Skulker!` (0x16) | named 1204 damage small |
| F1 | `ClassAbilities/HuntersEchoMath.cs:446-456`, sent at `WorldObjects/Player_Combat.cs:312` | `Critical hit! Recklessness! Hunter's Echo deals 64 points of pierce damage to Drudge Skulker!` and the form with no type word (0x16) | named 64 damage crit |

**Steps:**
- [ ] Failing tests:
  - `catalogue`: `it.each(ROWS)` with `expect(parseCombatChatLine(line, type)).toEqual(expected)`.
  - `ordering collisions`: E6 must not parse as F1 (it must be `small:true`, not a type-word match). A3's stamina form must not hit C1. The D1 "Bob" form must stay null.
  - `chat type gate`: the A1 line with chatType 3 gives null.
  - `unmatched lines are ignored`: `'Welcome to Dereth!'` gives null.
  - `notifications`: `fromAttackerNotification({defenderName:'Drudge',damage:7,critical:true})` equals `{over:'named',name:'Drudge',amount:7,kind:'damage',crit:true,small:false}`; `fromEvasionDefender()` is `{over:'self',...kind:'evade',small:true}`.
- [ ] Run to fail, implement, run to pass, typecheck.
- [ ] Commit `Combat overlays: combat chat-line parser pinned to ACE format strings`.

### Task 5: head anchor and name resolver (worker, parallel after Task 0)

**Files:** new `packages/renderer/src/dreamweave/combat/headAnchor.ts` (reuses `nametagHeight` and `nametagObjectHeight` from `scene/Nametags.ts:208-217`); new `packages/renderer/src/dreamweave/combat/nameResolver.ts`; new test `tests/verify-dreamweave-combat-anchor.ts`.

**Produces:**
```ts
export function headLiftM(physicsHeight: number | undefined, drawnHeight: number, heritage?: number): number;
export interface ScreenPoint { x: number; y: number; visible: boolean }
export function projectToScreen(world: Vec3Like, camera: THREE.Camera, vw: number, vh: number, scratch: THREE.Vector3, out: ScreenPoint): boolean; // false when behind (z > 1) or |ndc| > 1.1
export function firstPersonAnchor(vw: number, vh: number, out: ScreenPoint): void;
export function resolveCombatTarget(name: string, selectionGuid: number, selfGuid: number, me: Vec3Like, objects: Iterable<NamedObject>, maxRangeM?: number): number | null;
```

**Steps:**
- [ ] Failing tests:
  - `lift matches nametags`: `headLiftM(2, 1.5, 8)` equals `nametagHeight(2, 8)`, which is `1.31*2`.
  - `projection centre and behind`: a camera at the origin looking down -z; a point at `(0,0,-10)` gives `x=vw/2, y=vh/2`, visible. A point at `(0,0,10)` returns false.
  - `projection allocates nothing`: `mathObjectsMadeBy` (from `tests/_harness/allocCounter.ts`) over 100 calls is all zeros.
  - `first person`: `(1000,800)` gives `{x:500,y:320}`.
  - `selection wins when its name matches`, even at 80 m.
  - `nearest same-named creature within 60 m`: two at 10 m and 20 m gives the 10 m one; only one at 61 m gives null.
  - `non-creatures and self never match`: `itemType 0x1`, and the self guid.
- [ ] Run to fail, implement, run to pass, typecheck.
- [ ] Commit `Combat overlays: head anchor and name resolution`.

### Task 6: CombatOverlay DOM layer (engineer; after Tasks 0, 3 and 5; performance-sensitive)

**Files:** new `packages/renderer/src/dreamweave/combat/CombatOverlay.ts`; new test `tests/verify-dreamweave-combat-overlay.ts` (happy-dom through `tests/_harness/dom.ts`).

**Produces:**
```ts
export interface CombatOverlayHost {
  document: Document; camera(): THREE.Camera;
  viewport(): { left: number; top: number; width: number; height: number }; // CACHED by the host, never measured per frame
  selfGuid(): number; selectedGuid(): number; isFirstPerson(): boolean;
  selfPos(out: Vec3Like): boolean; anchorOf(guid: number, out: Vec3Like): boolean; // world head anchor, nametag stack included
  iconUrl(spellId: number): string | null;
}
export function numberMotion(ageMs: number, crit: boolean, out: { risePx: number; opacity: number; scale: number; alive: boolean }): void;
export function blinkOn(remainingMs: number): boolean;
export class CombatOverlay {
  constructor(host: CombatOverlayHost);                 // builds no DOM
  setToggles(t: CombatOverlayToggles): void;            // turning one off clears its elements
  spawn(targetGuid: number, ev: CombatTextEvent, nowMs: number): void;
  forget(guid: number): void;
  frame(nowMs: number, debuffs: DebuffStore | null, hidden: boolean): void;
  clear(): void; dispose(): void;
  readonly stats: { liveNumbers: number; rows: number; elementsCreated: number; styleWrites: number };
}
```

**Implementation rules:**
- The root is built lazily on the first `spawn` or the first row: `<div id="dw-combat-overlay">`, `position:fixed; inset:0; pointer-events:none; z-index: zLayer(ZLayer.COMBAT_OVERLAY)`. Use a local constant until Task 9 adds the ZLayer key.
- One target record per guid holds the frame's projected anchor, so several numbers on one creature cost one projection.
- Every style write goes through one helper that skips the write when the rounded pixel value is unchanged, and counts `stats.styleWrites`.
- Spell icon URLs are cached per spell id. A null result is retried at most every 2 s.
- An icon with no URL draws a 20 px grey chip.
- The z-index counter is renormalised when it passes 1e6.

**Steps:**
- [ ] Failing tests. `H` is a fake host: a PerspectiveCamera, a 1000x800 viewport, positions held in a map, and counted calls.
  ```ts
  it('number: text, colour, origin', ...)          // spawn(1,{amount:42,kind:'damage'}) -> one [data-dw-ct] with textContent '42' and colour #FF4A3D (case-insensitive)
  it('newest on top', ...)                          // 3 spawns: zIndex strictly increasing in spawn order; at t=0 the newest transform equals the first one's at its own t=0
  it('cap 8 per target', ...)                       // 10 spawns: stats.liveNumbers === 8, texts are '3'..'10'
  it('numberMotion curve', ...)                     // age 0: rise 0, opacity 1; 450: opacity 1; 675: opacity ~0.5; 900: alive false; crit 0: scale > 1.4; crit 120: scale 1.4; rise(899) ~ 60
  it('expiry returns elements to the pool', ...)    // frame(901): liveNumbers 0; a later spawn leaves elementsCreated unchanged
  it('hidden or behind-camera anchors hide, still age', ...)
  it('first person: self numbers at (500,320)', ...)
  it('debuff row: 6 newest + chip, 22 px pitch, newest rightmost', ...) // 8 spells: 6 imgs whose data-spell is wire spells 3..8, chip text '+2', img i left = i*22
  it('blink in the last 5 s, removed at 0 without a delta', ...)
  it('no row over self; 36 m away only when selected', ...)
  it('pointer events: root none, no descendant auto', ...)
  it('frame never reads layout', ...)               // vi.spyOn(win.HTMLElement.prototype,'getBoundingClientRect') and the offsetWidth getter: 0 calls over 100 frames
  it('steady state makes nothing', ...)             // after warm-up, 100 frames with a static row: mathObjectsMadeBy all 0, createElement spy 0, stats.styleWrites delta 0
  it('both toggles off: frame touches nothing', ...) // H.anchorOf, H.selfPos and H.camera call counts 0 over 100 frames; document has no #dw-combat-overlay
  ```
- [ ] Run to fail, implement, run to pass.
- [ ] Run each of the 14 cases once with the overlay's pooling or skip-write removed (back up and restore by copy, per repo `CLAUDE.md`), to show `steady state makes nothing` and `cap 8` can fail.
- [ ] Typecheck.
- [ ] Commit `Combat overlays: pooled DOM layer for numbers and debuff rows`.

### Task 7: session wiring module (worker; after Tasks 1, 3, 4, 5 and 6)

**Files:** new `packages/renderer/src/dreamweave/combat/CombatOverlayWiring.ts`; new test `tests/verify-dreamweave-combat-wiring.ts`.

**Produces:**
```ts
export interface CombatOverlayWiringDeps extends CombatOverlayHost {
  send(bytes: Uint8Array): void; log(text: string): void; now(): number;
  namedObjects(): Iterable<NamedObject>; worldHidden(): boolean;
}
export class CombatOverlayWiring {
  constructor(deps: CombatOverlayWiringDeps);          // reads the toggles once, then follows onCombatOverlayChange
  onLoginComplete(): void;                             // marks the session live; subscribeOnce() if debuff icons are on
  onConnectionEvent(e: { type: string; data?: unknown }): void;
  onAttacker(d: { defenderName: string; damage: number; critical: boolean }): void;
  onDefender(d: { damage: number; critical: boolean }): void;
  onEvasionAttacker(targetName: string): void; onEvasionDefender(): void;
  onServerLine(text: string, chatType: number): void;  // returns at once when combat text is off or the chat type is not in COMBAT_CHAT_TYPES
  onObjectDeleted(guid: number): void;                 // store.forget + overlay.forget
  teardown(): void;                                    // feed.reset, overlay.clear, session not live
  frame(nowMs: number): void;                          // prune at 4 Hz, then overlay.frame(now, debuffIconsOn ? store : null, worldHidden())
  dispose(): void;
}
```
Turning debuff icons on mid-session subscribes right away if the session is live. Turning them off hides the rows; the store keeps applying updates, so turning them back on is correct immediately.

**Steps:**
- [ ] Failing tests:
  - `debuff off at login: no subscribe; turned on later: exactly one subscribe`.
  - `teardown re-arms subscribe`: login, teardown, login gives 2 sends.
  - `server never answers`: login plus 600 frames over 10 s gives no `.dw-debuff-row`, `log` not called, no throw.
  - `text off: no parse, no resolve`: `namedObjects` call count stays 0 after `onAttacker` and `onServerLine(A1)`.
  - `attacker hit resolves the named creature and spawns there`.
  - `defender and chat-self go over the player`.
  - `DeleteObject drops that guid's row and numbers`.
  - `Disabled clears rows; a later Snapshot shows them again`.
- [ ] Run to fail, implement, run to pass, typecheck.
- [ ] Commit `Combat overlays: session wiring`.

### Task 8: Options rows in GameUI (worker; after Task 1; can run alongside Tasks 2-7)

**Files:** `packages/renderer/src/ui/GameUI.ts`, mirroring the Enhanced map option at its five sites: `:31632` (seed on open), `:32185-32187` (the rows, inside the `if (isDreamWeave())` block), `:32353` (Defaults ON), `:32399` (Reset/Defaults written back to the store), `:33024` (keys stripped from the shared save). New test `tests/verify-dreamweave-combat-overlay-options.ts`, modelled on `tests/verify-dreamweave-map-setting.ts:88-140`.

**Steps:**
- [ ] Failing tests:
  - `DreamWeave edition has both rows, ON by default` (`[data-option-key="dwDebuffIcons"]` and `dwCombatText` with `dataset.optionOn === '1'`).
  - `rows present in ac1999-retail too` (`H.ui.setOptionsEra('ac1999-retail')`, `GameUI.ts:27427`).
  - `webac edition has no rows`.
  - `clicking writes the combat-overlay store and the keys never reach the shared options save`.
  - `Defaults restores both ON`.
- [ ] Run to fail. Implement with one line per site; import the keys and labels from `combatOverlaySettings.ts`.
- [ ] Run to pass. Also rerun `tests/verify-dreamweave-map-setting.ts` (it shares the strip at `:33024`). Typecheck.
- [ ] Commit `Combat overlays: Options toggles (every era)`.

### Task 9: main.ts wiring, ZLayer, comments and guard rewrites (engineer; after Tasks 7 and 8)

**Files and edits:**
- `ui/ZIndexRegistry.ts`: add `COMBAT_OVERLAY: 300` after `HUD_BACKGROUND` (`:92`), with a doc comment saying the portal tunnel covers it and the HUD paints over it. Switch Task 6's local constant to it.
- `main.ts`:
  1. One import line.
  2. `let combatOverlay: CombatOverlayWiring | null = null;` next to `questStatusFeed` (`:9803`).
  3. `if (isDreamWeave()) combatOverlay?.teardown();` in `teardownWorldState` (`:6889`).
  4. `if (isDreamWeave()) combatOverlay?.onLoginComplete();` in the LoginComplete send (`:9997`).
  5. A `disconnected` listener, as at `:9809`.
  6. `onConnectionEvent` in the gated message handler (`:20757`).
  7. `onObjectDeleted(data.guid)` beside `questStatusFeed.forgetObject` (`:11357`).
  8. `onServerLine(data.message, data.chatType)` after the quiet-line swallows (`:11816-11820`), not returning, so the line still reaches chat.
  9. One line each in `onAttackerNotification` (`:13122`), `onDefenderNotification` (`:13149`), `onEvasionAttacker` (`:13168`) and `onEvasionDefender` (`:13175`).
  10. Construct the wiring after the nametag helpers (`:21611-21638`) and before `questMarkers` (`:21677`). Host closures:
      - `anchorOf` uses its own scratch `Vector3` (not `nametagTmp`), `nametagMeshHeight`, `headLiftM` with heritage, and the nametag stack exactly as at `:21757`. Heritage is `playerState.heritage` for self and `nametagAppraisal(agentAppraisals.get(guid))?.heritage` for others.
      - `viewport` is the cached `sceneManager.renderer.domElement` rect, refreshed on window `resize`.
      - `selectedGuid` is `selectedObjectId()` (`:4838`); `isFirstPerson` is `cameraController.isFirstPerson` (`:22644`); `worldHidden` is `gameUI.worldHiddenByPortalSpace || teleportBusy.value`.
      - `send` is `aceConnection.sendMessage(bytes, GameMessageGroup.UIQueue)`; `iconUrl` is `gameUI.getSpellIconURL(id)` (`GameUI.ts:5109`, already cached per composite).
      - `namedObjects` walks `serverObjectManager.getAllObjects()` for visible, unwielded creatures. It runs only when an event arrives.
  11. `if (draw && isDreamWeave()) combatOverlay?.frame(now);` just before `gameUI.radarDrawMark = radarDrawMark;` (`:22993`). That is inside `if (gameStarted)` (`:21863`) and after the camera commit (`:22654`). Its time lands in the `hud` phase; no new `FRAME_PHASES` entry.
- Comments to rewrite so they point at the design: `main.ts:12658-12659` (still no XP floats), `:13136-13142`, `:13180-13181`, and `GameUI.ts:1021-1023`.
- `tools/probe-press-sounds-combat-text-sky-fog.ts:255-256`: add `&& d.closest('#dw-combat-overlay') === null` to the world-text filter, and a header note at `:12-13`.
- Guard rewrite: `git mv tests/verify-no-floating-combat-text.ts tests/verify-combat-text-overlay-gated.ts`.
  - Keep: the three removed upstream modules still fail to import, there are no `floating*` keys in `AC_COLORS`, no `damageTypeColor*`, no SOM `resolveNotificationTarget` (the new code lives under `dreamweave/`), the retail chat wording test, and the whole decomp ground-truth `describe` (`:59-108`), which records what retail does.
  - Add:
    ```ts
    it('ZLayer.COMBAT_OVERLAY sits over the canvas, under the portal tunnel and the HUD', () => {
      expect(ZLayer.COMBAT_OVERLAY).toBeGreaterThan(ZLayer.GAME_CANVAS); expect(ZLayer.COMBAT_OVERLAY).toBeLessThan(ZLayer.PORTAL_TUNNEL);
      expect(ZLayer.COMBAT_OVERLAY).toBeLessThan(ZLayer.HUD_CONTENT); expect((ZLayer as Record<string,number>).FLOATING_TEXT).toBeUndefined(); });
    it('the layer draws a hit with Floating combat text on and nothing with it off', ...) // CombatOverlayWiring + fake deps: onAttacker -> 1 [data-dw-ct]; setCombatTextEnabled(false); onAttacker -> no new node, no #dw-combat-overlay if never built
    it('applies in every era: both toggles ON with no era input', ...) // readCombatOverlayToggles() on empty storage
    ```
  - Rewrite the header comment: retail draws none (keep the decomp citations); the DreamWeave edition adds an opt-out overlay (owner, 2026-12-05, design path).
- `tests/verify-evasion-no-local-effect.ts`: update the header. Keep the sparkle assertion and add `expect(fromEvasionDefender()).toMatchObject({over:'self',kind:'evade'})`. An evade now gets DOM text, still no 3D effect.

**Steps:**
- [ ] Write the guard tests first. Run them to fail (`COMBAT_OVERLAY` is undefined).
- [ ] Make the edits.
- [ ] Run the guard test, the evasion test, and Tasks 6 and 7's tests to pass.
- [ ] Run `ACJS_TEST_LOCK=0 timeout -k 30 300 npx vitest run tests/verify-orphan-imports-dropped.ts tests/verify-test-suite-hygiene.ts tests/verify-no-random-in-gameplay.ts`.
- [ ] Typecheck.
- [ ] Commit `Combat overlays: wire into main.ts, z-layer, guard tests pin the new behaviour`.

### Task 10: suite and performance sweep (worker; after Task 9)

**Steps:**
- [ ] Full run. Check `/tmp/acjs-vitest.lock/owner.json` first; the budget includes waiting for the lock: `timeout -k 30 2400 npm test`.
- [ ] Baseline: make a throwaway worktree at the same `origin/main` base, `npm ci`, run the full suite there, and compare the failing-file sets, not the counts (repo `CLAUDE.md`). If the baseline cannot get the lock, rerun only the branch's failing files at the base.
- [ ] Tier 0 performance: `ln -s ~/ace-dats dat && timeout -k 30 600 npx tsx tools/draw-census.ts --check`. Expect no change (the overlay is DOM and adds no draws). Remove the link afterwards.
- [ ] Report the failing-set diff and the census result. No commit unless a fix is needed.

**CI time impact:** about 8 new test files, all pure or happy-dom with no dats. My estimate is +10-20 s of CPU spread across shards. Recent CI runs on main took about 4-5 minutes (22:19:23 to 22:23:15 and 19:56:40 to 20:01:15).

### Task 11: local browser check (worker, following the live-stack rules in repo `CLAUDE.md` `:252-290`; after Task 10 and the ACE half built and running locally)

**Steps:**
- [ ] Run under `flock /tmp/dw-live-stack.lock`. Check ports with `ss -ltn` and set `AC_ACCOUNT_WAIT=600`.
- [ ] Start `VITE_ACJS_EDITION=dreamweave ACJS_VITE_NO_RELOAD=1 node node_modules/.bin/vite --port <free> --strictPort` in the background.
- [ ] Start headless Edge with `--mute-audio`, and log in via `tools/lib/game-session.ts` (budget 20 min).
- [ ] Hook `onServerMessage` text, as the probe's `HOOK` does at `tools/probe-press-sounds-combat-text-sky-fog.ts:27-37`.
- [ ] `@create` a drudge. Melee it, cast a war bolt, take hits, use a healing kit on yourself, cast Heal Self, and get one spell resisted.
- [ ] Have a second character cast a debuff on the drudge.
- [ ] Screenshots:
  - (a) a crit number in yellow over the drudge, with an older red number still rising beneath it;
  - (b) a green `+N` over the player after the kit;
  - (c) `Resist` and `Evade` in grey;
  - (d) the drudge's debuff row with the second character's icon;
  - (e) the same scene with both toggles off: no `#dw-combat-overlay` content;
  - (f) first person, with the player's number at screen centre, 40% down.
- [ ] Commit every captured combat chat line, verbatim, to `tests/fixtures/ace-combat-chat-lines-captured.txt`. Add a parser test: `every captured damage/heal/resist line yields a non-null event`.
- [ ] Stop Vite and Edge by PID.
- [ ] Commit the fixture and the test.
- [ ] The stage in-game check stays with the owner, after deploy.

## Invariants for the fan-out (Tasks 1, 2, 4 and 5 run in parallel)

- All numbers, colours, ranges and caps come from Task 0's `constants.ts` and `types.ts`. No task writes its own literal.
- Every guid is normalised with `>>> 0` at each public entry: parser output, `store.forget`, resolver output and `overlay.forget`.
- Every module under `dreamweave/combat/` is free of DOM, network and clock access, except `CombatOverlay` (DOM) and `CombatOverlayWiring` (glue). Time is always passed in as `nowMs`.
- Wire bytes: Task 2's golden fixture is the only source of truth. Tasks 3 and 7 build their test messages from it or from `buildDebuff*`, never by hand.
- The orchestrator reconciles before Task 6: put the finished `types.ts` consumers side by side, and check that `CombatTextEvent` field use (`small`, `crit`, `over`) is identical in Task 4's output and in what Task 6 expects.

## Risks and unknowns

- **Killing blows get no number.** ACE sends no spell hit line when the target died [obs `git show origin/master:Source/ACE.Server/WorldObjects/SpellProjectile.cs`:1767].
- **DoT numbers you deal need the player's ShowDotDamage option**; otherwise no line is sent [obs `Monster_Combat.cs`:467-468]. Squelch also suppresses lines [obs `SpellProjectile.cs`:1800, `Player_Magic.cs`:1743].
- **The heritage offset for other players needs their appraisal.** If `agentAppraisals` is not filled in the DreamWeave edition, they get only the 1.1x height [?]. The builder checks before Task 9.
- **Fork class-ability stand-in spell ids may be missing from the client spell table.** Then `getSpellIconURL` falls back to the bare icon or null, and a grey chip is drawn [drv from `GameUI.ts:5109-5115`].
- **Same-named creatures can get each other's numbers.** This limit is accepted in the design [obs design `:107`].
- **If ACE rewords a line, the parser silently stops matching.** No cross-repo test pins the strings [drv from the catalogue being hand-copied]. Task 11's captured fixture reduces this but does not remove it.
- **Debuff entries for creatures that leave view stay in the store**, because the server sends nothing on leaving view (coordinator note 7) and `'maint'` removal is not hooked [obs `ServerObjectManager.ts`:2563]. They are pruned on expiry or `DeleteObject`; untimed (-1) entries stay until the session ends. Growth is bounded by the creatures seen in one session [drv].
- **The Tier 1 profiler cannot see this cost.** `tools/perf-profile.ts` runs a scene with no combat [drv from `docs/performance-budgets.md`:56-59]. The design's anti-goal (20 creatures fighting) is covered only by Task 6's operation-count tests unless a live run is added (open question 2).
- **1999-era servers will not match ACE's chat wording**, so only the event-based numbers appear there [drv].
- **The design's `main.ts` line references have drifted**, and two sites it does not list need edits [obs `git grep floating-damage-numbers-invented`].
- **An ACE server without the feed receiving the new subscribe opcode** follows the same path as the quest-feed precedent [rec]. The design has ACE deploy first.

## Open questions

- Should numbers cover stamina and mana too (drains and restores), or health only (planned default)? [obs `WorldObject_Magic.cs`:975-1004 and `SpellProjectile.cs`:1789 carry all three vitals] Choices: Health only | Add stamina/mana in other colours
- Should Task 11 add one live `perf-profile` run with about 20 spawned creatures fighting, to test the "20 creatures" anti-goal directly? [drv from `docs/performance-budgets.md`:56-59] Choices: Add the live run | Operation-count tests are enough
- Heal text wording: `+N` (planned) or a bare `N` in green? It is player-facing text, so it is the orchestrator's call [obs design `:112` gives no sign]. Choices: +N | N

## Friction

- `git show 74ec6915^` failed: the "sync commit" is the repo's root, so the removed modules cannot be recovered from history at all.
- `git log -S "class FloatingText"` reported `74ec6915` only because it is the root commit; the string is not in the current tree.
- The worktree has no `node_modules` or `dat`, so I ran no test, typecheck or census. All commands above are unexecuted, and their budgets are estimates.
- The design's `main.ts` line references were already off by 1-15 lines one day after it was written.

OBJECTIVE: not met - plan delivered; the build, review and PR are still to do. PRs: none
# Web UI Snapping Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** On the DreamWeave web client, a HUD window dropped within 12 px of a screen edge or another window stays stuck there when the browser is resized. The snap intent is stored per character on the server in a web-only record. Positions stay in the retail PlayerModule blob, so the desktop client still opens windows where they last were.

**Architecture:** ACE gets a new web-only PropertyString `WebUiLayout` (9045), plus a request/update/save opcode trio that copies the World Pins feed pattern (`DreamWeavePinsHandler`, `PinWire`, golden-hex contract doc). dw-web gets a pure snap model (detect, resolve, derive, defaults), a session feed and a `SnapController`. The controller hooks into GameUI's existing floaty-geometry chokepoints (`getFloatyWindowGeometry`, `reclampFloatyWindowsToScreen`, the drag `onUp` handlers). Every resolved position is written back through the existing `persistFloatyWindowGeometry` / `persistFloatyChatState` paths, so the desktop client sees it.

**Tech Stack:** C# net10.0 and MSTest (ACE). TypeScript, vitest with happy-dom, and `tsc --noEmit` (dw-web).

**Spec:** Claude Doc "Web client UI snapping - scope" (https://claude.ai/artifact/MDjzjCph42Krx7QXH8HCN2) + the design above

## Global Constraints
- Snap threshold: 12 HUD design px (`hudLogicalWidth()/hudLogicalHeight()` space). Inclusive: a gap <= 12 snaps.
- Record: `PropertyString.WebUiLayout = 9045`. Value is UTF-8 JSON, 1..8192 bytes, `"v":1`, at most 32 windows. Window keys and `to` values match `^[1-9][0-9]{0,2}$`. Numbers are finite: `dx`/`dy` in [0, 10000], `o` in [-10000, 10000].
- Opcodes: `UiLayoutRequest = 0x4457000F` (C2S, `u32 version`), `UiLayoutUpdate = 0x44570010` (S2C, UIQueue, `u32 version, u32 kind (0 Layout / 1 None), u32 byteLength, bytes`), `UiLayoutSave = 0x44570011` (C2S, `u32 version, u32 byteLength, bytes`). Little-endian, no padding.
- Rate limits: Request 1 per 2 s per session (`WebSummaryRateGate`). Save 4 per rolling 2 s per session (`UiLayoutSaveGate`). Client save is a trailing throttle with `SAVE_MIN_INTERVAL_MS = 650`.
- Snappable window ids: 2, 3, 4, 5, 8, 9, 10, 11, 12, 13, 14, 15, 17. Excluded: 6 (transaction dock), 7 (examine), 20 (pins panel).
- Leader exclusion (orchestrator ruling 2026-12-05): window 9 (panels window) is never a follow-snap leader, because it is hidden whenever no panel is open. `NON_LEADER_WINDOW_IDS = [9]`; `detectSnap` skips it as a window candidate, and a stored `to:"9"` is treated as a missing leader (fallback). Window 9 itself still snaps to screen edges.
- Pins panel (20) stays out of scope (orchestrator ruling 2026-12-05).
- Default intents, applied only when the server answers `None`: `14 {h:right,v:top,dx:0,dy:0}`, `9 {h:right,v:bottom,dx:0,dy:100}`, `8 {h:left,v:bottom,dx:0,dy:0}`, `12 {h:left,v:top,dx:0,dy:0}`.
- JSON key order when serializing: windows in ascending numeric id. Screen snap: `h, v, dx, dy`, with `dx` written whenever `h` is present and `dy` whenever `v` is present. Follow snap: `to, edge, align, o`.
- The retail blob's shape does not change. Only x/y/w/h values go through the existing persist paths.
- `WebUiLayout` is never `[SendOnLogin]` and never `[AssessmentProperty]`.
- No desktop client change, no SQL migration (the `biota_properties_string.value` column is TEXT [obs ACE Database/Base/ShardBase.sql:571]), no new ACE command, so no `command-classification.tsv` row.
- DreamWeave code goes under `packages/renderer/src/dreamweave/ui/snap/`. Upstream files only get hook calls, guarded by `this.windowSnap`, which is non-null only when `isDreamWeave()`.
- Guide bars are 3 px thick, use `zLayer(ZLayer.TOOLTIP)` and `pointerEvents: 'none'`.
- All positions are rounded through `clampWindowPosition` [obs dreamweave-web packages/renderer/src/ui/FloatyWindowModel.ts:231].
- ASCII hyphens only. In ACE commands, never put `PATH=` in the same command as `git commit` (the commit guard denies it). Run `export PATH="$HOME/.dotnet:$PATH"` in its own call.

## Review Focus
1. **Character switch with a save pending.** A drop on character A, then logout within 600 ms, must never send A's layout after teardown or under character B. The test goes in Task B1 (`teardown cancels pending save`).
2. **The server reply arrives after the player already dropped a window this session.** The stale record must not overwrite the in-session drop: for touched windows, session intents win. The test goes in Task B2 (`load after drop keeps the session drop`).
3. **A stored record with a loop or a leader this era never renders** (for example `to:"17"` while the stacked vitals 11 are shown). Resolve must terminate and fall back, never recurse or lose the window off-screen. Tests go in Task A1 (`cycle resolves to fallback`, `missing leader resolves to fallback`).
4. **The browser is resized during a drag.** The resize reflow must not re-place the window being dragged. The test goes in Task B3 (`reclamp skips the window under drag`).
5. **A snapped window bigger than the screen** (a tiny browser, or main chat maximized). A bottom snap must clamp to y = 0, never a negative y. The test goes in Task A1 (`oversize bottom snap clamps to 0`).

---

## ACE PR 1 - `WebUiLayout` property + store/load path (branch `feat/web-ui-layout`)

Worktree: `git -C /home/danie/repos/ACE worktree add /home/danie/repos/ACE-wt/web-ui-layout -b feat/web-ui-layout origin/master`. Every path below is relative to that root.

### Task ACE1: Reserve the id, add the enum member and the opcodes (worker)

**Files**
- Modify `Source/property-registry.tsv:410` (insert the 9045 row after `PinSlot5`).
- Modify `Source/ACE.Entity/Enum/Properties/PropertyString.cs:328-330` (new member after `PinSlot5 = 9043`).
- Modify `Source/ACE.Server/Network/GameMessages/GameMessageOpcode.cs:108-112` (after `PinRequest = 0x4457000B`).

**Free-id check (done this session).**
- The highest PropertyString on master is 9043 [obs registry row 410; PropertyString.cs:329].
- Open PR #2523 reserves 9044 `QuestTrackerPrimary` [obs `gh pr diff 2523 | grep '^+PropertyString'`].
- Open PRs #2524 and #2525 add no property rows [obs same grep].
- #2524 claims opcodes 0x4457000C-0x4457000E [obs `gh pr diff 2524`, GameMessageOpcode lines 714-716 of its diff].
- So **9045** and **0x4457000F-0x44570011** are free as of `gh pr list --repo Awful-Waffle-Rofl/WaffleACE --state open` (3 open PRs). The worker re-runs that list and greps each diff for `9045` and `0x4457000F|0x44570010|0x44570011` before committing.

**Interfaces**
- Produces: `PropertyString.WebUiLayout = 9045` and `GameMessageOpcode.UiLayoutRequest = 0x4457000F`, `UiLayoutUpdate = 0x44570010`, `UiLayoutSave = 0x44570011`.

- [ ] Registry row (tab-separated, sorted): `PropertyString	9045	WebUiLayout	web-ui-layout	active	DreamWeave web client window snapping (Docs/WebClient/ui-layout-v1.md): on a player, versioned JSON {"v":1,"windows":{...}} of per-window snap intent, at most 8192 UTF-8 bytes, validated by ACE.Server.WebUiLayout.WebUiLayoutRecord.TryValidate. Read and written only by Player_WebUiLayout. Never SendOnLogin, never AssessmentProperty`. Use `reserved` instead if the orchestrator splits this into a registry-only PR first, per Runbook step 3 [obs ACE Docs/Runbook.md:386-390]. Expect a one-line merge conflict with #2523's 9044 row; that conflict is intended.
- [ ] Enum member, with the comment style of `PinSlot5` [obs PropertyString.cs:328]: `// DreamWeave web UI layout: on a player, the v1 snap-intent JSON. Never SendOnLogin.` then `WebUiLayout = 9045,`. Add no attributes.
- [ ] Three opcodes, with a comment `// DreamWeave web UI layout (Docs/WebClient/ui-layout-v1.md): per-character window snap intent; the retail client never sends these.`
- [ ] Run `cd Source && timeout -k 30 10m dotnet test ACE.Server.Tests --filter "FullyQualifiedName~PropertyRegistryTests"` and expect PASS.
- [ ] Commit `Source/property-registry.tsv Source/ACE.Entity/Enum/Properties/PropertyString.cs Source/ACE.Server/Network/GameMessages/GameMessageOpcode.cs`.

### Task ACE2: Wire codec and record validator (worker)

**Files**
- Create `Source/ACE.Server/WebClient/UiLayoutWire.cs`. It goes in namespace `ACE.Server.WebUiLayout`, beside `PinWire.cs` [obs Source/ACE.Server/WebClient/PinWire.cs].
- Create `Source/ACE.Server/WebClient/WebUiLayoutRecord.cs`.
- Create `Source/ACE.Server.Tests/WebUiLayout/UiLayoutWireTests.cs` and `Source/ACE.Server.Tests/WebUiLayout/WebUiLayoutRecordTests.cs`.

**Interfaces (Produces)**
```csharp
namespace ACE.Server.WebUiLayout {
  public enum UiLayoutUpdateKind : uint { Layout = 0, None = 1 }
  public static class UiLayoutWire {
    public const uint Version = 1;
    public const int MaxJsonBytes = 8192;
    /// Layout when storedJson passes WebUiLayoutRecord.TryValidate, else None (count 0). Never throws.
    public static byte[] EncodeUpdate(string storedJson);
    /// u32 version; < 4 bytes or version 0 => false. Trailing bytes ignored.
    public static bool TryParseRequest(ReadOnlySpan<byte> payload, out uint version);
    /// u32 version (must be 1), u32 len (1..8192, <= remaining), strict UTF-8 => json. Never throws.
    public static bool TryParseSave(ReadOnlySpan<byte> payload, out string json);
  }
  public static class WebUiLayoutRecord {
    public const int MaxWindows = 32;
    public static bool TryValidate(string json, out string reason);
    /// TryParseSave + TryValidate, then store(json). Returns whether store was called.
    public static bool TryApplySave(ReadOnlySpan<byte> payload, Action<string> store);
  }
}
```

**Validator rules:**
- Use `System.Text.Json.JsonDocument` with `MaxDepth = 4`. Check the byte count (`Encoding.UTF8.GetByteCount`) before parsing.
- The root has exactly the keys `v` and `windows`.
- A window value is either a follow snap (keys a subset of `{to, edge, align, o}`, with `to` required and not equal to its own key, and `edge` required) or a screen snap (keys a subset of `{h, v, dx, dy}`, with at least one of `h`/`v`).
- Enums: `h` is left or right, `v` is top or bottom, `edge`/`align` are top, bottom, left or right. Any unknown key fails.

- [ ] Failing tests. `GoldenJson`, `GoldenUpdateHex`, `GoldenNoneHex` and `GoldenSaveHex` are `internal const` in `UiLayoutWireTests`. These hex values were computed from the field layout above this session (`python3 struct.pack('<III',1,0,105)+json`); the C# encoder must reproduce them:
```csharp
internal const string GoldenJson = "{\"v\":1,\"windows\":{\"2\":{\"to\":\"8\",\"edge\":\"top\",\"align\":\"left\"},\"14\":{\"h\":\"right\",\"v\":\"top\",\"dx\":0,\"dy\":0}}}"; // 105 bytes
internal const string GoldenUpdateHex = "0100000000000000690000007b2276223a312c2277696e646f7773223a7b2232223a7b22746f223a2238222c2265646765223a22746f70222c22616c69676e223a226c656674227d2c223134223a7b2268223a227269676874222c2276223a22746f70222c226478223a302c226479223a307d7d7d";
internal const string GoldenNoneHex = "010000000100000000000000";
internal const string GoldenSaveHex = "01000000690000007b2276223a312c2277696e646f7773223a7b2232223a7b22746f223a2238222c2265646765223a22746f70222c22616c69676e223a226c656674227d2c223134223a7b2268223a227269676874222c2276223a22746f70222c226478223a302c226479223a307d7d7d";
[TestMethod] public void Update_MatchesGolden() => Assert.AreEqual(GoldenUpdateHex, Hex(UiLayoutWire.EncodeUpdate(GoldenJson)));
[TestMethod] public void Update_NullOrInvalidStored_IsNone() { Assert.AreEqual(GoldenNoneHex, Hex(UiLayoutWire.EncodeUpdate(null))); Assert.AreEqual(GoldenNoneHex, Hex(UiLayoutWire.EncodeUpdate("garbage"))); }
[TestMethod] public void Save_ParsesGolden() { Assert.IsTrue(UiLayoutWire.TryParseSave(FromHex(GoldenSaveHex), out var j)); Assert.AreEqual(GoldenJson, j); }
[TestMethod] public void Save_Rejects() {
  Assert.IsFalse(UiLayoutWire.TryParseSave(FromHex("0200000001000000" + "7b"), out _));      // version 2
  Assert.IsFalse(UiLayoutWire.TryParseSave(FromHex("0100000000000000"), out _));            // length 0
  Assert.IsFalse(UiLayoutWire.TryParseSave(FromHex("010000000a0000007b7d"), out _));        // length past end
  Assert.IsFalse(UiLayoutWire.TryParseSave(FromHex("0100000001200000"), out _));            // 8193 declared
  Assert.IsFalse(UiLayoutWire.TryParseSave(FromHex("0100000001000000ff"), out _));          // invalid UTF-8
}
[TestMethod] public void Request_Parses() { Assert.IsTrue(UiLayoutWire.TryParseRequest(FromHex("01000000"), out var v)); Assert.AreEqual(1u, v); Assert.IsFalse(UiLayoutWire.TryParseRequest(FromHex("00000000"), out _)); Assert.IsFalse(UiLayoutWire.TryParseRequest(FromHex("010000"), out _)); }
```
```csharp
// WebUiLayoutRecordTests
Assert.IsTrue(WebUiLayoutRecord.TryValidate(UiLayoutWireTests.GoldenJson, out _));
Assert.IsTrue(WebUiLayoutRecord.TryValidate("{\"v\":1,\"windows\":{}}", out _));
Assert.IsFalse(WebUiLayoutRecord.TryValidate("{\"v\":2,\"windows\":{}}", out _));
Assert.IsTrue(WebUiLayoutRecord.TryValidate(Windows(32), out _)); Assert.IsFalse(WebUiLayoutRecord.TryValidate(Windows(33), out _)); // Windows(n): ids 1..n each {"h":"left","dx":0}
var big = "{\"v\":1,\"windows\":{}" + new string(' ', 8193 - 21) + "}"; Assert.AreEqual(8193, Encoding.UTF8.GetByteCount(big)); Assert.IsFalse(WebUiLayoutRecord.TryValidate(big, out _));
foreach (var w in new[] { "\"0\":{\"h\":\"left\"}", "\"1000\":{\"h\":\"left\"}", "\"abc\":{\"h\":\"left\"}", "\"2\":{\"to\":\"8\",\"edge\":\"middle\"}",
    "\"2\":{\"h\":\"right\",\"dx\":-1}", "\"2\":{\"h\":\"right\",\"extra\":1}", "\"2\":{\"to\":\"2\",\"edge\":\"top\"}", "\"2\":{}", "\"8\":{\"h\":\"left\",\"dx\":1e309}" })
  Assert.IsFalse(WebUiLayoutRecord.TryValidate("{\"v\":1,\"windows\":{" + w + "}}", out _), w);
string stored = null; Assert.IsTrue(WebUiLayoutRecord.TryApplySave(FromHex(UiLayoutWireTests.GoldenSaveHex), s => stored = s)); Assert.AreEqual(UiLayoutWireTests.GoldenJson, stored);
stored = null; Assert.IsFalse(WebUiLayoutRecord.TryApplySave(FromHex("0100000002000000" + "7b7d"), s => stored = s)); Assert.IsNull(stored); // "{}" fails validation
```
- [ ] Run `cd Source && timeout -k 30 10m dotnet test ACE.Server.Tests --filter "FullyQualifiedName~ACE.Server.Tests.WebUiLayout"` and expect FAIL (compile errors).
- [ ] Implement the two files to these signatures, then mutation-prove one rule: delete the unknown-key check and watch `Save_Rejects`/`extra` fail. Restore it.
- [ ] Run the same command and expect PASS. Then run each class alone (`--filter "FullyQualifiedName~UiLayoutWireTests"`, then `~WebUiLayoutRecordTests`).
- [ ] Commit the 4 files.

### Task ACE3: Handler, message, Player wrapper, contract doc (worker; review after)

**Files**
- Create `Source/ACE.Server/Network/Handlers/DreamWeaveUiLayoutHandler.cs`, modelled on `DreamWeavePinsHandler.cs` [obs :16-82].
- Create `Source/ACE.Server/Network/GameMessages/Messages/GameMessageUiLayoutUpdate.cs`, modelled on `GameMessagePinUpdate.cs` [obs :7-14].
- Create `Source/ACE.Server/WorldObjects/Player_WebUiLayout.cs`.
- Create `Docs/WebClient/ui-layout-v1.md`, using the structure of `Docs/WebClient/pins-v1.md` [obs :1-35, :103-125].
- Create `Source/ACE.Server.Tests/WebUiLayout/DreamWeaveUiLayoutHandlerTests.cs`.

**Interfaces**
- Consumes: `DreamWeavePinsHandler.ReadPayload(ClientMessage)` [obs DreamWeavePinsHandler.cs:57-63], `WebSummaryRateGate` [obs DreamWeaveCharacterSummariesHandler.cs:21], `Player.EnqueueAction(new ActionEventDelegate(...))` [obs DreamWeavePinsHandler.cs:31].
- Produces:
```csharp
public sealed class UiLayoutSaveGate { public const int Limit = 4; public static readonly TimeSpan Window = TimeSpan.FromSeconds(2); public bool TryPass(long nowTicks); } // shape of PinRequestGate [obs Pins/PinRequestGate.cs:10-32]
public static class DreamWeaveUiLayoutHandler {
  [GameMessage(GameMessageOpcode.UiLayoutRequest, SessionState.WorldConnected)] public static void UiLayoutRequest(ClientMessage message, Session session); // gate -> TryParseRequest -> player.EnqueueAction(player.SendWebUiLayout)
  [GameMessage(GameMessageOpcode.UiLayoutSave, SessionState.WorldConnected)] public static void UiLayoutSave(ClientMessage message, Session session);     // gate -> WebUiLayoutRecord.TryApplySave(payload, json => player.EnqueueAction(() => player.SaveWebUiLayout(json)))
  public static bool TryAcceptRequest(ReadOnlySpan<byte> payload, WebSummaryRateGate gate, long nowTicks); // parse first, gate spent only on a valid payload
}
public class GameMessageUiLayoutUpdate : GameMessage { public GameMessageUiLayoutUpdate(byte[] body) : base(GameMessageOpcode.UiLayoutUpdate, GameMessageGroup.UIQueue) }
partial class Player { public void SendWebUiLayout(); public void SaveWebUiLayout(string json); }
// SendWebUiLayout: Session?.Network.EnqueueSend(new GameMessageUiLayoutUpdate(UiLayoutWire.EncodeUpdate(GetProperty(PropertyString.WebUiLayout))))
// SaveWebUiLayout: SetProperty(PropertyString.WebUiLayout, json)
```

- [ ] Failing tests:
```csharp
// gates
var g = new UiLayoutSaveGate(); var passed = 0; for (var i = 0; i < 5; i++) if (g.TryPass(T0 + TimeSpan.FromMilliseconds(i * 100).Ticks)) passed++; Assert.AreEqual(4, passed);
Assert.IsTrue(new UiLayoutSaveGate().TryPass(T0));
var rg = new WebSummaryRateGate(); Assert.IsFalse(DreamWeaveUiLayoutHandler.TryAcceptRequest(new byte[] {0,0,0,0}, rg, T0)); Assert.IsTrue(DreamWeaveUiLayoutHandler.TryAcceptRequest(new byte[] {1,0,0,0}, rg, T0)); Assert.IsFalse(DreamWeaveUiLayoutHandler.TryAcceptRequest(new byte[] {1,0,0,0}, rg, T0 + 1));
// never sent to the desktop client (mirrors DreamWeaveCharacterSummariesHandlerTests.cs:286-293)
var names = typeof(PropertyString).GetField(nameof(PropertyString.WebUiLayout)).GetCustomAttributes().Select(a => a.GetType().Name).ToList();
Assert.AreEqual(9045, (int)PropertyString.WebUiLayout); Assert.IsFalse(names.Any(n => n.Contains("SendOnLogin"))); Assert.IsFalse(names.Any(n => n.Contains("Assessment")));
// secondary source pins on the thin wrappers (PooledLootSourceText.MethodBody, as DreamWeaveCharacterSummariesHandlerTests.cs:228-233)
StringAssert.Contains(Body("Source/ACE.Server/WorldObjects/Player_WebUiLayout.cs", "SaveWebUiLayout"), "SetProperty(PropertyString.WebUiLayout, json)");
StringAssert.Contains(Body("Source/ACE.Server/WorldObjects/Player_WebUiLayout.cs", "SendWebUiLayout"), "UiLayoutWire.EncodeUpdate(GetProperty(PropertyString.WebUiLayout))");
StringAssert.Contains(Body("Source/ACE.Server/Network/Handlers/DreamWeaveUiLayoutHandler.cs", "UiLayoutSave"), "WebUiLayoutRecord.TryApplySave(");
// contract doc carries the goldens (as PinWireTests.cs:158)
var doc = PooledLootSourceText.ReadRaw("Docs/WebClient/ui-layout-v1.md").Replace("\r\n", "\n");
StringAssert.Contains(doc, UiLayoutWireTests.GoldenUpdateHex); StringAssert.Contains(doc, UiLayoutWireTests.GoldenNoneHex); StringAssert.Contains(doc, UiLayoutWireTests.GoldenSaveHex); StringAssert.Contains(doc, UiLayoutWireTests.GoldenJson);
```
- [ ] Run `timeout -k 30 10m dotnet test ACE.Server.Tests --filter "FullyQualifiedName~DreamWeaveUiLayoutHandlerTests"` and expect FAIL.
- [ ] Implement. The doc has the status "frozen", the message table, the record schema with every validator rule from ACE2, the rate limits, "the retail client never sends these", and a "Golden samples" section with the 4 strings.
- [ ] Run each of the 3 WebUiLayout classes alone, then `tools/test-changed.sh` (wrapped: `timeout -k 30 30m tools/test-changed.sh`). Both expect PASS. Then run `timeout -k 30 30m dotnet build ACE.sln -c Debug -p:Platform=x64` and expect 0 errors.
- [ ] Commit the 5 files. Open a draft PR, then hand it to `code-reviewer` (a player-invokable handler is a review trigger). The PR's how-to-test line says: live check after deploy. A web login on stage, then moving the radar to an edge, then re-login, must show the radar still snapped (owner-only).

---

## dw-web PR A - pure snap model (branch `feat/ui-snap-model`)

Worktree: `git -C /home/danie/repos/dreamweave-web worktree add /home/danie/repos/dreamweave-web-wt/ui-snap-model -b feat/ui-snap-model origin/main`, then `npm ci`.

### Task A1: `snapModel.ts` (worker)

**Files**
- Create `packages/renderer/src/dreamweave/ui/snap/snapModel.ts`.
- Create `tests/verify-dreamweave-ui-snap-model.ts`.

**Interfaces**
- Consumes: `clampWindowPosition(x, y, w, h, screenW, screenH)` [obs FloatyWindowModel.ts:231-238].
- Produces:
```ts
export const SNAP_THRESHOLD_PX = 12; export const GUIDE_PX = 3; export const LAYOUT_VERSION = 1; export const LAYOUT_MAX_BYTES = 8192;
export const SNAPPABLE_WINDOW_IDS: readonly number[] = [2, 3, 4, 5, 8, 9, 10, 11, 12, 13, 14, 15, 17];
export const NON_LEADER_WINDOW_IDS: readonly number[] = [9];
export type HEdge = 'left' | 'right'; export type VEdge = 'top' | 'bottom'; export type Side = 'top' | 'bottom' | 'left' | 'right';
export interface ScreenSnap { h?: HEdge; v?: VEdge; dx?: number; dy?: number }
export interface FollowSnap { to: number; edge: Side; align?: Side; o?: number }   // `to` serialized as a decimal string
export type WindowSnap = ScreenSnap | FollowSnap;
export const isFollow = (s: WindowSnap): s is FollowSnap => 'to' in s;
export interface UiLayout { windows: Map<number, WindowSnap> }
export interface Rect { x: number; y: number; w: number; h: number }
export interface Screen { w: number; h: number }
export interface SnapResult { snap: WindowSnap | null; rect: Rect; guides: Rect[] }
export function parseUiLayout(json: string): UiLayout | null;            // null on bad JSON / v != 1 / not an object; drops only the invalid window entries; never throws
export function serializeUiLayout(layout: UiLayout): string;             // key order per Global Constraints
export function defaultLayout(): UiLayout;
export function wouldLoop(layout: UiLayout, follower: number, leader: number): boolean;
export function detectSnap(windowId: number, rect: Rect, others: ReadonlyMap<number, Rect>, screen: Screen, layout: UiLayout, threshold?: number): SnapResult;
export function resolveLayout(layout: UiLayout, sizes: ReadonlyMap<number, { w: number; h: number }>, fallback: ReadonlyMap<number, { x: number; y: number }>, screen: Screen): Map<number, { x: number; y: number }>;
export function convertOrphans(layout: UiLayout, visible: ReadonlyMap<number, Rect>, screen: Screen): UiLayout; // followers whose leader is not in `visible`
export function deriveFromPositions(rects: ReadonlyMap<number, Rect>, screen: Screen, threshold?: number): UiLayout;
```

**Algorithms (the tests do not fully fix these, so implement them exactly):**
- `detectSnap`:
  1. Screen candidates. On the horizontal axis, gapL = x and gapR = W - (x + w); take the smaller one if it is <= T (a tie goes to left). On the vertical axis, gapT = y and gapB = H - (y + h); same rule, a tie goes to top.
  2. Window candidates. For each visible `other` (L) that is not self and where `!wouldLoop(layout, windowId, L.id)`: `edge:'bottom'` if |y - (L.y+L.h)| <= T, `edge:'top'` if |(y+h) - L.y| <= T, both requiring the horizontal spans to overlap. `edge:'right'` if |x - (L.x+L.w)| <= T, `edge:'left'` if |(x+w) - L.x| <= T, both requiring the vertical spans to overlap. Keep the candidate with the minimum gap (a tie goes to the lower window id).
  3. If the window candidate's axis (top/bottom = vertical, left/right = horizontal) has no screen candidate, the result is a FollowSnap. On the parallel axis, set `align` to whichever matching edge of L is within T (nearest wins, a tie goes to left/top). Otherwise set `o` = x - L.x for top/bottom contact, or y - L.y for left/right contact.
  4. Otherwise build a ScreenSnap from the screen candidates with dx/dy = 0. If there is none, `snap: null`.
  5. `rect` is the flush position from `resolveOne`, then clamped. `guides` is one 3 px bar per stuck edge, along the screen edge or along L's contact edge (spanning L).
- `resolveLayout`. Resolve one window as follows:
  - ScreenSnap: x = `h==='left' ? dx : h==='right' ? W-w-dx : fallback.x`, and y likewise with `v`/`dy`.
  - FollowSnap against the leader's resolved and clamped rect: `bottom` gives y = L.y+L.h, `top` gives y = L.y-h, `right` gives x = L.x+L.w, `left` gives x = L.x-w. On the parallel axis, `align` left/top gives L.x / L.y, `align` right/bottom gives L.x+L.w-w / L.y+L.h-h, and otherwise L.x+o / L.y+o.
  - Order: depth-first search along `to` with an on-stack set. A window on a cycle, whose leader has no size entry, or with no fallback uses its fallback (or is omitted if it has no fallback). Every output goes through `clampWindowPosition`. The search depth is bounded by `windows.size`.
- `wouldLoop`: walk `to` from `leader` for at most `windows.size + 1` steps, returning true if it reaches `follower`.
- `convertOrphans`: the nearest single screen edge to the follower's current rect, with the gap kept (`dx`/`dy` = the gap). Ties go in the order left, right, top, bottom.
- `deriveFromPositions`: per window, take the screen candidates as in `detectSnap` step 1, but keep the actual gap in `dx`/`dy`. Never produce follow snaps. Windows with no candidate are absent.

- [ ] Failing tests on screen `S = {w:1024,h:768}`, one `it` each:
```ts
const L = (o: Record<number, WindowSnap>) => ({ windows: new Map(Object.entries(o).map(([k, v]) => [Number(k), v])) });
const GOLDEN = '{"v":1,"windows":{"2":{"to":"8","edge":"top","align":"left"},"14":{"h":"right","v":"top","dx":0,"dy":0}}}';
expect(serializeUiLayout(parseUiLayout(GOLDEN)!)).toBe(GOLDEN);
expect(parseUiLayout('nope')).toBeNull(); expect(parseUiLayout('{"v":2,"windows":{}}')).toBeNull();
expect([...parseUiLayout('{"v":1,"windows":{"2":{"edge":"x"},"8":{"h":"left","dx":0}}}')!.windows.keys()]).toEqual([8]);
expect(serializeUiLayout(defaultLayout())).toBe('{"v":1,"windows":{"8":{"h":"left","v":"bottom","dx":0,"dy":0},"9":{"to":"10","edge":"top","align":"right"},"10":{"h":"right","v":"bottom","dx":0,"dy":0},"12":{"h":"left","v":"top","dx":0,"dy":0},"14":{"h":"right","v":"top","dx":0,"dy":0}}}');
// corner snap
expect(detectSnap(14, { x: 868, y: 5, w: 150, h: 150 }, new Map(), S, L({}))).toEqual({ snap: { h: 'right', v: 'top', dx: 0, dy: 0 }, rect: { x: 874, y: 0, w: 150, h: 150 }, guides: [{ x: 1021, y: 0, w: 3, h: 768 }, { x: 0, y: 0, w: 1024, h: 3 }] });
// 13 px = no snap
expect(detectSnap(14, { x: 861, y: 13, w: 150, h: 150 }, new Map(), S, L({})).snap).toBeNull();
// follow with free offset
expect(detectSnap(2, { x: 60, y: 560, w: 300, h: 100 }, new Map([[8, { x: 0, y: 668, w: 410, h: 100 }]]), S, L({})).snap).toEqual({ to: 8, edge: 'top', o: 60 });
// loop refused
expect(detectSnap(2, { x: 60, y: 560, w: 300, h: 100 }, new Map([[8, { x: 0, y: 668, w: 410, h: 100 }]]), S, L({ 8: { to: 2, edge: 'bottom', align: 'left' } })).snap).toBeNull();
// resolve + browser resize
const lay = L({ 14: { h: 'right', v: 'top', dx: 0, dy: 0 }, 9: { h: 'right', v: 'bottom', dx: 0, dy: 100 }, 8: { h: 'left', v: 'bottom', dx: 0, dy: 0 }, 2: { to: 8, edge: 'top', align: 'left' } });
const sizes = new Map([[14, { w: 150, h: 150 }], [9, { w: 310, h: 372 }], [8, { w: 410, h: 100 }], [2, { w: 300, h: 100 }]]);
expect(Object.fromEntries(resolveLayout(lay, sizes, new Map(), S))).toEqual({ 14: { x: 874, y: 0 }, 9: { x: 714, y: 296 }, 8: { x: 0, y: 668 }, 2: { x: 0, y: 568 } });
expect(Object.fromEntries(resolveLayout(lay, sizes, new Map(), { w: 1280, h: 720 }))).toEqual({ 14: { x: 1130, y: 0 }, 9: { x: 970, y: 248 }, 8: { x: 0, y: 620 }, 2: { x: 0, y: 520 } });
// one axis only
expect(resolveLayout(L({ 14: { h: 'right', dx: 0 } }), new Map([[14, { w: 150, h: 150 }]]), new Map([[14, { x: 100, y: 300 }]]), S).get(14)).toEqual({ x: 874, y: 300 });
// Review Focus 3: cycle and missing leader
const cyc = L({ 8: { to: 2, edge: 'top', align: 'left' }, 2: { to: 8, edge: 'top', align: 'left' } });
expect(Object.fromEntries(resolveLayout(cyc, sizes, new Map([[8, { x: 0, y: 668 }], [2, { x: 50, y: 50 }]]), S))).toEqual({ 8: { x: 0, y: 668 }, 2: { x: 50, y: 50 } });
expect(resolveLayout(L({ 2: { to: 17, edge: 'bottom', align: 'left' } }), sizes, new Map([[2, { x: 50, y: 50 }]]), S).get(2)).toEqual({ x: 50, y: 50 });
// Review Focus 5: oversize
expect(resolveLayout(L({ 8: { h: 'left', v: 'bottom', dx: 0, dy: 0 } }), new Map([[8, { w: 410, h: 900 }]]), new Map(), S).get(8)).toEqual({ x: 0, y: 0 });
// orphan conversion
expect(convertOrphans(L({ 2: { to: 9, edge: 'left', align: 'top' } }), new Map([[2, { x: 400, y: 300, w: 300, h: 100 }]]), S).windows.get(2)).toEqual({ v: 'top', dy: 300 });
// first-rollout derivation
expect(Object.fromEntries(deriveFromPositions(new Map([[14, { x: 867, y: 0, w: 150, h: 150 }], [8, { x: 0, y: 668, w: 410, h: 100 }], [10, { x: 500, y: 300, w: 310, h: 100 }]]), S).windows))
  .toEqual({ 14: { h: 'right', v: 'top', dx: 7, dy: 0 }, 8: { h: 'left', v: 'bottom', dx: 0, dy: 0 } });
expect(wouldLoop(L({ 8: { to: 9, edge: 'top' }, 9: { to: 2, edge: 'top' } }), 2, 8)).toBe(true);
// window 9 is never a leader: a window touching its top edge gets no follow snap, and a stored to:9 falls back
expect(detectSnap(2, { x: 700, y: 186, w: 300, h: 100 }, new Map([[9, { x: 714, y: 296, w: 310, h: 372 }]]), S, L({})).snap).toBeNull();
expect(resolveLayout(L({ 2: { to: 9, edge: 'top', align: 'left' } }), new Map([[9, { w: 310, h: 372 }], [2, { w: 300, h: 100 }]]), new Map([[2, { x: 50, y: 50 }]]), S).get(2)).toEqual({ x: 50, y: 50 });
```
- [ ] Run `ACJS_TEST_LOCK=0 timeout -k 30 300 npx vitest run tests/verify-dreamweave-ui-snap-model.ts` and expect FAIL (module missing).
- [ ] Implement to the algorithms above.
- [ ] Run the same command and expect PASS. Then run `timeout -k 30 600 npx tsc -p tsconfig.json --noEmit` and expect 0 errors. Mutation-prove the cycle guard: remove the on-stack check, watch the cycle test fail or time out, then restore with `cp`.
- [ ] Commit `packages/renderer/src/dreamweave/ui/snap/snapModel.ts tests/verify-dreamweave-ui-snap-model.ts`. Open a draft PR with `--repo Awful-Waffle-Rofl/dreamweave-web --base main`.

---

## dw-web PR B - wiring, persistence, defaults, reset (branch `feat/ui-snap-wiring`, stacked on PR A)

### Task B1: wire codec + session feed (worker)

**Files**
- Create `packages/renderer/src/dreamweave/ui/snap/uiLayoutWire.ts` and `packages/renderer/src/dreamweave/ui/snap/uiLayoutSession.ts`. They mirror `pins/pinWire.ts` and `pins/pinFeed.ts`/`wirePins.ts` [obs dreamweave-web packages/renderer/src/dreamweave/pins/pinFeed.ts:1-80; wirePins.ts:1-36].
- Create `tests/fixtures/dreamweave-ui-layout-v1-golden.hex`, copied verbatim from ACE `Docs/WebClient/ui-layout-v1.md`. That copy satisfies the generated-fixture rule, because the hex is the C# encoder's output.
- Create `tests/verify-dreamweave-ui-layout-wire.ts`.

**Interfaces (Produces)**
```ts
export const UI_LAYOUT_REQUEST = 0x4457000f; export const UI_LAYOUT_UPDATE = 0x44570010; export const UI_LAYOUT_SAVE = 0x44570011; export const UI_LAYOUT_WIRE_VERSION = 1;
export function buildUiLayoutRequestMessage(): Uint8Array;              // opcode LE + u32 1
export function buildUiLayoutSaveMessage(json: string): Uint8Array;     // throws RangeError for 0 or > 8192 UTF-8 bytes
export type UiLayoutUpdate = { kind: 'layout'; json: string } | { kind: 'none' };
export function parseUiLayoutUpdate(payload: Uint8Array): { ok: true; msg: UiLayoutUpdate } | { ok: false; reason: string }; // never throws
export const SAVE_MIN_INTERVAL_MS = 650;
export interface UiLayoutSessionDeps { send(bytes: Uint8Array): void; log(text: string): void; onLoaded(json: string | null): void; now(): number; setTimer(fn: () => void, ms: number): unknown; clearTimer(h: unknown): void }
export interface UiLayoutSession { readonly answered: boolean; request(): boolean; onConnectionEvent(e: { type: string; data?: unknown }): boolean; save(json: string): void; teardown(): void }
export function wireUiLayout(deps: UiLayoutSessionDeps): UiLayoutSession;
```
Semantics:
- `request()` sends only while it is unanswered.
- An update that arrives when none was requested is ignored.
- `save()` is a trailing throttle: the first save sends at once, and later ones within 600 ms collapse into one send of the latest JSON at the 600 ms mark.
- `teardown()` cancels the pending timer and re-arms `answered=false`.
- A `'disconnected'` connection event calls `teardown()`.

- [ ] Failing tests:
  - Golden parse/build against the fixture: `parseUiLayoutUpdate(GOLDEN.update)` gives `{kind:'layout', json: GOLDEN_JSON}`, and `buildUiLayoutSaveMessage(GOLDEN_JSON).slice(4)` equals `GOLDEN.save`.
  - `parseUiLayoutUpdate(GOLDEN.none)` gives `{kind:'none'}`.
  - A truncated payload gives `ok:false`.
  - `buildUiLayoutSaveMessage('x'.repeat(8193))` throws.
  - Session with a fake clock: `save('a')` at t=0 sends 1. `save('b')` at t=100 and `save('c')` at t=200 send nothing until the timer fires at t=600, which sends exactly 1 more, carrying `c`.
  - **Review Focus 1 (`teardown cancels pending save`):** `save('a')`, `save('b')`, `teardown()`, then fire every timer. The sent count stays 1.
  - `request()` twice before an answer sends 2 (a server-side gate drop is harmless). After an update it returns false.
  - An update with no prior `request()` does not call `onLoaded`.
- [ ] Run `ACJS_TEST_LOCK=0 timeout -k 30 300 npx vitest run tests/verify-dreamweave-ui-layout-wire.ts` and expect FAIL. Implement. Rerun and expect PASS. Run `tsc --noEmit`.
- [ ] Commit the 4 files.

### Task B2: `SnapController` (worker)

**Files**
- Create `packages/renderer/src/dreamweave/ui/snap/snapController.ts`.
- Create `tests/verify-dreamweave-ui-snap-controller.ts`.

**Interfaces**
```ts
export interface WindowSnapHooks {               // what GameUI / SquareRadar call (imported as a type by GameUI)
  placeFor(windowId: number, w?: number, h?: number): { x: number; y: number } | null; // w/h undefined => last size seen in rects()
  dragMove(windowId: number, rect: Rect, altKey: boolean): void;
  drop(windowId: number, rect: Rect, altKey: boolean): Rect;
  adjustResize(windowId: number, rect: Rect): Rect;
  screenResized(): void;
  resetLayout(): void;
  isDragging(windowId: number): boolean;
  cancelDrag(windowId: number): void;   // orchestrator ruling 2026-12-05: every drag ends with exactly one of drop() or cancelDrag()
}
export interface SnapControllerDeps {
  screen(): Screen; rects(): ReadonlyMap<number, Rect>; fallback(windowId: number): { x: number; y: number } | null;
  applyPositions(pos: ReadonlyMap<number, { x: number; y: number }>): void; clearGeometry(windowIds: readonly number[]): void;
  showGuides(guides: Rect[]): void; save(json: string): void;
}
export class SnapController implements WindowSnapHooks { constructor(deps: SnapControllerDeps); get loaded(): boolean; onLayoutLoaded(json: string | null): void; teardown(): void; }
```
Behaviour:
- Before `onLayoutLoaded`, `placeFor` returns null for windows not touched in this session.
- `onLayoutLoaded(null)` builds the layout per window in `SNAPPABLE_WINDOW_IDS`. If `fallback(id)` is non-null, use `deriveFromPositions` over `rects()`. Otherwise use the `defaultLayout()` entry, if there is one. It then saves.
- Windows dropped this session keep their session intent over both loaded and derived intents.
- After load: `convertOrphans`, then `applyPositions(resolveLayout(...))`, and save if the orphan conversion changed anything OR any window was dropped this session before the load (orchestrator ruling 2026-12-05: the session feed drops every save made before the layout reply, so the merged layout must be re-saved here).
- Before load, `drop` still updates session intents and positions but its save is a no-op at the feed level; do not rely on it reaching the server.
- `drop`:
  - With `altKey` or no candidate, the window becomes unsnapped and its entry is deleted.
  - Otherwise the result is the `detectSnap` intent.
  - `showGuides([])` is always called. `applyPositions` receives the followers' re-resolved positions. A save happens only when the intent changed.
- `dragMove` shows guides from `detectSnap`, or `[]` when `altKey` is held.
- `adjustResize` returns the rect with x/y from `resolveLayout` for that window at the given size.
- `screenResized` calls `applyPositions(resolveLayout(...))` for every snapped window except the one under drag.
- `resetLayout` sets the layout to `defaultLayout()`, calls `clearGeometry(SNAPPABLE ids not in defaults)`, then `applyPositions` and a save.
- `teardown` clears all state.

- [ ] Failing tests use a fake deps object that records calls (S = 1024x768):
  - `onLayoutLoaded(null)` with `fallback(14) = {x:867,y:0}` and rects `{14:{867,0,150,150}}`, and no fallback for 8. Saved JSON = `{"v":1,"windows":{"8":{"h":"left","v":"bottom","dx":0,"dy":0},"9":{"to":"10","edge":"top","align":"right"},"10":{"h":"right","v":"bottom","dx":0,"dy":0},"12":{"h":"left","v":"top","dx":0,"dy":0},"14":{"h":"right","v":"top","dx":7,"dy":0}}}`.
  - Drop of leader 8 at `{0,600,410,100}` with follower 2 `{to:8,edge:'top',align:'left'}` (2 at 300x100). `applyPositions` receives `{2:{x:0,y:500}}`.
  - Drop with `altKey=true` on a snapped 14 deletes 14 from the next saved JSON.
  - **Review Focus 2 (`load after drop keeps the session drop`):** drop 14 at `{100,300,150,150}` (unsnapped), then `onLayoutLoaded(GOLDEN with 14 right/top)`. `placeFor(14,150,150)` returns null and the save carries no `"14"`.
  - `adjustResize(14, {x:800,y:0,w:120,h:120})` with 14 snapped right gives `{x:904,y:0,w:120,h:120}`.
  - `teardown()` makes `placeFor(14,150,150)` null.
- [ ] Run, expect FAIL, implement, run, expect PASS. Then `tsc --noEmit`. Commit both files.

### Task B3: GameUI and SquareRadar hooks + guide overlay (engineer)

**Files**
- Modify `packages/renderer/src/ui/GameUI.ts` at these points:
  - New public field `windowSnap: WindowSnapHooks | null = null` near `floatyWindowGeometry` (`:2122`).
  - `getFloatyWindowGeometry` (`:11701-11714`): overlay `placeFor(windowId, geo.w, geo.h)` x/y when it is non-null.
  - `wireFloatyWindowBorders` move handler (`:11818-11843`): `dragMove` after the clamp in `onMove`; in `onUp(ue)`, `drop(windowId, end, ue.altKey)`, apply the returned rect, then `persist()`. Keep the unmoved-press rule (no drop call).
  - The resize handler (`:11866-11910`): `adjustResize` in `onMove` and `onUp`.
  - The floaty chat drag (`:16436-16455`): same as the move handler.
  - `reclampFloatyWindowsToScreen` `place()` (`:21721-21736`): prefer `placeFor(windowId, w, h)` over the cache, and skip `isDragging(windowId)`.
  - `reanchorVitalsCluster` (`:12437-12452`): same preference.
  - The resize listener (`:4095-4114`): `this.windowSnap?.screenResized()` after `reclampFloatyWindowsToScreen()`.
  - The DreamWeave options block (`:31930-31937`): `addActionRow(content, UI_LAYOUT_RESET_LABEL, () => this.windowSnap?.resetLayout())`.
- New public GameUI methods: `snapWindowRects(): Map<number, Rect>`, `applySnapPositions(pos)`, `resetSnapWindowGeometry(ids)`.
- Modify `packages/renderer/src/ui/radar/SquareRadar.ts`: deps interface `:88-107` gains optional `onDragMove?(r: Rect, alt: boolean): void`, `onDrop?(r: Rect, alt: boolean): Rect` and `onResize?(r: Rect): Rect`. Call them in `beginMove` (`:473`) and `beginResize` (`:509`). Add `get element(): HTMLElement`. Wire them in `buildSquareRadar` (`GameUI.ts:12611-12625`).
- Create `packages/renderer/src/dreamweave/ui/snap/snapGuides.ts`: `export function createSnapGuides(host: HTMLElement): { show(guides: Rect[]): void; clear(): void }`.
- Create `tests/verify-dreamweave-ui-snap-gameui.ts`.

**Interfaces**
- Consumes: `WindowSnapHooks` (B2).
- Produces `snapWindowRects()`. It covers only visible elements and uses the same element list as `reclampFloatyWindowsToScreen` [obs GameUI.ts:21738-21748], plus the panels-window wrapper when shown and the vitals container under its mode's id (11 or 17 [obs GameUI.ts:12442]). For id 15, take whichever of `combatBar`/`spellBarPanelEl` is displayed [obs GameUI.ts:21738-21739].
- `applySnapPositions(pos)` sets each element's left/top. For each window whose stored geometry differs, it calls `persistFloatyWindowGeometry(id, {...geo, x, y})` (`persistFloatyChatState(index)` for ids 2-5). This is the owner-ruled write-back that lets the desktop client see the snapped position.

- [ ] Failing tests (behavioural with `mountGameUI` [obs tests/_harness/gameui.ts:50]; never source-text pins):
  - Drag through `wireFloatyWindowBorders` with a hand-built handle: `{elements: Map([[1, bar]]), descs: Map([[ROOT, {properties: new Map()}], [1, {type: 2}]])}`. Attach a fake `windowSnap` whose `drop` returns `{x:874,y:0,w:150,h:30}`. Dispatch `mousedown`, `mousemove` and `mouseup` (`altKey: true`) as `new H.win.MouseEvent(...)`. Assert that `drop` was called once with `altKey === true`, that `container.style.left === '874px'`, and that `getFloatyWindowGeometry(12)` gives x 874.
  - A press with no move calls `drop` 0 times.
  - With `windowSnap.placeFor(12) => {x:10, y:20}`, `getFloatyWindowGeometry(12)` gives `{x:10, y:20}` even when a different x/y is stored.
  - **Review Focus 4 (`reclamp skips the window under drag`):** with `isDragging(12) === true`, a window `resize` event leaves the strip's left/top unchanged.
  - `createSnapGuides(host).show([{x:1021,y:0,w:3,h:768}])` adds one child with left `1021px`, width `3px` and `pointerEvents` `none`. `clear()` removes it.
  - `resetSnapWindowGeometry([10])` leaves `getFloatyWindowGeometry(10)` with no x/y, and the toolbar's left/top equal a fresh `mountGameUI` at the same size. The comparison value comes from the fresh mount, never from hand-typed numbers.
  - The Options panel's DreamWeave block has a row labelled `UI_LAYOUT_RESET_LABEL`.
- [ ] Run `ACJS_TEST_LOCK=0 timeout -k 30 600 npx vitest run tests/verify-dreamweave-ui-snap-gameui.ts` and expect FAIL. Implement. Rerun and expect PASS.
- [ ] Run `tsc --noEmit`, `npx vitest run tests/verify-orphan-imports-dropped.ts`, and every existing test that imports `GameUI` or `SquareRadar` and touches geometry: `tests/verify-combat-window-restore.ts`, `tests/verify-dreamweave-chat-tabs-host.ts`, `tests/verify-core18e-inventory-panels-window.ts`, plus `git grep -l SquareRadar tests/`. Compare against the same files at the base commit.
- [ ] Commit the explicit paths.

### Task B4: main.ts wiring (engineer)

**Files**
- Modify `packages/renderer/src/main.ts`:
  - Session creation beside `wirePins` (`:9786-9792`).
  - `request()` right after `gameUI.setServerChatWindowOptions(...)` in the PlayerDescription handler (`:12195`), and again in the LoginComplete send (`:9905-9910`).
  - The `'message'` dispatch (`:20658-20660`).
  - The `disconnected` listener (`:9786-9787`).
  - `teardownWorldState` (`:6867`): `uiLayout.teardown(); snapController.teardown(); gameUI.windowSnap = null` and re-attach for the next session.
- Create `packages/renderer/src/dreamweave/ui/snap/wireWindowSnap.ts`, the one function main.ts calls, so the wiring is testable without main.ts: `export function wireWindowSnap(deps: { gameUI: Pick<GameUI, 'snapWindowRects' | 'applySnapPositions' | 'resetSnapWindowGeometry' | 'hudScreen' | 'storedWindowPosition'> & { windowSnap: WindowSnapHooks | null; hudContainer: HTMLElement }; send(bytes: Uint8Array): void; log(t: string): void }): { session: UiLayoutSession; controller: SnapController; onPlayerDescription(): void; onLoginComplete(): void; onConnectionEvent(e: { type: string; data?: unknown }): void; teardown(): void }`. Add the two small public GameUI accessors `hudScreen(): Screen` and `storedWindowPosition(id): {x,y} | null` in B3 if they are missing.
- Create `tests/verify-dreamweave-ui-snap-wiring.ts`.

- [ ] Failing tests, using a fake gameUI plus a real `wireUiLayout` with a fake connection that delivers to every listener, as in pins-feed:
  - `onPlayerDescription()` sends exactly one message whose first 4 bytes are `0f 00 57 44`.
  - A `'message'` event `{type:'direct', opcode: 0x44570010, payload: GOLDEN.update}` makes `applySnapPositions` receive 14 at `{x: W-150, y: 0}` for a 150x150 rect.
  - After `teardown()`, `gameUI.windowSnap` is null and a pending save never sends.
- [ ] Run, expect FAIL, implement, run, expect PASS.
- [ ] Run `tsc --noEmit` and `tests/verify-orphan-imports-dropped.ts`. Then do the full run with a baseline: `ACJS_TEST_WORKERS=2 timeout -k 30 5400 npx vitest run`. Budget that as lock wait plus the run, check `/tmp/acjs-vitest.lock/owner.json` first, and compare the failing-file sets against the same run at `origin/main` in a throwaway worktree.
- [ ] Commit, open a draft PR (`--repo Awful-Waffle-Rofl/dreamweave-web --base main`), then hand it to `code-reviewer` with this plan and the Review Focus list. The PR's how-to-test line is an owner live check on stage after ACE PR 1 deploys, in five steps:
  1. Log in on the web, drag the radar to the top-right, the main chat to the bottom-left, and chat window 1 onto the main chat's top edge.
  2. Resize the browser: all three stay stuck.
  3. Hold Alt and drop: no snap.
  4. Re-login on the web: the layout persists.
  5. Log in on desktop: the windows sit at the last web positions.

---

## Invariants for fan-out (B3 hook sites: floaty borders move/resize, floaty chat drag, SquareRadar move/resize)
- Coordinates are HUD design px, taken after each site's existing clamp. The screen is `hudLogicalWidth()/hudLogicalHeight()`.
- `dragMove(id, rect, me.altKey)` is called on every `mousemove` after the existing clamp.
- `drop(id, rect, ue.altKey)` is called exactly once on `mouseup`, and only when the window moved. Every other drag end (mouseup with no move after a dragMove, window blur, pointer/lost-capture cancel, element removed mid-drag) calls `cancelDrag(id)` instead, so the controller never keeps a stale dragging flag. The returned rect is applied to the DOM and is the rect that gets persisted.
- `adjustResize` is called on every resize move and on the resize `mouseup`. Its rect is what gets persisted.
- No site persists directly when `windowSnap` is non-null other than through the existing persist call. No site sends network traffic.
- Every site is guarded with `this.windowSnap?.` (or the optional SquareRadar dep). With null hooks, behaviour is byte-identical to today.
- Reconciliation: after B3, dump the four sites' hook-call order side by side (`git diff` of each `onMove`/`onUp`) and confirm they match the list above.

## Risks and unknowns
- [obs ACE NetworkSession.cs:1020-1047; dw-web ClientConnection.ts:1546-1549] Both sides reassemble multi-fragment messages, so an 8 KB save splits into about 19 fragments and is accepted. [drv] Realistic records are around 1 KB.
- [?] The server sets the session to `WorldConnected` before it sends PlayerDescription. If not, the first request is dropped by the handler's state check before the gate is spent. The LoginComplete `request()` covers that case.
- [drv] Windows render before the reply arrives, so a snapped window can visibly jump once at login. Mitigation: request at PlayerDescription, the earliest world-state point.
- [drv] A drop within 600 ms of logout is lost, because the throttled save is cancelled at teardown and the server only accepts saves in `WorldConnected`.
- [?] The panels window (9) wrapper is hidden whenever no panel is open. If so, followers of 9 are converted to screen snaps at their next resolve (every login). See Open questions.
- [rec] On Windows browsers, pressing and releasing Alt alone can focus the browser menu. Holding Alt during a mouse drag usually suppresses that, but it is unverified here.
- [obs dw-web AutoPlayHud.ts:83] The DreamWeave auto-play HUD is fixed at `top:36px;left:8px` and is not a floaty window. Windows snapped to the top-left can overlap it, as they can today.
- [obs dw-web GameUI.ts:17384-17410] `setServerChatWindowOptions` re-places indicators and radar only when geometry has x/y. "Reset layout" for unsnapped windows therefore needs re-render calls per window; B3's fresh-mount comparison test is the guard.
- [obs ACE gh pr diff 2524] Opcodes 0x4457000C-E are claimed only by an open PR. Opcodes have no registry, so a third parallel feature could collide silently. Grep open PR diffs again at merge time.

## Open questions
- Panels window 9 as a leader: it is hidden whenever no panel is open [?], so under the owner's ruling its followers lose the attachment at almost every login. Should 9 be refused as a leader, or should followers keep their attachment while it is hidden?
- Should the pins panel (window 20) be snappable? It persists only in localStorage through main.ts, not the blob [obs main.ts:21111-21112]. Including it adds a main.ts placement hook.
- The player-facing label for the Options row is proposed as "Reset window layout" (`UI_LAYOUT_RESET_LABEL`). The orchestrator owns player text.

## Spec issues found
1. **The status icons and the indicator strip are the same window.** Window 12 holds the link-status indicator, the beneficial and harmful effects indicators, vitae, burden, the mini-game indicator and logout [obs dw-web GameUI.ts:12464-12471]. So "indicators (12) and the link-status/buff/debuff icon area top-left" is one default, `12 {left,top}`, which already matches its authored (0,0) [obs GameUI.ts:12481-12485]. The buff and debuff lists render in the panels window 9 [obs GameUI.ts:15689-15692].
2. **A flush bottom-right default for the panels window would cover the toolbar.** The panels window's authored default is right-flush and 100 px up [obs PanelsWindow.ts:47], so its default intent is `dy:100`, not flush.
3. **The PinSlot precedent does not work the way the design assumed.** dw-web never reads the PinSlot strings: `PinBook` owns them on the server, and the web client gets pins through the binary 0x44570009-B feed [obs ACE Player_Pins.cs:17-21; PropertyString.cs:316]. The path reused here is that opcode-feed pattern, not the property.
4. **"Defaults only for windows with no saved intent" conflicts with "absent = unsnapped"** in a stored record. Resolved here: defaults and first-rollout derivation apply only when the server answers `None`.
5. **LockUI already blocks snapping.** LockUI already refuses the drag [obs GameUI.ts:11817; LayoutRenderer.ts:1527], so nothing extra is needed. Browser-resize recompute still moves snapped windows while locked.
6. **Window 15 belongs to two elements.** `combatBar` and `spellBarPanelEl` share it [obs GameUI.ts:21738-21739], and vitals switch between 11 and 17 by mode [obs GameUI.ts:12442]. An intent saved under one vitals id does not carry to the other.
7. **Ids are taken by open PRs:** PropertyString 9044 (#2523) and opcodes 0x4457000C-E (#2524). This plan uses 9045 and 0x4457000F-11.
8. **Recon line refs.** All the recon line refs I checked match origin (FloatyWindowModel.ts:45-67/:231, GameUI.ts:11701/:11723/:11744/:4095-4114/:21721, PanelsWindow.ts:74, LayoutRenderer.ts:1527, main.ts:7133-7144). The one I did not check is the claimed geometry block at FloatyWindowModel.ts:119-124; the `FloatyWindowState` interface sits in that region.

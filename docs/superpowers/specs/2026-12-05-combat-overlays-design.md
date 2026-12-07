# Combat overlays: debuff icons and floating combat text - design

Date: 2026-12-05. Repos: `Awful-Waffle-Rofl/dreamweave-web` (all drawing) and `Awful-Waffle-Rofl/WaffleACE` (debuff feed only).

## Intent

Make combat readable at a glance in the DreamWeave web client, the way most modern action games do:

1. **Debuffs on an enemy** show as that spell's icon, in a row over the enemy's head. Ideal placement is over the head (owner).
2. **Damage and heals** pop up as short-lived text over the enemy and over the player: red for damage, green for heal, yellow and bold for a critical (owner). The text starts at the top of the target and floats up; a quick follow-up hit starts again at the origin and draws on top of the older ones (owner).

The retail client is untouched: client patching is off the table, and nothing here is sent to a session that did not ask for it.

## Goals

- Every harmful enchantment on a nearby creature, from any caster, is shown as its spell icon over that creature's head (owner pick: server-sent, all casters).
- Floating numbers for: your melee/missile hits, hits on you, your spell hits, spell hits on you, DoT ticks you deal and take, heals you receive or give yourself.
- Numbers come from what the client already receives: structured combat events plus chat text (owner pick). No new server message for numbers.

## Non-goals

- Numbers for other players' hits on monsters (they get no chat line).
- Heals on enemies (no chat line or event reports them).
- Beneficial enchantments over heads (buffs). Only debuffs.
- Any change to the retail/desktop client experience.

## Anti-goals

- A feed that leaks to retail clients or costs server work for sessions that did not subscribe.
- Numbers piling up into an unreadable stack, or drifting away from the creature they belong to.
- A per-frame cost that shows up in the perf lab when 20 creatures are fighting.

## Constraints

- The server only tells a client about enchantments on that client's own character, so a debuff feed for other creatures has to be a new, opt-in DreamWeave message. Precedent: the quest status feed (`Docs/WebClient/quest-status-v1.md`, `GameMessageOpcode.QuestStatusSubscribe = 0x44570003`), which is subscribe-gated, additive and frozen per version.
- Next free DreamWeave opcodes are `0x44570012` and `0x44570013` (last used: `UiLayoutSave = 0x44570011`, `Source/ACE.Server/Network/GameMessages/GameMessageOpcode.cs:121`).
- `AttackerNotification` (0x01B1) and `DefenderNotification` (0x01B2) carry the amount and a `critical` flag, but they name the other party by NAME, not guid (handled in `main.ts` around `:13128` and `:13161`). The same is true of every chat line. Mapping a name to an object is therefore part of the design (below).
- Spell, DoT and heal amounts exist only as chat text, whose wording lives in ACE (for example `SpellProjectile.cs:1783` attacker line `"{critMsg}{overpowerMsg}{sneakMsg}You {verb} {target.Name} for {amount} points with {Spell.Name}.{critProt}"`, `:1808` defender line, `Healer.cs:299` `"{healer.Name} heals you for {healAmount} {Booster} points."`). The parser is tied to those strings.
- **This reverses an earlier retail-fidelity removal.** dreamweave-web removed its floating combat text on 2026-10-10 (`BUG.floating-damage-numbers-invented`, `packages/renderer/src/main.ts:12657`, sync commit 74ec6915), and `tests/verify-no-floating-combat-text.ts` pins the removal: no `FloatingText`/`parseSpellFloatingText` modules, no `floating*` keys in `AC_COLORS`, no `ZLayer.FLOATING_TEXT`, no `resolveNotificationTarget` on `ServerObjectManager`. The owner chose to reverse it (2026-12-05: on in every era, toggleable). The build rewrites that guard test to pin the new behaviour (layer exists, respects its toggle) and updates the `BUG.floating-damage-numbers-invented` comments at `main.ts:12657`, `:13141-13150` and `:13181` to point at this design. `tests/verify-evasion-no-local-effect.ts` references the removal too and is updated likewise. The removed modules may be recovered from git history as a starting point where they fit this design; the design here wins where they differ.
- ACE deploys before web for the debuff feed. The web client must cope with a server that does not answer the subscribe (old server): no icons, nothing broken.

## Approaches considered

**Debuff source** (owner picked A):
- A. New ACE feed of each creature's harmful enchantments, sent to subscribed sessions that can see it. Accurate for groups, overwrites, dispels and expiry. Two PRs.
- B. Client tracks only the player's own landed casts and times them out from the spell table. One repo, but wrong whenever a debuff is cast by someone else, overwritten or dispelled.

**Number source** (owner picked B):
- A. New ACE message per number. Exact, but a second protocol.
- B. Client reads structured hit events plus chat lines. Web-only; breaks if ACE changes a message's wording, so the parser gets pinned by tests against the exact ACE format strings.
- C. As A, but broadcast to everyone nearby.

**Drawing** (my call: screen-space DOM overlay):
- Screen-space HTML layer: one absolutely positioned container over the canvas; pooled elements moved each frame with `transform: translate3d`. Crisp text at any zoom, CSS handles the float/fade, cheap to restyle. Always drawn on top (no depth occlusion), which is the genre norm.
- Three.js sprites like `scene/Nametags.ts`: depth-correct, but text needs canvas textures per string, and the per-number texture churn is the expensive part. Rejected for numbers.
- The debuff row uses the same DOM layer, with spell icons from `ui/SpellIconComposite.ts` rendered once per spell to a cached image URL.

## Design

### 1. Shared head anchor (web)

One function returns the world-space point above an object's head, reusing the Nametags rule (1.1 x object height plus the heritage offsets). Debuff row and numbers both sit on it, projected to screen each frame. Off-screen or behind-camera anchors hide their elements. When the object is the player in first person, the anchor is a fixed screen point at about 40% screen height, centred.

### 2. Debuff feed (ACE)

Wire contract `Docs/WebClient/debuff-feed-v1.md`, frozen once merged, same conventions as quest-status-v1 (little-endian, u32 version/flags subscribe, header + entries, `GameMessageGroup.UIQueue`):

| Dir | Name | Opcode | Body |
|---|---|---|---|
| C2S | `DebuffSubscribe` | `0x44570012` | `u32 version (1)`, `u32 flags (0)`. Version 0 ignored, short payload dropped, rate gate 1 per 2 s. |
| S2C | `DebuffUpdate` | `0x44570013` | header `u32 version, u8 kind (0 Snapshot, 1 Delta, 2 Disabled), u8 reserved, u16 reserved, u32 count`, then `count` entries |

Entry: `u32 guid, u16 n`, then `n` x (`u32 spellId, f32 remainingSeconds` with -1 = no expiry). An entry replaces that guid's whole list; `n = 0` clears it. A Snapshot replaces everything the client holds.

Server behaviour:
- Content (my call): an enchantment counts as a debuff when either (a) it was added through `EnchantmentManager.AddClassAbilityDebuff` (`EnchantmentManager.cs:440-535`), which is a debuff by construction even though its spell id is a client-facing stand-in that may itself be a beneficial spell, or (b) its spell is not beneficial. For (b), only the top layer per spell category is sent (what actually applies); class-ability debuffs are each sent, since their synthetic category does not stack like retail's. The spell id sent is the one the enchantment carries, so its icon is the one the ability author chose. Item-sourced debuffs included. The ACE side marks class-ability enchantments so (a) can be told apart; how is left to the builder.
- Who: a session that subscribed, for creatures its player can currently see (the existing known-objects set). Players are creatures, so PvP debuffs show too.
- When: an additive, null-guarded hook on enchantment add / remove / expire / dispel marks the creature dirty; once per landblock tick (not the 5 s enchantment heartbeat), dirty creatures are sent as one Delta per subscribed viewer. Entering view sends that creature's entry. Subscribe and resync send a Snapshot.
- Kill switch: server property `debuff_feed_enabled`, default true. False sends `Disabled` to subscribers and stops all work.
- Zero cost when nobody subscribed: the dirty hook is a flag set; the tick does nothing without subscribers.

### 3. Debuff icons (web)

- Subscribe at login-complete. Hold a guid -> list map; drop entries when the object is removed.
- Draw a centred row of icons above the creature's name position: 20 px icons, 2 px gap, at most 6, then a `+N` chip. Order: newest last (rightmost).
- Expiry is counted down locally from `remainingSeconds`; an icon blinks during its last 5 s and is removed at 0 even before the server's delta arrives.
- Shown for creatures within 35 m (the Nametags range) and always for the current selection. Hovering an icon is out of scope for v1.
- The player's own debuffs are NOT drawn over their own head (my call): the retail enchantment bar already shows them.

### 4. Floating combat text (web)

Sources, each resolved to (target object, amount, kind, crit):

| Source | Number over | Kind |
|---|---|---|
| AttackerNotification | named defender | damage, `critical` flag |
| DefenderNotification | player | damage, `critical` flag |
| Evasion attacker / defender | other party / player | `Evade` text, grey, small |
| Spell hit, attacker line (`You {verb} {target} for {n} points with {spell}.`) | target | damage; crit when the line starts with the crit prefix |
| Spell hit, defender line | player | damage; crit as above |
| DoT tick lines (dealt / taken) | target / player | damage, smaller |
| Heal lines received by the player (kits, spells, drains that restore you) | player | heal |
| Resist lines (`{target} resists your spell`) | target | `Resist` text, grey, small |

The builder catalogues the exact ACE format strings for spell, DoT, drain and heal lines from origin/master, and pins each regex with a test that feeds it the string as ACE produces it. Lines that match nothing are ignored silently.

**Name -> object resolution:** prefer the current selection when its name matches; otherwise the nearest visible creature with that name within 60 m; no match = no number. Known limit: two same-named monsters side by side may show a number over the wrong one.

**Motion and stacking:**
- A number spawns at the head anchor and lives 1200 ms ("Stamp, constant-speed rise", owner pick 2026-12-06, superseding the first 900 ms look). It stamps in over 60 ms (scale 1.8 to 1.0, opacity 0 to 1; a crit 2.6 to 0.95, then settles through 1.05 at 96 ms and 1.0 at 132 ms with a sideways shake of -3 px, +3 px, 0 at 96, 132 and 168 ms), then rises 130 px at constant speed (linear, no easing) until the end. Opacity holds 1 until 72% of the life, then falls linearly to 0.
- Every new number starts at the origin and gets a higher z-index than the ones before it, so the newest is always on top. Older ones keep rising; nothing is pushed sideways.
- Fonts and colours: numbers Space Grotesk 700, misses Inter 800 (both self-hosted, see NOTICE.md). Hit 44 px, crit 59 px, miss 22 px, the small variant x 21/27. Damage `#FF6B57`, heal `#63E08C`, critical `#FFD23F`, miss `#EEF0F2`. Text shadow `0 2px 0 rgba(0,0,0,.85), 0 0 3px rgba(0,0,0,.8), -1px 0 rgba(0,0,0,.6), 1px 0 rgba(0,0,0,.6)`. A miss (Evade / Resist) is uppercase with 0.22em tracking and a 24 x 2 px rule in the text colour on each side, 0.5em away.
- Every pixel value above (sizes, the 130 px rise, the 3 px shake, the rule) is a 1080p value times viewportHeight / 1080, clamped to [0.75, 2], from the cached viewport.
- Per target, at most 8 numbers alive; the oldest is dropped. Elements are pooled.

### 5. Settings (web)

Two toggles in the web client's options, **Debuff icons over enemies** and **Floating combat text**, both default on. They apply in every era mode, including 1999 and retail-strict presets (owner, 2026-12-05).

## Testing

- ACE: wire byte tests for both messages; a hook test that adding and then dispelling a debuff produces the right Deltas; test that a non-subscribed session gets nothing and that a beneficial spell is excluded; test that the kill switch sends Disabled.
- Web: a parser test per message format; a resolver test for selection-first and nearest-same-name; overlay tests for stacking order, cap and expiry; a local browser check against a local server of a live fight covering crit, heal, resist and a second character's debuff; the in-game check on stage is the owner's, after they deploy.

## Left to the builder

- The exact component and file layout in dreamweave-web, and the ACE class layout, following the quest-status feed's shape.
- Exact pixel tuning after a first look in a browser.
- How the overlay hooks into the existing frame loop.

# Ground cover: more plants, gravel and stones, for less than today's grass

Status: looks chosen by the owner 2027-01-01 from in-game stills. This design awaits approval. Nothing is built.

## Why

The owner likes the passive grass and asked for more variety (larger plants, flowers, weeds) and for something like it on road, rock, sand and snow, at little extra cost. A first test look added a full
millisecond a frame on an RX 570, which the owner called too steep. A cheaper way of drawing was then found that makes all of it, and today's grass, cheaper than what ships now.

## What done means

- At High, green ground, roads, rock and sand carry the looks in the table below. Snow and ice stay bare.
- On an RX 570 no ground costs more than today's grass in the same place, and green and road cost clearly less.
- Running across the land shows no plant appearing, vanishing or jumping that today's grass would not, and no hitch.

## What grows where

| Ground (terrain types) | Look | Owner |
|---|---|---|
| Green (1, 3, 9, 21, 28) | Today's patches, with some tufts swapped for flower drifts of mostly one colour, clover, seed heads, ferns (more in forest, 21 and 28) and a few broad weeds. No more plants in total than today | "Green looks good" |
| Road surface, on any ground but snow and ice | Patches of rounded gravel and loose stones, sitting in the joints of the road texture. Nothing green. A little spills onto green edges | "Rock and road are good" |
| Bare rock (0, 13, 23, 24, 26, 30, 31) | Small loose stones in the rock's own texture, dry tufts, twigs | "Rock and road are good" |
| Sand (10, 11, 12) | A low dry bush here and there, a few gravel patches and stones. No grass | "Dry brush" |
| Snow (15), ice (2, 27) | Nothing | "Snow can remain with no effect"; ice was recommended against and not asked for |
| Everything else: marsh (4), patchy dirt (8), mossy rock (14), other dirt, water, lava, obsidian | Exactly the plants it has today | Not shown to the owner, so not changed |

The approved look is test look 18, commit `8f671a2ec` on the local branch `spike/ground-cover`, file `packages/acgl2/src/shaders/groundCover.ts`: the function `plantAt` and the road step in the vertex `main`
that moves each road point to the darkest of eight places around it, which is what puts gravel in the joints. A patch copy is kept with the stills. Copy the numbers and that step, not the structure: it is
throwaway code.

**Which rule wins at a point.** Today's read of the ground gives a grass density and a grass share but no terrain type, so planting needs a second read that names the type (`drawnGround` in the test code). In order:

1. Within a road's soft edge on green ground, up to half the points carry gravel or a stone, as in the approved still.
2. Grass would grow here today: it still does, in the same place. On green ground it may be swapped for another green plant. (Today's grass never stands on the drawn road itself.)
3. Snow or ice under the point: nothing, road or not.
4. Drawn road: gravel or a stone.
5. The point's type is bare rock or sand: the new look for that ground.
6. Otherwise nothing.

So no tuft is lost on a blend between green and rock, sand or snow, and marsh, patchy dirt and mossy rock keep what they have. The test look drew lots between grounds on a blend instead, so edges will differ slightly from
the stills. (My call.)

Today's grass also stays out of a strip of about 9.6 m each side of a road line (`GRASS_ROAD_CUTOFF`, in the vertex and the fragment stage). That gate stays for green plants and must not apply to gravel and stones.

Heights: nothing stands taller than 0.8 m. In the approved still most seed heads are near 0.7 m, but the height variation lets a few reach 1.3 m, which could hide loot. (My call.)

## Goals

- One new default look for the passive grass, replacing style 8. Style 8 stays in the table for before and after shots and paired cost runs, as style 5 does today.
- The same lattice, the same 64 m reach at High and the same rules for buildings, patches, wind, night glow and sun shadow.
- Plants have no collision and cannot be selected.

## Non-goals

- No change to Medium, Low or Classic: grass is High only (owner, 2026-12-21).
- No new player setting.
- No change to ground textures (declined 2026-12-23), and no change to any client file.
- No new plants on ground the owner has not seen.

## What it costs today, and what the test looks cost

Extra graphics time for the whole grass pass, RX 570, High, 1920x1080, noon, paired runs, standing still:

| Spot | Today (style 8) | Pictures, no list (A) | Pictures and a list (B) |
|---|---|---|---|
| Green | 1.10 ms | 0.52 ms | 0.31 ms |
| Road | 0.77 ms | 0.48 ms | 0.32 ms |
| Rock | 0.31 ms | 0.36 ms | 0.15 ms |
| Sand | 0.33 ms | 0.40 ms | 0.05 ms |

Read these with two cautions:

- **B is a best case.** Its list was made for a camera that did not move, so it left out plants behind the camera and out of range as well as empty spots. A real build will land between A and B.
- A for road, rock and sand was measured on the first, denser looks. The chosen looks draw less, so A should come out a little lower for sand.

On an RTX 4060 green went from 0.30 to 0.14 ms (A). The other grounds could not be told apart from today's cost. No processor cost was measurable, to about 0.1 ms, but making the list was not counted.

Where the time went: working out each blade's shape again at every pixel was the largest part. Working out each plant's place 18 times, once per corner, was the second. The third was sending the
card the corners of plants that are not there.

## Approaches considered

1. **Plant pictures plus planted tiles (chosen).** Draw each plant's shape once into a small texture. Work out the planting once per 24 m tile, when the tile comes into reach, and remember only the spots
   where something grows. Each frame send only the plants of tiles in view. Cheapest to draw, and the only way bare ground costs next to nothing. The new risk is fetching the planting result back from the
   card without stalling a frame.
2. **Plant pictures only.** No list: every lattice point is still sent each frame. Simplest. Green and road still gain a lot, but rock and sand cost up to about 0.1 ms more than today. This is the
   fallback: it ships if the list fails its test (item P1).
3. **Plant on the processor in JavaScript.** Nothing to fetch back. Rejected: it needs a second copy of the rules that decide which ground is drawn at a point (layers, blend maps, roads). The land shader
   owns those, and two copies would drift apart without anyone noticing.

The owner picks looks and cost limits. The choice among these is mine.

Outcome of P1 (2027-01-01): approach 2 is the final design and the list is dropped. Measured while running, the list saved almost nothing over pictures only except on sand, and it missed the processor bar.
Every lattice point is still captured each frame; no tiles, lists or read backs are built. Graphics time for the whole grass pass on an RX 570, list against pictures only: green 0.51 / 0.52 ms,
road 0.52 / 0.48, rock 0.30 / 0.36, sand 0.14 / 0.40. Processor time while running on green rose by 0.103 ms with the list, against a bar of 0.1 ms. The two tables, the diagrams and the tests in this
document that speak of planted tiles and the list describe approach 1 and are not built.

## Design

Where it sits: the same switch, the same place in the frame, the same rules for when it is on.

```mermaid
flowchart LR
  preset[High preset, grass effect]:::old --> host[grassHost: on or off, reach]:::old --> world[World drawn]:::old --> cover[Ground cover pass, replaces the grass pass]:::new --> rest[Water, particles, sky effects]:::old
  classDef new fill:#2d4a7a,stroke:#7aa7ff,color:#fff
  classDef old fill:#333,stroke:#999,color:#fff
```

**Plant pictures.** A texture array, 128 x 128, one layer per picture, about 30 layers with all mip sizes (about 2.6 MB of graphics memory). Each size is drawn by the same shape code at its own sharpness,
so thin blades keep their width far away. A texel stores how much of the plant's main colour, accent colour and flower-centre colour it shows, and how solid it is, so one picture serves every tint. They are
drawn once, over several frames, before the look first shows, and again after a lost graphics context. The source is our own shape code. No client file is read for them.

**Planting, once per tile.** A capture-only program (WebGL2 transform feedback) runs over one tile's lattice points and writes a fixed record per point: world lattice
position, height, slope, kind, size, colours, picture, and a random number for thinning. It reads the land's own layers and blend maps, as the grass does now (`shaders/grassGround.ts`), so plants stop where the
drawn ground changes. Nothing in acgl2 uses transform feedback yet: program linking, the early-made program bank (`gl/ProgramBank.ts`, whose key must then include the captured names) and warm-up all need to learn it. The patch and clump rules of style 8 stay, and the record is placed by the moved position.

**The list.** When the capture finishes (a fence, polled and never waited on), the processor copies the tile's records back, drops the empty ones and stores the rest in that tile's part of one buffer.
Until then the tile is not drawn, so tiles are planted one tile beyond the reach and are ready before they show. A tile is planted again when its block, or a neighbour it reads, loads or changes, and is
forgotten when it leaves the window. A tile is never sent for planting if its corners are all snow or ice, or if none of its ground grows anything and it has no road. That needs only the terrain and road bits
already in memory.

**Each frame.** If the set of tiles in view has changed, rewrite one small buffer with the numbers of their plants. A second capture then works out, once per plant, what changes every frame: distance
thinning, growth at the edge of the reach, sun light and shade, night glow. Last, one instanced draw. Past about 26 m a plant narrows from three crossed cards to one.

**Shapes.** Upright plants are crossed cards. Gravel is one flat card on the ground, pulled slightly toward the eye so it does not flicker against the land. Stones are small five-sided blocks wearing the
ground's own texture, or plain grey on roads and grass.

**If something fails.** A program that does not link, or any error in the pass, turns ground cover off for the session and leaves the world alone, as the grass does now. If the list cannot be fetched on some
browser, the pass draws without it (approach 2) instead of turning off.

```mermaid
flowchart LR
  terrain[Terrain window, GrassField]:::old --> plant[Plant one tile]:::new --> list[Keep live plants per tile]:::new --> view[Tiles in view]:::new --> light[Light and distance, once per plant]:::new --> draw[One instanced draw]:::new
  land[Land layers and blend maps]:::old --> plant
  pics[Plant pictures, drawn once]:::new --> draw
  shadow[Sun shadow and night glow]:::old --> light
  classDef new fill:#2d4a7a,stroke:#7aa7ff,color:#fff
  classDef old fill:#333,stroke:#999,color:#fff
```

```mermaid
sequenceDiagram
  participant F as Frame
  participant C as Graphics card
  participant L as Plant list
  F->>C: plant the tile that just came near
  C-->>F: fence signals, a few frames later
  F->>L: copy back, drop empty spots
  Note over F,L: only when a tile comes near or its ground changes
  F->>L: which tiles are in view?
  L->>C: numbers of their plants
  F->>C: light each plant once, then one draw
```

## Order of work

Each step is its own pull request and useful alone. All go out in one release.

| ID | Item | Kind | Repo | Tier | Deps | Est |
|---|---|---|---|---|---|---|
| D1 | Design and approval | design | - | orchestrator | - | 30m-1h |
| P1 | Prove the list while running: real tiles, moving camera, both cards. Done: the list is dropped, approach 2 | live-check | dreamweave-web | orchestrator | D1 | 1h30-3h |
| W1 | Today's grass drawn with pictures, each plant worked out once. Same plants, same places. Includes capture support in the program code | implement | dreamweave-web | engineer | D1 | 2h-4h |
| R1 | Review W1 | review | dreamweave-web | code-reviewer | W1 | 20m-40m |
| W2 | The looks in the table: planting rules, gravel, stones, brush, height limit | implement | dreamweave-web | engineer | W1 | 1h-2h |
| R2 | Review W2 | review | dreamweave-web | code-reviewer | W2 | 20m-40m |
| W3 | Planted tiles and the list. Dropped after P1 | implement | dreamweave-web | engineer | P1, W2 | 1h30-3h |
| R3 | Review W3 | review | dreamweave-web | code-reviewer | W3 | 20m-40m |
| G1 | Final check in the game: cost, running, night, relog, stills for the owner | live-check | dreamweave-web | orchestrator | W3, or W2 if P1 failed | 1h-2h30 |
| L1 | Land | land | dreamweave-web | orchestrator | G1 | 20m-40m |

Estimates are agent time. An implement item in this repo has a median of 42 minutes and a live check 147 minutes (`proj hints`, 2027-01-01). Together, about 9 to 18 hours.

## Pass bars

- **P1, list:** on the RX 570, running in a straight line for 60 s on green and on sand, no frame spends more than 1 ms on list work, mean processor time rises by no more than 0.1 ms against today, and
  graphics time at the five spots is at or below today's grass. If any of these fails, W3 is dropped and the build becomes approach 2. Rock and sand would then cost up to about 0.1 ms more than
  today, so the owner is asked at that point: accept that, or leave those two grounds as they are. Green and road go ahead either way.
  Result: dropped (the processor bar was missed, 0.103 ms against 0.1, and the graphics saving was small except on sand). The build is approach 2. Rock and sand are each switched off by one value
  (`COVER_GROUNDS` in `shaders/coverPlants.ts`), so the owner can still leave either as it is.
- **W1:** on the RX 570 at least 0.3 ms cheaper than style 8 on green. Side by side with style 8 at noon, dusk and night, the same plants stand in the same places; blade shapes may differ.
- **G1:** every ground at or below today's grass on the RX 570, and not measurably dearer on the RTX 4060. (If P1 failed and the owner accepted the extra, rock and sand may be up to 0.1 ms dearer.) A recorded run shows no popping that style 8 does not show. The owner sees stills and the clip before release.

## Tests

- Planting rules run in the existing shader test harness (`tests/_harness/glslEval.ts`): each ground grows only its kinds, snow and ice gain nothing new even under a road, every point that grows grass today still grows a green plant outside a road's edge, unseen ground matches
  today's plants, no plant is taller than 0.8 m.
- Total plants per square metre on green within a few percent of style 8.
- The list: an empty tile takes no space, a tile is planted again when its block changes, a tile leaving the window frees its part, a result arriving after its tile has left is thrown away.
- No memory allocated per frame once settled, as the existing grass tests require.
- A lost graphics context rebuilds the pictures and the list.
- The program list and warm-up know the new programs, so switching to High does not stall.

## Risks

- **Fetching the planting back may stall on some browsers or drivers.** P1 measures it first; approach 2 is the way out.
- **The light per plant is worked out once at its root**, not per corner. Style 8 already lights a card as a whole, so this should not show. W1 checks it under moving tree shade, which caused a visible flash before (#956).
- **Gravel on uneven ground.** A flat patch crossing a fold in the land can sink or float a little. Patches are under 1 m; G1 looks at a hilly road.

## Left to the builder

File layout, buffer formats, how pictures are spread over frames, the exact size of the tile margin, how the new programs are named, and the order of tests within an item.

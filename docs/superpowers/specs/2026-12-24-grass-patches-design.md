# Grass in patches (passive grass, High preset)

Status: look chosen by the owner 2026-12-24 ("Softer as shown", from in-game stills of today's grass, a softer and a stronger varied look).

## Why

The shipped look (style 5, procedural cards) puts one card at a random point of every 0.95 m tile. Height (+-20%) and shade (+-18%) are drawn per card with no relation to the neighbours, so from a
few metres away the field averages out to an even sprinkle and reads as generated. The owner wants patches and clumps, uneven height and a very slight colour shift inside one terrain tile.

## Goals

- Neighbouring cards vary together: patches about 11 m across, clumps about 3 m across inside them, each clump sharing a height, a lean and a slight tint.
- Same budget: the same lattice, card count, vertices per card, draw count and mean card height as today. Cards are MOVED into patches, none is added or dropped. (Owner: redistribute first, adjust if it does not look right.)
- Gaps keep thinner, shorter grass. They are not bare: grass stays present on every green tile (owner ruling 2026-12-22 on even density).

## Non-goals

- No change to the ground texture (terrain break-up was declined 2026-12-23).
- No change to density per terrain type, draw radius, wind, the rise band or the road and building rules.
- No player setting.

## Approaches considered

1. **Move the existing cards (chosen).** Costs vertex arithmetic only. Patch contrast is limited by the number of cards.
2. Add lattice points and thin the gaps by noise. More contrast, more instances and overdraw. Kept as the next step if 1 is not enough.
3. Thin by noise without adding points. Cheapest, but it only removes grass and leaves less of it than the owner approved.

## Design

A new look, style 8 "cards in patches", becomes `GRASS_DEFAULT_STYLE`. Style 5 stays in the table unchanged, for before / after shots and the paired cost check. Both draw with the `grassCard` program; the
varied code runs behind a uniform (height variation above 0), so style 5 draws what it drew before.

Per card, in the vertex stage:

- **Patch field:** two value-noise layers (periods 11 m and 6.8 m), each rotated against the map axes. Unrotated value noise showed straight north-south and east-west bands.
- **Patch move:** the card moves up the gradient of that field, so patches gain what gaps lose.
- **Clump move:** the card moves part of the way to the nearest of the jittered clump centres (one per 3 x 3 lattice tiles); how far differs per clump.
- **Height:** a patch factor times a clump factor times a smaller per-card jitter; the mean stays about 1.
- **Lean and tint:** one direction and one slight cast per clump. The per-card shade jitter drops from 0.18 to 0.10.

Every ground gate (window, building, road, drawn ground, density) reads the MOVED position, so no card lands on a road or a floor.

**Edge of the lattice.** Distance for the radius and the rise is the larger of the original and the moved distance. A lattice point enters the draw at the radius, where its height is 0, so a moved card can
never appear part-grown when the lattice steps with the character, and the lattice needs no extra ring.

**Stability.** Everything is a function of the card's world tile, so a card keeps its place, height and tint as the character moves.

## Checks

- Same instance, vertex and draw counts as style 5; mean card density and mean height within a few percent of it, over a large area.
- The patch field has no axis-aligned bands.
- Paired frame cost, style 5 against style 8, bar 0.10 ms.
- Stills at noon, dusk and night; a walk, for popping and wind.

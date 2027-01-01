# Guides & news: video guides and patch notes in the client

Approved by the owner 2026-12-31 ("Build it as drawn, play clips from our site"). The approved drawings are the nine
screens this file describes; where the two differ, the drawings win.

## Why

The level guides and patch videos on the DreamWeave YouTube channel answer most of what stops a new player, but nothing in
the client leads there.
Goal: a player who needs help is shown the one right video, and a player who does not is never bothered.
This fails if an experienced player has to dismiss new-player help, or if each upload needs somebody to edit a list.

## Approaches considered

1. **One panel plus help shown only at moments that prove it is needed (picked).** Quiet link for everyone.
2. Only a link to the channel. Cheap, but new players are the ones who do not go looking.
3. Videos embedded from YouTube. Needs a wider security policy, takes the keyboard away from the game once clicked, and
   can put an advert in front of a 23 second clip. Short clips are therefore hosted by us; full guides open on YouTube in
   a new tab.

## What is shown, and to whom

| Where | Who | What |
|---|---|---|
| Start, Game files card | while the files download from a mirror (never for a local copy, never with files saved) | "New to Asheron's Call? Start here while you wait", the Getting Started video playing in the page, "All guides" |
| Character select, in the card's place | best level 1 at most, while a mirror download runs | the Start screen's block, compact (poster beside the text, larger once started), with the card's close button; a started video stays after the download until it ends |
| Start and character select header | everyone | "Guides & news" link, opens the panel |
| Character select, under the list | best character below level 20, until hidden | "Your next guide": the guide whose range holds the SELECTED character's level |
| Character select, under the list | everyone else | one line "New patch notes, Dec 27" until opened or dismissed; back with the next patch; never for a patch older than 30 days |
| In the game, beside the Help icon | see "Moments" | a strip: "Your first town: starter quests", "Watch, 23 sec", a close button |
| In the game, tip cards | new players | a second button, "Show me, 48 sec", on a tip that has a clip |
| In the game, Help menu ("?", replaces the "!" icon) | everyone | "Right now" (offers not taken), Guides & news, Ask on Discord, Show new-player tips again, Report an issue |

With the levels not known (no summaries yet), neither the guide card nor the patch line is shown.
Characters being deleted do not count toward the best level. A started video also outlives the download on Start.
In the game, after a sign-in on the door an account level that is not known (Play before the summaries) means no
new-player clip until it is; only a login that skipped the door goes by the character's own level.

The panel is a 560 px drawer on the right: tabs Level guides, DreamWeave features, Patch notes; the row for the
character's level is marked "For your level"; patch rows have Read (wiki) and Watch. Links at the bottom: YouTube
channel, Wiki, Ask on Discord. The same panel opens from the Help menu in the game.

## The list updates itself

`GET /api/web/guides` on the website. The website asks the YouTube Data API for three playlists every 30 minutes and
serves the last good answer; before the first good answer it serves a list shipped with the site. Putting a public video
in a playlist is the only step. What is shown is read from what is already written on every upload:

| Series | Title today | Shown as |
|---|---|---|
| levels | `Asheron's Call Level 10-20 - Quests, Travel, Class Abilities` | Level 10 to 20 / Quests, Travel, Class Abilities |
| features | `Asheron's Call: DreamWeave - The Drift Network` | The Drift Network |
| patches | `DreamWeave 12/27/26 Patch Notes - Web Client, Fellows, Seasonal Events` | Dec 27 / Web Client, Fellows, Seasonal Events |

A title that does not match is shown whole, never dropped. A patch's `read` link is the
`wiki.acdreamweave.com/index.php/Patch_` link in the video's description, else the dated page
`https://wiki.acdreamweave.com/index.php/Patch_<yyyy-mm-dd>` from the date in the title. Order: levels ascending,
features in playlist order, patches newest first.

Thumbnails are served by the website too, so a player's browser talks to YouTube only after clicking through to it.
The client reads thumbnails with `fetch` and shows them from blob URLs: the page's `img-src` allows nothing else, and the
security policy does not change.

Types: `packages/renderer/src/dreamweave/guides/contract.ts` (`GuideList`).

## Clips

`/guides/v1/clips.json` (`ClipSet`) plus `<sha256>.mp4` and `<sha256>.jpg`, mounted into the web container like the
world map set and kept out of git. Cut by a tool in the video project from the finished exports, at the chapter times in
the descriptions. 1280x720 H.264 with AAC, `faststart`. With no set mounted, nothing in the game is offered, and the Start
block opens the video on YouTube.

A clip that does not validate (a wrong type, a `when` this client does not know, a file name that is not
`<64 hex>.mp4` or `<64 hex>.jpg`) is dropped and the rest stay, so a newer set with a new kind of moment still works in
an older client. Of two clips with one id the first stays. Only an unreadable file or a wrong `v` gives no set. The set
is fetched once per page, by the door or the game, whichever asks first.

### Moments

`Clip.when` names the moment. Rules, all of them:

- One offer on screen at a time. Each clip is offered once per browser (a stored list of ids).
- Never while in a combat stance, a dialog or target mode: the offer waits for the end of it.
- It goes away after 15 seconds. An offer that ran out or was closed is listed in the Help menu under "Right now" (the
  newest three, until watched or the page closes). Closing is not a refusal of later clips.
- `maxLevel`: a new-player clip is never offered when any character on the account is past it. The account's levels come
  from the door's summaries; a login that skipped the door uses the character's own level.
- New-player clips follow the "Show new-player tips" option. Patch clips have their own option, "Show what's new clips",
  on by default.
- A clip with `tips` is offered by that tip card only, as "Show me". It is never offered by the strip as well.

Pressing Watch opens a small player window over the right side of the game. The game keeps the keyboard and the mouse
outside that window. Title, close, progress, "Whole guide: Level 1 to 10" (opens YouTube at the same second).

## Not in scope

Any change to what ACE sends, tracking of who watched what, autoplaying a video, YouTube embeds, the desktop client.

## Builder's choice

Names, file split, the strip's entrance and exit, how the panel is laid out below 700 px (it fills the width).

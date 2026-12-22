# Compatibility

BottleShip targets native Win32 games of roughly **1997–2004** — the DirectDraw / Direct3D
3–9 era. This is a living list of titles that have been brought up and observed running; it is
not exhaustive, and "runs" means different things at different stages (boots to menu vs. fully
playable). Your mileage will vary with the exact build/version you own.

Updated **2026-12-21** for the first WWT release. See [new reports since 0.8](#new-reports-since-08),
[demo coverage](#demo-coverage) and [partial results](#partial-results).
Each result applies to the edition and checkpoint shown. Successful installer extraction
alone does not establish gameplay.

The ratings below include gameplay reports from the v86 backend. During the WWT
migration, record the backend, game edition and furthest verified checkpoint when
retesting a title. The [WWT release check](#wwt-release-check) records the current
results for full games retested during the migration. The five-game smoke and the manual checklist use
the same local bundles on WWT and v86. [Smoke instructions](harness.md#smokes-during-the-wwt-migration)

**How to read the table**

- **Status** — `playable` (reaches gameplay and is enjoyable), `boots` (reaches menu / early
  gameplay, rough edges), `in progress` (actively being brought up).
- **GOG ✓** — a GOG edition is a source for an owned copy. Supported Win32 offline installers
  can be imported (see [GOG import](gog-import.md)); this is not a claim that every installer
  revision or bundled remaster has been tested. Blank cells do not establish that no GOG
  edition has ever existed. Delisted editions are called out separately below.
- **Demo** — only the demo is covered unless a full build is also stated. In particular,
  **Airfix Dogfighter and Overboard! full versions have not been tested**.

## Working

| Title | Status | GOG |
|-------|--------|:---:|
| Re-Volt | Playable. Both retail and beta reached Toys in the Hood 1 in Fast WWT. The RC Bandit accelerated to 28 mph in both runs | ✓ |
| Heroes of Might & Magic III | [WWT scenario and music verified after the Bink fix](#wwt-release-check) | ✓ |
| Heroes of Might and Magic II Gold (GOG) | Playable. Fast WWT opened the Broken Alliance adventure map and the town of Xabran | ✓ |
| StarCraft / Brood War | Playable. The Fast WWT check covered the original Russian-language Terran campaign. Selected the Command Center and queued an SCV in Boot Camp | |
| Warcraft III (demo) | playable | |
| Diablo II | playable | |
| Max Payne | playable | |
| Harry Potter and the Philosopher's Stone | [Fast WWT tutorial tested](#wwt-release-check) | |
| Harry Potter and the Chamber of Secrets | playable | |
| Need for Speed: Porsche Unleashed | playable\* | |
| Need for Speed: Underground | playable | |
| Need for Speed: Underground 2 | playable | |
| Colin McRae Rally 2.0 | playable | |
| Midtown Madness 2 (full game) | runtime imported; gameplay unverified† | |
| Carmageddon 2: Carpocalypse Now | playable | ✓ |
| Star Wars Episode I: Racer | playable | ✓ |
| Star Wars Episode I: Battle for Naboo | playable | |
| Unreal Gold | [Fast WWT, Vortex2](#wwt-release-check). Select 32-bit color if the 16-bit menu looks washed out | |
| Unreal Tournament (demo) | Fast WWT, DM-MorpheusDEMO. Movement and firing verified | |
| Unreal Tournament GOTY (full game, v432) | [Fast WWT Deck16 match tested](#wwt-release-check) | |
| Quake II | Playable. Two GOG Quad Damage packages reached the first map in Fast WWT. The updated package accepted both W and the up arrow for movement | ✓ |
| Half-Life: Uplink / Day One (demos) | playable | |
| Half-Life 2 (20th Anniversary) | Playable. In Fast WWT, the release benchmark reached the 3D menu and the start of `d2_coast_03` | |
| Empires: Dawn of the Modern World (2003, GOG) | boots; random map reaches gameplay | ✓ |
| Red Faction | playable | ✓ |
| Grand Theft Auto (1997, Rockstar Classics freeware) | playable | |
| Grand Theft Auto 2 (Rockstar Classics freeware) | playable | |
| Grand Theft Auto III | Playable. The Russian build reached the bridge with the HUD and driving prompt in Fast WWT | |
| Grand Theft Auto: Vice City | Playable. The 1C edition reached Tommy beside the car with the HUD and tutorial prompt in Fast WWT | |
| Hitman: Codename 47 | playable | ✓ |
| Thief Gold | playable | ✓ |
| System Shock 2 (original) | Playable. Fast WWT reached the Ramsey Recruitment Center on Normal and accepted movement input | |
| Blade of Darkness | playable | ✓ |
| American McGee's Alice | playable | |
| Gothic | playable | ✓ |
| Command & Conquer: Tiberian Sun | playable | |
| Command & Conquer: Red Alert 3 | Fast WWT, Intro to the Basics. Scrolling and Hammer Tank selection verified after [#586](https://github.com/jenissimo/bottleship/pull/586) | |
| Cossacks: European Wars | playable | ✓ |
| Worms: Armageddon | playable | ✓ |
| Discworld Noir | playable | |
| Tony Hawk's Pro Skater 2 (demo) | playable | |
| Tomb Raider II | Playable. The full GOG edition reached The Great Wall through Setup and New Game in Fast WWT. Movement verified | ✓ |
| The Elder Scrolls III: Morrowind | Playable. In the GOTY edition, Fast WWT reached the ship, accepted a name and continued Jiub’s dialogue | ✓ |
| Arcanum: Of Steamworks and Magick Obscura (English GOG 1.0.7.4 hotfix) | [Crash Site, combat, dialogue and save persistence](#arcanum) | ✓ |
| Nuclear Titbit (Ядерный Титбит) | Fast WWT, street scene and guard dialogue after [#591](https://github.com/jenissimo/bottleship/pull/591) | |
| Neighbours from Hell (Russian editions) | Tutorial movement verified in the Buka edition, the mini collection and the Russobit-M release. See [edition notes](#neighbours-from-hell) | |
| Airfix Dogfighter (demo) | playable | |
| The Blackwell Legacy | playable | ✓ |
| Sea Dogs | Playable. Fast WWT reached Highrock Street in the GOG edition. Arrow-key movement verified | ✓ |
| Sid Meier's Pirates! (2004) | playable | ✓ |
| Deus Ex: Game of the Year Edition | playable | ✓ |
| The Longest Journey | playable | ✓ |
| Overboard! / Shipwreckers! (demo) | playable | |
| House of 1000 Doors: Family Secrets | playable | |
| Natalie Brooks: Secrets of Treasure House | playable | |
| Alice Greenfingers | playable | |
| Farm Frenzy | Playable. The Russian edition accepted a new profile and opened the first goose tutorial in Fast WWT | |
| Montezuma | playable | |
| Diner Dash | boots | |
| Safari Biathlon (2001, Lithuanian) | playable | |
| Shrek 2 (English PC) | playable§ | |
| RollerCoaster Tycoon Deluxe (Steam) | playable | |
| Far Cry | playable | ✓ |
| Mafia (original) | playable | ✓ |
| The Bard's Tale ARPG (Remastered and Resnarkled, Win32) | playable | ✓ |
| Deponia | playable | ✓ |
| The Dark Eye: Chains of Satinav | playable | ✓ |
| Worms World Party Remastered (Win32) | playable on v86; [fast WWT match and audio verified](#wwt-release-check) | ✓ |
| Zombie Smashers X (freeware) | [protected WWT opening gameplay and audio verified](#wwt-release-check) | |
| XIII (original, 2003) | Playable. Fast WWT reached the beach checkpoint with a new profile. Walking and camera controls verified | ✓ |
| Serious Sam: The First Encounter (Classic) | Protected WWT, Hatshepsut. HUD and movement verified. Fast stopped while reading `Player.ecl` | ✓ |
| KKND2: Krossfire | playable | ✓ |
| Painkiller Black Edition | playable | ✓ |
| Empire Earth (2.00, single player) | playable‡ | |
| Empire Earth: The Art of Conquest (1.00, single player) | playable‡ | |
| Command & Conquer (Tiberian Dawn, Win95 edition) | playable | |
| Command & Conquer: Red Alert (Win95 edition) | playable | |
| Heart of Empty (Delphi, OpenGL) | playable | |
| Bigfoot 4x4 Challenge | playable | |
| Stabilo Boss Mania | playable | |
| Amore | playable | |
| Beavis and Butt-Head in Hock-A-Loogie | playable | |
| T-32K (freeware) | playable | |
| I'm OK (freeware) | playable | |
| Zep's Dreamland (freeware, Allegro 4) | playable | |
| Echoes (freeware, DarkBASIC Pro) | playable | |
| Gravity Bone (freeware) | boots; in game at about 17 fps | |
| Assassin’s Creed (DirectX 9) | Offline WWT launch reached the plaza with audio. Movement and missions untested ([#535](https://github.com/jenissimo/bottleship/pull/535)) | |
| Burnout Paradise | WWT reached the city with audio using a locally supplied DirectX compiler. Race controls unverified ([#506](https://github.com/jenissimo/bottleship/pull/506)) | |
| GeneRally 1.2c | Fast WWT, Estio. Started the countdown and entered a race | |
| Mortal Kombat Project (MK-Team 2008, Russian) | Fast WWT, one-player mode. Selected Hydro and fought Sonya. Health changed during the round | |
| Motorama Preved | Protected WWT, Tutorial 1. Accelerated the bike after the countdown | |
| Necromania: Trap of Darkness (2002) | OpenGL, hero selection through MAP01_01. Movement, camera and pause verified with disc label `NECROMANIA` ([#567](https://github.com/jenissimo/bottleship/pull/567)) | |
| Neverwinter Nights Diamond (GOG) | Walked in the opening room, opened inventory, spoke to Pavel and reloaded a new save. Combat untested ([#383](https://github.com/jenissimo/bottleship/pull/383)) | ✓ |
| Pokémon Mahjong | Protected WWT, New Game. Cleared a pair and scored 20 points with shared-bank MIDI active ([#500](https://github.com/jenissimo/bottleship/pull/500)) | |
| Sally.exe | Fast WWT, Not Perfect Act 1. Timer advanced and the character moved right | |
| Sonic and Sonic 666 (fan games, local bundle names) | Hill Act 1 with Tails. Movement verified in Fast for both, and in Protected for `sonic-666` | |
| Spelunky Classic 1.1 | WWT, first level. Movement, pause and resume verified ([#507](https://github.com/jenissimo/bottleship/pull/507), [#535](https://github.com/jenissimo/bottleship/pull/535)) | |
| Sudden Strike 2 | Map scrolling verified by keyboard and screen edges on an integration build ([#452](https://github.com/jenissimo/bottleship/pull/452)) | |
| Unreal Tournament 2004 (demo) | Fast WWT, DM-Rankin deathmatch with eight bots ([#573](https://github.com/jenissimo/bottleship/pull/573)) | |

\* retail has an intermittent mode-switch hiccup; the demo does not.

§ First level only: movies, menu, new game, the storybook and the first swamp level, with
smooth audio confirmed by the contributor. Not a complete playthrough.

‡ Single player only, checked 2026-10-21 with the unmodified Empire Earth 2.00
(v2.00.3466) and The Art of Conquest 1.00 (v1.00.2657) game files: the first Learning
Scenario's lit world, unit selection and movement, native saving, Quit to the post-game
statistics, and loading the save in a fresh worker (Empire Earth also after a full browser
restart). Multiplayer is not covered.
`tools/harness/regression/empire-earth-single-player.harness.ts` re-checks that path for
either game (`EE_ROOT` names the install folder). Bundles were packed
with `tools/make-wgb.ts` from the installed folder kept under its own name: 1024 × 768 × 32,
`--os winxp --ram 1536`, `--app-dir-dlls "binkw32.dll,mss32.dll"` (the game's own Bink and
Miles) and the resolution/rasterizer values the installer writes under
`HKCU\Software\SSSI\Empire Earth`. The Art of Conquest refuses to start without the base
game, so its bundle carries both installed folders and also
`HKCU\Software\Mad Doc Software\EE-AOC`.

† The MCIWnd and DirectMusic runtime was imported from LinusU's full-game branch,
with targeted stack, stream, lifetime and parser regressions. The October 12 integration
does not include a game run; full-game playability and audio/video fidelity have not been
independently accepted. Use a lawfully obtained installed game for any future test.
BottleShip does not implement SafeDisc or ship the game, movies or Windows gm.dls.
Instruments that reference the default GM collection remain silent when that collection
is absent. The trial's earlier gameplay verification does not validate the full game.

The v86 compatibility reports also include full builds alongside the production demos of
Re-Volt, Heroes III, StarCraft, Diablo II, Max Payne, Harry Potter 1, NFS Porsche and
NFS Underground. See the [WWT release check](#wwt-release-check) for the current results
for Heroes III and Harry Potter 1.
The Re-Volt beta is a separate working build, not a replacement for the released demo.

On 2026-10-26 the maintainer confirmed Sid Meier's Pirates! (2004), Half-Life 2
(20th Anniversary), Command & Conquer: Red Alert 3, Deus Ex: Game of the Year Edition
and The Longest Journey as working. These playable statuses include that maintainer
report. The local bundles are `sid-meiers-pirates.wgb`, `hl2-20th.wgb`,
`red-alert-3.wgb`, `deus-ex-goty.wgb` and `the_longest_journey.wgb`.
Red Alert 3 was also launched through the Bundles UI: the opening movie and the
Leningrad mission briefing rendered. The observed run recorded a browser-cache write
failure while the system disk was full; startup subsequently succeeded. This check
covers the base game; Uprising and campaign completion have not been verified.

System Shock 2 coverage is for the original 1999 game, including previously purchased GOG
copies; it does not cover the 2025 remaster. Unreal Gold's former GOG edition is delisted.
Quake II coverage is for the classic Win32 executable, rather than the Enhanced executable.
Half-Life 2 coverage is for `hl2-20th.wgb` (checked 2026-10-10): ordinary New Game plays the
G-Man introduction and reaches the starting train, platform, station corridor, waiting hall
and security checkpoint, with movement, turning and audio verified. Menu text, sky textures
and interior lighting are corrected; these scenes use `mat_fullbright=0`. Quicksaves from
the ordinary starting train survive a full browser/worker restart and match committed OPFS
bytes exactly. A separate direct-map check of `d1_trainstation_02` verifies quicksave
overwrites, F9 restoration and loading after a full browser/worker restart. The normal
transition to the second map and the full campaign have not been tested. Occlusion intervals
spanning render passes currently report unavailable.
The original Bard's Tale and Worms World Party demos were checked separately from
their remasters. See [demo coverage](#demo-coverage) for the tutorial and quick match.

Empires: Dawn of the Modern World (2003, GOG offline edition): startup is now confirmed
by the maintainer (2026-10-20), following the resource-loading and x87 precision fixes
in `7b25393`, now included in main. This updates the earlier startup failure reported in
[issue #31](https://github.com/jenissimo/bottleship/issues/31). A later Windows test
reached a random map with villagers and the settlement visible ([#578](https://github.com/jenissimo/bottleship/pull/578)). The campaign
and the original macOS/Apple Silicon environment remain untested in that check.

### Neighbours from Hell

Fast WWT also ran the Russian mini collection and Russobit-M packages. In both,
Woody reached the first marker in room B and received the next objective.

On the 2003 Russian Buka disc, the title screen, menus, first tutorial,
character movement and room transition were checked. Russian speech and music play;
MPEG assets with leading padding are recognized. The original disc's three stale MSI
hash records require explicit acceptance during import. Later episodes and campaign
completion have not been tested.

### Arcanum

The [original compatibility check](https://github.com/jenissimo/bottleship/pull/413)
on 2026-11-17 used the English GOG 1.0.7.4 hotfix. The Crash Site opening
reaches gameplay, with movement, inventory,
Virgil dialogue and combat verified. An existing save loads, and a new F7 quicksave
survives page reload; F8 restores the saved position. The four save files were
checked against committed OPFS bytes. Reopening the repacked bundle from its final
location retains the same saves. The bundle uses DirectDraw, Bink and Miles HLE;
the maintainer separately confirmed music. Later locations and a full playthrough
have not been tested.

Later work fixed [mirrored blits with transparency](https://github.com/jenissimo/bottleship/pull/553)
and [batched filesystem lookups](https://github.com/jenissimo/bottleship/pull/558).
In the latter check, the menu appeared after 27.2 seconds and the Crash Site
dialogue started 7.7 seconds after character confirmation.

## New reports since 0.8

The new rows in [Working](#working) combine contributor reports from merged PRs
with local Chrome 159 checks on Windows. A PR link identifies the build and
test conditions reported by its author. Where the CPU mode was not recorded,
the result is left unlabelled. Early integration builds may differ from the release.

The December smoke runs used separate browser contexts and several development
builds. In Fast WWT, GeneRally ran on `29ce9d856`, Mortal Kombat Project on
`633ab5599`, and Sally.exe and Sonic on `4f858d288`. Motorama Preved and
Sonic 666 used Protected on `633ab5599` and `4f858d288` respectively.
Sonic 666 has since reached the same level in Fast ([#623](https://github.com/jenissimo/bottleship/pull/623)).
For Serious Sam, the full game and demo needed copies with
`emulator.wwtMode` set to `protected` on `4f858d288`. Try
[`wwtMode=protected` in the URL](bundles.md) to test without repacking.

The Longest Journey reached the tree after Begin the Journey and April walked
without leaving trails ([#589](https://github.com/jenissimo/bottleship/pull/589), [#590](https://github.com/jenissimo/bottleship/pull/590)). Unreal Tournament GOTY also reached
DM-Agony from Practice Session with movement, shots and damage. These checks
complement the direct map launches below.

## WWT release check

The first table is a **historical baseline**. Later builds fixed several failures
shown here. See the retests below it for the latest verified scenes.

On 2026-12-07, the same full-game WGB packages were retested in fresh Chrome
158.0.8127.108 profiles on Windows with BottleShip [0.8.0](releases/0.8.md)
(v86) and [develop at `e8eb6c61`](https://github.com/jenissimo/bottleship/commit/e8eb6c617bed5824ec6a30f2ca25846e3630c83e).
Fast WWT is the default in that develop build. Protected WWT can be selected with
`wwtMode=protected`.

| Full-game bundle | BottleShip 0.8.0 (v86) | Develop, fast WWT | Develop, protected WWT |
|------------------|-----------------------|-------------------|------------------------|
| `harry-potter.wgb` | Main menu | Access violation before the splash, with `VirtualAlloc` the last recorded Win32 call | Main menu |
| `homm3_full.wgb` (Heroes III 4.0) | Main menu | Exits during startup with `0xC0000094` | Same startup exit |
| `unreal-gold.wgb` | Startup rendered | Access violation in self-modifying `Fire.dll` code | Startup stopped progressing after four presents |
| `ut99-goty.wgb` | Main menu | Reaches the main menu in some runs. In others it exits with an access violation in self-modifying `Fire.dll` code | Main menu |

Develop at [`0a48aedc`](https://github.com/jenissimo/bottleship/commit/0a48aedc2f9c367903a5b10102274933d8835e2d)
accepts the legacy Bink file-handle flag ([#492](https://github.com/jenissimo/bottleship/pull/492)).
Heroes III plays its opening videos on fast WWT, with nonzero intro audio output.
A separate run with the package option `skipVideo: true` started the Arrogance
scenario and advanced to day 2. Miles reported `mp3/Dirt.mp3` playing during
the scenario and the audio worklet recorded nonzero output.

The table records the furthest checkpoint observed in each run, including
reproduced startup failures. Main-menu results leave gameplay and LAN on WWT
open for verification.

Fast WWT code-write handling was retested in Chrome 158 with the same full-game
bundles. The harness launched the named maps directly with the game command line.
Unreal Gold rendered Vortex2 and responded to input. Unreal Tournament GOTY
played a Deck16 deathmatch with a bot and recorded an in-game death. Harry Potter
rendered the opening tutorial through the scripted input sequence. The audio
worklet reported nonzero signal for all three runs.
[WebWindows compiler change](https://github.com/jenissimo/WebWindows/pull/4)


Worms World Party Remastered used the same GOG Win32 WGB on BottleShip 0.8.0
and in Chrome 158 on Windows. Both WWT modes on develop at `69306ab` exited
before the first frame after external activation-manifest decoding failed.
With the [activation-context fix](https://github.com/jenissimo/bottleship/pull/497),
fast and protected WWT both reached the front end and produced nonzero audio
output. Fast WWT then played a Quick Game against the computer. The match
advanced through turns and showed a weapon impact. The audio worklet recorded
a looping stream alongside individual sound-effect buffers during gameplay.

Zombie Smashers X was tested in Chrome 158 on Windows with protected WWT. The test
used a WGB installed under `C:\Zombie` with its original MP3-in-WAV music tracks.
It opened the first save slot, started a new game and reached Andy Lane. Movement
and attacks responded to keyboard input. Windows ACM decoded `Dyen.wav` in the
game to 24 kHz stereo PCM. DirectSound looped that buffer alongside separate
sound effects.
The run used the [COM marshaling fix](https://github.com/jenissimo/bottleship/pull/502)
and the [DirectDraw offscreen DC fix](https://github.com/jenissimo/bottleship/pull/503).

## Added since 0.7

These titles were brought up in pull requests merged between 2026-10-26 and 2026-11-07. The
observed stage is what the PR reports; the maintainer has not retested every one of them.

- **Safari Biathlon** (2001, Lithuanian, DirectX 7 + DirectShow): menus and levels play. The
  Lithuanian text needs the wizard's *Language for non-Unicode programs* set to Lithuanian
  (CP1257). The contributor reports it working fully (#44, #45).
- **Colin McRae Rally 2.0**: menu with its DXT textures and text, MS-ADPCM menu music at the
  correct pitch, and a full race in 3D with the HUD (#160).
- **RollerCoaster Tycoon Deluxe** (Steam): title screen, menu, and New Game → Forest Frontiers
  loads (#158).
- **Diner Dash** (Director 8 behind a Reflexive wrapper, XP bundle): intro, animated loading
  screen (some stutter) and a fully drawn main menu (#42). Gameplay is unverified.
- **Heroes of Might and Magic II Gold** (GOG installer): intro videos, main menu, a new
  standard game, the adventure map and the town screen, with CD music in the menu, map and town
  (#113, #129).
- **Grand Theft Auto** (1997) and **Grand Theft Auto 2**, both the freeware Rockstar Classics
  releases: playable in-game with music and sound; GTA2 plays its Bink intro. The GTA Settings
  dialog works. Multiplayer was checked as a two-tab DirectPlay match for GTA1 and through the
  GTA2 Manager with lobby chat for GTA2 (#67, #69, #75, #76, #78; audio and timing fixes in
  #51–#53, #57/#65, #58, #59).
- **Unreal Tournament GOTY** (full game, CD v432): single player, and LAN multiplayer through
  bottleship-lan with a listen server and a joining client (v86, #79, #80). See the
  [WWT release check](#wwt-release-check) for the current backend.
- **Star Wars Episode I: Battle for Naboo** (retail, Direct3D 7): opening crawl, in-engine
  cutscene and the playable first level, Escape from Theed (#22).
- **Shrek 2** (English PC): see § above (#34–#37).

Fixes since 0.7 for titles already listed:

- **Empires**: one C runtime per process fixes the random-map `abort()` (#116, #123), and the
  black "Loading Game Window" drops from 50–115 s to 25–30 s. Single Player → Play Random Map →
  Start Game reaches gameplay (#145).
- **Harry Potter and the Chamber of Secrets**: voice-over no longer starts mid-line or stutters
  (#147, checked in game over the Privet Drive / Diagon Alley intro and the Lockhart
  cutscene). An intermittent startup failure from a `Game.ini` race is fixed (#144).
- **The Longest Journey**: no more trails behind characters' heads (#156), and the opening
  voice-over plays (#157). Only the opening scene was checked.
- **Max Payne**: the intro movie is visible again (#141, #142).
- **Half-Life: Day One demo**: New Game no longer crashes and reaches the tram introduction
  (#146).
- **Quake II**: sound no longer arrives about 1.5 s late (#143). The same fix is expected to
  remove the splash-sound stutter in Serious Sam: The First Encounter (not yet confirmed by
  ear).
- **Deus Ex: GOTY**: the first-run wizard no longer ends in a Critical Error; a fresh profile
  reaches Liberty Island (#128).
- **Blade of Darkness**: loading the first level as Naglfar no longer hangs (#131).
- **Star Wars Episode I: Racer**: cutscene audio plays (#132).
- **Grand Theft Auto: Vice City**: the radio resumes mid-song on car entry and engine loops hold
  steady (#49).
- **Cossacks: European Wars (GOG)**: the GOG Video Player plays its videos and hands over to
  the game. Existing bundles need the GOG shortcut arguments in the manifest, or a fresh repack
  (#121).
- **Alice Greenfingers**: no longer closes itself after 10–20 s; reaches the first garden level
  (#119).
- **Mafia**: the Steam Czech edition plays its intro mission with Czech menus and dubbing when
  the bundle is packed with `make-wgb --sdb` for the game's own registry shims (#50).
- **Red Alert 3**: the cold load no longer spends about 41 s hashing the bundle (#120).
- **Hitman: Codename 47 demo**: touch controls can map movement to the numpad on phones (#63).

## Contributor bring-ups (freeware and late-90s titles)

These titles were brought up by a contributor who mainly targets games from the late 1990s
and early 2000s, especially ones that are awkward or impossible to install and start on
Windows 10/11 today, plus newer freeware titles up to a modest download size. The stage is
what the contributor observed in the browser; none is claimed finished, and more titles will
be added in later updates.

- **Command & Conquer** (Tiberian Dawn) and **Command & Conquer: Red Alert**, Win95 editions:
  missions played (#74, #139).
- **Heart of Empty** (Delphi, OpenGL): several levels played, shooting and level loads work;
  the game itself caps at about 30 fps (#106–#110).
- **Bigfoot 4x4 Challenge**: reaches races; sound effects since #168.
- **Stabilo Boss Mania** and **Amore**: in game and played.
- **Beavis and Butt-Head in Hock-A-Loogie**: character selection and in game.
- **T-32K** (freeware): start, movement and shooting (shot-heavy scenes sped up by #167).
- **I'm OK** (freeware): level 1, walking, jumping and hitting.
- **Zep's Dreamland** (freeware, Allegro 4): playable with its MIDI soundtrack through the
  General MIDI synth (#151–#155).
- **Echoes** (freeware, DarkBASIC Pro): reaches the playfield at about 115 fps (#150, #169).
- **Gravity Bone** (freeware): in game, but limited to about 17 fps; performance work is
  ongoing.

## Demo coverage

These observations cover the listed demo editions only; a rendered menu does not establish
full playability.

The December WWT checks below used local bundles on Windows and Chrome 159.
The catalog column indicates availability. A local test may use a different package
or configuration from the public download. The UT2004 benchmark uses its own setup.

| Demo | Observed stage | Public catalog |
|---|---|:---:|
| Airfix Dogfighter | Fast WWT, Jagdschule campaign flight. Turned and fired with ammunition decreasing. The test released pointer lock to navigate pilot setup | ✓ |
| Diablo II | Fast WWT, single-player Barbarian. Walked around camp and opened inventory | ✓ |
| Harry Potter and the Philosopher’s Stone | Fast WWT, opening task. Climbed the stairs after Dumbledore’s introduction | ✓ |
| Heroes of Might & Magic III | Fast WWT, Caitlin reached a treasure chest and collected 2,000 gold | ✓ |
| Max Payne | Fast WWT, Tutorial. Walked through the courtyard and reached the phone prompt | ✓ |
| Need for Speed: Porsche Unleashed | Fast WWT, Normandie quick race. Acceleration, steering and reverse worked. The race clock ran slower than wall time | ✓ |
| Need for Speed: Underground | Fast WWT, Circuit quick race. Steered and accelerated a Nissan 350Z to 56 mph. Menu refresh pacing retested in [#592](https://github.com/jenissimo/bottleship/pull/592) | ✓ |
| Overboard! / Shipwreckers! | Fast WWT, entered play from Controls. Turned and accelerated the ship | ✓ |
| Re-Volt | Fast WWT, RC Bandit in Toys in the Hood 1. Crossed the start line and steered onto the sidewalk | ✓ |
| StarCraft | Fast WWT, Terran Prequel, Boot Camp. Selected an SCV and sent it to a waypoint | ✓ |
| Tony Hawk’s Pro Skater 2 | Fast WWT, Single Session in Marseille. Steered Tony Hawk during a timed run | ✓ |
| Unreal Tournament | Fast WWT, Practice Session on DM-MorpheusDEMO. Joined the match, moved and fired | ✓ |
| Unreal Tournament 2004 | Fast WWT, DM-Rankin with eight bots. The [benchmark](https://github.com/jenissimo/bottleship/pull/573) used a warm cache with audio disabled | |
| Warcraft III | Fast WWT, Chasing Visions. Selected Thrall with F1 and issued a movement order | ✓ |
| The Lord of the Rings: The Return of the King (English 2003 demo) | Entered the Minas Tirith mission as Gandalf; character movement, rendered scene/HUD and sound verified. Mission completion is untested | ✓ |
| Quake II 3.14 (classic Win32) | Fast WWT, OpenGL. Left the attract loop and started a game. Verified movement, mouse look and firing on two builds | ✓ |
| American McGee's Alice | Fast WWT, OpenGL. New Game on Medium reached Dementia after Pandemonium. HUD and movement verified in the mine | ✓ |
| XIII UK demo | Fast WWT, D3D8. After The Beach intro, moved, turned and picked up a throwing knife | ✓ |
| Hitman: Codename 47 revision 2 | Mission briefing and the first level's HUD, Direct3D; original OpenGL setup fails pixel-format selection. WGB includes `Setup\Locale.zip`, which the installer script copies from the English language pack; without it the briefing and HUD show resource keys | ✓ |
| Serious Sam: The First Encounter | Protected WWT, OpenGL. Opened a door and fired in Thebes – Karnak after NETRICSA. Fast stopped at the package header | ✓ |
| Worms Armageddon | Fast WWT, DirectDraw. After the computer's turn in Quick Game, moved a worm and changed the aiming angle | ✓ |
| System Shock 2 (original demo) | Fast WWT, DirectDraw. Walked and turned at the Ramsey Recruitment Center on Normal | ✓ |
| Half-Life: Uplink demo | Fresh-container launch reaches a rendered level and HUD; movement verified. Direct3D at 1024 × 768, 16-bit color; OpenGL exits during level load in the observed run | ✓ |
| Half-Life: Day One demo | Fresh-container launch reaches the rendered Black Mesa tram introduction; OpenGL at 1024 × 768 | ✓ |
| Red Faction Worldwide Demo | Entered gameplay with rendered weapon, HUD and mission messages | ✓ |
| Star Wars Episode I: Racer demo | Entered the Boonta Training Course race; acceleration and steering verified. Maintainer confirms correct rendering | ✓ |
| Discworld Noir demo | English interactive demo with native installation settings. Office movement, map transition, saving/loading across reload, F1 restart and extended idle-menu stability verified. Automatic attract-mode playback is disabled in the demo menu resource; original executable unchanged. WGB preloads into OPFS; direct HTTP startup fails an early CRT file read | ✓ |
| Far Cry Demo 2 (Research) | Research level playable with the WGB's AMD adapter profile; terrain, water and distance fog verified. Prepared WGB includes the engine's shader cache to shorten first level load | ✓ |
| Tomb Raider II: Great Wall demo | Fresh-container launch enters the level; movement and turning verified. WGB includes the native 640 × 480, 16-bit Direct3D settings. Opening the unconfigured first-run setup still crashes (`0x3003`) | ✓ |
| The Blackwell Legacy demo | Fast WWT, English AGS demo. Installing under `C:\Blackwell` avoided a crash at `0x00408419`. Walked in Rosa’s apartment after the bridge intro. An earlier package also passed save and restore across reload | ✓ |
| KKND2: Krossfire demo | Original 1998 demo: army selection, mission briefing, rendered Survivors mission, unit movement and native saving/loading across page reload verified; DirectDraw | ✓ |
| The Bard's Tale original PC demo (2005) | Tutorial, summoning and the Mountain Tomb level verified; right mouse button movement and companion following. This is the original demo, separate from the working remaster | ✓ |
| Deponia demo 1.1 | English tutorial and Rufus's first room; clean OpenGL rendering and mouse input. Native saving/loading, including the save thumbnail, verified after page reload. WGB creates the engine's required temporary directory | ✓ |
| Blade of Darkness demo | Original demo v0.6: native Direct3D/audio settings included; character selection and Sargon's prison level render with readable text and HUD. Keyboard movement, turning and mouse attack verified. Saving and full mission completion remain unverified; Miles sample reverb is not implemented | ✓ |
| Harry Potter and the Chamber of Secrets demo | Original English PC demo: launcher starts the real game process; entered the level, moved and collected beans. Selected English dialogue and localization files are installed in the WGB | ✓ |
| NFS Underground 2 demo | Original English PC demo: Free Roam and the City Hall Circuit race with three AI opponents verified; rendered city, traffic and HUD, acceleration, braking, reverse and steering. Production HTTP launch and race tested; cold startup/level loading can take several minutes. Persistence remains unverified | ✓ |
| Gothic USA demo 1.08h | English demo: Diego dialogue exit, rendered subtitles/HUD, movement and native saving verified. WGB recreates the required save directories; slots and thumbnails survive page reload. Restoring a saved game can stall in a resource-thread wait; further stability testing is pending | ✓ |
| Cossacks: European Wars demo | Original Wise demo: rendered menu and playable random map; primary scanout and palette animation verified. Native Slow mode with a 50 ms interval gives 20 simulation steps/s | ✓ |
| Thief Gold demo | Original demo: menu, Thieves Guild mission, movement and mouse look verified. Bundle includes the installer-generated install.cfg pointing at its root-level resource archives; without it the guest dereferences a missing interface image | ✓ |
| [Mafia original demo](https://archive.org/details/Mafia_201405) | Fast WWT. Drove out of the alley into traffic at about 30 mph after opening Controls. WGB includes the native Setup registry value for 1024 × 768, 32-bit fullscreen startup | ✓ |
| Star Wars Episode I: Battle for Naboo (LucasArts web demo) | Playable Neimoidian Plunder level with the Heavy STAP; thrust, steering and blaster input verified | ✓ |
| Midtown Madness 2 trial | San Francisco Cruise driving (accelerate, steer, brake, horn), Blitz and Checkpoint races, and the first Crash Course gate. "Trial Time Up!" is the trial's own limit | ✓ |
| [Carmageddon II demo](https://archive.org/details/Carmageddon2CarpocalypseNowDemo) | Fast WWT. The Controls splash advances to the grid automatically. Accelerated and steered with Num 8 and Num 4 after GO | ✓ |
| [Painkiller Demo 2](https://archive.org/details/Painkiller_Demo_2_build_v1.0) | Fast WWT, Insomnia, City On Water. HUD, weapon, movement and mouse look verified | ✓ |
| [Worms World Party original demo](https://ftp.zx.net.nz/pub/archive/ftp.team17.com/pub/t17/goodies/wwp_demo.exe) | Fast WWT, Quick Game against the computer. Moved Worm 1 and adjusted aim during the player's turn | ✓ |
| Crimson Skies trial | [Contributor bring-up (#33)](https://github.com/jenissimo/bottleship/issues/33), independently verified on 2026-10-20: visible pilot-name editing, campaign hangar, voiced briefing, legible Flight Check objectives and the Hawaii mission in flight with HUD and keyboard roll controls. Direct3D 6; graphical glitches remain. Repacked from the original CrimsonTrial.exe with its own TrueType fonts installed under Windows Fonts. Wrapped DrawTextEx measurement and text color after solid GDI blits were fixed against native Windows oracles. Force feedback and mission completion remain unverified | ✓ |

### Freeware in the public catalog

| Release | Observed stage | Public catalog |
|---|---|:---:|
| Command & Conquer: Tiberian Sun (EA freeware) | Fast WWT, GDI campaign. Selected a soldier and ordered him to move after the opening flyover | ✓ |
| Grand Theft Auto (1997, Rockstar Classics freeware) | Checked 2026-11-12 on `develop` (35bfdb24): the WGB starts `Grand Theft Auto.exe` with the GTA Settings defaults in the registry, reaches the main menu and enters Liberty City with the HUD. The published WGB contains only the files of Rockstar's `GTAINSTALLER.exe`; GTA Settings needs MFC42.DLL, which it does not ship | ✓ |
| Grand Theft Auto 2 (Rockstar Classics freeware) | Checked 2026-11-12 on `develop` (35bfdb24): Bink intro, main menu, Play → Start Play in Area 1 enters Downtown with the HUD | ✓ |

These four original installers use the project's own readers: Mafia's RAR4 LZ payload
(27 files, CRC verified), Carmageddon II's ZIP → InstallShield 3 `data.z` payload
(1,605 files, decoded sizes checked), Painkiller's VISE payload (55 files, CRC verified),
and Worms World Party's RAR4 → InstallShield cabinet set (625 files, outer CRC and inner
size/MD5 verified). The captured Mafia settings and repack command are recorded in
[`demo-presets/README.md`](demo-presets/README.md).

Time-limited shareware trials are excluded from the demo catalog, including Alice Greenfingers,
Montezuma, Natalie Brooks, Farm Frenzy and House of 1000 Doors.

## Partial results

These reports came from integration or diagnostic builds. A restored scene,
a short rendering sample or a successful menu launch covers only that step.

| Title | Observed stage and limits | Source |
|---|---|---|
| Air Assault 2 | Mission 1 rendered with soft shadows. The first flight was sampled on WebGPU and WebGL2 | [#473](https://github.com/jenissimo/bottleship/pull/473), [#565](https://github.com/jenissimo/bottleship/pull/565) |
| Luxor | Level 1-1 rendered on both backends. Firefox with WebGPU disabled reached the menu | [#565](https://github.com/jenissimo/bottleship/pull/565) |
| .kkrieger | A level rendered on both backends. Menu frames differed between runs | [#565](https://github.com/jenissimo/bottleship/pull/565) |
| Black & White | 3D menu rendered on WebGPU and WebGL2 | [#565](https://github.com/jenissimo/bottleship/pull/565) |
| Hurrican and Ballerburg | Startup frames only on both graphics backends | [#565](https://github.com/jenissimo/bottleship/pull/565) |
| Stranded II | Reached the main menu from a cold start and from a saved startup image | [#457](https://github.com/jenissimo/bottleship/pull/457) |
| Wild Metal | Restored an arena from a savestate. Fresh launch unverified in this check | [#462](https://github.com/jenissimo/bottleship/pull/462) |
| Open Sonic and Pushover | A diagnostic fix restored buffered arrow-key events after loading a savestate | [#470](https://github.com/jenissimo/bottleship/pull/470) |
| Bonsai Defense | Ran at about 2.5 FPS on the contributor's test build | [#363](https://github.com/jenissimo/bottleship/pull/363) |
| Surgeon Simulator 2013 | Loaded the executable but crashed during Mono startup | [#363](https://github.com/jenissimo/bottleship/pull/363) |
| Shaag Chess 3D and Cubic Roll | WebGL2 issues remain. Shaag Chess exhausted an upload buffer and Cubic Roll intermittently timed out | [#565](https://github.com/jenissimo/bottleship/pull/565) |

## Stretch / in progress

| Title | Status | GOG |
|-------|--------|:---:|
| Prince of Persia: The Sands of Time | in progress | ✓ |

## Reporting compatibility

If you get a title running (or find a regression), a compatibility report with the exact
edition/version, what worked, and what didn't is valuable. Attach a `report()` snapshot (see
[`docs/harness.md`](harness.md)) for anything that froze, exited, or rendered black — it names
the likely culprit. Please don't attach copyrighted game files.

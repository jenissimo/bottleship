# BottleShip brings WebWindows and hosted LAN multiplayer to the browser

Unreleased · [Changes since 0.8.0](https://github.com/jenissimo/bottleship/compare/v0.8.0...v0.9.0)

**This is BottleShip’s biggest performance release yet.** WebWindows (WWT)
is now the default engine. It translates x86 code to WebAssembly so Windows
games can run locally in your browser.

Thank you to **[Glavin001](https://github.com/Glavin001)** and the
[WebWindows community](https://github.com/Glavin001/WebWindows) for the
compiler behind this release. After launch, we plan to contribute all the
fixes and optimizations from [our fork](https://github.com/jenissimo/WebWindows)
upstream, along with tests and benchmarks.

## Play LAN games online with friends

The [official BottleShip site](https://bottleship.happydog.games) will use
our multiplayer server by default. Open a game’s LAN menu, choose **Create room**
and send your friends the invite link. Once everyone joins the room, host a
match in the game as you would on a local network.

Everyone needs the same game version. For locally loaded games, the link
shares only the room. Anyone who knows the room name can join.

Open the network indicator for text chat or choose **Join voice** for WebRTC
calls with up to six people. Voice requires HTTPS or localhost and microphone
permission. See the [multiplayer guide](https://github.com/jenissimo/bottleship/blob/v0.9.0/docs/multiplayer.md)
for setup options.

## Faster startup and gameplay

The [launch screen](https://github.com/jenissimo/bottleship/pull/554) shows
compilation progress. Choose **Start now** to play while compilation continues.
BottleShip translates missing code on demand and reuses compiled modules
on later launches.

Games also spend less time outside their own code:

- **Direct3D 9** answers more calls inside the translated code and
  [skips state changes that change nothing](https://github.com/jenissimo/bottleship/pull/600).
- **Need for Speed Underground** [keeps its compiled code](https://github.com/jenissimo/bottleship/pull/596)
  after it runs small functions from the heap. Before, it lost that code on the
  way to the main menu.
- **Half-Life 2** no longer [wakes the network worker](https://github.com/jenissimo/bottleship/pull/601)
  each time it checks a quiet socket.
- **Fewer hitches from the second launch on.** BottleShip
  [remembers the graphics pipelines](https://github.com/jenissimo/bottleship/pull/602)
  a game used and builds them before the game asks again.

### How the two versions compare

We ran [0.8.0](https://github.com/jenissimo/bottleship/commit/9da2590a0) and a
[0.9 candidate](https://github.com/jenissimo/bottleship/commit/b650619b2) on the
same Windows PC with a Ryzen 9 7900X3D, RTX 3090 and Chrome 159. We launched
each scene twice per version and switched the order of the versions for the
second round. Each launch used a fresh browser profile.

| Game and scene | 0.8.0 | 0.9 candidate |
| --- | ---: | ---: |
| Unreal Tournament 2004 Demo · DM-Rankin, eight bots, 800×600 | 27.6 and 23.9 FPS | **116.9 and 112.3 FPS** |
| Need for Speed Underground · Olympic Square, Free Run, 1024×768, maximum detail | 24.7 and 26.5 FPS | **59.5 and 58.7 FPS** |
| Half-Life 2 · main menu, 1024×768 | 10.0 and 9.3 FPS | **68.9 and 72.9 FPS** |
| Half-Life 2 · start of `d2_coast_03`, 1024×768 | 8.2 and 5.9 FPS | **32.0 and 28.3 FPS** |

For UT2004 we report the average from the game’s own benchmark with sound off.
Bot movement can vary between runs. For the other scenes we report the median
frame rate across six 10-second windows.

In Underground, the Golf GTI stays at the start with minimum traffic and all
effects on. The game limits itself to 60 FPS, so the candidate has reached its
ceiling there. In Half-Life 2 we turned off vertical sync and the frame limit,
and the player stands still. We repeated one coast launch because the camera had
turned to a wall. Moving through a level gives different results.

## Compatibility

The [Far Cry Demo lighting fix](https://github.com/jenissimo/bottleship/pull/594)
restores detail in the sky and water when glare is enabled.

The [main list](https://github.com/jenissimo/bottleship/blob/v0.9.0/docs/compatibility.md#working)
grew from **85 to 100 entries**, including
[Arcanum](https://github.com/jenissimo/bottleship/blob/v0.9.0/docs/compatibility.md#arcanum)
and Neverwinter Nights Diamond. The
[demo table](https://github.com/jenissimo/bottleship/blob/v0.9.0/docs/compatibility.md#demo-coverage)
grew from **32 to 46**.
Some games appear in both lists. Each report describes the edition tested
and how far we got.

Fast is the default CPU mode. If a game stalls during loading, try adding
`wwtMode=protected` to its URL. This helped both the full game and demo of
Serious Sam: The First Encounter.

## Graphics, sound and controls

- **WebGL2 fallback.** If WebGPU fails to start, BottleShip can use
  [WebGL2](https://github.com/jenissimo/bottleship/pull/565). It has
  [limits](#known-limits).
- **Graphics.** Fixes cover black screens in [Red Alert 3](https://github.com/jenissimo/bottleship/pull/586),
  motion trails in [The Longest Journey](https://github.com/jenissimo/bottleship/pull/590)
  and fullscreen resizing in [Morrowind](https://github.com/jenissimo/bottleship/pull/584).
  The [Need for Speed Underground demo](https://github.com/jenissimo/bottleship/pull/592)
  now respects the display refresh rate in its menus.
- **Audio.** Sound [no longer repeats on loading screens](https://github.com/jenissimo/bottleship/pull/604),
  most noticeably in Half-Life 2. Music plays at the
  [correct speed](https://github.com/jenissimo/bottleship/pull/575) in Blade of
  Darkness, and Gothic’s [DirectMusic score](https://github.com/jenissimo/bottleship/pull/585)
  plays. Other fixes cover [MP3 streams](https://github.com/jenissimo/bottleship/pull/581),
  MIDI playback and recovery after audio interruptions.
- **Display and input.** Choose an emulated desktop size or map controls
  by physical key position. The Quake II demo now uses WASD and mouse look.

## For server operators and bundle authors

- **Update self-hosted 0.8.0 relays** for fixes to room authorization and
  resource limits. [Upgrading](#upgrading) lists the steps.
- Set `emulator.wwtMode` in the
  [WGB manifest](https://github.com/jenissimo/bottleship/blob/v0.9.0/docs/bundles.md)
  to keep a preferred CPU mode. A URL override lasts for one launch.
- Publishers can include
  [signed, precompiled modules](https://github.com/jenissimo/bottleship/blob/v0.9.0/docs/wgb-layers.md)
  in store-only WGBs. If a module is missing, untrusted or incompatible,
  BottleShip can still compile it locally.

## Known limits

- **The first launch compiles the game.** A large game can take a while. The
  browser keeps the result until you clear the site’s data.
- **New scenes can freeze briefly.** In Half-Life 2, the first visit to a new
  area can stop the picture for more than a second while the browser builds
  shaders. Later launches build them early.
- **Fast mode does not enforce page permissions** and does not support
  external memory-mapped I/O. Use Protected mode for games that need either.
- **WebGL2 covers less than WebGPU.** Multisampling, some texture formats,
  depth readback and exact occlusion queries are incomplete. A running game
  cannot switch to WebGL2 if the browser loses its WebGPU device.
- **Savestates are still a developer feature.** More of the emulator can now be
  saved, including Direct3D 9 and OpenGL, but the player has no save button yet.

## Upgrading

- **Players** have nothing to install. Each game compiles once on its first
  launch in the new version.
- **Relay operators** need to choose a room policy. The server refuses to start
  without an invitation key. Set `BOTTLESHIP_LAN_INVITE_KEY` for private rooms,
  or pass `--public-rooms` to let anyone who knows a room’s name join. Grant
  gateway permissions only to the rooms that need them. Read the
  [relay advisory](https://github.com/jenissimo/bottleship/blob/v0.9.0/docs/security-advisory-2026-11.md)
  and the [voice setup guide](https://github.com/jenissimo/bottleship/blob/v0.9.0/docs/multiplayer-voice-operations.md).
- **If you host the site yourself**, set `VITE_LAN_SERVER` when you build it to
  give your players a default relay.
- **If you build from source**, you no longer need the v86 submodule. Initialize
  it and set `VITE_CPU_BACKEND=v86` only to compare the two engines.

## Thank you, contributors

**[@desertking](https://github.com/desertking) led the project again with
167 merged pull requests in this release**, up from 125 in 0.8. Thank you
for building the [WebGL2 fallback](https://github.com/jenissimo/bottleship/pull/565),
[speeding it up](https://github.com/jenissimo/bottleship/pull/597) and
[making the WWT compiler faster](https://github.com/jenissimo/bottleship/pull/484).

- **[@bafulton](https://github.com/bafulton)**, thank you for getting
  DirectMusic audio paths, COM activation and Windows installer details
  right. Your work helps games find the files and instruments they expect.
- **[Isaac Evans (@ievans)](https://github.com/ievans)**, thank you for preserving game data in save exports,
  fixing Windows path handling and making the test harness report renderer
  crashes instead of leaving commands waiting.
- **[@properly-strawberry](https://github.com/properly-strawberry)**, thank
  you for getting [Diner Dash's fonts](https://github.com/jenissimo/bottleship/pull/367)
  on screen and [Need for Speed: Porsche Unleashed](https://github.com/jenissimo/bottleship/pull/360)
  through its intro movies and into a race.
- **[@dieguesmosken](https://github.com/dieguesmosken)**, thank you for
  [delivering waveOut notifications](https://github.com/jenissimo/bottleship/pull/425)
  to the windows, threads and events that games use to keep audio playing.
- **[@nabahool](https://github.com/nabahool)**, thank you for tracking a
  frozen cursor in [Necromania](https://github.com/jenissimo/bottleship/pull/567)
  back to Windows mouse hit testing and verifying the fix on the first map.
- **[Aarav (@DeviousCardi)](https://github.com/DeviousCardi)**, thank you
  for [putting quit messages ahead of paint and timer messages](https://github.com/jenissimo/bottleship/commit/3e4fa135c)
  and [handling filtered message loops](https://github.com/jenissimo/bottleship/commit/ca35178d9)
  so a busy window can close.

[Detailed changelog](https://github.com/jenissimo/bottleship/blob/v0.9.0/CHANGELOG.md)
· [Source changes since 0.8](https://github.com/jenissimo/bottleship/compare/v0.8.0...v0.9.0)

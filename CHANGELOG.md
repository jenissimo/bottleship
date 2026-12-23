# Changelog

## 0.9.2 — 2026-12-24

- **Settings and controls.** Games now find, save and reread their INI files the way
  they do on Windows. In Burnout Paradise, Enter no longer crashes the game and the
  keyboard controls work.

[Release notes](docs/releases/0.9.2.md)

## 0.9.1 — 2026-12-23

- **Smaller translated code.** The compiler produces about a third less WebAssembly
  and needs a quarter less time for it. Half-Life 2's translated code went from
  533–540 to 372 MiB. Frame rates stay the same. Each game is translated once more
  at its first launch after the update.
- **Music.** MP3 and WAV files that a game plays through MCI are no longer silent.
- **Direct3D 9.** Scenes no longer lose what they draw into a texture while a
  visibility test runs.

[Release notes](docs/releases/0.9.1.md)

## 0.9 — 2026-12-23

**This is BottleShip’s biggest performance release yet.** Windows games
now run with **WebWindows (WWT)** by default.
The new engine translates x86 code to WebAssembly ahead of time and on demand.
A launch screen shows compilation progress and lets you start playing early.
On our test PC, the [UT2004 Demo benchmark](docs/releases/0.9.md)
averaged 112–117 FPS with eight bots, up from 24–28 FPS in 0.8.0. Need for Speed
Underground reaches its own 60 FPS limit, and the Half-Life 2 menu went from about
10 to 70 FPS.

Huge thanks to **Glavin001** and the [WebWindows contributors](https://github.com/Glavin001/WebWindows)
for the compiler behind this release. After launch, we plan to submit all
our WebWindows fixes and optimizations upstream.

**Play LAN games online with friends.** The [official BottleShip site](https://bottleship.happydog.games)
uses our multiplayer server by default. Share a room link and use text
chat or optional voice calls for up to six people.

- **WebGPU is no longer required.** If it cannot start, BottleShip switches to
  WebGL2 by itself.
- **Graphics.** Direct3D 9 games spend less time in state changes, and graphics
  pipelines are kept between launches so scenes hitch less. Fixes cover black screens in Red
  Alert 3, stale frames in The Longest Journey and frame pacing in the Need for
  Speed Underground demo.
- **Compatibility.** The [main list](docs/compatibility.md#working) grew
  from 85 to 100 entries, including [Arcanum](docs/compatibility.md#arcanum).
  The [demo table](docs/compatibility.md#demo-coverage) grew from 32 to 46.
- **Self-hosting.** [Update the 0.8.0 relay](docs/security-advisory-2026-11.md)
  for room authorization and resource limit fixes.
- **Sound and controls.** Sound no longer repeats on loading screens. Fixes
  cover music playback speed, MIDI, audio interruptions, mouse capture and
  joystick input. Games can launch at a chosen desktop size or use physical
  key positions.
- **Bundles.** WGB files can carry [layers](docs/wgb-layers.md) next to the original game.
  The first kind holds signed, translated code. Layers for patches, mods and
  localizations are planned.
  Games that need stricter memory handling can opt into Protected mode.

Special thanks to **@desertking**, who led this release with **173 merged
pull requests**, and to [everyone who contributed](docs/releases/0.9.md#thank-you-contributors).

See the [release notes](docs/releases/0.9.md) for benchmarks, compatibility
checks, [known limits](docs/releases/0.9.md#known-limits) and
[upgrade instructions](docs/releases/0.9.md#upgrading). The dated entries below
summarize the changes by theme.

## 2026-12-19 – 2026-12-23

- WebWindows: Fast mode keeps linked code when a game runs code from writable memory (Need
  for Speed Underground, #596). It keeps read-only code compiled ahead of time when a
  writable tail follows it (#576), and it no longer rescans busy stack pages (#577, #591).
  Eligible DLLs compile as they load (#593), and boot translations survive the first code
  write (#578). Shared code regions are lifted once (#568), and REP STOSW/STOSD fills use
  SIMD (#480). Profile-guided inlining is optional (#573). The first launch translates a
  game two to four times faster, with about half the memory (#620). Up to eight processors
  share that work, which makes it almost four times faster again (#621). The compiler
  finishes one function before it starts the next, which takes less than half the memory
  (#624). A DLL that a game loads again keeps its address and its translated code, and
  narrow string calls run in Wasm, so Empires: Dawn of the Modern World reaches its menu in
  17 seconds instead of 26 (#622). Loops that rewrite their own instructions while they
  unpack data no longer stall Fast mode (Sonic 666, #623).
- Direct3D 9: guest code answers redundant setters across state blocks (#600), NOOVERWRITE
  buffer locks (#607), per-pass calls (#609) and surface references (#611). A pipeline
  library builds a title's pipelines before it asks for them (#602), and pipelines of one
  pass build side by side (#606). The batch variant of a pipeline is built when it is first
  needed (#603), and shaders that differ only in LOD bias share one pipeline (#619). A game
  that polls an occlusion query in a loop lets the render worker answer (#598). Fixed
  post-processing in place (Far Cry Demo, #594), D3DX9 constant uploads (Red Alert 3, #586),
  integer and boolean constants in state blocks (#588), synchronized presentation across
  Sleep (#592) and fullscreen resizing (Morrowind, #584). Direct3D 8 caches declaration
  mappings (#571).
- WebGL2: a fallback when WebGPU fails to start (#565), with vertex bindings reused within a
  pass (#597). It reads fixed-function vertices directly (#615), skips repeated draw state
  (#616), renders Direct3D 8 and 9 in the render worker (#617) and copies complete pixel
  reads once (#618). DirectDraw combines adjacent triangle lists (#599) and keeps lock
  damage for overlapping scenes (The Longest Journey, #590). OpenGL gains glCopyTexImage2D
  and glCopyTexSubImage2D (#518).
- Audio: a looping sound stops when the game cannot refill it (#604), and settings made
  before a sound starts are kept (#605). Fixed half-speed Miles streams (Blade of Darkness,
  #575). Miles reads MP3 bodies at playback (#581). DirectMusic loads styles and ADPCM
  instruments (Gothic, #585).
- Windows: repeated Winsock polls stay on the emulator thread (#601). Guest threads are
  charged only while the engine runs (#612). Guest code reads thread and process ids itself
  (#610), and allocations cost less once the low heap is full (#608). Short child processes
  start sooner (#579). Fixed mouse hit testing (Necromania, #567), modeless and nested
  dialogs (#580, #583), owned popups (#589) and the MCI break key (#582). Installed fonts
  use their own advance widths (#544).
- Savestates: whole MP3 streams resume at the saved position (#560).
- Tools: `analyze-trace` reads WWT traces and ranks threads by CPU time (#595). WWT profiles
  gain x86 event counters and indirect call samples (#569, #570).

## 2026-12-12 – 2026-12-18

- Launch and interface: a launch screen with per-module progress and **Start now** (#554),
  a refreshed toolbar and performance overlay (#555), an optional desktop size at launch
  (#530) and a full gamepad layout for touch screens (#529).
- WebWindows: Fast mode skips code-write checks while all code is read-only (#507) and
  relinks known variants of self-modifying code (Unreal Gold, #564). Fixed a stack overflow
  in Blackwell Legacy (#562), functions resumed in the middle (#563), x87 slot markers
  (#557) and EAGL shader bindings in Protected mode (#531). The compiler reserves memory in
  larger steps, up to 3.75 GiB (#485).
- Graphics: the gamma ramp survives split rendering and device recreation (#510). DirectDraw
  surfaces can use the process heap when their pool is full (#525). OpenGL honors the swap
  interval (#537), S3TC formats for ordinary uploads (#522), scissored stencil clears (#516)
  and mip levels (#538). `d3dxof` reads text `.X` files (#519).
- Audio: waveOut notifies windows, threads and events (#425). Miles streams from archives
  (#523), timers (#551) and sample buffers (#550) are fixed. DirectShow plays MIDI files
  (#521). Sound resumes after an interruption or a blocked start (#528, #559).
- Input: DirectInput custom data formats (#515), requested axis ranges (#527) and devices
  that are not acquired (#526). WM_NCHITTEST is sent for hardware mouse messages (#512).
- Windows: Arcanum rendering and startup (#553), boot exception handlers (#546), wide
  directory functions (#536), `file:` URLs in ShellExecute (#539), VerInstallFile (#524),
  GetGlyphIndicesW (#543) and font smoothing (#517).
- Savestates: OpenAL and ALUT (#540), BASS and three network and telephony modules (#541),
  CRT files (#548) and open Direct3D 9 texture locks (#547).
- Storage: archives, WGB indexes and restored saves are read within limits (#511). Queued
  file creation shares directory lookups (#558).

## 2026-11-26 – 2026-12-07

- WebWindows ABI 11 becomes the default CPU engine, ahead of time and on demand (#438).
  Protected mode and the v86 comparison build remain. x87 integers stay exact (#488, #489),
  live x87 values cross block edges (#479) and SETcc computes only the flags it needs
  (#481). The compiler runs faster with the same output (#484). Fixed guest code writes in
  Unreal, UT99 and Harry Potter (#494) and startup in Burnout Paradise (#506).
- Bundles: signed, precompiled WWT layers (#487). Indexed Vorbis entries can be read (#449).
- Graphics: windowed Direct3D 8/9 frames follow their window (#329), and one rule picks the
  part of the screen shown (#379). Fixed Direct3D 7 lighting defaults (#476), Direct3D 8 fog
  modes (#428), DirectDraw scanout (#459, #478) and offscreen device contexts (#503).
  OpenGL gains selection hits (#433) and single-channel readback (#473).
- Windows: string menus in windowed programs (#500), message forms over a game's screen
  (#434), activation manifests (#497), Automation errors (#501), Visual Basic startup
  (#491, #502) and an optional physical keyboard map (#448). Imports with an unknown stack
  cleanup get a trap stub (#432).
- Audio: Windows ACM decodes MP3 (#505) and GSM 6.10 (#431). The hosted site ships shared
  General MIDI banks (#498).
- Savestates: Direct3D 9 (#443), Direct3D Immediate Mode (#463), DirectSound locks (#450),
  input and file mappings (#454), and timers bound to the current launch (#467, #471).
- v86 chains blocks directly by default on desktop (#426).

## 2026-11-12 – 2026-11-22

- Multiplayer: the relay makes rooms private by default with signed invitations, scopes
  gateway access and bounds its state (#308). Games ask before going online, and the network
  panel shares friend links (#319). Docker Compose files run the relay (#320), and
  authenticated counters report its load (#314).
- Savestates: one pack file per save (#281) and hashing after the game resumes (#286, #297)
  shorten the pause. OpenGL (#294), edit controls (#293), MIDI output (#268), queued
  multimedia timers (#277) and the cursor position (#296) are saved.
- Windows and input: pointer and window coordinates follow the host view (#300, #301, #312).
  Ctrl types control characters (#304, #316). Pointer Lock no longer moves the cursor at
  text fields (#419), and WM_QUIT comes before generated paint and timer messages.
- Graphics: DirectDraw batches color-key and shader-copy blits (#321, #356) and reuses
  MegaBatch bindings (#374, #392). Intro movies and races work in Need for Speed: Porsche
  Unleashed (#360). Direct3D 8 honors rectangles in Clear and Present (#279, #291) and
  frees buffers on release (#290). Direct3D 9 accepts TEXLDD in branches (#415).
- Audio: midiStream playback (#335), DirectMusic audio paths and WAVE segments (#349, #350,
  #371, #373) and Miles MS ADPCM (#275).
- Fonts: installed and scalable font resources (#343, #367), glyph metrics and outlines
  (#344), wide character widths (#405), and cached text extents (#401).
- kernel32 and CRT: DLL thread notifications (#381), TLS slots where NT keeps them (#375),
  recycled handle values (#395), secure wide-string functions (#397, #398, #412) and
  Unity's DNS and proxy imports (#363). COM honors TreatAs (#292), and a stand-in answers
  the WebBrowser control (#391).
- Import: Neverwinter Nights Diamond (#383) and Arcanum (#413) from GOG, Inno registry types
  (#403) and save files installed only when absent (#342). Save exports include copy-on-write
  metadata (#274).
- The performance overlay shows guest MIPS and the JIT mode (#313). The Quake II demo uses
  WASD and mouse look (#323).

## 0.8 — 2026-11-12

This release covers changes merged since 0.7 on October 8, 2026. The compatibility list
grows from 53 to 85 entries, including Half-Life 2, Red Alert 3, Deus Ex, Unreal Tournament
GOTY, Empire Earth and GTA 1/2. LAN multiplayer arrives for Winsock and DirectPlay 1–4/8
games through a self-hosted relay. The savestate foundation covers every major module,
behind a developer flag. Games start on iPhone and iPad again: iOS 27 no longer crashes
the tab, and larger games fit within Safari's memory limit. Other additions are a General
MIDI synthesizer and performance work on Direct3D 9 and GDI. The public demo catalog now contains 48 entries.

Read the [0.8 release notes](docs/releases/0.8.md) for the newly compatible games,
multiplayer coverage and limitations, contributors and what comes next. The dated entries
below summarize the changes by theme.

### Newly compatible games

- Maintainer-confirmed: Half-Life 2 (20th Anniversary), Command & Conquer: Red Alert 3,
  Deus Ex: GOTY, Sid Meier's Pirates! (2004), The Longest Journey, Empires: Dawn of the
  Modern World (GOG; boots, random map reaches gameplay), Neighbours from Hell (Russian
  Buka disc), Heroes of Might and Magic II Gold (GOG), Grand Theft Auto (1997) and Grand
  Theft Auto 2 (Rockstar Classics freeware), Unreal Tournament GOTY (v432).
- Contributor bring-ups: Empire Earth 2.00 and The Art of Conquest 1.00 (single player),
  Star Wars Episode I: Battle for Naboo, Shrek 2, Colin McRae Rally 2.0, RollerCoaster
  Tycoon Deluxe, Safari Biathlon, Command & Conquer and Red Alert (Win95 editions), Heart
  of Empty, Bigfoot 4x4 Challenge, Stabilo Boss Mania, Amore, Beavis and Butt-Head in
  Hock-A-Loogie, and the freeware T-32K, I'm OK, Zep's Dreamland and Echoes.
- Booting, not yet playable end to end: Diner Dash, Gravity Bone. The full Midtown
  Madness 2 runtime is imported; its gameplay is unverified.

See [compatibility](docs/compatibility.md) for the observed stage of each title.

### Multiplayer

- Virtual LAN over the `bottleship-lan` relay (`packages/lan-rust`): **Settings → Network**,
  room names and invite links. Each player gets a stable virtual IPv4/IPX address. Default
  addresses share one /16.
- Winsock (`wsock32`, `ws2_32`): TCP and UDP over IPv4/IPv6, broadcast, IPv4 multicast and
  IPX datagrams.
- DirectPlay 1–4 (`dplayx`) and DirectPlay 8 (`dpnet`) between BottleShip players:
  enumeration, host/join, players, groups, chat, messages and lobbies. An optional server
  gateway connects to real Windows DirectPlay 8 games.
- Played or checked: Heroes III, Worms Armageddon, Quake II, Serious Sam, Re-Volt,
  Cossacks, GTA 1 (two-tab DirectPlay match), GTA 2 (Manager with lobby chat), Unreal
  Tournament GOTY (listen server and client) and Empire Earth's LAN lobby.
- Not yet: a public relay server (run your own; see [multiplayer](docs/multiplayer.md)),
  online services and master servers, joining real Windows DirectPlay 4 games, secure
  sessions, NAT traversal, SPX, and reconnecting in place.
- Multiplayer is new and lightly tested so far; LAN testing and reports are welcome.
- The next minor release completes multiplayer with a deployed demo server.

## 2026-11-09 – 2026-11-12

- Savestates: participants for msvcrt, ole32 (including module loads that COM holds),
  oleaut32, dbghelp, comctl32, comdlg32, version, smackw32, binkw32, mss32, msacm32,
  DirectMusic (objects saved as their source, playback continues after a load), winmm
  (open waveOut devices, PlaySound), Winsock and DirectPlay (idle state). DDE
  conversations, open FindFirstFile handles and DLLs loaded at run time are now saved.
  Keys and mouse buttons held at capture are released after a load. Anything that cannot
  be saved refuses the save by name. The bundle content hash ignores compressed sizes.
- Direct3D 9: SetStreamSource, SetIndices and SetStreamSourceFreq ride the write ring.
  Large buffers are enqueued without a copy, and guest vertex/index storage is 16-byte
  aligned. Getters and MultiplyTransform have fast paths. Fixed MultiplyTransform order and
  pre-transformed draws in sub-viewports. D3DX9 CommitChanges sends only written
  parameters. Fixed effect pools, member writes and volume DDS uploads.
- Half-Life 2's 3D menu frame time drops from about 128 to 88 ms. The changes are shared
  HLE boundary and GPU-process work. JIT-compiled stores into their own code page now exit
  and replay in the interpreter.
- GDI: a DIB section blitted to a window is converted once. TextOut and DrawText draw over
  a DIB section's current bits. Fixed baseline alignment, text metrics, counted strings,
  SetPixel and CreateDIBitmap.
- USER32 and input: GetInputState, IsCharAlpha and its relatives, and typed characters
  from the host keyboard layout. Right-hand modifier keys are separate keys. A pointer the
  guest keeps warping back is hidden. The app deactivates when its last active window
  goes away (Neverwinter Nights, #234). Subclassed combobox drop-downs paint at once.
- Audio: band-limited resampling for low-rate sources (NFS Porsche menu music). Fixed
  DirectSound refills across the play cursor, device release, SetFrequency original rate,
  stopped-buffer status and LOCSOFTWARE, plus the cursor step cap (HP1). OpenAL ALC 1.1
  queries. A guest pause silences audio.
- kernel32: fibers with guarded pooled stacks, GetPrivateProfileSection with BOM
  profiles, VirtualAlloc over a live heap block, GetShortPathNameW, external manifests and
  DLL_PROCESS_DETACH. Version-like DLL names (`lua5.1`) load correctly. `_close` reports
  failures as the CRT does.
- DirectDraw/D3D7: depth-only Clear and late readbacks no longer overwrite newer pixels.
  Clear with a NULL rect array clears the viewport. 8-bit modes are offered at every
  16-bit size. Blt and pixel-format validation are cheaper. OpenGL: a first-time current
  context takes its drawable's viewport.
- VFS path classification and normalization are memoized. `_finite`/`_isnan` bind to
  native micro-thunks. The libgcc SjLj frame registration uses the TEB TLS slot directly.
- Tools: `bench-v86` function-tier ceiling probes, and a recorded negative result for AOT
  stack-load forwarding. The harness reads DirectDraw textures by guest handle.

## 2026-11-04 – 2026-11-08

- Savestates (issue #66): a session-state registry with a census, timer and wait
  completions as data, and named readiness blockers. Also a RAM chunk store and container
  format, core and kernel32 participants with field policies, and loading into a fresh
  worker at entry. Slots and save/load verbs sit behind a developer flag. Participants
  for user32/gdi32, ddraw, winmm, dsound, dinput and DirectMusic follow. A restore must
  load the same modules.
- Multiplayer fixes for GTA 1/2: USER timers in modal dialogs, DirectPlay name
  termination, lobby chat, empty class names and combobox heights. Also a `dplayState`
  harness verb. Winsock's default blocking hook reuses the session's USER32 exports.
  Multiplayer citations were rebased on public protocol specifications.
- Bring-ups: GTA 1 and GTA 2, Unreal Tournament GOTY, Heroes II Gold (WinG over GDI, CD
  audio TOC), RollerCoaster Tycoon Deluxe, and contributor freeware and late-90s titles.
- Fixes: Deus Ex first run (modal dialog pump on its own thread), Alice Greenfingers
  (inherited handles), Blade of Darkness (fixed-address VirtualAlloc), Racer cutscene
  audio, Max Payne intro (MPEG program streams, video plane above GDI), Quake II sound
  latency, HP Chamber of Secrets startup race and voice-over, Half-Life Day One New Game
  (DDSD_PITCH), The Longest Journey (TransformVertices, `fscanf`), Empires (one CRT per
  process, `_ismbcalpha`, `_mbs*` fast paths) and Cossacks GOG Video Player.
- MIDI: SoundFont 2/3 banks as DLS collections, a General MIDI synth behind `midiOut`, the
  MCI sequencer, and the default DirectMusic GM collection from that bank. DirectMusic
  loads Standard MIDI Files and WAVE files as segments.
- USER32: window state and message fixes, DDE connections, accelerators, CreateIcon and
  cursors from resources, WM_SIZE/WM_MOVE on first show and WM_ENABLE. Posted messages are
  delivered before hardware input.
- kernel32: WinExec over CreateProcess. CreateProcess resolves bare command lines, keeps
  their spacing, carries STARTUPINFO and reports start errors. Atom tables are
  reference-counted and indexed, and directory enumeration reports `.` and `..`. New fast
  paths for GetCurrentThread, TlsSetValue and NtQueryInformationThread. Ordinal imports
  resolve through the shipped DLL or get a trap stub.
- DirectDraw: an Unlock merges into pending dirty regions, implicit primary presents latch
  to the display refresh, and `dwBackBufferCount` is honored only with its flag. D3D9:
  stencil needs STENCILENABLE, released textures live until submit, lockable back buffers
  work, and the Firefox canvas is reconfigured. Display modes match on D3D8/9. GDI:
  GetDIBits reads DIB sections of every depth. OpenGL: fog by eye-space distance.
- Audio: Miles raw PCM sound images and AIL timers on the pump thread. DirectSound
  primary buffers per device, Restore and GetCurrentPosition, and winmm timer periods and
  waveOutReset. Pause intent survives automatic resumes.
- Bundles and import: block-indexed DEFLATE WGB members that keep range streaming.
  `make-wgb --copy` and `--sdb` VirtualRegistry shims. ZIP SFX and InstallShield 5 volumes,
  Unreal `.uz`, `iso-to-wgb --raw` and `unshield-extract --install-layout`. Local disk
  bundles use a metadata ETag, and dev disk bundles stream without an OPFS copy.
- Mobile: iOS/iPadOS 27 defaults to the JIT without tail calls (#46). Guest RAM is zeroed
  lazily and GPU rings start small. Movement keys are choosable, with per-orientation
  phone layouts. The harness gains a remote bridge for iPhone Safari and a footprint verb.
- The internal-resolution label shows the scale the backend renders at. A smoke
  checklist was added for manual regression passes.

## 2026-10-09 – 2026-11-02

- Multiplayer: a virtual LAN stack with a bounded Rust relay, Winsock TCP/UDP, multicast
  and IPX, and DirectPlay 4 and 8 sessions and lobbies. A native conformance suite
  (`tools/lan-conformance`) and user and development guides are included.
- Added Star Wars Episode I: Battle for Naboo, the Midtown Madness 2 trial, the Crimson
  Skies trial and The Lord of the Rings: The Return of the King demo to the public catalog.
  Empire Earth and The Art of Conquest work in single player, and Shrek 2, Safari Biathlon,
  Diner Dash and Neighbours from Hell were brought up. Half-Life 2, Red Alert 3, Deus Ex,
  Pirates! and The Longest Journey were confirmed working.
- DirectMusic segments, styles, bands and DLS collections render into DirectSound. MCIWnd
  plays video in its window. D3D3/7 strided draws, IDirect3DDevice3::SetLightState,
  DirectShow multimedia streaming and GDI write-back into 16/24-bit DIB sections were
  added. Fonts install into the Windows Fonts folder at boot.
- D3D8: fixed-function vertex lighting with pixel shaders, CPU-written back buffers and
  viewport/fog for pixel-shader draws. D3D7 state blocks record instead of applying zeros.
  App-directory DLLs take precedence over HLE aliases.
- Empires: resource loading and x87 precision fixes. Miles stream drain, resampling and
  seek/loop blocks were fixed. Padded MPEG audio is recognized.
- Import: Inno 5.1–5.2, InstallShield file-group destinations, Unicode RAR4 names and
  RAR29 solid history, LZX cabinets, loose MSI media and nested ISO images. Installer file
  times are kept with `make-wgb --file-times`.
- The setup wizard adds *Language for non-Unicode programs*. New imports default to
  1024 × 768, 32-bit color and 128 MB. The support menu is replaced by a GitHub contribution
  button.

## 0.7 — 2026-10-08

This release covers changes merged into `main` since October 5, 2026. Compatibility
grows from 15 to 53 games, with an optimized Direct3D 9 renderer, easier GOG imports,
mobile controls, loading and frame-rate improvements, and experimental AOT code caching.
The public demo catalog now contains 42 entries.

Read the [0.7 release notes](docs/releases/0.7.md) for highlights, AOT usage and the next
version's goals. The dated entries below retain the detailed change history.

## 2026-10-08

- Seeded the original Alice demo with native 1280 × 1024, 32-bit color and textures, maximum texture detail, detail textures and trilinear filtering.
- Added the original Blade of Darkness demo with native Direct3D and audio settings. Sargon's prison level, movement, turning and mouse attack are verified.
- Fixed fixed-function texture sampling when alpha uses a texture independently of vertex color, including selected operands and implicit texture-alpha blends. Declared the Video for Windows MCI window creation ABI and separated query-addressed bundles in trailing-slash cache routes.
- Published the original Mafia, Painkiller Demo 2, Carmageddon II and Worms World Party demos with original cover artwork. Mafia includes its native Setup registry settings for 1024 × 768, 32-bit fullscreen startup; no first-run Setup is required.
- Demo compatibility records distinguish Mafia's rendered mission from the menu or splash stages verified for the other three editions.

## 2026-10-07

- Added the original Thief Gold demo with the installer's native resource-path configuration. Thieves' Guild loads, with keyboard movement and mouse look verified.
- The demo catalog opens with a curated selection followed by genre groups. The sort menu now orders games by title, genre or year and restores the featured selection.
- Harness screenshots can save the composited screen mirror directly; `BS_URL_MATCH` selects a library page for UI checks through the same CDP connection.
- Added the original Cossacks: European Wars demo to the public catalog. Primary DirectDraw scanout observes directly mapped indexed pixels and palette changes; queued presentation re-derives guest memory after yields. The bundle uses native Slow mode with a 50 ms simulation interval.
- Added self-hosted Wise, VISE, InstallShield 3 and non-solid RAR4 LZ/PPMd payload readers with checksum validation, shared browser import and extraction CLI support. Unsupported script/compression variants fail explicitly.

- Added self-hosted MSI payload extraction and a CLI, including compound-file streams, installed directory/file tables, embedded or adjacent cabinets, and installed-file size/MD5 validation. Appended Microsoft Cabinet self-extractors can also be opened directly; installer custom actions are not executed.
- D3D9 frame capture now records the separate render worker's draws without blocking future frame messages; remote Present closes the recording at the frame boundary. Overlapping requests and capture timeouts are handled explicitly.

- Added the original English Need for Speed: Underground 2 PC demo with original PC box artwork. Free Roam driving, keyboard controls and the City Hall Circuit race are verified, including a production HTTP launch. Cold startup/level loading can take several minutes.

- Guest threads that suspend themselves now park when every peer is blocked and stay parked until resumed. Regression tests execute the caller on v86 with interpreter and production JIT settings.
- Added the original English Gothic 1.08h demo with original cover artwork and required save directories. Dialogue exit, HUD, movement and native saving are verified; restoring a saved game can still stall.

- Legacy Direct3D now reports four simultaneous texture samplers, matching the renderer, while retaining eight arithmetic blend stages. Manifest overrides cannot exceed this limit. This fixes invisible dialogue text and HUD in the Gothic USA demo.

- Added the original English The Bard's Tale (2005) and Deponia 1.1 demos with original cover artwork. Bard's tutorial, summoning and Mountain Tomb movement are verified; Deponia's tutorial, first room and native saving/loading across reload are verified.
- OpenGL texture readback now preserves uploaded image contents and applies pixel packing, fixing corrupted texture atlases and cursors in Deponia.
- Cursor warps immediately update the WASM GetCursorPos cache, preventing stale coordinates within the same guest tick.
- Added Unicode CRT file opening and long-path queries; CRT and WinAPI now share the process working directory, and drive-relative full paths resolve against it. Release CRT modules no longer expose debug-only exports through a warmed GetProcAddress cache.
- Added the original English Blackwell Legacy and KKND2: Krossfire demos with real cover artwork. Both retain native saves across page reload; KKND2 mission control and Blackwell’s apartment introduction are verified.
- Added a self-hosted NSIS 2 ANSI/non-solid zlib payload reader and extraction CLI. It verifies installer CRC, reconstructs static installation paths and rejects unsupported conditional/dynamic file sections. Installer plugins and custom actions are not executed.
- InstallShield extraction supports explicit recovery of plaintext data incorrectly marked as obfuscated; size and MD5 verification remain enabled. This unblocks packaging the original KKND2 demo without modifying its executable.

## 2026-10-06

- Borland CRT directory enumeration now uses its native Win32 implementation, so games can find and load save files written through the VFS-backed stdio layer.
- USER32 timers now continue while the only guest thread is blocked in GetMessage, preventing native installer message loops from stalling with a frozen virtual clock.
- Added the original English Harry Potter and the Chamber of Secrets demo and Tomb Raider II Great Wall demo, with real cover artwork and verified level movement.
- The Tomb Raider II demo includes its native 640 × 480, 16-bit video settings for a fresh-container launch. The unconfigured setup dialog remains a known failure.
- CRT process termination now uses the same child hand-off and durability barrier as ExitProcess, preserving a game launched by an exiting front-end and terminating all parent threads.
- Added Racer with real cover artwork; the Boonta Training Course race is playable.
- Added the English Discworld Noir interactive demo with original PC box artwork, native installation settings, and verified saving/loading across reload. Automatic attract-mode playback is disabled in the demo's menu resource, avoiding stripped-scene `bogus.scn` errors and a blank menu on return; its executable is unchanged. The WGB downloads into OPFS before launch for reliable CRT file reads.

## 2026-10-05

### Library and importing

- Added Red Faction Worldwide Demo and both Half-Life demos (Uplink and Day One) to the public catalog with original covers.
- Both Half-Life demos include a tested 1024 × 768, 16-bit video configuration: Direct3D for Uplink and OpenGL for Day One.
- Added the Far Cry Research demo to the public catalog with the original PC cover.

- Added Warcraft III Demo, Quake II, American McGee's Alice, XIII, Hitman: Codename 47,
  Serious Sam: The First Encounter, Worms Armageddon and System Shock 2 demos to the catalog.
- Demo pages with a GOG edition now explain how to launch an owned
  GOG copy and offer an offline-installer picker, including EXE + BIN selection.
- Large GOG imports extract and build WGBs in browser storage, with progress and multipart
  validation. WGB export streams from disk; Storage can clear abandoned import/download files
  while keeping cached games and saves.
- The WGB wizard supports inspecting and configuring packages, saving them to the library,
  downloading them, and launching the configured cached bundle.
- Chrome users can select an installed game folder or a GOG installer folder. Files are
  read in chunks by the worker; matching BIN parts are selected automatically.
- Added embedded InstallShield 5 cabinet headers and early descriptors without MD5.
  Loose media files are resolved by path, size and stored checksum, avoiding collisions
  between equally named language files. Truncated cabinet reads fail explicitly.

### Games, graphics and sound

- WGB manifests can select a complete virtual graphics-adapter identity. DirectDraw 4/7
  and Direct3D 8/9 report the same vendor, device, driver and version.
- The Far Cry Research demo includes stored PAK entries and its compiled shader cache,
  reducing the measured cold level load from about 196 to 93 seconds while preserving fog.

- Fixed retained splash images on 8-bit DirectDraw surfaces, including Worms Armageddon.
- Palette presentation releases its temporary GPU buffers after submission, preventing
  continuous GPU memory growth. Owned topmost dialogs now receive menu clicks correctly.
- Repacked the Serious Sam: The First Encounter demo with its original English text and audio.
- Expanded the compatibility list with the builds reported working in the current game
  collection, including Far Cry, Mafia, GTA: Vice City, NFS Underground 2, XIII, Painkiller,
  KKND2, Serious Sam, Deponia and Chains of Satinav. Demo-only coverage is stated explicitly.
- Direct3D 9 rendering runs in a separate worker by default. Graphics coverage includes
  additional D3DX effects/shader constants, texture and surface formats, fog and render states.
- Improved DirectSound cursor handling, Miles/OpenAL coverage, video playback and child-process
  display/input routing.
- Added touch controls, configurable virtual gamepad layouts and an on-screen keyboard.

### Runtime and maintenance

- Broadened Win32 and CRT coverage, exception handling and static library recognition.
- Improved CPU scheduling/JIT paths and code-cache tooling, with validation of guest memory,
  generated code publication and render ownership.
- Removed stale release-independent plans/handoffs and a closed A/B probe from tracked files.
  Touch templates and readback diagnostics no longer run as regression scenarios. Regression
  scripts now fail when their assertions or worker steps fail.
- Fixed Linux CI failures caused by video-plane and GDI canvas mocks leaking into EDIT
  control tests. Fixtures restore the original globals, including absent properties.
- Removed engine-specific first-run file creation, runtime INI overrides and fabricated
  renderer-probe processes. Missing files report the normal error, and child programs
  execute guest code with real waitable lifetimes and shared filesystem effects.
- Hidden child windows retain the parent's display. Exiting a visible child restores
  the live parent's display, input and audio registrations.
- The GOG CLI uses the project's installer reader without external unpacker fallbacks.

See [compatibility](docs/compatibility.md) for edition limits and [GOG import](docs/gog-import.md)
for storage requirements.

# Game bundles (`.wgb`)

BottleShip runs a game from a **`.wgb`** bundle — a *store-only* (uncompressed) ZIP, optionally
block-compressed (see below), that
packages a game together with the metadata the engine needs to boot it. This document covers
the format and the tools for creating and inspecting bundles, plus how to bring your own games.

## What's in a bundle

```
game.wgb  (store-only ZIP)
├── manifest.json      # how to boot: exe, resolution, RAM, OS, args, flags
├── registry.json      # registry keys seeded into the HLE registry at boot
└── <game files>       # the executable and its data/assets
```

- **`manifest.json`** drives everything the engine needs that isn't in the files themselves:
  the entry `.exe`, display resolution and color depth, guest RAM, the emulated OS version,
  command-line args, and behavior flags (e.g. skipping intro videos). Persistence policy —
  which paths are durable (saves/config) vs. ephemeral (caches/temp) — is declared here too.
- **`registry.json`** seeds the HLE registry (install paths, product keys the game checks,
  video/audio settings) so the game finds what it expects on first run.

> Don't hand-edit `registry.json` — backslash escaping is easy to get wrong. Generate bundles
> with the tools below, which serialize JSON correctly.

## Creating a bundle: `make-wgb`

The high-level, one-step creator. Point it at a game directory and pass a few flags:

```bash
bun tools/make-wgb.ts <game-dir> <out.wgb> \
  --name "My Game" --exe game.exe \
  --width 640 --height 480 --bpp 16 \
  --os win98 \
  --reg-path "Software\\Vendor\\Game" \
  --skip-video
```

It generates `manifest.json` + `registry.json` and packs everything in one step. Common flags:

| Flag | Meaning |
|------|---------|
| `--exe` | entry executable, relative to the game directory |
| `--install-dir` | the game's folder in the guest; default `C:\Games\<game id>` |
| `--drive <dir>` | files that belong to the drive (`Windows\System32`, `Program Files`, `My Documents`) |
| `--width` / `--height` / `--bpp` | display mode |
| `--ram` | guest RAM (MB), if the game needs more than the usual 1536 |
| `--os` | `win95` \| `win98` \| `winnt` \| `win2k` \| `winxp` \| `vista` \| `win7` |
| `--direct3d10` | let a 32-bit game find Direct3D 10 (with `vista` or `win7`) and 11 (with `win7`); see [Direct3D 10-11](wwt64-d3d1x.md#32-bit-programs) |
| `--reg-path` / `--reg-hive` / `--reg-install` | registry seed for the game's install key |
| `--args` | command-line arguments |
| `--skip-video` | make MCI/Bink/Smacker intros complete instantly |
| `--codepage` / `--lcid` | locale for non-Western titles |
| `--sdb <relpath>` | apply a shim database the game's installer registers (repeatable); see below |

### Where the game goes

A game goes to its own folder, `C:\Games\<game id>` unless `--install-dir` names another, and
the registry install path follows it. Avoid the root of `C:`: no installer puts a game there,
and some games compare path prefixes to tell their folder from the rest of the disk. Batman:
Arkham Asylum redirects writes from its folder to My Documents; packed into the root, it did so
twice and could not save. `{app}` in `--args`, `--cd-path`, `--working-dir`, `--reg-install` and
`--reg-value` stands for the folder.

A bundle that people already play from the root keeps it with `--install-dir "C:\"`: saves and
settings are stored under the path the game wrote them to.

### Shim databases (`--sdb`)

Some re-releases ship an application-compatibility database (`.sdb`) and have their installer
register it with `sdbinst` instead of patching the old binary. On Windows such a database takes
effect only once it is installed; a `.sdb` that just lies in the game folder does nothing. So
make-wgb never applies one on its own: it reports every `.sdb` it finds, and you pass
`--sdb <path relative to game-dir>` for the ones the installer actually registers (Steam's
Mafia: `--sdb mafia.sdb`).

Of a selected database, only VirtualRegistry `ADDREDIRECT(from^to)` rules are used. They are
written to `manifest.emulator.registryRedirects` as `{ exe, from, to }`, bound to the exe whose
entry declares them. Each process gets the rules for its own image name when it starts, a child
process included, and a process no entry names sees the registry without redirects. Entries are
matched by exe file name only: MATCHING_FILE attributes are not checked, and entries that only
MATCHING_FILE could identify (NAME `*`) are skipped and reported, as are other shims and other
VirtualRegistry commands. Per exe, a rule whose target overlaps a source (its own or another
rule's: a target inside the source, chains, cycles) and a rule on a whole root key (`HKLM`) are
rejected with a warning, both here and again when the bundle loads.

## Block compression: `wgb-compress`

Block compression is an opt-in step for published bundles; `make-wgb` keeps writing
store-only bundles, and dev disk bundles have no reason to change.

```bash
bun tools/wgb-compress.ts game.wgb game.packed.wgb --block-kib 64
```

- Each member that shrinks by at least 5 % (and 4 KiB) becomes an ordinary ZIP method-8
  member whose DEFLATE stream is cut with a full flush every 64 KiB of file data
  (`--block-kib`, a power of two from 4 to 16384). A full flush byte-aligns the stream and
  clears the history window, so every block decodes on its own. `manifest.json`,
  `registry.json` and already-compressed payloads (ogg, mp3, flac, bik, bk2, smk, avi, wmv,
  mpg, xmv, jpg, png, cab, …;
  `--compress-all` disables the extension list) stay STORED.
- `wgb-blocks.idx` (STORED) starts with a header: magic `WGBK`, format version, row count
  and a CRC-32 of the rows; a damaged index is rejected as a whole. Each row names a
  member by name and local header offset and records its sizes, CRC-32, block shift and
  the compressed length of every block. A row that no longer matches its member is
  ignored, and such a member is rejected at mount like any other compressed member.
- `manifest.json` references the index: `"blockIndex": { "member": "wgb-blocks.idx",
  "version": 1 }`. An engine that reads another version, or finds the index missing or
  damaged, refuses the bundle with that reason.
- The archive stays a standard ZIP that any unzip tool extracts. Decompressed bytes are
  identical to the input; the tool verifies every member, whole and block by block,
  before it renames the output into place. Packing uses the pinned pako of
  `@bottleship/formats`, so the same input gives the same bytes.
- At run time a range read fetches only the compressed blocks it overlaps, as one range
  request, and decodes them synchronously through `inflateRawBlock(src, dst)`; decoded
  blocks are kept in a small LRU (16 MiB by default). Everything below `ZipArchive` (the
  streaming transport, the sparse OPFS copy, which stays compressed, the strong-ETag check
  and I/O profiles) keeps working on archive offsets, i.e. on the compressed bytes.

- A synchronous guest read on a packed member is widened only to the end of the block it
  touches (STORED members keep the 512 KiB window), so a sync read decodes the blocks it
  needs and no more. A block that fails to decode makes the sync read answer "not
  available"; the async path then reports the failure to the caller as an I/O error.
- There is no per-block checksum: like a STORED member, a flipped literal can decode to
  wrong bytes. Structural damage (a block that does not decode to its length) is caught.
- Savestates are bound to the manifest and to the bundle's members by name, uncompressed
  size and CRC-32, not to how they are packed. The manifest's `blockIndex` field and the
  `manifest.json` and `wgb-blocks.idx` members are left out, so the store-only build of a
  game and any `wgb-compress`ed build of it (whatever `--block-kib` or `--level`) share
  their savestates.
- The packer holds one member and its compressed blocks in RAM at a time; members of
  2 GiB or more are not supported.

`wgb.ts` edits store-only bundles; edit the store-only source and compress again.

### Indexed Vorbis audio

WGB readers also support ZIP method 22337 (`0x5741`) for 16-bit PCM WAV
members stored as Vorbis. Reads return the original WAV header and trailer and
the decoded PCM samples. The decoded file keeps the original size, and the ZIP
CRC-32 describes the reconstructed bytes. Vorbis encoding is lossy.

A STORED `wgb-audio.idx` member holds the versioned, CRC-checked audio index.
Each row binds a member's name, local header offset, sizes and CRC-32 to its
WAV layout and Vorbis chunk offsets. Each chunk starts with a preroll packet so
range reads can decode it independently. A chunk is limited to 1 MiB of encoded
data, including packet framing, and 24,576 decoded sample frames before
trimming. A manifest can require the index with
`"audioIndex": { "member": "wgb-audio.idx", "version": 1 }`.

## Inspecting & patching: `wgb.ts`

A unified archive tool for existing bundles:

```bash
bun tools/wgb.ts list    game.wgb          # list entries (alias: ls)
bun tools/wgb.ts cat     game.wgb manifest.json
bun tools/wgb.ts extract game.wgb ./out    # (alias: x)
bun tools/wgb.ts replace game.wgb path/in/zip local-file
bun tools/wgb.ts patch-manifest game.wgb …  # (alias: pm)
```

To test a 32-bit game in WWT Protected mode, open its usual game URL with `wwtMode=protected` in the query string. If that resolves a compatibility issue, set the choice in the game’s store-only bundle before publishing or compressing it. The command updates the specified file in place.

```sh
bun tools/wgb.ts patch-manifest game.wgb emulator.wwtMode protected
```

With no override, an omitted `emulator.wwtMode` selects WWT Fast (ABI 11), with one exception. Some programs reserve memory, let it fault and fill the page from their exception filter. Fast has no such faults, so a program whose EXE has a filter like that, or a DLL that Windows loads with it from the same folder, starts in Protected. The log says which file decided. A DLL that the program loads later is not looked at: set the mode in the bundle for those. `wwtMode=fast` in the URL overrides a bundle’s Protected setting for a comparison run. [Win64](wwt64-d3d1x.md) always uses Fast.

### Two processors

A 32-bit game finds two processors, and one of its busy threads runs in a worker of its own. That
helps games whose threads work at the same time, such as those with a render thread. It needs WWT
Fast, a Chromium browser on an x86 PC, and at least six processors in that PC. Elsewhere the game
gets one, and so do Win64 programs and programs built with tools from before Visual Studio 2005.
When those were made, PCs had one processor, and nobody could see whether they run on two.

Leave `emulator.processors` out: the emulator decides. The packers never write it. They print
whether the game's files show that it was made for several processors, and so does

```sh
bun tools/wgb.ts processors game.wgb
```

This command runs the game with one and with two processors in turns, in the same scene, and
compares them:

```sh
bun tools/harness.ts processors game.wgb --args "+map d2_coast_03" --warmup 150
```

If the game crashes or hangs with two processors and runs with one, please report it: the cause is
usually ours, and its fix helps other games. Until then ask for one:

```sh
bun tools/wgb.ts patch-manifest game.wgb emulator.processors 1
```

After a crash with two processors the emulator tries one at the next start by itself. It goes back to
two if the game crashes with one as well, and with every new version. `2` in the bundle asks for two
on smaller PCs too, for older programs, and after a crash. Half-Life 2 is an old game that gains from
it, on a PC with four processors as well; with two we saw no clear difference. Compare as above, and
play for a while before you write `2` into the bundle of another one.

[Performance measurement](performance.md#a-second-guest-processor) has the details, and what to do
if the game breaks. In the browser the same setting is **Processors** in the import wizard and in
the settings of a library game.

### The game's own DLLs

A game often brings DLLs that the emulator has a module for. [dll-policy.ts](../src/worker/core/dll-policy.ts)
says which one it gets, and why. What decides is whose library it is:

| The DLL | The game gets |
| --- | --- |
| is part of Windows or needs a driver: `ddraw`, `d3d9`, `dsound`, `winmm` | the emulator's. A copy beside the game is a wrapper for the graphics cards of today, which is not needed here |
| loads mods (an ASI loader), whatever its name | its own |
| is the game's library: `msvcrt`, `msvcr71`, `msvcp90`, OpenAL, A3D | its own. From Visual C++ 8 on only if the game is not in the root of `C:`, where that runtime does not find the folder |
| decodes video, or is `d3dx9` | the emulator's, which is faster |
| is Miles (`mss32`) | the emulator's, because a few games do not run with their own |
| has no rule | the emulator's if it has all that the game imports, else its own |

Another choice goes into the bundle: `own`, `ours` for the emulator's, or `absent`. The names can have wildcards.

```sh
bun tools/make-wgb.ts game-dir game.wgb --dll "mss32=own,ddraw=ours"
bun tools/wgb.ts patch-manifest game.wgb emulator.dlls '{"mss32":"own"}'
```

`appDirDlls` (each is `own`) and `disabledDlls` (each is `absent`) of older bundles still work, and `crt` chooses for the C runtime as
a whole. `report().dllChoices` lists what a running game got. This plays games with another copy, without a change to the bundle:

```sh
bun tools/harness/regression/library-smoke.ts http://localhost:5174 out --dll mss32=own game.wgb
```

`tools/dll-decisions.json` holds what each game of our library gets. If its test fails, a change moved a game to another copy:
play that game before you write the file again with `bun tools/dll-decisions.ts <library> --write`.

### Shaders built ahead

A Direct3D 8 or 9 game says which shaders it needs at the draw that needs them, and compiling them
there holds up the frame. BottleShip remembers them and builds them ahead from the second start on.
A bundle can bring the list, so that the first start is smooth too:

```sh
# play through what a player will see, at the settings of the bundle, then with the game still running:
bun tools/harness.ts shaders shaders.bin
bun tools/wgb.ts shaders game.wgb shaders.bin   # add it; without a list, say what the bundle has
```

The list holds the game's own shaders and the state it drew with, not compiled code: browsers do not
hand that out, and it would fit one graphics card and driver. Each player's machine compiles it, in
the background while the game starts and loads. The list stays valid for later versions of
BottleShip. Several lists add up, so record one per level or per quality setting if you like. A list
that was recorded with the bundle holds what the bundle had; `--replace` in front of it leaves out
the entries that turned out to need no pipeline of their own. The harness names what a run found ready: `pipelineLibrary()` in [the harness guide](harness.md).

### Hot code found ahead

A PC with four or more processors finds out during play which functions a 32-bit program spends its
time in, and translates them once more into one module, where they call each other directly. In
Half-Life 2 that takes about a fifth off the time of the game's code. Smaller machines cannot spare
the processor for finding out, so a bundle can bring the list:

```sh
# play for a few minutes on a PC with four or more processors, longer when the game hardly loads it,
# then with the game still running:
bun tools/harness.ts hot-code hot.bin
bun tools/wgb.ts hot-code game.wgb hot.bin   # add it; without a list, say what the bundle has
```

A small machine with at least 4 GB of memory builds the module once, in the background after the first
start has loaded, and keeps it. With less memory it only takes the module that a translation in the
bundle brings ready. A PC that records uses the list until it has its own. The list belongs to exactly these program files:
after a patch of the game, record it again. Several lists of the same program add up, and `--replace`
in front of them leaves out what the bundle had. A wrong list costs some time at the first start and
nothing else.

## Bringing your own game

`manifest.emulator.graphicsAdapter` selects the virtual adapter identity exposed by
DirectDraw 4/7 and Direct3D 8/9. Legacy engines use it to select driver paths. Supply
the complete identity: `vendorId`, `deviceId`, `description`, `driver` (DLL basename),
and `driverVersion` (four 16-bit version numbers). For example:

```json
"graphicsAdapter": {
  "vendorId": 4098,
  "deviceId": 29631,
  "description": "AMD Radeon RX 6900 XT",
  "driver": "aticfx32.dll",
  "driverVersion": [31, 0, 24033, 1003]
}
```

Rendering capabilities still come from BottleShip's renderer. Omitting the identity
uses the default adapter; loading another bundle clears the previous override.

BottleShip is the engine; you supply games you legally own. Three ways to get a game in:

1. **Load File…** in the UI — drop a `.wgb`, a raw game folder, or an installer.
2. **GOG installer → ROM.** Drag in a GOG Inno Setup installer; BottleShip parses it
   in-browser (a built-in Inno reader plus a WASM LZMA decoder) and builds a bundle. GOG's
   DRM-free installers make this a clean path — buy the game, drop the installer, play. See
   [`docs/gog-import.md`](gog-import.md).
3. **`make-wgb`** from a game directory you already have, as above.

## Other installer payloads

`bun tools/iso-to-wgb.ts image.iso output.wgb --exe bin/game.exe` converts a disc image
(ISO9660, or UDF 1.02 as on many DVDs). It holds an installer it finds in memory; for one of
several GB, write the disc to a directory with `bun tools/iso-extract.ts image.iso out` and
unpack the installer from there.
Use `--list` to inspect the disc first. When a detected installer omits the original
executable from its payload and the file lives separately on the disc, specify its disc
path with `--disc-exe Protect/bin/game.exe`. The converter adds that file at the explicit
`--exe` destination and rejects overwriting an installer file at that path.

`bun tools/msi-extract.ts installer.msi output-dir [--root INSTALLDIR] [--list]`
reads a selected installed tree from MSI File, Component and Directory tables. It
restores long filenames and extracts embedded cabinets or cabinets beside the MSI,
checking installed file sizes and MSI file hashes when present. Custom actions,
registry writes and generated files are not executed; loose, non-cabinet media is
unsupported. `--root` selects the MSI Directory key to extract beneath. A `setup.exe` that
carries an MSI is accepted as well.

For a runtime the game expects to be installed, `--drive` extracts the whole C: drive
(`Program Files/...`, `Windows/System32/...`) and `--registry runtime.reg` writes the keys the
installer would set. Pass the tree to `make-wgb --drive` and the file to
`make-wgb --reg-import`. Component conditions are not evaluated, so check what comes out;
`--filter <prefix>` keeps only the paths you need.

The shared container extraction pipeline also detects MSI packages inside folders
or archives and CAB self-extracting EXEs, including direct game payloads and
PackageForTheWeb wrappers around InstallShield media. Cabinet decompression uses
the project's existing CAB reader and its supported codecs.

`bun tools/installer-extract.ts installer.exe output-dir --report evidence.json` uses the
shared format registry, including nested installers inside ZIPs and RAR4 self-extractors.
Extraction requires an empty destination. `--list` validates and decodes the payload without
writing it. Reports contain the source SHA256, file counts, sizes and every extracted file's
SHA256. Pack the extracted directory with `make-wgb`; installer actions and registry scripts
are not executed, so required registry settings still belong in the bundle metadata.

The browser's installer and ZIP imports use the same readers:

| Payload | Supported scope |
|---|---|
| Wise | Static `%MAINDIR%` file records backed by raw DEFLATE streams; stream CRCs and declared file extents are verified |
| InstallShield 3 `data.z` | Directory/file tables and PKWARE DCL compression; decoded lengths are verified and empty directories retained |
| VISE | ESIV static object tables with folder/file and shortcut records; word-swapped DEFLATE with 16-bit stored-block alignment, file CRCs and empty directories |
| RAR4 / RAR SFX | Stored entries and version-29 LZ/PPMd blocks, solid groups and Unicode names included; header and file CRCs. Standard E8/E8E9, RGB, audio and delta filters; arbitrary VM programs are rejected |

RAR4 encryption, stored files inside a solid group and other compression versions are
rejected explicitly. `bun tools/rar-extract.ts archive.rar output-dir` also detects RAR4 SFX
files. It writes files as they are decoded, so their size does not matter for memory. For a
multi-volume set, name the first volume: the others are found beside it as `.part2.rar`,
`-2.bin` or `.r00`. The browser import takes archives of one volume only. RAR5 stored entries
and stored multi-volume sets use the same command. For independent compressed RAR5 entries
with codec version 0, pass `--rar50`.
That mode verifies the decompressed CRC and rejects split or solid compressed entries.
PPMd uses the shared Rust WASM backend. The RAR4 reader handles recognized standard filters
in LZ and PPMd blocks and rejects unsupported VM programs. Rebuild the codec with
`bun run build:unpack-streaming` after changing it. Wise and VISE script variants and compression methods outside
these static layouts fail explicitly.

`bun tools/nsis-extract.ts installer.exe output-dir [--list]` reads static file sections
from ANSI NSIS 2 installers using non-solid zlib compression. It checks the installer
CRC and follows `$INSTDIR`/`$OUTDIR` paths and static variable aliases without running
the installer. Unicode, solid and other codecs, conditional file sections and dynamic
paths are rejected. Generated configuration, registry actions and plugins are not executed.

For a cabinet whose payload is demonstrably plaintext despite its obfuscation flag,
`unshield-extract.ts --ignore-obfuscation` provides explicit recovery; normal extraction
honors the flag. Verify the original payload and retain size/checksum validation.

## Runtime I/O policy and access profiles

For URL bundles, the loader checks the full OPFS cache first. On a miss it streams
versioned ranges and saves each chunk to a sparse OPFS copy. The default `stream+fill`
mode starts an idle download after the first presented frame and promotes a complete
copy for later launches. Demand reads take priority over readahead and fill.

Set `emulator.io` in the manifest, `io` on a catalog/stand entry, or pass it to
`loadApp(url, {io: {mode: "stream"}})`:

| Mode | Behavior |
| --- | --- |
| `stream` | Persist requested chunks; no full background download |
| `stream+fill` | Stream now and fill the remaining disk chunks after the first frame |
| `preload-profile` | Fetch the profile's loading/first-level chunks before guest startup, then fill |
| `preload-full` | Download the full bundle before guest startup |

`preload: true` remains an alias for full preload. `preload-profile` requires
`profileUrl`; `preloadPhases` can override the default `["loading", "first-level"]`.
Runtime profiles must match the bundle URL, size and strong ETag exactly. A server
without a strong ETag falls back to a full download. When OPFS is unavailable or quota
is insufficient, streaming still works and cold async-capable reads park their caller;
disk fill is unavailable.

Record an uncached streamed run with the project harness, label a level transition,
and export a profile beside the bundle:

```powershell
bun tools/harness.ts ioPhase first-level
bun tools/harness.ts ioProfile C:/WGB/example.wgb.profile
bun tools/harness.ts ioReport
```

`ioReport.gameplay.stallMsPerMinute` measures time spent in blocking SAB waits since
the first frame. Async request latency is reported separately. Profiles include
ordered 64 KiB first touches and file names; repacking uses names because offsets
change:

```powershell
bun tools/make-wgb.ts C:/Games/Example C:/WGB/example.wgb --exe game.exe --order C:/WGB/example.wgb.profile --content-addressed
```

`--content-addressed` also writes `example.<sha256>.wgb`; deploy that URL for immutable
edge caching. Re-record the runtime profile after repacking. Cloudflare caches ranges
under URL+ETag+range and checks the current R2 version before serving them.

## A note on distribution

The bundled/showcase set is limited to content that is legal to redistribute (freeware,
shareware, demo episodes). Commercial games are **bring-your-own** — BottleShip does not ship
their files. Keep your own bundles out of the repository.

### Generated installer configuration

Payload extraction does not run installer actions. The original Thief Gold demo keeps its resource archives beside THIEF.EXE and needs the generated install.cfg. For that layout, publish the saved configuration before testing the bundle:

```powershell
bun tools/wgb.ts replace C:/WGB/thief-gold-demo.wgb rom/install.cfg tools/demo-configs/thief-gold-install.cfg
```

The C: paths refer to the guest installation root, rather than the host source directory. A layout with archives under RES needs its resource path to point there instead.

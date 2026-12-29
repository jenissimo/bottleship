# WGB layers

The WGB archive reserves the top-level `__wgb/layers/` namespace. The loader keeps it outside the guest ROM and never treats it as an overlay directory. Legacy WGBs omit it. The optional `__wgb/layers/index.json` declares a version and an ordered array of typed descriptors. Version 1 has one complete `wwt-pe-aot` layer; version 2 has [content layers](#content-layers) as well.

## Bake, export and attach AOT

1. Launch the WGB with WWT. Let the module compilation finish and populate the local cache.
2. Open that WGB in **Add a game**, go to **Finish**, select **Bake AOT from this game's local cache**, and save or download the package. The wizard also accepts a separate, signed AOT `.zip`.
3. To copy a signed layer between copies of an unchanged ROM, use the same format from the CLI.

```sh
bun tools/wgb.ts export-aot baked.wgb rankin-aot.zip
bun tools/wgb.ts bake-aot base.wgb rankin-aot.zip output.wgb
```

The attach command compares the signed logical ROM digest and fails if the base differs. The digest covers normalized guest paths, file lengths, and the bytes of each file, independent of ZIP order or timestamps. A bake uses the bytes of the running game after relocation, import patching and thunk generation. The CLI attaches a browser capture because loading original PE files directly from an archive cannot reproduce that linked input. The CLI and browser finalizer write store-only WGBs. Convert an older Deflate WGB with `bun tools/wgb.ts repack game.wgb` before baking. Bundles using the indexed block or audio methods need to be rebuilt as store-only from their original assets. Output paths must be new files for CLI operations.

Browser captures are signed with a local non-exportable Ed25519 key kept in IndexedDB. Its public key is accepted by the origin that created it. A BottleShip deployment can also build with `VITE_WGB_AOT_TRUSTED_SIGNERS` set to comma-separated trusted Ed25519 public keys as 64-character lowercase hex, distributed independently of the archive. The export command reports the public key for identification. A key or signature carried by the WGB alone grants no execution trust.

Before using one entry, the loader checks the trusted signature, the WGB catalog, the payload hash, and the live cache key derived from the exact linked PE and compiler, RAM, flags and linkage policy. The signed cache entry includes its covered profile addresses. Optional layers with missing, corrupt, untrusted or incompatible entries leave the local cache and translator available. Start-up does not scan every ROM file to rediscover the packaging digest. The exact linked PE digest protects each runtime reuse decision. Each supported layer is limited to 128 entries, 192 MiB per entry, 512 MiB total, and a 256 KiB store-only index.

## Content layers

A content layer is a patch, a mod or a language that lies on an untouched bundle and can be switched on by itself. It changes the list "guest path → archive entry" and a few settings; the files of the game stay as they are in the archive, and nothing is copied at the start.

```sh
# the difference between the game without and with a patch
bun tools/wgb.ts add-layer game.wgb --before C:/Games/Old --after C:/Games/Patched --id patch-1.1 --kind patch --default
# a folder that goes over the folder of the game
bun tools/wgb.ts add-layer game.wgb ./russian --id ru --title "Русский" --kind language --locale ru-RU
bun tools/wgb.ts layers game.wgb
bun tools/wgb.ts remove-layer game.wgb ru
```

`add-layer` without arguments lists all options. It leaves out files that the bundle has already, and names the changed files of the game: they belong to its owner, so think of that before you share a layer. Adding an id again replaces that layer. The commands need a store-only bundle.

### In the archive

An index with content layers has version 2 and names them in the order in which they are applied, for example `{"version":2,"layers":[{"kind":"content","id":"patch-1.1"},{"kind":"content","id":"ru"}]}`. An AOT layer may follow. Everything else about a layer is in its folder:

- `__wgb/layers/content/<id>/layer.json`: the description.
- `__wgb/layers/content/<id>/files/<path>`: a file for the guest, by its path below the folder of the game.

| Field of `layer.json` | Meaning |
|---|---|
| `id`, `title`, `version` | The folder name, the name for the player, and the version of the layer |
| `kind` | `patch`, `mod` or `language` |
| `group` | At most one layer of a group is active. All languages are one group |
| `default` | Active until the player chooses |
| `required` | The bundle does not work without the layer. BottleShip 0.9.2 and older refuse such a bundle |
| `requires` | Ids of the layers that it needs |
| `saves` | `own` or `shared`. A mod has its own saves by default, the others share those of the game |
| `dir`, `anchor` | The folder of the game, and a file in it. If the anchor is not in `dir`, the one folder that has it is used |
| `replaces`, `removes` | `{"path": [size, "crc32"]}`: what the author had in place of the files that the layer brings or hides |
| `registry`, `args`, `exe`, `workingDir`, `locale`, `createDirs`, `appDirDlls` | Settings, as in the manifest. Arguments are added to those of the bundle |

Paths have forward slashes, are relative to `dir`, and are compared without case. A field that the reader does not know is an error with its name, because a layer that is applied only in part is a broken game.

### In a file of its own

A layer can also be a `.wgbl` file beside the bundle. The bundle does not have to be written again for it, and a mod can be shared without the game. A `.wgbl` is a ZIP with the same `__wgb/layers/` folder as a bundle, exactly one content layer, and no `manifest.json`. Such a layer cannot be `required`.

```sh
# the same options as above; game.wgb is only read
bun tools/wgb.ts add-layer game.wgb ./russian --id ru --kind language --locale ru-RU --out ru.wgbl
# does it fit?
bun tools/wgb.ts layers game.wgb ru.wgbl
```

In the library, **Mods and languages** on the card of a game takes such a file. It also makes one from the files of a mod, a patch or a language in a ZIP or a folder: it guesses where in the game they go, leaves out what the game has already, and notes what they replace, compared with the game and the patches that are switched on. If the files have a DLL of Windows beside the program, such as `dinput8.dll` or `ddraw.dll`, it offers to use that one and not the built-in one (`appDirDlls`), because many mods get into the game this way. Registry values, removed files, the difference between two folders and the other options are only in `add-layer`. The button beside an added layer saves it as a `.wgbl` to share.

The browser keeps these files in `bottleship/wgb-layers/<file name of the bundle>/<id>.wgbl`, and removes them with the game. A file takes the place of the bundle's layer with the same id, unless that one is required. A file that this version cannot read stops only a start with that layer.

### Which file the guest sees

Layers are applied in the order of the index: patches, then mods, then languages, and each after the layers it needs. The last one that brings a file wins. Size and CRC-32 come from the ZIP directory, so the check at the start reads no file contents.

- A patch that meets other files than its author had does not start. The message names the layer and the files.
- A mod or a language in the same situation is used, with a warning.
- A missing requirement, two layers of one group, or a game that the anchor does not find stop the start.

When a layer stops the start, the message has the button **Start without "…"**. It leaves out that layer and those that need it, and keeps the choice. There is no such button when the game does not work without the layer.

The page shows warnings while the game loads, for half a minute after that, and again if the game crashes. The log has them with the active layers in a line that begins with `WGB: layers`.

AOT code belongs to the files of the bundle itself. A program that a layer brings is translated on the player's machine.

### Which layers are active

The layers with `default`, until the player chooses others. A required layer is always active.

In the library, every added game has the button **Mods and languages** on its card. It lists the layers, says which of them do not fit, and stores the choice in this browser; the bundle stays as it is. Switching on a layer also switches on those it needs and replaces the active one of its group. The card names the active layers.

The address and the harness can name layers for one start, whatever is chosen on the card:

- `?game=dev&load=<url>&layers=ru,coop` starts a bundle with these layers, and `&layers=` with none.
- `harness().openWgb(url, { layers: ["ru", "coop"] })` does the same in the [harness](harness.md).

### Saves and settings of the player

Each set of mods has a save folder of its own, which starts with a copy of the game's saves and settings. Patches and languages use the folder of the game, and so do mods with `"saves": "shared"`. A new version of a mod keeps its saves.

A file that the game has written belongs to the version of the file that was below it. When the choice of layers changes that version, the written file is put aside, the page names it, and it comes back when that version is used again. The game can write only a part of a file and read the rest from the bundle, so the old changes over a new version would be a damaged file.

Registry values of a layer are set when they are new or differ from those of the last start. After that the game can change them like all others. When the layer is no longer active, the values that the game has not changed are the bundle's again.

Savestates belong to one set of layers with their versions: `manifest.layers`, which is part of what a savestate is compared with, lists them.

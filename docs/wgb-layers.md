# WGB layers

The WGB archive reserves the top-level `__wgb/layers/` namespace. The loader keeps it outside the guest ROM and never treats it as an overlay directory. Legacy WGBs omit it. The optional `__wgb/layers/index.json` declares a version and an ordered array of typed descriptors. Version 1 implements `wwt-pe-aot`. The current writer emits one complete AOT layer.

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

## Content layer contract

Content descriptors are reserved for game patches, mods and localizations. They are separate from compiled cache descriptors because content changes the effective ROM while AOT is derived from it.

A content descriptor identifies its immutable base ROM by digest, declares its own digest-derived ID and explicit dependencies, and lists only guest-relative `write`, `replace` and `tombstone` operations. File payloads are addressed as `__wgb/layers/content/<sha256>`. Compute the content layer ID as the SHA-256 of the UTF-8 JSON array `["wgb-content-v1", baseId, dependsOn, operations]`, with each operation encoded as `[op, normalizedPath, sha256]` or `["tombstone", normalizedPath]`. A future content resolver must check the base and dependency graph before mounting, reject missing dependencies, cycles, duplicate IDs and ambiguous path aliases, and use the declared array order to break ties between otherwise independent layers. A write requires an absent guest path, a replacement requires an existing path, and a tombstone removes an existing path from the effective ROM view. These operations cannot target the archive manifest, registry seed, host paths or the layer namespace.

Apply content in dependency order, compute the merged ROM identity, then select AOT against the actual linked PE and profile for that view. Existing user saves and writable overlays remain separate. Version 1 does not author or mount content descriptors. A future content authoring/runtime path needs an explicit compatibility requirement so older loaders cannot silently launch an unmodified base.

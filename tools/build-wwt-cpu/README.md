# BottleShip i386 compiler

The [harness guide](../../docs/harness.md) has the commands for comparing CPU backends.

Both CPU modes run PE code with BottleShip’s PE loader, Win32 HLE and graphics backends. One compiler, `public/wwt-provider/wwt_abi11.wasm`, serves both: WebWindows with BottleShip’s changes. The worker passes it the mode with each translation.

| Mode | Translated code | Selection |
| --- | --- | --- |
| Fast | Flat guest memory, for the machine that `wwt_abi` describes (version 11) | Default, or `wwtMode=fast` |
| Protected | Page tables, device registers, exact state at every fault and counted instructions, for the machine that `wwt_abi_protected` describes (version 12) | `wwtMode=protected` |

## Source revisions

The optional `vendor/webwindows` submodule points to the [BottleShip WebWindows fork](https://github.com/jenissimo/WebWindows). The Git history preserves each former patch as a separate commit. The `main` branch tracks upstream. The `bottleship/one` branch carries BottleShip’s compiler. `Config::with_protected` in `crates/wwt/src/translate.rs` turns protected mode on.

The source is pinned by the submodule entry in the BottleShip commit. The build script exports the committed source to a temporary directory, including the Cargo lockfile. Make compiler changes in the fork, then update the pin and the Wasm together in BottleShip.

The default BottleShip build uses the checked-in compiler. Initialize the submodule to rebuild it.

```sh
git submodule update --init vendor/webwindows
rustup toolchain install 1.99.0 --target wasm32-unknown-unknown
RUSTUP_TOOLCHAIN=1.99.0 python3 tools/build-wwt-cpu/build.py public/wwt-provider
```

Use Python 3.12 or newer and Rust 1.99.0 on x86-64 Linux for a byte-for-byte rebuild. For a shallow or single-branch submodule clone, fetch the needed branch history before building. Use `--offline` for a populated Cargo cache, or `--vendor DIRECTORY` for a cargo-vendor tree. Set `TMPDIR` and `CARGO_TARGET_DIR` to place the build outside the checkout. Set `VITE_CPU_BACKEND=v86` to build the legacy comparison app from its optional submodule. The editable Rust sources for the graphics and hypercall Wasm modules are in `tools/build-wwt-hypercall`.

The build first verifies the compiler from the unmodified [WebWindows revision `5c845c1b`](https://github.com/Glavin001/WebWindows/tree/5c845c1b45659cfb5ed00a0da5d3870025c022f3) against the Wine reference SHA-256 `95f8ad6ee983acd0f7f466f25ebe71be3965da796d47befbc44b1cf56e958f42`. The WWT source workflow compares the rebuilt compilers with the checked-in binaries.

### The compiler with threads

`build.py --threads` builds the source of `wwt_abi11.wasm` a second time as `wwt_abi11_threads.wasm`. Several workers can share one translation of a PE image in it. Its output is the same byte for byte, so cached translations do not depend on which of the two made them. In fast mode the host loads it for PE files of 128 KB or more when the browser offers shared memory and more than one processor, unless it reports less than 4 GB of memory. Everything else, including demand translation and protected mode, uses `wwt_abi11.wasm`.

```sh
rustup component add rust-src --toolchain 1.99.0
RUSTUP_TOOLCHAIN=1.99.0 python3 tools/build-wwt-cpu/build.py --threads public/wwt-provider
```

Rust ships its standard library for Wasm without atomics, so this build compiles the library as well, from the `rust-src` component (`-Zbuild-std`). That option and the `atomics` target feature are unstable. The script sets `RUSTC_BOOTSTRAP=1` to make Rust 1.99.0 accept them, and refuses any other version. With `--vendor`, the directory also has to hold the dependencies of the standard library, in directories with version numbers:

```sh
RUSTC_BOOTSTRAP=1 cargo vendor --versioned-dirs --locked --sync "$(rustc --print sysroot)/lib/rustlib/src/rust/library/Cargo.toml" DIRECTORY
```

Both files come from one revision. When it changes, rebuild both and update both SHA-256 values in `src/worker/wwt/cpu-provider.ts`.

## Translating a game ahead of execution

Pass `?wwtAot=on` on the game URL to compile its linked PE32 images as they load. To select modules, use filenames separated by commas, for example `wwtAot=core.dll,engine.dll`. Compiled modules live in local OPFS. Their keys cover the actual relocated image, patched imports and native hooks, compiler binary, translation options and guest RAM configuration. Missing addresses use demand translation. The first run includes compilation and browser module installation. The next run reads the matching modules from disk.

On a fresh browser profile, fast mode attempts to translate eligible read-only PE code at load time using the upstream compiler’s static entry points. Each uncached linked translation runs in a separate worker and has a two-minute foreground budget. The [PE progress code](https://github.com/jenissimo/WebWindows/commit/e1de33d) reports decoded instructions and functions processed in each stage. Optimization and Wasm generation report the number of functions planned for that stage. BottleShip supplies the `bottleship.pe_progress` host import when instantiating the compiler. The regular `wwt_translate_pe` export runs without reporting progress. Choose **Start now** on the launch screen to start the guest and translate code on demand. The guest also starts this way when the foreground budget runs out. It records additional entry points reached during play in OPFS. On later launches the cache can reuse a linked module while a background worker adds newly learned entries. A translation that outlives the foreground budget can publish its compiled module and entry coverage together for the next launch. Protected mode defaults to `wwtAot=auto`, which learns entry points on the first run and loads linked AOT code on subsequent runs. Both the profile and generated code stay in this browser's OPFS. Modules with no saved hints continue learning. Use `wwtAot=off` for demand translation only, or `wwtLinkage=page-local` to request page-local code in auto mode. Without OPFS, demand translation remains available.

A training session with `wwtAot=learn` records dynamically reached addresses in local OPFS. Play the desired workload once, then run with `wwtAot=on`. The compiler uses the recorded entry points for matching game binaries. Hints are stored as relative offsets keyed by the original file SHA-256 and can be reused across loads at different bases.

Page-local AOT limits functions and links to one page. Adding `wwtLinkage=full` allows inter-function links across a PE. In protected mode the compiler records source pages, including jump tables, so writes can evict dependent code and resume the guest. The fast host drops linked PE translations when their executable sections become writable.

Fast mode translates code without write checks until the program runs code from a writable page, such as a generated function in the heap. From then on, stores in read-only code mark the code pages they change and continue. Code on writable pages looks for these marks when it is entered and after each call, and leaves after an instruction that changes a code page itself. Linked PE images are rebuilt with such stores in the background, and later launches start with the rebuilt module.

Fast mode also builds one more module of the functions that the program spends its time in, across all of its images (`wwt_translate_hot`). There they call each other directly, so the browser can inline them. The clock worker finds them: once the program has shown frames for 20 seconds without loading another image, it looks at EIP and the stack of each guest processor in bursts of 25 ms, 40,000 times in all. The module then takes the places of these functions in the function table while the program runs. The translations of the images stay, and get the places back when the module has to go. The list of functions and the module are kept in OPFS, so the next launch has both while it loads. It records again there, and again after 5, 10, 20 minutes and so on. Another module replaces it when less than 80% of what ran is in it or many more targets of indirect calls are known. Hosts with fewer than four logical processors or less than 4 GB of memory neither record nor build. The worker flag `__wwtHotModule` turns this on or off on any host. `[WWT HOT]` lines in the console tell what happened.

Fast mode uses a flat guest RAM window. Programs that depend on trapping per-page access violations or external MMIO can select protected mode. Add `"wwtMode": "protected"` under `emulator` in the WGB manifest to keep this choice specific to the game. A URL selection takes precedence, so you can run the same scene in both modes with the same WGB. Protected mode defaults to paged access. The current x87 arithmetic uses binary64. Add, subtract, multiply, divide and square root follow the precision control: with 24-bit precision, which Direct3D selects, they round to 24 significand bits as the processor does. The compiler tests the precision before it rounds, so code that runs at 53 or 64 bits does no rounding work. Integer loads and register copies preserve all 64 bits for subsequent integer stores until the destination register is overwritten or used for arithmetic.

## Testing profile-guided inlining

Capture a V8 CPU profile of the emulator worker during gameplay. Save the
result of `wwtJitStats()` from that same load as `stats.json`. The `peImages`
field ties the sampled addresses to the loaded images and file digests.

```sh
bun tools/wwt-inline-profile.ts worker.cpuprofile stats.json > inline.json
```

Pass the parsed JSON as the worker flag `__wwtPeInlineProfile` before the next
load. To study part of a capture, pass e.g. `--from 0.5 --to 1` to the tool.
It ranks caller and callee RVAs in the same image by sampled callee self time.
Pairs below 0.04% of the selected interval are omitted. The compiler accepts
only verified direct calls. The profile is optional and independent of
`__wwtPeProfile`, which supplies entry points.

Warm each configuration separately. The ordered hints affect the compilation
cache key for their image. Reset the worker flags before each fresh load and
time with V8 profiling off. Compare against a run without the inline profile
and check the guest workload and Present counters in both arms.

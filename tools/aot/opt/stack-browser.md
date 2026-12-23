The stack-forwarding experiment compares the shipping JIT, semantic AOT, an identical-byte AOT control, the optimized AOT unit, and an optional Emscripten reference. It attaches to an existing BottleShip harness session; `stack-browser.ts` never launches Chrome or changes another session.

```powershell
node tools/aot/capture-job.mjs --case k8 --out tmp/stack-experiment/job-k8.json --warmup 20000
node tools/aot/opt/publish.mjs --case k8 --job tmp/stack-experiment/job-k8.json --out tmp/stack-experiment/k8-base --passes flag-liveness,scoped-memory,flags-in-locals
node tools/aot/opt/publish.mjs --case k8 --job tmp/stack-experiment/job-k8.json --out tmp/stack-experiment/k8-candidate --passes flag-liveness,scoped-memory,flags-in-locals,stack-load-forwarding
node tools/aot/opt/stack-reference-build.mjs
$env:BS_TAB = 'stack-experiment'
bun tools/harness.ts up
bun tools/aot/opt/stack-browser.ts --base tmp/stack-experiment/k8-base.json --candidate tmp/stack-experiment/k8-candidate.json --direct-module /tmp/stack-experiment/reference/reference.mjs --fresh-sample-workers --rounds 10 --min-rounds 10 --outer 2000000 --warmup 1000000 --out tmp/stack-experiment/browser.json
```

Run measurements with one browser page and no competing workloads. The owned page must use `game=dev` and expose no loaded modules. If its main worker has initialized a BIOS process, the CLI pauses it through the canonical harness RPC and verifies the paused state before measuring. It remains paused in this owned tab. Ping/state before and after the experiment must prove that the host process is absent or paused, with no loaded modules. Each even/odd pair reverses a rotated arm order; the rotation advances between pairs. Ten rounds with five arms place each arm twice in every position. Every sample creates and destroys a fresh V86 in the same browser module worker. The oracle image runs warmup, N, 2N and one untimed capture call. All hosted arms read back the shipping JIT configuration.

The JSON preserves sample order, phase times, complete CPU state, guest output, live instruction counters, AOT function ownership, hashes, command line, browser occupancy and idle probes. The actual two measured phase counts must equal `502*N+4` and `1004*N+4`; the four fixed instructions are the phase setup and port marker. Output also passes the independent scalar K8 oracle. A unit must still own its exact Wasm function and page at completion and have a positive engine entry count.

The default `shared-worker` mode retains the browser worker across samples while creating a fresh engine for each one. Optional `--fresh-sample-workers` keeps orchestration, digest checks and the compiled engine module in that worker, and runs each sample in a dedicated child module worker. Immutable unit bytes and the compiled module are structured-cloned to the child. The parent terminates every child after its result, error or timeout. Every arm uses this same lifetime; timed functions, warmup, shipping configuration and acceptance thresholds stay identical. The report records `execution_mode`, the flag and the child-worker source hash. This mode tests whether retained engine memory and worker GC contribute to timing pauses, without forcing collection or changing browser flags.

The identity control uses the semantic unit bytes under a second arm name. Its maximum absolute paired deviation defines this experiment's conservative noise floor. `measurement_valid` confirms correctness and measurement gates; `performance_accepted` additionally requires the candidate delta to exceed that floor. `causal_speedup_accepted` requires a positive delta. Values inside the floor are labeled `directional-only-within-noise`. Short smoke runs keep raw data and correctness results while withholding performance attribution.

The Emscripten reference has a separate contract: reconstructed scalar computation, compiled with `-O3` in separate translation units without vectorizers or LTO, and a completed-call ledger, without the x86 architectural state, memory protection or scheduling obligations. Its ledger counts returned kernel invocations, not independently observed inner-cell executions. Original retail source is unavailable. Its fetched JS and Wasm hashes are checked against local build artifacts; the exact digested Wasm bytes are passed to each fresh instance. Artifacts outside `public` are copied unchanged to a unique `public/apps/.stack-lab/<UUID>/` directory, so Vite serves the compiler output without a module transform. Original and served URLs/hashes remain in the report; generated artifacts are retained under the existing ignored game-asset directory. A neighboring `build.json`, when present, supplies checked artifact hashes, source/toolchain provenance and its own hash. Reference output is checked after warmup, N and 2N, with exactly `warmup+3*N` completed calls.

```powershell
node --test tools/aot/opt/stack-browser.test.mjs
```

These tests exercise the acceptance gate with successful samples and deliberate output, counter, CPU state, identity, ownership and environment failures.

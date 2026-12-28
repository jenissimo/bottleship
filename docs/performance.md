# Performance measurement contracts

Durable instruments live in `tools/harness/perf`, `tools/guestbench`, `tools/bench-v86`,
`tools/aot` and `tools/aot-oracle`. One-off probes belong in ignored `tools/probes`;
session plans, research reports and experiment registries belong in ignored `plan`.
Keep screenshots, traces and raw measurements in ignored `logs`. Share relevant evidence
in the issue or PR; `docs` contains maintained guides and reference material.

Compare the same guest work and scene in interleaved, repeated runs. Record engine identity,
build/settings, warmup, work count and uncertainty. A win in a synthetic fixture establishes
its mechanism, not game FPS. Keep interpreter/JIT and counter-instrumented profiles separate
from normal execution measurements. WWT Protected and legacy v86 count retired guest
instructions. WWT Fast uses [wall-clock deadlines](architecture.md#scheduling-and-cpu-context)
and has no complete retirement count. In Fast mode verify work with independent workload
counts such as loop iterations, submitted draws and exact Present serials. Polls and worker
slices can vary even when the guest does the same work.

Render-worker accounting must name the active presenter and separate work that actually
moves from CPU/HLE work that remains. `tools/census-presenter-kinds.ts` and harness
`renderBoundary` expose that boundary. `tools/analyze-trace.ts` reports scoped costs, not
an unqualified prediction of overall FPS.

[`tools/bench-v86/source-pair`](../tools/bench-v86/source-pair/README.md) compares code
generation using fixed guest iteration counts. [`tools/guestbench`](../tools/guestbench/README.md)
provides synthetic guest fixtures. Their READMEs describe repeatable commands and correctness
checks; individual experiment results stay with the local evidence.

## A second guest processor

Many games from 2005 on have two busy threads, usually the game itself and its renderer. An i386
guest in WWT Fast has two processors, and one of these threads runs in a worker of its own:
Half-Life 2 went from 24 to about 14 ms per frame. The worker starts when the scheduler first finds
a thread for it, so a game with one busy thread does not pay for it. A host with fewer than six
processors gives the guest one, unless the bundle says `emulator.processors: 2`. The same goes for a
program whose linker is older than version 8, that of Visual Studio 2005: races between its threads
that hardly ever happened on the PCs of its time do happen on two.

**Was the game made for it?** `bun tools/wgb.ts processors game.wgb` looks for programs and libraries
that place their threads on processors. Games without that sign rarely gain, and may rely on their
threads never running at once. A program with `IMAGE_FILE_UP_SYSTEM_ONLY` in its PE header stays on one
processor, as on Windows.

**Is it faster?** Compare both in the same scene:

```sh
bun tools/harness.ts processors game.wgb --args "<straight into a level>" --warmup 120
bun tools/harness.ts processors game.wgb --play tools/probes/start-level.ts --warmup 60
```

`--play` names a module that brings the game into the scene:

```ts
import type { HarnessChain } from "../../src/harness/dsl";
export default (chain: HarnessChain) => chain.waitForControl("New Game").click("New Game");
```

The command runs the game four times, in the order one, two, two, one. It gives no answer if the
runs showed different scenes, and saves a picture of each run in `logs/processors`: look at them,
two loading screens are the same scene too. Close other games and heavy programs, and use a level
with the usual load, not a menu.

**Try it by hand** without changing the bundle:

```ts
await harness().setWorkerFlag("__guestProcessors", 1).openWgb("game.wgb").run(); // or 2
await harness().guestProcessors().run(); // { count: 2, secondRuns: [<thread ids>] }
```

`count: 1` with the flag at 2 means that the bundle does not run in the fast CPU mode. The flag overrides
the bundle, the age of the program, earlier crashes and the look at the host: without it a guest gets two processors only in
Chrome, Edge and other Chromium browsers on an x86 PC.
An x86 program expects its threads to see each other's stores in order. ARM processors and Safari
reorder the plain memory accesses that translated code makes. `secondRuns` has one thread if
several are busy, and all worthwhile small ones, which then take turns, if one thread has most of the
work. An empty list means that the scheduler found nothing to move, or that moving it cost more than it
gained: Windows calls of both processors are still handled one after the other by the main worker, so a
thread that mostly calls Windows is better off there. `state(["threads"])` shows how the threads share
the time.

**If it breaks**, run the same scene with one processor first.

- It fails there too: the second processor is not the cause.
- A crash, or data that changes under a thread, with two only: compare `report()` of both runs. The
  game may have a race of its own that Windows machines of its time rarely hit, but first suspect
  a function of ours that is answered in the worker of the thread, without the main one, and lacks
  a lock there.
- A hang: `report().threads` names what each thread waits for.

Fix what is wrong in our code for every game. If the game itself cannot stand two processors, its
bundle gets `emulator.processors: 1`.

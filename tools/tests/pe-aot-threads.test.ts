import { afterEach, describe, expect, test } from "bun:test";
import { threadedCompilerLoader, WWT_ABI11_THREADS_SHA256 } from "../../src/worker/wwt/cpu-provider";
import { WwtCompiler } from "../../src/worker/wwt/translator";
import {
    PeAotCompiler, PeAotCompileSkippedError,
    type PeAotCompileMessage, type PeAotCompileRequest, type PeAotWorkerRequest,
} from "../../src/worker/wwt/pe-aot-compiler";
import type { PeAotWork } from "../../src/worker/wwt/pe-aot-progress";
import type { PeAotHelperRequest } from "../../src/worker/wwt/pe-aot-thread-protocol";
import { peAotHost, peAotThreadCounts } from "../../src/worker/wwt/pe-aot-thread-count";
import { sha256Hex } from "../../src/worker/savestate/chunk-store";
import { peWithCalls } from "./helpers/pe-with-calls";
import { threadedCompilerStub } from "./helpers/threaded-compiler-stub";

const GUEST = 0x8000000;
const asset = (file: string) => Bun.file(new URL("../../public/" + file, import.meta.url)).arrayBuffer();
const compilerBytes = async () => process.env.BS_WWT_TEST_COMPILER
    ? await Bun.file(process.env.BS_WWT_TEST_COMPILER).arrayBuffer() : await asset("wwt-provider/wwt_abi11.wasm");

const flags = globalThis as { __wwtPeAotThreads?: number };
const RealWorker = globalThis.Worker;
afterEach(() => {
    delete flags.__wwtPeAotThreads;
    globalThis.Worker = RealWorker;
});

async function request(loadThreaded?: PeAotCompileRequest["loadThreaded"]): Promise<PeAotCompileRequest> {
    return { module: await WebAssembly.compile(await compilerBytes()), cacheId: "test", file: peWithCalls(140), profile: [], guestLimit: GUEST, loadThreaded };
}

async function onOneThread({ module, file, profile }: PeAotCompileRequest): Promise<Uint8Array<ArrayBuffer>> {
    return WwtCompiler.fromAbi11Module(module, "test").translatePe(file, profile, GUEST, false, false);
}

/** Runs real workers. Tells what each translation was asked for, and how many workers were not terminated. */
function watchWorkers() {
    const all: { request?: PeAotWorkerRequest | PeAotHelperRequest; terminated: boolean }[] = [];
    const seen = {
        translations: () => all.flatMap(({ request }) => request && "file" in request ? [1 + (request.threads?.ports.length ?? 0)] : []),
        left: () => all.filter(({ terminated }) => !terminated).length,
    };
    globalThis.Worker = class extends RealWorker {
        private readonly entry: (typeof all)[number];
        constructor(url: string | URL, options?: WorkerOptions) {
            super(url, options);
            all.push(this.entry = { terminated: false });
        }
        postMessage(message: PeAotWorkerRequest | PeAotHelperRequest, transfer: Transferable[] = []) {
            this.entry.request = message;
            super.postMessage(message, transfer);
        }
        terminate() { this.entry.terminated = true; return super.terminate(); }
    } as unknown as typeof Worker;
    return seen;
}

describe("the threaded compiler is optional", () => {
    async function served(body: (url: string, requests: () => number) => Promise<void>, reply: () => Response) {
        let requests = 0;
        const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => { requests++; return reply(); } });
        try {
            await body(`${server.url}wwt_abi11_threads.wasm`, () => requests);
        } finally {
            await server.stop(true);
        }
    }

    test("it loads once, and only when a translation asks for it", async () => {
        const bytes = threadedCompilerStub();
        await served(async (url, requests) => {
            const load = threadedCompilerLoader(url, await sha256Hex(bytes));
            expect(requests()).toBe(0);
            expect(await load()).toBeInstanceOf(WebAssembly.Module);
            expect(await load()).toBe((await load())!);
            expect(requests()).toBe(1);
        }, () => new Response(bytes));
    });

    const failures: [string, () => Response, (bytes: Uint8Array) => Promise<string>][] = [
        ["the file is missing", () => new Response("", { status: 404 }), sha256Hex],
        ["its SHA-256 is another one", () => new Response(threadedCompilerStub()), async () => "0".repeat(64)],
        ["it does not compile", () => new Response(Uint8Array.of(1, 2, 3)), () => sha256Hex(Uint8Array.of(1, 2, 3))],
    ];
    test.each(failures)("one thread gives the same output when %s", async (_name, reply, sha256) => {
        await served(async (url, requests) => {
            flags.__wwtPeAotThreads = 4;
            const work = await request(threadedCompilerLoader(url, await sha256(threadedCompilerStub())));
            expect(await new PeAotCompiler().compile(work)).toEqual(await onOneThread(work));
            expect(requests()).toBe(1);
        }, reply);
    });

    test("one thread gives the same output when the threaded compiler cannot be instantiated", async () => {
        flags.__wwtPeAotThreads = 4;
        const module = await WebAssembly.compile(threadedCompilerStub({ maxPages: 16 }));
        const seen = watchWorkers();
        const work = await request(async () => module);
        expect(await new PeAotCompiler().compile(work)).toEqual(await onOneThread(work));
        expect(seen.translations()).toEqual([4]);
    });

    test("nothing is loaded when only one thread can translate", async () => {
        flags.__wwtPeAotThreads = 1;
        let loads = 0;
        const work = await request(async () => { loads++; return undefined; });
        expect(await new PeAotCompiler().compile(work)).toEqual(await onOneThread(work));
        expect(loads).toBe(0);
    });
});

describe("a threaded translation that fails", () => {
    const traps: [string, Parameters<typeof threadedCompilerStub>[0]][] = [
        ["a helping thread traps", {}],
        ["a helping thread traps and the translating one is stuck", { silent: true }],
        ["the translating thread traps", { trap: true }],
    ];
    test.each(traps)("runs again on one thread when %s", async (_name, stub) => {
        flags.__wwtPeAotThreads = 4;
        const module = await WebAssembly.compile(threadedCompilerStub(stub));
        const seen = watchWorkers();
        const work = await request(async () => module);
        expect(await new PeAotCompiler().compile(work)).toEqual(await onOneThread(work));
        expect(seen.translations()).toEqual([4, 1]);
        expect(seen.left()).toBe(0);
    });

    test("leaves the next files to one thread", async () => {
        flags.__wwtPeAotThreads = 4;
        const module = await WebAssembly.compile(threadedCompilerStub());
        const seen = watchWorkers(), compiler = new PeAotCompiler();
        const work = await request(async () => module);
        await compiler.compile(work);
        expect(await compiler.compile(work)).toEqual(await onOneThread(work));
        expect(seen.translations()).toEqual([4, 1, 1]);
    });

    test("fails as on one thread when that fails too", async () => {
        flags.__wwtPeAotThreads = 4;
        const module = await WebAssembly.compile(threadedCompilerStub());
        const seen = watchWorkers();
        const work = { ...await request(async () => module), file: new Uint8Array(64) };
        const alone = await new PeAotCompiler().compile({ ...work, loadThreaded: undefined }).catch(String);
        expect(await new PeAotCompiler().compile(work).catch(String)).toBe(alone);
        expect(seen.translations()).toEqual([1, 4, 1]);
        expect(seen.left()).toBe(0);
    });

    test("does not run again after it was cancelled", async () => {
        flags.__wwtPeAotThreads = 4;
        const module = await WebAssembly.compile(threadedCompilerStub());
        const seen = watchWorkers(), start = new AbortController();
        const pending = new PeAotCompiler().compile(await request(async () => module), undefined, { skipSignal: start.signal });
        start.abort();
        await expect(pending).rejects.toBeInstanceOf(PeAotCompileSkippedError);
        await Bun.sleep(0);
        expect(seen.translations().length).toBeLessThan(2);
        expect(seen.left()).toBe(0);
    });
});

describe("helping threads", () => {
    class IdleWorker {
        static readonly all: IdleWorker[] = [];
        onmessage: ((event: { data: PeAotCompileMessage }) => void) | null = null;
        readonly requested: Promise<unknown>;
        private give!: (request: unknown) => void;
        constructor() { IdleWorker.all.push(this); this.requested = new Promise(resolve => { this.give = resolve; }); }
        postMessage(message: unknown) { this.give(message); }
        terminate() {}
    }

    test("leave the processor to the program when it starts or runs already", async () => {
        const concurrency = Object.getOwnPropertyDescriptor(navigator, "hardwareConcurrency");
        Object.defineProperty(navigator, "hardwareConcurrency", { value: 16, configurable: true });
        const file = new Uint8Array(1 << 20), { waiting, running } = peAotThreadCounts(peAotHost(), file.length);
        expect(waiting).toBeGreaterThan(running);
        globalThis.Worker = IdleWorker as unknown as typeof Worker;
        IdleWorker.all.length = 0;
        const compiler = new PeAotCompiler(), start = new AbortController();
        const work = { ...await request(async () => ({}) as WebAssembly.Module), file };
        const publish = async () => {};
        const pending = compiler.compile(work, undefined, { key: "exe", skipSignal: start.signal, publish });
        const helpers = async (worker: IdleWorker) => (await worker.requested as PeAotWorkerRequest).threads?.ports.length ?? 0;
        expect(await helpers(IdleWorker.all[0]!)).toBe(waiting - 1);
        const { allowed } = await IdleWorker.all[1]!.requested as PeAotHelperRequest;
        expect(allowed[0]).toBe(waiting - 1);
        start.abort();
        await expect(pending).rejects.toBeInstanceOf(PeAotCompileSkippedError);
        expect(allowed[0]).toBe(running - 1);
        IdleWorker.all[0]!.onmessage!({ data: { type: "done", wasm: new Uint8Array(0) } });

        const refresh = new PeAotCompiler().refresh(work, "dll", publish), worker = IdleWorker.all[waiting]!;
        expect(await helpers(worker)).toBe(running - 1);
        worker.onmessage!({ data: { type: "done", wasm: new Uint8Array(0) } });
        await refresh;
        if (concurrency) Object.defineProperty(navigator, "hardwareConcurrency", concurrency);
        else delete (navigator as { hardwareConcurrency?: number }).hardwareConcurrency;
    });
});

// Runs with the build named in the environment, and always once there is a pinned one.
const built = process.env.BS_WWT_TEST_THREADED_COMPILER;
describe.skipIf(!built && !WWT_ABI11_THREADS_SHA256)("the threaded compiler", () => {
    const threaded = async () => {
        const bytes = built ? await Bun.file(built).arrayBuffer() : await asset("wwt-provider/wwt_abi11_threads.wasm");
        if (!built) expect(await sha256Hex(new Uint8Array(bytes))).toBe(WWT_ABI11_THREADS_SHA256);
        return await WebAssembly.compile(bytes);
    };

    test("gives the output of the pinned one for every number of threads", async () => {
        const module = await threaded();
        const work = await request(async () => module);
        const expected = await onOneThread(work);
        for (const count of [2, 3, 5, 8]) {
            flags.__wwtPeAotThreads = count;
            const stages = new Set<PeAotWork["stage"]>();
            const wasm = await new PeAotCompiler().compile(work, ({ work: done }) => { if (done) stages.add(done.stage); });
            expect(wasm).toEqual(expected);
            expect([...stages]).toEqual(["discover", "lift", "optimize", "inline", "emit"]);
        }
        expect(WwtCompiler.fromAbi11Module(module, "test").translatePe(work.file, [], GUEST, false, false)).toEqual(expected);
    });
});

import { afterEach, describe, expect, test } from "bun:test";
import { threadedCompilerLoader, WWT_ABI11_THREADS_SHA256 } from "../../src/worker/wwt/cpu-provider";
import { WwtCompiler } from "../../src/worker/wwt/translator";
import {
    PeAotCompiler, PeAotCompileSkippedError, peAotThreads,
    type PeAotCompileMessage, type PeAotCompileRequest, type PeAotWorkerRequest,
} from "../../src/worker/wwt/pe-aot-compiler";
import type { PeAotWork } from "../../src/worker/wwt/pe-aot-progress";
import { sha256Hex } from "../../src/worker/savestate/chunk-store";
import { compileWorkerHandler } from "./helpers/pe-aot-compile-worker";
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

/** Runs real workers and keeps what this thread sent them. */
function watchWorkers() {
    const seen: { worker: Worker; request?: PeAotWorkerRequest; terminated: boolean }[] = [];
    globalThis.Worker = class extends RealWorker {
        private readonly entry: (typeof seen)[number];
        constructor(url: string | URL, options?: WorkerOptions) {
            super(url, options);
            seen.push(this.entry = { worker: this, terminated: false });
        }
        postMessage(message: PeAotWorkerRequest) { this.entry.request = message; super.postMessage(message); }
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
        expect(seen[0]!.request!.threads).toMatchObject({ module, count: 4 });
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
        expect(seen.map(({ request, terminated }) => [request!.threads?.count, terminated])).toEqual([[4, true], [undefined, true]]);
    });

    test("fails as on one thread when that fails too", async () => {
        flags.__wwtPeAotThreads = 4;
        const module = await WebAssembly.compile(threadedCompilerStub());
        const seen = watchWorkers();
        const work = { ...await request(async () => module), file: new Uint8Array(64) };
        const alone = await new PeAotCompiler().compile({ ...work, loadThreaded: undefined }).catch(String);
        expect(await new PeAotCompiler().compile(work).catch(String)).toBe(alone);
        expect(seen.map(({ terminated }) => terminated)).toEqual([true, true, true]);
    });

    test("does not run again after it was cancelled", async () => {
        flags.__wwtPeAotThreads = 4;
        const module = await WebAssembly.compile(threadedCompilerStub());
        const seen = watchWorkers(), start = new AbortController();
        const pending = new PeAotCompiler().compile(await request(async () => module), undefined, { skipSignal: start.signal });
        start.abort();
        await expect(pending).rejects.toBeInstanceOf(PeAotCompileSkippedError);
        await Bun.sleep(0);
        expect(seen.map(({ terminated }) => terminated)).toEqual([true]);
    });
});

describe("the translation's worker stops every helper", () => {
    class Helper {
        static readonly running = new Set<Helper>();
        onmessage: ((event: { data: "ready" }) => void) | null = null;
        constructor() { Helper.running.add(this); }
        postMessage(message: unknown) { if (message === "wake") queueMicrotask(() => this.onmessage!({ data: "ready" })); }
        terminate() { Helper.running.delete(this); }
    }
    const scope = self as unknown as { postMessage(message: PeAotCompileMessage): void };

    async function translate(threaded: Uint8Array<ArrayBuffer>): Promise<PeAotCompileMessage> {
        const { postMessage } = scope;
        globalThis.Worker = Helper as unknown as typeof Worker;
        const { loadThreaded: _, ...translation } = await request();
        const module = await WebAssembly.compile(threaded), control = new Int32Array(new SharedArrayBuffer(8));
        try {
            return await new Promise(resolve => {
                scope.postMessage = message => { if (message.type !== "compiling") resolve(message); };
                compileWorkerHandler(new MessageEvent("message", { data: { ...translation, threads: { module, count: 4, control } } }));
            });
        } finally {
            scope.postMessage = postMessage;
        }
    }

    test("when the translation traps", async () => {
        expect(await translate(threadedCompilerStub({ trap: true }))).toMatchObject({ type: "error", error: expect.stringMatching(/unreachable/i) });
        expect(Helper.running.size).toBe(0);
    });

    test("when it goes on alone", async () => {
        const { type } = await translate(threadedCompilerStub({ maxPages: 16 }));
        expect(type).toBe("done");
        expect(Helper.running.size).toBe(0);
    });
});

describe("helping threads", () => {
    class IdleWorker {
        static readonly all: IdleWorker[] = [];
        onmessage: ((event: { data: PeAotCompileMessage }) => void) | null = null;
        readonly requested: Promise<PeAotWorkerRequest>;
        private give!: (request: PeAotWorkerRequest) => void;
        constructor() { IdleWorker.all.push(this); this.requested = new Promise(resolve => { this.give = resolve; }); }
        postMessage(message: PeAotWorkerRequest) { this.give(message); }
        terminate() {}
    }

    test("leave the processor to the program when it starts or runs already", async () => {
        flags.__wwtPeAotThreads = 16;
        const { foreground, background } = peAotThreads();
        expect(foreground).toBeGreaterThan(background);
        globalThis.Worker = IdleWorker as unknown as typeof Worker;
        IdleWorker.all.length = 0;
        const compiler = new PeAotCompiler(), start = new AbortController();
        const work = await request(async () => ({}) as WebAssembly.Module);
        const publish = async () => {};
        const pending = compiler.compile(work, undefined, { key: "exe", skipSignal: start.signal, publish });
        const { count, control } = (await IdleWorker.all[0]!.requested).threads!;
        expect(count).toBe(foreground);
        expect(control[0]).toBe(foreground - 1);
        start.abort();
        await expect(pending).rejects.toBeInstanceOf(PeAotCompileSkippedError);
        expect(control[0]).toBe(background - 1);
        IdleWorker.all[0]!.onmessage!({ data: { type: "done", wasm: new Uint8Array(0) } });

        const next = new PeAotCompiler();
        const refresh = next.refresh(work, "dll", publish);
        expect((await IdleWorker.all[1]!.requested).threads!.count).toBe(background);
        IdleWorker.all[1]!.onmessage!({ data: { type: "done", wasm: new Uint8Array(0) } });
        await refresh;
    });

    test("need more than one processor", () => {
        flags.__wwtPeAotThreads = 1;
        expect(peAotThreads()).toEqual({ foreground: 1, background: 1 });
        flags.__wwtPeAotThreads = 2;
        expect(peAotThreads()).toEqual({ foreground: 2, background: 1 });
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

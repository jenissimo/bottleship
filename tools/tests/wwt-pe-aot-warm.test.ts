import { expect, jest, test } from "bun:test";
import { peAotCacheKey, planPeAot, readPeAot, writePeAot, peAotCacheStats } from "../../src/worker/wwt/pe-aot-cache";
import { PeAotCompiler, PeAotCompileTimeoutError, type PeAotCompileRequest, type PeAotCompileMessage } from "../../src/worker/wwt/pe-aot-compiler";
import type { PeAotRefreshPace } from "../../src/worker/wwt/pe-aot-thread-count";
import type { HotCodeInput } from "../../src/worker/wwt/translator";
import { FakeFileHandle, installFakeOpfs, type FakeDirHandle } from "./fixtures/fake-opfs";

async function withFakeOpfs(run: (root: FakeDirHandle) => Promise<void>): Promise<void> {
    const previous = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    try {
        await run(installFakeOpfs());
    } finally {
        if (previous) Object.defineProperty(globalThis, "navigator", previous);
        else Reflect.deleteProperty(globalThis, "navigator");
    }
}

test("a cached translation is found whatever seeds the next run brings, and remembers its own seeds", async () => {
    await withFakeOpfs(async () => {
        const image = Uint8Array.of(7, 7, 7);
        const key = await peAotCacheKey(image, "mode");
        expect(await readPeAot(key)).toBeNull();
        await writePeAot(key, Uint8Array.of(1, 2, 3), [0x401000, 0x401200]);
        const hit = await readPeAot(key);
        expect(hit?.bytes).toEqual(Uint8Array.of(1, 2, 3));
        expect(hit?.seeds).toEqual([0x401000, 0x401200]);
        expect(await readPeAot(await peAotCacheKey(image, "other-mode"))).toBeNull();
        expect(await readPeAot(await peAotCacheKey(Uint8Array.of(8), "mode"))).toBeNull();
    });
});

test("new seeds keep the cached translation in use and refresh it in the background when they can", () => {
    expect(planPeAot(null, [1], true)).toBe("rebuild");
    expect(planPeAot([1, 2], [2], true)).toBe("use");
    expect(planPeAot([1, 2], [], false)).toBe("use");
    expect(planPeAot([1], [1, 3], true)).toBe("use-and-refresh");
    expect(planPeAot([1], [1, 3], false)).toBe("rebuild");
});

test("a few new seeds wait until there are enough of them for another translation", () => {
    const known = Array.from({ length: 80 }, (_, at) => at), found = (count: number) => [...known, ...Array.from({ length: count }, (_, at) => 100 + at)];
    expect(planPeAot(known, found(9), true)).toBe("use");
    expect(planPeAot(known, found(10), true)).toBe("use-and-refresh");
    expect(planPeAot(known, found(9), false)).toBe("rebuild");
});

test("a late worker stops reporting progress and cannot overlap another background compile", async () => {
    const original = globalThis.Worker;
    const workers: CompileWorker[] = [];
    const compiler = new PeAotCompiler({ most: Infinity, quietMs: 0 });
    class CompileWorker {
        onmessage: ((event: { data: PeAotCompileMessage }) => void) | null = null;
        terminated = false;
        constructor() { workers.push(this); }
        postMessage(): void {}
        terminate(): void { this.terminated = true; }
        emit(data: PeAotCompileMessage): void { this.onmessage?.({ data }); }
    }
    globalThis.Worker = CompileWorker as unknown as typeof Worker;
    try {
        await withFakeOpfs(async () => {
            const image = Uint8Array.of(5);
            const key = await peAotCacheKey(image, "mode");
            const before = peAotCacheStats().writes;
            const requests = { module: {} as WebAssembly.Module, cacheId: "c", file: image, profile: [], guestLimit: 0 } satisfies PeAotCompileRequest;
            const publish = (wasm: Uint8Array<ArrayBuffer>) => writePeAot(key, wasm);
            const progress: number[] = [];
            let late: Promise<void> | undefined;
            const options = { key, publish, budgetMs: 5, trackBackground: (task: Promise<void>) => { late = task; } };
            const pending = compiler.compile(requests, update => progress.push(update.startedAt), options);
            const worker = workers[0]!;
            worker.emit({ type: "compiling", startedAt: 1 });
            expect(compiler.compile(requests, undefined, options)).toBe(pending);
            await expect(pending).rejects.toBeInstanceOf(PeAotCompileTimeoutError);
            expect(worker.terminated).toBe(false);
            worker.emit({ type: "compiling", startedAt: 2 });
            expect(progress).toEqual([1]);
            expect(compiler.compile(requests, undefined, options)).toBe(pending);
            expect(compiler.refresh(requests, key, publish)).toBeUndefined();
            const waiting = compiler.refresh(requests, "other-key", publish);
            expect(waiting).toBeDefined();
            expect(workers).toHaveLength(1);
            compiler.endProgram();
            await waiting;

            worker.emit({ type: "done", wasm: Uint8Array.of(9, 9) });
            await late;
            expect(worker.terminated).toBe(true);
            expect(peAotCacheStats().writes - before).toBe(1);
            expect((await readPeAot(key))?.bytes).toEqual(Uint8Array.of(9, 9));

            const refresh = compiler.refresh(requests, key, publish, 0, 5);
            expect(refresh).toBeDefined();
            await refresh;
            expect(workers[1]?.terminated).toBe(true);
            expect(peAotCacheStats().writes - before).toBe(1);
        });
    } finally {
        globalThis.Worker = original;
    }
});

class RefreshWorker {
    static readonly all: RefreshWorker[] = [];
    onmessage: ((event: { data: PeAotCompileMessage }) => void) | null = null;
    file = "";
    constructor() { RefreshWorker.all.push(this); }
    postMessage({ file }: PeAotCompileRequest): void { this.file = new TextDecoder().decode(file); }
    terminate(): void {}
    done(): void { this.onmessage!({ data: { type: "done", wasm: Uint8Array.of(1) } }); }
}

async function withRefreshes(pace: PeAotRefreshPace, run: (refresh: (key: string, gain: number) => Promise<void> | undefined,
    compiler: PeAotCompiler, published: string[]) => Promise<void>): Promise<void> {
    const original = globalThis.Worker;
    globalThis.Worker = RefreshWorker as unknown as typeof Worker;
    RefreshWorker.all.length = 0;
    try {
        const compiler = new PeAotCompiler(pace), published: string[] = [];
        await run((key, gain) => compiler.refresh({ module: {} as WebAssembly.Module, cacheId: "c", file: new TextEncoder().encode(key), profile: [], guestLimit: 0 },
            key, async () => { published.push(key); }, gain), compiler, published);
    } finally {
        globalThis.Worker = original;
    }
}
const started = () => RefreshWorker.all.map(worker => worker.file);

test("refreshes take turns, the largest gain first, and one that fails does not stop the others", async () => {
    await withRefreshes({ most: Infinity, quietMs: 0 }, async (refresh, _compiler, published) => {
        const tasks = [refresh("first", 1), refresh("small", 2), refresh("large", 9), refresh("middle", 5)];
        expect([refresh("first", 1), refresh("large", 9)]).toEqual([undefined, undefined]);
        expect(started()).toEqual(["first"]);
        RefreshWorker.all[0]!.done();
        await tasks[0];
        expect(started()).toEqual(["first", "large"]);
        RefreshWorker.all[1]!.onmessage!({ data: { type: "error", error: "broken" } });
        await tasks[2];
        RefreshWorker.all[2]!.done();
        await tasks[3];
        RefreshWorker.all[3]!.done();
        await tasks[1];
        expect(started()).toEqual(["first", "large", "middle", "small"]);
        expect(published).toEqual(["first", "middle", "small"]);
    });
});

test("few processors: a start translates little again, once no more files come, and the next program starts afresh", async () => {
    jest.useFakeTimers();
    try {
        await withRefreshes({ most: 2, quietMs: 1000 }, async (refresh, compiler, published) => {
            const tasks = [refresh("a", 1)];
            jest.advanceTimersByTime(999);
            tasks.push(refresh("b", 3), refresh("c", 2));
            jest.advanceTimersByTime(999);
            expect(started()).toEqual([]);
            jest.advanceTimersByTime(1);
            expect(started()).toEqual(["b"]);
            // Comes late, so there is another wait.
            tasks.push(refresh("d", 9));
            RefreshWorker.all[0]!.done();
            await tasks[1];
            expect(started()).toEqual(["b"]);
            jest.advanceTimersByTime(1000);
            expect(started()).toEqual(["b", "d"]);
            RefreshWorker.all[1]!.done();
            await Promise.all(tasks);
            expect(published).toEqual(["b", "d"]);
            // Hot functions help this start, and come after the last file as well.
            const hot = compiler.refresh({ module: {} as WebAssembly.Module, cacheId: "c", guestLimit: 0, hot: {} as HotCodeInput }, "hot", async () => { published.push("hot"); }, Infinity);
            await refresh("e", 9);
            jest.advanceTimersByTime(1000);
            expect(RefreshWorker.all).toHaveLength(3);
            RefreshWorker.all.pop()!.done();
            await hot;
            expect(published).toEqual(["b", "d", "hot"]);

            compiler.endProgram();
            const next = refresh("a", 1);
            jest.advanceTimersByTime(1000);
            expect(started()).toEqual(["b", "d", "a"]);
            const dropped = refresh("c", 1);
            compiler.endProgram();
            await dropped;
            RefreshWorker.all[2]!.done();
            await next;
            jest.advanceTimersByTime(5000);
            expect(started()).toHaveLength(3);
        });
    } finally {
        jest.useRealTimers();
    }
});

test("an interrupted replacement leaves Wasm and its original seed list together", async () => {
    await withFakeOpfs(async root => {
        const key = await peAotCacheKey(Uint8Array.of(5), "mode");
        await writePeAot(key, Uint8Array.of(1, 2), [0x401000]);
        const app = await root.getDirectoryHandle("bottleship");
        const cache = await app.getDirectoryHandle("wwt-pe-aot-v1");
        const file = await cache.getFileHandle(key);
        const open = FakeFileHandle.prototype.createWritable.bind(file);
        file.createWritable = async () => {
            const writer = await open();
            const write = writer.write.bind(writer);
            let calls = 0;
            writer.write = async chunk => {
                if (++calls === 2) throw new Error("interrupted write");
                await write(chunk);
            };
            return writer;
        };
        const before = peAotCacheStats().writeErrors;
        await writePeAot(key, Uint8Array.of(3, 4), [0x402000]);
        expect(peAotCacheStats().writeErrors).toBe(before + 1);
        expect(await readPeAot(key)).toEqual({ bytes: Uint8Array.of(1, 2), seeds: [0x401000] });
        expect([...cache.children.keys()]).toEqual([key]);
    });
});

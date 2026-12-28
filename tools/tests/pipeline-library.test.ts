/**
 * The library may decide only WHEN a pipeline is compiled: a request it answers must get the
 * pipeline the device would have built from the same descriptor, and every other request must
 * reach the device unchanged.
 */
import { describe, expect, spyOn, test } from "bun:test";
import { PipelineLibrary } from "../../src/worker/backends/webgpu/shared/pipeline-library";
import {
    bundleLog, contentKey, joinBytes, opfsLibraryStore, parseLibrary, pipelineFrame, retainRecent, serializeLibrary, sessionFrame, textFrame,
    usedFrame, type LibraryStore,
} from "../../src/worker/backends/webgpu/shared/pipeline-library-file";
import { deflate } from "../../src/worker/savestate/chunk-store";
import { installFakeOpfs } from "./fixtures/fake-opfs";

interface FakePipeline { built: "sync" | "async"; describe: string }

/** A device whose objects say what they were made from, as a real pipeline's behavior does. */
function fakeDevice(options: { hold?: boolean; reject?: (code: string) => boolean } = {}) {
    const held: Array<() => void> = [];
    let scopes = 0, active = 0;
    const calls = { sync: 0, async: 0, maxActive: 0, unscoped: 0 };
    const describe = (d: any): string => JSON.stringify({
        ...d, label: undefined, layout: d.layout.text ?? d.layout, vertex: { ...d.vertex, module: d.vertex.module.code },
        fragment: d.fragment && { ...d.fragment, module: d.fragment.module.code },
    }, (_, value) => value && typeof value === "object" && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : 1)) : value);
    const device = {
        createShaderModule: (d: any) => ({ code: d.code }),
        createBindGroupLayout: (d: any) => ({ text: JSON.stringify(d.entries) }),
        createPipelineLayout: (d: any) => ({ text: JSON.stringify(d.bindGroupLayouts.map((g: any) => g?.text ?? null)) }),
        createRenderPipeline: (d: any): FakePipeline => { calls.sync++; return { built: "sync", describe: describe(d) }; },
        createRenderPipelineAsync: async (d: any): Promise<FakePipeline> => {
            calls.async++;
            calls.maxActive = Math.max(calls.maxActive, ++active);
            if (options.hold) await new Promise<void>((resolve) => held.push(resolve));
            active--;
            if (options.reject?.(d.vertex.module.code)) throw new Error("invalid pipeline");
            return { built: "async", describe: describe(d) };
        },
        pushErrorScope: () => { scopes++; },
        popErrorScope: async () => { if (--scopes < 0) calls.unscoped++; return null; },
    };
    return { device: device as unknown as GPUDevice, calls, held, openScopes: () => scopes };
}

function memoryStore(): LibraryStore & { log: Uint8Array | null; writes: number } {
    return {
        log: null, writes: 0,
        async read() { return this.log; },
        async append(frames) {
            this.writes++;
            this.log = joinBytes([this.log ?? serializeLibrary({ texts: new Map(), pipelines: new Map() }), frames]);
        },
        async replace(log) { this.writes++; this.log = log; },
    };
}

function draw(device: GPUDevice, name: string, change: Record<string, unknown> = {}, how: "sync" | "async" = "sync"): any {
    const module = device.createShaderModule({ code: `// ${name} \u00e9\n@vertex fn vs_main() {}` });
    const group = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: 3, buffer: { hasDynamicOffset: true } }] });
    const desc = {
        label: `pipeline ${Math.random()}`,
        layout: device.createPipelineLayout({ bindGroupLayouts: [group, null] }),
        vertex: { module, entryPoint: "vs_main", buffers: [{ arrayStride: 12, attributes: [{ shaderLocation: 0, offset: 0, format: "float32x3" }] }] },
        fragment: { module, entryPoint: "fs_main", targets: [{ format: "rgba8unorm" }] },
        primitive: { topology: "triangle-list", cullMode: "back" },
        depthStencil: undefined,
        multisample: { count: 1, mask: 0xffffffff },
        ...change,
    } as unknown as GPURenderPipelineDescriptor;
    return how === "sync" ? device.createRenderPipeline(desc) : device.createRenderPipelineAsync(desc);
}

const settle = async (): Promise<void> => { for (let i = 0; i < 40; i++) await new Promise<void>((r) => setImmediate(r)); };

async function session(store: LibraryStore, options: Parameters<typeof fakeDevice>[0] = {}) {
    const library = new PipelineLibrary(24), fake = fakeDevice(options);
    library.attach(fake.device);
    await library.open("title", "render", store);
    await settle();
    return { library, ...fake };
}

describe("pipeline library", () => {
    test("the next session finds the same pipelines ready", async () => {
        const store = memoryStore();
        const first = await session(store);
        const made = ["menu", "level", "water"].map((name) => draw(first.device, name));
        const additive = draw(first.device, "level", { fragment: undefined });
        expect(first.calls).toMatchObject({ sync: 4, async: 0 });
        expect(first.library.getStats()).toMatchObject({ fresh: 4, ready: 0, late: 0 });
        await first.library.flush();

        const second = await session(store);
        expect(second.library.getStats()).toMatchObject({ known: 4, built: 4, failed: 0, waiting: 0 });
        const again = ["menu", "level", "water"].map((name) => draw(second.device, name));
        expect(again.map((p) => p.built)).toEqual(["async", "async", "async"]);
        expect(again.map((p) => p.describe)).toEqual(made.map((p) => p.describe));
        expect(draw(second.device, "level", { fragment: undefined }).describe).toBe(additive.describe);
        expect((await draw(second.device, "menu", {}, "async")).built).toBe("async");
        expect(second.calls).toMatchObject({ sync: 0, async: 4, unscoped: 0 });
        expect(second.openScopes()).toBe(0);
        expect(second.library.getStats()).toMatchObject({ ready: 4, late: 0, fresh: 0 });
    });

    test("any difference in the descriptor reaches the device", async () => {
        const store = memoryStore();
        const first = await session(store);
        draw(first.device, "a");
        await first.library.flush();
        const { device, library } = await session(store);
        const changes: Array<Record<string, unknown>> = [
            { primitive: { topology: "triangle-list", cullMode: "front" } },
            { multisample: { count: 4, mask: 0xffffffff } },
            { depthStencil: { format: "depth24plus", depthWriteEnabled: true, depthCompare: "less" } },
            { layout: device.createPipelineLayout({ bindGroupLayouts: [] }) },
        ];
        for (const change of changes) expect(draw(device, "a", change).built).toBe("sync");
        expect(draw(device, "b").built).toBe("sync");
        expect(draw(device, "a").built).toBe("async");
        expect(library.getStats()).toMatchObject({ ready: 1, fresh: 5 });
    });

    test("a pipeline whose layout we cannot describe goes to the device and is not remembered", async () => {
        const store = memoryStore(), fake = fakeDevice(), library = new PipelineLibrary();
        const foreign = fake.device.createPipelineLayout({ bindGroupLayouts: [] });
        const foreignGroup = fake.device.createBindGroupLayout({ entries: [] });
        library.attach(fake.device);
        const partly = fake.device.createPipelineLayout({ bindGroupLayouts: [foreignGroup] });
        await library.open("title", "render", store);
        expect(draw(fake.device, "a", { layout: "auto" }).built).toBe("sync");
        expect(draw(fake.device, "a", { layout: foreign }).built).toBe("sync");
        expect(draw(fake.device, "a", { layout: partly }).built).toBe("sync");
        await library.flush();
        expect(store.log).toBeNull();
    });

    test("a request for a pipeline still waiting builds it on the spot, once", async () => {
        const store = memoryStore(), names = ["a", "b", "c", "d", "e"];
        const first = await session(store);
        for (const name of names) draw(first.device, name);
        await first.library.flush();
        const second = await session(store, { hold: true });
        expect(second.held.length).toBe(2);
        expect(draw(second.device, "e").built).toBe("sync");
        for (let i = 0; i < 6; i++) { second.held.splice(0).forEach((go) => go()); await settle(); }
        expect(second.calls).toMatchObject({ sync: 1, async: 4, maxActive: 2 });
        expect(second.library.getStats()).toMatchObject({ built: 4, late: 1, waiting: 0 });
    });

    test("pipelines are built in the order the last session needed them", async () => {
        const store = memoryStore();
        const first = await session(store);
        for (const name of ["a", "b", "c"]) draw(first.device, name);
        await first.library.flush();
        const second = await session(store);
        for (const name of ["c", "a"]) draw(second.device, name);
        await second.library.flush();
        const order: string[] = [];
        await session(store, { reject: (code) => { order.push(code.slice(3, 4)); return false; } });
        expect(order).toEqual(["c", "a", "b"]);
    });

    test("a replacement device gets its own pipelines, from this session's records too", async () => {
        const store = memoryStore();
        const { library, device } = await session(store);
        const old = draw(device, "a");
        const next = fakeDevice();
        library.attach(next.device);
        await settle();
        expect(next.calls.async).toBe(1);
        expect(draw(next.device, "a")).toEqual({ built: "async", describe: old.describe });
        expect(draw(device, "a").built).toBe("sync");
    });

    test("a pipeline the device rejects falls back to the title's own request", async () => {
        const store = memoryStore();
        const first = await session(store);
        draw(first.device, "bad");
        draw(first.device, "good");
        await first.library.flush();
        const second = await session(store, { reject: (code) => code.includes("bad") });
        expect(second.library.getStats()).toMatchObject({ built: 1, failed: 1, waiting: 0 });
        expect(draw(second.device, "bad").built).toBe("sync");
        expect(draw(second.device, "good").built).toBe("async");
    });

    test("another title's pipelines are neither built nor mixed in", async () => {
        const a = memoryStore(), b = memoryStore();
        const { library, device, calls } = await session(a);
        draw(device, "a");
        draw(device, "shared");
        await library.open("other", "render", b);
        draw(device, "b");
        draw(device, "shared");
        await library.flush();
        expect(parseLibrary(a.log!).pipelines.size).toBe(2);
        expect(parseLibrary(b.log!).pipelines.size).toBe(2);
        expect(parseLibrary(b.log!).texts.size).toBe(3);
        expect(calls.async).toBe(0);
        await library.open(null, "render");
        draw(device, "c");
        await library.flush();
        expect(parseLibrary(b.log!).pipelines.size).toBe(2);
    });

    test("a log full of an older version's pipelines does not keep the new ones out", async () => {
        const store = memoryStore(), names = (version: string) => Array.from({ length: 4000 }, (_, i) => `${version} ${i}`);
        const first = await session(store);
        for (const name of names("old")) draw(first.device, name);
        await first.library.flush();
        const updated = await session(store, { hold: true });
        for (const name of names("new")) draw(updated.device, name);
        expect(updated.library.getStats()).toMatchObject({ known: 4000, fresh: 4000 });
        await updated.library.flush();

        const next = await session(store, { hold: true });
        for (const name of names("new")) draw(next.device, name);
        expect(next.library.getStats()).toMatchObject({ known: 4000, fresh: 0 });
    });

    /** A session that asks for `names`. */
    async function after(store: LibraryStore, names: string[]) {
        const played = await session(store);
        for (const name of names) draw(played.device, name);
        await played.library.flush();
        return played;
    }
    const some = (what: string, count: number) => Array.from({ length: count }, (_, i) => `${what} ${i}`);

    test("pipelines of an older version are given up once the title asks for others", async () => {
        const store = memoryStore();
        await after(store, [...some("menu", 40), ...some("old", 300)]);
        const updated = await session(store, { hold: true });
        for (const name of [...some("menu", 40), ...some("new", 215)]) draw(updated.device, name);
        expect(updated.library.getStats()).toMatchObject({ known: 340, outdated: 0, late: 40, waiting: 340 });
        draw(updated.device, "new 215");
        expect(updated.library.getStats()).toMatchObject({ outdated: 300, waiting: 2 });
        draw(updated.device, "new 216");
        await updated.library.flush();
        updated.held.splice(0).forEach((go) => go());
        await settle();
        expect(updated.calls.async).toBe(2);

        const next = await session(store);
        expect(next.library.getStats()).toMatchObject({ known: 257, built: 257, outdated: 0 });
    });

    test("a full log of before sources leaves its room to the bundle's list", async () => {
        const store = memoryStore(), code = contentKey("bytecode"), text = await deflate(new TextEncoder().encode("bytecode"));
        const list = Array.from({ length: 50 }, (_, i) => JSON.stringify({ api: "d3d9", program: code, vertex: code, fragment: null, state: i }));
        const { log } = bundleLog([{
            session: 1, damaged: false, texts: new Map([[code, text]]),
            pipelines: new Map(list.map((spec, order) => [contentKey(spec), { spec, session: 1, order }])),
        }])!;
        await after(store, some("old", 4096));
        store.log![7] = log[7] = "1".charCodeAt(0);

        const { library, calls, device } = await session(store);
        await library.bring(Promise.resolve(log));
        expect(library.getStats()).toMatchObject({ known: 50, bundled: 50, outdated: 0 });
        expect(calls.async).toBe(0);
        draw(device, "new");
        await library.flush();
        expect((await session(store)).library.getStats()).toMatchObject({ known: 1, built: 1 });
    });

    test("a new level after a known one gives nothing up, and neither does the first session", async () => {
        const store = memoryStore();
        const first = await after(store, some("level 1", 300));
        expect(first.library.getStats().outdated).toBe(0);
        const second = await after(store, [...some("level 1", 100), ...some("level 2", 290)]);
        expect(second.library.getStats()).toMatchObject({ ready: 100, fresh: 290, outdated: 0 });
        expect((await session(store)).library.getStats().known).toBe(590);
    });

    test("while the device builds for the title the library starts nothing", async () => {
        const store = memoryStore();
        await after(store, some("a", 6));
        const { device, calls, held, library } = await session(store, { hold: true });
        const finish = async () => { held.shift()!(); await settle(); };
        expect(calls.async).toBe(2);
        const own = draw(device, "b", {}, "async");
        await finish();
        await finish();
        expect(calls.async).toBe(3);
        expect(library.getStats()).toMatchObject({ built: 2, waiting: 4 });
        await finish();
        expect((await own).built).toBe("async");
        expect(calls.async).toBe(5);
    });

    test("pipelines that share their shaders are built one after another, and others pass them", async () => {
        const store = memoryStore(), front = { primitive: { topology: "triangle-list", cullMode: "front" } }, none = { primitive: { topology: "triangle-list" } };
        const first = await session(store);
        for (const change of [{}, front, none]) draw(first.device, "a", change);
        for (const name of ["b", "c"]) draw(first.device, name);
        await first.library.flush();

        const order: string[] = [];
        const { held, library, device } = await session(store, { hold: true, reject: (code) => { order.push(code.slice(3, 4)); return false; } });
        const finish = async () => { held.shift()!(); await settle(); };
        expect(library.getStats()).toMatchObject({ width: 2, waiting: 5 });
        expect(draw(device, "a", none).built).toBe("sync");
        for (let i = 0; i < 4; i++) await finish();
        // The second a had to wait for the first, b did not.
        expect(order).toEqual(["a", "b", "a", "c"]);
        expect(held).toHaveLength(0);
        expect(library.getStats()).toMatchObject({ built: 4, late: 1, waiting: 0 });
    });

    test("a width is judged by what one new shader takes", async () => {
        const store = memoryStore(), first = await session(store), front = { primitive: { topology: "triangle-list", cullMode: "front" } };
        const names = Array.from({ length: 24 }, (_, i) => `s${i}`);
        for (const [i, name] of names.entries()) {
            draw(first.device, name);
            if (i < 3) draw(first.device, name, front); // brings no new shader
        }
        await first.library.flush();
        let now = 0;
        const clock = spyOn(performance, "now").mockImplementation(() => now);
        try {
            // One after another, 100 ms each: with two at a time a build takes 200 ms, and has two new shaders.
            const { held, library } = await session(store, { hold: true });
            const finish = async () => { now += 100; held.shift()!(); await settle(); };
            for (let i = 0; i < 26; i++) await finish();
            expect(library.getStats()).toMatchObject({ width: 2, widths: [], built: 26 });
            await finish();
            expect(library.getStats()).toMatchObject({ width: 4, widths: [[2, 100]], built: 27 });
        } finally {
            clock.mockRestore();
        }
    });

    test("asking again for a recorded pipeline writes nothing", async () => {
        const store = memoryStore(), { library, device } = await session(store);
        draw(device, "a");
        await library.flush();
        const writes = store.writes;
        draw(device, "a");
        await library.flush();
        expect(store.writes).toBe(writes);
    });

    test("a text that is not what its key says builds nothing", async () => {
        const store = memoryStore();
        const first = await session(store);
        draw(first.device, "a");
        draw(first.device, "b");
        await first.library.flush();
        const image = parseLibrary(store.log!), keys = [...image.pipelines.values()].map((p) => JSON.parse(p.spec).vertex as string);
        image.texts.set(keys[0]!, image.texts.get(keys[1]!)!);
        store.log = serializeLibrary(image);
        const second = await session(store);
        expect(second.library.getStats()).toMatchObject({ built: 1, failed: 1 });
        expect(draw(second.device, "a").describe).toContain("// a ");
    });

    test("the kill switch keeps the device's own calls", async () => {
        const store = memoryStore();
        const first = await session(store);
        draw(first.device, "a");
        await first.library.flush();
        const writes = store.writes;
        (globalThis as any).__noPipelineLibrary = true;
        try {
            const { device, calls, library } = await session(store);
            expect(draw(device, "a").built).toBe("sync");
            await library.flush();
            expect(calls.async).toBe(0);
            expect(store.writes).toBe(writes);
        } finally {
            delete (globalThis as any).__noPipelineLibrary;
        }
    });
});

describe("pipeline library log", () => {
    const text = async (t: string) => [contentKey(t), await deflate(new TextEncoder().encode(t))] as const;
    const spec = (vertex: string, layout: string) => JSON.stringify({ layout, vertex, fragment: null, state: { vertex: {} } });

    async function sample() {
        const [layout, a, b] = [await text("[]"), await text("a"), await text("b")];
        const [pa, pb] = [spec(a[0], layout[0]), spec(b[0], layout[0])];
        return { layout, a, b, pa, pb, empty: serializeLibrary({ texts: new Map(), pipelines: new Map() }) };
    }

    test("a damaged tail costs only what follows it", async () => {
        const { layout, a, pa, empty } = await sample();
        const good = joinBytes([empty, textFrame(...layout), textFrame(...a), pipelineFrame(pa), sessionFrame(3), usedFrame([contentKey(pa)])]);
        for (let cut = 1; cut < 20; cut += 3) {
            const image = parseLibrary(joinBytes([good, pipelineFrame(pa).subarray(0, cut)]));
            expect(image.damaged).toBe(true);
            expect(image.pipelines.get(contentKey(pa))).toMatchObject({ session: 3 });
        }
        expect(parseLibrary(good).damaged).toBe(false);
        const { b, layout: l, pb } = await sample();
        const twice = parseLibrary(joinBytes([good, pipelineFrame(spec(b[0], l[0])), usedFrame([contentKey(pb), contentKey(pa)])]));
        expect(twice.pipelines.get(contentKey(pa))!.order).toBeLessThan(twice.pipelines.get(contentKey(pb))!.order);
        expect(parseLibrary(new Uint8Array(40))).toMatchObject({ damaged: true, session: 0 });
    });

    test("pipelines unused for long, or without their texts, are dropped with the texts only they name", async () => {
        const { layout, a, b, pa, pb, empty } = await sample();
        const image = parseLibrary(joinBytes([empty, textFrame(...layout), textFrame(...a), textFrame(...b), pipelineFrame(pa), pipelineFrame(pb),
            sessionFrame(1), usedFrame([contentKey(pa), contentKey(pb)]), sessionFrame(5), usedFrame([contentKey(pb)])]));
        const kept = retainRecent(image, 4, 100);
        expect([...kept.pipelines.keys()]).toEqual([contentKey(pb)]);
        expect([...kept.texts.keys()].sort()).toEqual([layout[0], b[0]].sort());
        const reread = parseLibrary(serializeLibrary(kept));
        expect(reread).toMatchObject({ damaged: false, session: 5 });
        expect(reread.pipelines.get(contentKey(pb))).toMatchObject({ session: 5 });
        image.texts.delete(b[0]);
        expect([...retainRecent(image, 100, 100).pipelines.keys()]).toEqual([contentKey(pa)]);
        expect(retainRecent(image, 100, 0).pipelines.size).toBe(0);
    });

    test("the log lives in the title's container and grows by appends", async () => {
        const previous = Object.getOwnPropertyDescriptor(globalThis, "navigator");
        try {
            installFakeOpfs();
            const { layout, a, pa } = await sample();
            const store = opfsLibraryStore("local:title", "render");
            expect(await store.read()).toBeNull();
            await store.append(joinBytes([textFrame(...layout), textFrame(...a), pipelineFrame(pa)]));
            await opfsLibraryStore("local:title", "render").append(joinBytes([sessionFrame(1), usedFrame([contentKey(pa)])]));
            expect(parseLibrary((await store.read())!)).toMatchObject({ damaged: false, session: 1 });
            expect(await opfsLibraryStore("local:title", "main").read()).toBeNull();
            expect(await opfsLibraryStore("local:other", "render").read()).toBeNull();
            await store.replace(serializeLibrary({ texts: new Map(), pipelines: new Map() }));
            expect(parseLibrary((await store.read())!)).toMatchObject({ damaged: false, session: 0 });
        } finally {
            if (previous) Object.defineProperty(globalThis, "navigator", previous);
            else Reflect.deleteProperty(globalThis, "navigator");
        }
    });
});

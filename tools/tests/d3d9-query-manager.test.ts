import { describe, expect, test } from "bun:test";
import {
    D3D9_QUERYTYPE_OCCLUSION,
    D3D9_QUERYTYPE_TIMESTAMP,
    D3D9QueryManager,
    QUERY_MANAGER_BUFFER_USAGE,
    type QueryManagerDevice,
    type QueryManagerQueue,
    type QueryPassEncoder,
    type QueryCommandEncoder,
} from "../../src/worker/modules/d3d9/query-manager";

type QuerySetDesc = { type: "occlusion" | "timestamp"; count: number; label?: string };

class FakeQuerySet {
    readonly type: QuerySetDesc["type"];
    readonly count: number;
    destroyed = false;

    constructor(desc: QuerySetDesc) {
        this.type = desc.type;
        this.count = desc.count;
    }

    destroy(): void {
        this.destroyed = true;
    }
}

class FakeBuffer {
    readonly size: number;
    readonly usage: number;
    readonly bytes: ArrayBuffer;
    destroyed = false;
    mapped = false;
    mapCalls = 0;

    constructor(desc: { size: number; usage: number }, private readonly owner: FakeDevice) {
        this.size = desc.size;
        this.usage = desc.usage;
        this.bytes = new ArrayBuffer(desc.size);
    }

    /** As in WebGPU: the map resolves only once the queue finished the work using this buffer. */
    async mapAsync(): Promise<void> {
        this.mapCalls++;
        await this.owner.queue?.workDone();
        this.mapped = true;
    }

    getMappedRange(): ArrayBuffer {
        return this.bytes;
    }

    unmap(): void {
        this.mapped = false;
    }

    destroy(): void {
        this.destroyed = true;
    }
}

class FakeDevice {
    readonly features: ReadonlySet<string>;
    readonly querySets: FakeQuerySet[] = [];
    readonly buffers: FakeBuffer[] = [];
    /** The queue whose completion gates buffer maps (set by makeManager). */
    queue: FakeQueue | null = null;

    constructor(features: readonly string[] = []) {
        this.features = new Set(features);
    }

    createQuerySet(desc: QuerySetDesc): FakeQuerySet {
        if (desc.count > 4096) throw new Error("query count exceeds WebGPU's limit");
        const querySet = new FakeQuerySet(desc);
        this.querySets.push(querySet);
        return querySet;
    }

    createBuffer(desc: { size: number; usage: number }): FakeBuffer {
        const buffer = new FakeBuffer(desc, this);
        this.buffers.push(buffer);
        return buffer;
    }
}

/** No onSubmittedWorkDone: the manager must fence a readback on its own mapAsync. */
class FakeQueue {
    readonly submissions: unknown[][] = [];
    private resolveDone: (() => void) | null = null;
    private readonly done: Promise<void>;

    constructor() {
        this.done = new Promise<void>((resolve) => { this.resolveDone = resolve; });
    }

    submit(commandBuffers: unknown[]): void {
        this.submissions.push(commandBuffers);
    }

    workDone(): Promise<void> {
        return this.done;
    }

    complete(): void {
        this.resolveDone?.();
        this.resolveDone = null;
    }
}

class FakeCommandEncoder {
    readonly calls: Array<{ name: string; args: unknown[] }> = [];

    writeTimestamp(querySet: FakeQuerySet, index: number): void {
        this.calls.push({ name: "writeTimestamp", args: [querySet, index] });
    }

    resolveQuerySet(querySet: FakeQuerySet, firstQuery: number, queryCount: number, destination: FakeBuffer, destinationOffset: number): void {
        if (destinationOffset % 256 !== 0 || destinationOffset + queryCount * 8 > destination.size) {
            throw new Error("invalid WebGPU query resolve range");
        }
        this.calls.push({ name: "resolveQuerySet", args: [querySet, firstQuery, queryCount, destination, destinationOffset] });
    }

    copyBufferToBuffer(source: FakeBuffer, sourceOffset: number, destination: FakeBuffer, destinationOffset: number, size: number): void {
        this.calls.push({ name: "copyBufferToBuffer", args: [source, sourceOffset, destination, destinationOffset, size] });
    }

    finish(): object {
        this.calls.push({ name: "finish", args: [] });
        return {};
    }
}

class FakePassEncoder {
    readonly calls: Array<{ name: string; index?: number }> = [];

    beginOcclusionQuery(index: number): void {
        this.calls.push({ name: "beginOcclusionQuery", index });
    }

    endOcclusionQuery(): void {
        this.calls.push({ name: "endOcclusionQuery" });
    }
}

function makeManager(
    device: FakeDevice,
    queue = new FakeQueue(),
    querySetCapacity = 4,
): { manager: D3D9QueryManager; queue: FakeQueue } {
    device.queue = queue;
    const manager = new D3D9QueryManager({
        device: device as unknown as QueryManagerDevice,
        queue: queue as unknown as QueryManagerQueue,
        querySetCapacity,
    });
    return { manager, queue };
}

describe("D3D9 WebGPU query manager", () => {
    test("a live counting backend refuses a predicate-only adapter",()=>{
        const manager=new D3D9QueryManager({device:new FakeDevice() as any,queue:new FakeQueue() as any,requireCountedOcclusion:true});
        expect(manager.getCapability("occlusion")).toMatchObject({supported:false,reason:"counted-occlusion-feature-missing"});
    });
    test("attachment counts survive submissions and replace the native predicate readback", async () => {
        const device = new FakeDevice();
        const {manager,queue} = makeManager(device);
        const record = {type:D3D9_QUERYTYPE_OCCLUSION,begun:true,issued:false,issueSerial:0};
        manager.acquire(42,record);
        manager.beginCountedOcclusion(42,1);
        manager.notifySubmitted(1);
        expect(manager.needsRebegin(42)).toBe(false);
        const encoder = new FakeCommandEncoder();
        expect(manager.encodeResolves(encoder as any,[42],1).status).toBe("empty");
        record.begun=false; record.issued=true; record.issueSerial=2;
        manager.endCountedOcclusion(42);
        const count = new FakeBuffer({size:8,usage:4});
        const batch = manager.encodeResolves(encoder as any,[42],2,{buffer:()=>count as any,offsetOf:()=>24});
        expect(batch.status).toBe("encoded");
        expect(encoder.calls.map(c=>c.name)).toEqual(["copyBufferToBuffer"]);
        expect(encoder.calls[0]!.args.slice(0, 2)).toEqual([count, 24]);
        const output = encoder.calls[0]!.args[2] as FakeBuffer;
        new DataView(output.bytes).setBigUint64(0,32000n,true);
        manager.submit(encoder as any,batch);
        expect(manager.poll(42).state).toBe("pending");
        queue.complete(); await manager.waitForBatch(batch);
        expect(manager.poll(42)).toMatchObject({state:"ready",value:32000n});
    });
    test("counted queries need no query set, and neighbours are copied together into a reusable buffer", async () => {
        const device = new FakeDevice(["float32-blendable"]);
        const queue = new FakeQueue();
        device.queue = queue;
        const manager = new D3D9QueryManager({ device: device as any, queue: queue as any, requireCountedOcclusion: true });
        queue.complete();
        const totals = new FakeBuffer({ size: 64, usage: 4 }, device);
        const offsets = new Map([[1, 0], [2, 8], [3, 40]]);
        const round = async (ids: number[], serial: number): Promise<unknown[][]> => {
            const encoder = new FakeCommandEncoder();
            for (const id of ids) {
                const record = { type: D3D9_QUERYTYPE_OCCLUSION, begun: false, issued: true, issueSerial: serial };
                expect(manager.rearm(id, record)!.mode).toBe("gpu");
                expect(manager.awaitsSubmission(id)).toBe(true);
                manager.beginCountedOcclusion(id, 1);
                manager.endCountedOcclusion(id);
            }
            const batch = manager.encodeResolves(encoder as any, ids, serial, { buffer: () => totals as any, offsetOf: (id) => offsets.get(id) });
            manager.submit(encoder as any, batch);
            for (const id of ids) expect(manager.awaitsSubmission(id)).toBe(false);
            await manager.waitForBatch(batch);
            return encoder.calls.filter((c) => c.name !== "finish").map((c) => [c.name, c.args[1], c.args[3], c.args[4]]);
        };
        expect(await round([1, 2, 3], 1)).toEqual([["copyBufferToBuffer", 0, 0, 16], ["copyBufferToBuffer", 40, 16, 8]]);
        expect(await round([1, 2, 3], 2)).toHaveLength(2);
        expect(device.querySets).toEqual([]);
        expect(device.buffers).toHaveLength(1);
    });

    test("an interval the executor cannot measure is reported, and measured again after a re-arm", () => {
        const { manager } = makeManager(new FakeDevice());
        const record = { type: D3D9_QUERYTYPE_OCCLUSION, begun: false, issued: true, issueSerial: 1 };
        manager.acquire(7, record);
        manager.beginCountedOcclusion(7, 1);
        manager.failOcclusion(7, "counters-exhausted");
        expect(manager.poll(7)).toMatchObject({ state: "fallback", reason: "counters-exhausted" });
        manager.rearm(7, record);
        expect(manager.poll(7).state).toBe("pending");
    });

    test("an interval that goes on in a pass of another scale has a mixed count", () => {
        const { manager } = makeManager(new FakeDevice());
        manager.acquire(7, { type: D3D9_QUERYTYPE_OCCLUSION, begun: true, issued: false, issueSerial: 0 });
        manager.beginCountedOcclusion(7, 2);
        const state = (manager as any).records.get([...(manager as any).records.keys()][0]);
        manager.continueCountedOcclusion(7, 2);
        expect(state.sampleScaleMixed).toBeUndefined();
        manager.continueCountedOcclusion(7, 1);
        expect(state.sampleScaleMixed).toBe(true);
    });

    test("the default pool fits a full WebGPU query set in one render pass", () => {
        const device = new FakeDevice();
        const manager = new D3D9QueryManager({
            device: device as unknown as QueryManagerDevice,
            queue: new FakeQueue() as unknown as QueryManagerQueue,
        });
        const ids: number[] = [];
        for (let id = 0; id < 4096; id++) {
            ids.push(id);
            expect(manager.acquire(id, {
                type: D3D9_QUERYTYPE_OCCLUSION, begun: false, issued: false, issueSerial: 1,
            }).index).toBe(id);
        }
        expect(device.querySets).toHaveLength(1);
        expect(device.querySets[0]!.count).toBe(4096);
        expect(manager.getOcclusionQuerySet(ids)).toBe(device.querySets[0] as unknown as GPUQuerySet);
        expect(manager.getCounters().passSplitFallbacks).toBe(0);
    });

    test("an oversized requested pool is bounded by WebGPU's query-set limit", () => {
        const device = new FakeDevice();
        const manager = new D3D9QueryManager({
            device: device as unknown as QueryManagerDevice,
            queue: new FakeQueue() as unknown as QueryManagerQueue,
            querySetCapacity: 10000,
        });
        expect(manager.acquire(1, {
            type: D3D9_QUERYTYPE_OCCLUSION, begun: false, issued: false, issueSerial: 1,
        }).mode).toBe("gpu");
        expect(device.querySets[0]!.count).toBe(4096);
    });

    test("resolves multiple query results at aligned offsets and packs their readback", async () => {
        const device = new FakeDevice(["timestamp-query"]);
        const { manager, queue } = makeManager(device);
        const encoder = new FakeCommandEncoder();
        for (const id of [11, 12, 13]) {
            manager.acquire(id, { type: D3D9_QUERYTYPE_TIMESTAMP, begun: false, issued: true, issueSerial: 1 });
            manager.writeTimestamp(id, encoder as unknown as QueryCommandEncoder);
        }
        const batch = manager.encodeResolves(encoder as unknown as QueryCommandEncoder, [11, 12, 13], 1);
        expect(batch.status).toBe("encoded");
        const expected = [7n, 0xffff_ffffn, 0x1234_5678_9abc_def0n];
        let resolved = 0;
        let copied = 0;
        for (const call of encoder.calls) {
            if (call.name === "resolveQuerySet") {
                const [, , count, destination, offset] = call.args as [FakeQuerySet, number, number, FakeBuffer, number];
                expect(offset).toBe(resolved * 256);
                expect(count).toBe(1);
                new DataView(destination.bytes).setBigUint64(offset, expected[resolved++], true);
            } else if (call.name === "copyBufferToBuffer") {
                const [source, sourceOffset, destination, destinationOffset, size] = call.args as [FakeBuffer, number, FakeBuffer, number, number];
                expect(sourceOffset).toBe(copied * 256);
                expect(destinationOffset).toBe(copied * 8);
                expect(size).toBe(8);
                new Uint8Array(destination.bytes, destinationOffset, size).set(new Uint8Array(source.bytes, sourceOffset, size));
                copied++;
            }
        }
        expect(resolved).toBe(3);
        expect(copied).toBe(3);
        manager.submit(encoder as unknown as QueryCommandEncoder, batch);
        queue.complete();
        await manager.waitForBatch(batch);
        for (let i = 0; i < 3; i++) {
            expect(manager.poll(11 + i)).toEqual({ state: "ready", submissionSerial: 1, value: expected[i] });
        }
    });

    test("allocates query sets lazily and keeps occlusion/timestamp pools separate", () => {
        const device = new FakeDevice(["timestamp-query"]);
        const { manager } = makeManager(device);

        expect(device.querySets).toHaveLength(0);
        const occlusion = manager.acquire(1, {
            type: D3D9_QUERYTYPE_OCCLUSION, begun: true, issued: false, issueSerial: 1,
        });
        expect(occlusion.mode).toBe("gpu");
        expect(occlusion.index).toBe(0);
        expect(occlusion.querySet?.type).toBe("occlusion");
        expect(device.querySets).toHaveLength(1);
        expect(device.buffers).toHaveLength(0);

        const timestamp = manager.acquire(2, {
            type: D3D9_QUERYTYPE_TIMESTAMP, begun: false, issued: true, issueSerial: 1,
        });
        expect(timestamp.mode).toBe("gpu");
        expect(timestamp.querySet?.type).toBe("timestamp");
        expect(device.querySets).toHaveLength(2);
        expect(device.querySets.map((set) => set.type)).toEqual(["occlusion", "timestamp"]);
    });

    test("returns an explicit deterministic fallback when timestamp-query is unavailable", () => {
        const device = new FakeDevice();
        const queue = new FakeQueue();
        const manager = new D3D9QueryManager({
            device: device as unknown as QueryManagerDevice,
            queue: queue as unknown as QueryManagerQueue,
            fallback: { value: (kind) => kind === "timestamp" ? 123_000n : null },
        });
        expect(manager.getCapability("timestamp")).toEqual({
            kind: "timestamp", supported: false, reason: "timestamp-query-feature-missing",
        });

        const handle = manager.acquire("timestamp-1", {
            type: D3D9_QUERYTYPE_TIMESTAMP, begun: false, issued: true, issueSerial: 4,
        });
        expect(handle.mode).toBe("fallback");
        expect(device.querySets).toHaveLength(0);
        expect(manager.poll("timestamp-1")).toEqual({
            state: "fallback", reason: "timestamp-query-feature-missing", value: 123_000n,
        });
    });

    test("turns query-set allocation failure into a stable occlusion fallback", () => {
        const device = new FakeDevice();
        device.createQuerySet = () => { throw new Error("occlusion-query unsupported"); };
        const { manager } = makeManager(device);
        const handle = manager.acquire("occlusion-failed", {
            type: D3D9_QUERYTYPE_OCCLUSION, begun: true, issued: false, issueSerial: 1,
        });
        expect(handle).toMatchObject({
            mode: "fallback", kind: "occlusion", reason: "create-query-set-failed",
        });
        expect(manager.poll("occlusion-failed")).toEqual({
            state: "fallback", reason: "create-query-set-failed",
        });
    });

    test("records, resolves, submits and exposes a GPU result only after readback", async () => {
        const device = new FakeDevice(["timestamp-query"]);
        const queue = new FakeQueue();
        const { manager } = makeManager(device, queue);
        const encoder = new FakeCommandEncoder();
        const record = { type: D3D9_QUERYTYPE_TIMESTAMP, begun: false, issued: true, issueSerial: 7 };
        const handle = manager.acquire(7, record);
        manager.notifySubmitted(2);
        manager.notifySubmitted(1);
        expect(manager.getSubmittedSerial()).toBe(2);
        expect(manager.writeTimestamp(7, encoder as unknown as QueryCommandEncoder, record)).toEqual({
            ok: true, mode: "gpu", index: handle.index!,
        });

        const batch = manager.encodeResolves(encoder as unknown as QueryCommandEncoder, [7], 7);
        expect(batch.status).toBe("encoded");
        expect(device.buffers).toHaveLength(2);
        expect(device.buffers[0]!.usage).toBe(
            QUERY_MANAGER_BUFFER_USAGE.QUERY_RESOLVE | QUERY_MANAGER_BUFFER_USAGE.COPY_SRC,
        );
        expect(device.buffers[1]!.usage).toBe(
            QUERY_MANAGER_BUFFER_USAGE.COPY_DST | QUERY_MANAGER_BUFFER_USAGE.MAP_READ,
        );
        expect(encoder.calls.map((call) => call.name)).toEqual([
            "writeTimestamp", "resolveQuerySet", "copyBufferToBuffer",
        ]);
        expect(manager.poll(7)).toEqual({ state: "pending", submissionSerial: 7 });

        const readback = device.buffers[1]!;
        new DataView(readback.bytes).setBigUint64(0, 0x1234_5678_9abcn, true);
        manager.submit(encoder as unknown as QueryCommandEncoder, batch);
        expect(queue.submissions).toHaveLength(1);
        expect(manager.poll(7)).toEqual({ state: "pending", submissionSerial: 7 });
        queue.complete();
        await manager.waitForBatch(batch);
        expect(manager.poll(7)).toEqual({
            state: "ready", submissionSerial: 7, value: 0x1234_5678_9abcn,
        });
        // Settled cleanly: the pair is kept for the next batch of its size, not destroyed.
        expect(readback.destroyed).toBe(false);
        expect(readback.mapped).toBe(false);
        expect(device.buffers[0]!.destroyed).toBe(false);
        manager.destroy();
        expect(readback.destroyed).toBe(true);
        expect(device.buffers[0]!.destroyed).toBe(true);
    });

    test("settled resolve/readback buffers are reused by the next batch of the same size", async () => {
        const device = new FakeDevice(["timestamp-query"]);
        const queue = new FakeQueue();
        const { manager } = makeManager(device, queue);
        const record = { type: D3D9_QUERYTYPE_TIMESTAMP, begun: false, issued: true, issueSerial: 1 };
        manager.acquire(7, record);
        for (let serial = 1; serial <= 3; serial++) {
            const encoder = new FakeCommandEncoder();
            record.issueSerial = serial;
            expect(manager.writeTimestamp(7, encoder as unknown as QueryCommandEncoder, record).ok).toBe(true);
            const batch = manager.encodeResolves(encoder as unknown as QueryCommandEncoder, [7], serial);
            expect(batch.status).toBe("encoded");
            manager.submit(encoder as unknown as QueryCommandEncoder, batch);
            queue.complete();
            await manager.waitForBatch(batch);
            expect(manager.poll(7).state).toBe("ready");
            if (serial < 3) manager.rearm(7, record);
        }
        expect(device.buffers).toHaveLength(2);
        expect(device.buffers.every((buffer) => !buffer.destroyed)).toBe(true);
    });

    test("abandon retires an encoded batch that never reaches markSubmitted", () => {
        const device = new FakeDevice(["timestamp-query"]);
        const { manager } = makeManager(device, new FakeQueue());
        const encoder = new FakeCommandEncoder();
        const record = { type: D3D9_QUERYTYPE_TIMESTAMP, begun: false, issued: true, issueSerial: 4 };
        manager.acquire("abandoned", record);
        expect(manager.writeTimestamp("abandoned", encoder as unknown as QueryCommandEncoder, record).ok).toBe(true);
        const batch = manager.encodeResolves(encoder as unknown as QueryCommandEncoder, ["abandoned"], 4);
        expect(batch.status).toBe("encoded");

        manager.abandon(batch, "frame-encode-failed");
        expect(batch.status).toBe("rejected");
        expect(manager.poll("abandoned")).toEqual({ state: "fallback", reason: "frame-encode-failed" });
        expect(device.buffers.every((buffer) => buffer.destroyed)).toBe(true);
    });

    test("submit failure retires the batch and makes the query retryable", () => {
        const device = new FakeDevice(["timestamp-query"]);
        const { manager } = makeManager(device);
        const encoder = new FakeCommandEncoder();
        const record = { type: D3D9_QUERYTYPE_TIMESTAMP, begun: false, issued: true, issueSerial: 1 };
        manager.acquire("submit-failed", record);
        manager.writeTimestamp("submit-failed", encoder as unknown as QueryCommandEncoder, record);
        const batch = manager.encodeResolves(encoder as unknown as QueryCommandEncoder, ["submit-failed"], 1);
        const throwingEncoder = {
            finish(): never { throw new Error("command encoder was discarded"); },
        } as unknown as QueryCommandEncoder;
        manager.submit(throwingEncoder, batch);
        expect(batch.status).toBe("rejected");
        expect(manager.poll("submit-failed")).toEqual({
            state: "fallback", reason: "query-submit-failed",
        });
        expect(device.buffers.every((buffer) => buffer.destroyed)).toBe(true);
    });

    test("one serial domain detects a split occlusion pair and re-arms it for the next pass", () => {
        const device = new FakeDevice();
        const { manager } = makeManager(device);
        const pass = new FakePassEncoder();
        const record = { type: D3D9_QUERYTYPE_OCCLUSION, begun: true, issued: false, issueSerial: 1 };
        manager.acquire("split", record);

        expect(manager.beginOcclusion("split", pass as unknown as QueryPassEncoder, record).ok).toBe(true);
        const firstSerial = manager.allocateSubmissionSerial();
        manager.notifySubmitted(firstSerial);
        expect(manager.getSubmittedSerial()).toBe(firstSerial);
        expect(manager.needsRebegin("split")).toBe(true);

        expect(manager.rearm("split", record)).toMatchObject({ mode: "gpu" });
        expect(manager.needsRebegin("split")).toBe(false);
        expect(manager.beginOcclusion("split", pass as unknown as QueryPassEncoder, record).ok).toBe(true);
        expect(manager.endOcclusion("split", pass as unknown as QueryPassEncoder, record).ok).toBe(true);
        expect(pass.calls.map((call) => call.name)).toEqual([
            "beginOcclusionQuery", "beginOcclusionQuery", "endOcclusionQuery",
        ]);
    });

    test("closes a BEGIN-only pass without exposing its partial result and retries on the next interval", async () => {
        class CheckedPass extends FakePassEncoder {
            open = false;
            beginOcclusionQuery(index: number): void {
                if (this.open) throw new Error("query already active");
                this.open = true;
                super.beginOcclusionQuery(index);
            }
            endOcclusionQuery(): void {
                if (!this.open) throw new Error("no active query");
                this.open = false;
                super.endOcclusionQuery();
            }
            end(): void {
                if (this.open) throw new Error("incomplete occlusion query");
                this.calls.push({ name: "endPass" });
            }
        }
        const device = new FakeDevice();
        const { manager, queue } = makeManager(device, new FakeQueue(), 1);
        const record = { type: D3D9_QUERYTYPE_OCCLUSION, begun: true, issued: false, issueSerial: 0 };
        const first = new CheckedPass();
        manager.acquire("pass-boundary", record);
        expect(manager.beginOcclusion("pass-boundary", first).ok).toBe(true);
        manager.closeOcclusionPass(first);
        first.end();
        manager.notifySubmitted(1);
        expect(manager.poll("pass-boundary")).toEqual({
            state: "fallback", reason: "occlusion-interval-pass-split",
        });
        const encoder = new FakeCommandEncoder();
        expect(manager.encodeResolves(encoder as unknown as QueryCommandEncoder, ["pass-boundary"], 1).status)
            .toBe("empty");
        expect(device.buffers).toHaveLength(0);
        expect(manager.getCounters().passSplitFallbacks).toBe(1);
        expect(manager.endOcclusion("pass-boundary", new CheckedPass())).toEqual({
            ok: true, mode: "fallback", reason: "occlusion-interval-pass-split",
        });

        record.issued = true;
        record.issueSerial = 2;
        expect(manager.rearm("pass-boundary", record)).toMatchObject({ mode: "gpu", index: 0 });
        const second = new CheckedPass();
        expect(manager.beginOcclusion("pass-boundary", second).ok).toBe(true);
        expect(manager.endOcclusion("pass-boundary", second).ok).toBe(true);
        manager.closeOcclusionPass(second);
        second.end();
        const batch = manager.encodeResolves(encoder as unknown as QueryCommandEncoder, ["pass-boundary"], 2);
        expect(batch.entries).toHaveLength(1);
        new DataView(device.buffers[1]!.bytes).setBigUint64(0, 42n, true);
        manager.submit(encoder as unknown as QueryCommandEncoder, batch);
        queue.complete();
        await manager.waitForBatch(batch);
        expect(manager.poll("pass-boundary")).toMatchObject({ state: "ready", value: 42n });
        expect([...first.calls, ...second.calls].map(call => call.name)).toEqual([
            "beginOcclusionQuery", "endOcclusionQuery", "endPass",
            "beginOcclusionQuery", "endOcclusionQuery", "endPass",
        ]);
        expect(manager.getCounters().passSplitFallbacks).toBe(1);
    });

    test("does not reuse an in-flight slot and encodes nested occlusion ownership independently", () => {
        const device = new FakeDevice();
        const { manager } = makeManager(device, new FakeQueue(), 1);
        const pass = new FakePassEncoder();
        const outer = { type: D3D9_QUERYTYPE_OCCLUSION, begun: true, issued: false, issueSerial: 2 };
        const inner = { type: D3D9_QUERYTYPE_OCCLUSION, begun: true, issued: false, issueSerial: 2 };
        const outerHandle = manager.acquire("outer", outer);
        const innerHandle = manager.acquire("inner", inner);
        expect(outerHandle.index).toBe(0);
        expect(innerHandle.index).toBe(0);
        expect(device.querySets).toHaveLength(2);
        expect(outerHandle.querySet).not.toBe(innerHandle.querySet);

        expect(manager.beginOcclusion("outer", pass as unknown as QueryPassEncoder, outer)).toEqual({
            ok: true, mode: "gpu", index: 0,
        });
        // The low-level manager records the pass command; query.ts may commit its
        // QueryRecord.issued transition immediately before or after this hook.
        expect(manager.endOcclusion("outer", pass as unknown as QueryPassEncoder, outer)).toEqual({
            ok: true, mode: "gpu", index: 0,
        });
        expect(pass.calls.map((call) => call.name)).toEqual(["beginOcclusionQuery", "endOcclusionQuery"]);
    });

    test("exposes one render-pass occlusion set and demotes only the queries in another pool", () => {
        const device = new FakeDevice();
        const { manager } = makeManager(device, new FakeQueue(), 1);
        const first = { type: D3D9_QUERYTYPE_OCCLUSION, begun: false, issued: true, issueSerial: 1 };
        const second = { type: D3D9_QUERYTYPE_OCCLUSION, begun: false, issued: true, issueSerial: 1 };
        const firstHandle = manager.acquire("pass-first", first);
        const secondHandle = manager.acquire("pass-second", second);
        expect(secondHandle.querySet).not.toBe(firstHandle.querySet);
        expect(manager.getOcclusionQuerySet(["pass-first"])).toBe(firstHandle.querySet!);

        // One pass binds one set: the outlier loses its measurement, the pass does not.
        expect(manager.getOcclusionQuerySet(["pass-first", "pass-second"])).toBe(firstHandle.querySet!);
        expect(manager.poll("pass-first")).toMatchObject({ state: "pending" });
        expect(manager.poll("pass-second")).toEqual({
            state: "fallback", reason: "occlusion-pass-pool-split",
        });
        expect(manager.getCounters().passSplitFallbacks).toBe(1);
    });

    test("validation error scopes retire a non-throwing begin failure", async () => {
        const device = new FakeDevice() as FakeDevice & {
            pushErrorScope: (filter: "validation") => void;
            popErrorScope: () => Promise<{ message?: string } | null>;
        };
        device.pushErrorScope = () => undefined;
        device.popErrorScope = async () => ({ message: "query set is not attached to this pass" });
        const { manager } = makeManager(device);
        const record = { type: D3D9_QUERYTYPE_OCCLUSION, begun: true, issued: false, issueSerial: 1 };
        manager.acquire("scope-failed", record);
        const result = manager.beginOcclusion("scope-failed", new FakePassEncoder() as unknown as QueryPassEncoder, record);
        expect(result).toMatchObject({ ok: true, mode: "gpu" });
        await Promise.resolve();
        expect(manager.poll("scope-failed")).toMatchObject({
            state: "fallback",
            reason: "begin-occlusion-query-failed:query set is not attached to this pass",
        });
    });

    test("a synchronous popErrorScope failure still retires the operation", () => {
        const device = new FakeDevice() as FakeDevice & {
            pushErrorScope: (filter: "validation") => void;
            popErrorScope: () => Promise<{ message?: string } | null>;
        };
        device.pushErrorScope = () => undefined;
        device.popErrorScope = () => { throw new Error("scope stack unavailable"); };
        const { manager } = makeManager(device);
        const record = { type: D3D9_QUERYTYPE_OCCLUSION, begun: true, issued: false, issueSerial: 1 };
        manager.acquire("scope-throws", record);
        expect(manager.beginOcclusion(
            "scope-throws", new FakePassEncoder() as unknown as QueryPassEncoder, record,
        )).toMatchObject({ ok: true, mode: "gpu" });
        expect(manager.poll("scope-throws")).toEqual({
            state: "fallback", reason: "begin-occlusion-query-failed",
        });
    });

    test("resolve validation scopes retire a batch without relying on encoder exceptions", async () => {
        const device = new FakeDevice(["timestamp-query"]) as FakeDevice & {
            pushErrorScope: (filter: "validation") => void;
            popErrorScope: () => Promise<{ message?: string } | null>;
        };
        let scopeCount = 0;
        device.pushErrorScope = () => undefined;
        device.popErrorScope = async () => {
            scopeCount++;
            return scopeCount === 1 ? null : { message: "resolve destination is invalid" };
        };
        const queue = new FakeQueue();
        const { manager } = makeManager(device, queue);
        const encoder = new FakeCommandEncoder();
        const record = { type: D3D9_QUERYTYPE_TIMESTAMP, begun: false, issued: true, issueSerial: 1 };
        manager.acquire("resolve-scope", record);
        expect(manager.writeTimestamp("resolve-scope", encoder as unknown as QueryCommandEncoder, record).ok).toBe(true);
        const batch = manager.encodeResolves(encoder as unknown as QueryCommandEncoder, ["resolve-scope"], 1);
        manager.markSubmitted(batch);
        queue.complete();
        await manager.waitForBatch(batch);
        expect(manager.poll("resolve-scope")).toMatchObject({
            state: "fallback",
            reason: "query-resolve-validation-failed:resolve destination is invalid",
        });
    });

    test("the readback map is issued at submit and is the batch's only GPU fence", async () => {
        const device = new FakeDevice(["timestamp-query"]);
        const queue = new FakeQueue();
        const { manager } = makeManager(device, queue);
        const encoder = new FakeCommandEncoder();
        const record = { type: D3D9_QUERYTYPE_TIMESTAMP, begun: false, issued: true, issueSerial: 1 };
        manager.acquire("fence", record);
        expect(manager.writeTimestamp("fence", encoder as unknown as QueryCommandEncoder, record).ok).toBe(true);
        const batch = manager.encodeResolves(encoder as unknown as QueryCommandEncoder, ["fence"], 1);
        const readback = device.buffers[1]!;
        expect(readback.mapCalls).toBe(0);
        new DataView(readback.bytes).setBigUint64(0, 99n, true);
        manager.markSubmitted(batch);
        expect(readback.mapCalls).toBe(1);
        for (let i = 0; i < 4; i++) await Promise.resolve();
        // Mapped only once the queue finished: the value is not visible before that.
        expect(manager.poll("fence")).toEqual({ state: "pending", submissionSerial: 1 });
        queue.complete();
        await manager.waitForBatch(batch);
        expect(manager.poll("fence")).toEqual({ state: "ready", submissionSerial: 1, value: 99n });
    });

    test("the resolve validation verdict is awaited alongside the map and still discards its values", async () => {
        const device = new FakeDevice(["timestamp-query"]) as FakeDevice & {
            pushErrorScope: (filter: "validation") => void;
            popErrorScope: () => Promise<{ message?: string } | null>;
        };
        const scopes: Array<(value: { message?: string } | null) => void> = [];
        device.pushErrorScope = () => undefined;
        device.popErrorScope = () => new Promise((resolve) => { scopes.push(resolve); });
        const queue = new FakeQueue();
        const { manager } = makeManager(device, queue);
        const encoder = new FakeCommandEncoder();
        const record = { type: D3D9_QUERYTYPE_TIMESTAMP, begun: false, issued: true, issueSerial: 1 };
        manager.acquire("parallel-scope", record);
        expect(manager.writeTimestamp("parallel-scope", encoder as unknown as QueryCommandEncoder, record).ok).toBe(true);
        const batch = manager.encodeResolves(encoder as unknown as QueryCommandEncoder, ["parallel-scope"], 1);
        const readback = device.buffers[1]!;
        new DataView(readback.bytes).setBigUint64(0, 1234n, true);
        manager.markSubmitted(batch);
        // The map does not wait for the verdict.
        expect(readback.mapCalls).toBe(1);
        scopes[0]!(null);
        queue.complete();
        for (let i = 0; i < 6; i++) await Promise.resolve();
        expect(readback.mapped).toBe(true);
        // Mapped, but the verdict is still out: nothing is exposed.
        expect(manager.poll("parallel-scope")).toEqual({ state: "pending", submissionSerial: 1 });
        scopes[1]!({ message: "resolve destination is invalid" });
        await manager.waitForBatch(batch);
        expect(manager.poll("parallel-scope")).toMatchObject({
            state: "fallback",
            reason: "query-resolve-validation-failed:resolve destination is invalid",
        });
        expect(readback.mapped).toBe(false);
        expect(readback.destroyed).toBe(true);
    });

    test("device loss retires query state and exposes a loss reason", async () => {
        let lose!: (info: { reason: string }) => void;
        const lost = new Promise<{ reason: string }>((resolve) => { lose = resolve; });
        const device = new FakeDevice(["timestamp-query"]) as FakeDevice & {
            lost: Promise<{ reason: string }>;
        };
        device.lost = lost;
        const { manager } = makeManager(device);
        const record = { type: D3D9_QUERYTYPE_TIMESTAMP, begun: false, issued: true, issueSerial: 1 };
        manager.acquire("lost", record);
        lose({ reason: "destroyed" });
        await Promise.resolve();
        await Promise.resolve();
        expect(manager.isDeviceLost()).toBe(true);
        expect(manager.getDeviceLossReason()).toBe("device-lost:destroyed");
        expect(manager.poll("lost")).toMatchObject({ state: "fallback", reason: "device-lost:destroyed" });
    });

    test("does not let an old readback reclaim a recycled query id", async () => {
        const device = new FakeDevice();
        const queue = new FakeQueue();
        const { manager } = makeManager(device, queue);
        const oldRecord = { type: D3D9_QUERYTYPE_OCCLUSION, begun: true, issued: true, issueSerial: 3 };
        manager.acquire("recycled", oldRecord);
        const pass = new FakePassEncoder();
        expect(manager.beginOcclusion("recycled", pass as unknown as QueryPassEncoder, oldRecord).ok).toBe(true);
        expect(manager.endOcclusion("recycled", pass as unknown as QueryPassEncoder, oldRecord).ok).toBe(true);
        const encoder = new FakeCommandEncoder();
        const batch = manager.encodeResolves(encoder as unknown as QueryCommandEncoder, ["recycled"], 3);
        expect(batch.status).toBe("encoded");
        manager.release("recycled", oldRecord);

        const replacement = { type: D3D9_QUERYTYPE_OCCLUSION, begun: false, issued: false, issueSerial: 0 };
        expect(manager.acquire("recycled", replacement)).toMatchObject({
            mode: "fallback", reason: "query-id-reused-before-retire",
        });
        queue.complete();
        await manager.waitForBatch(batch);
        expect(manager.poll("recycled")).toEqual({
            state: "fallback", reason: "query-id-reused-before-retire",
        });
    });

    test("rearms an issued query into a fresh generation while its old readback is in flight", async () => {
        const device = new FakeDevice();
        const queue = new FakeQueue();
        const { manager } = makeManager(device, queue, 2);
        const firstRecord = { type: D3D9_QUERYTYPE_OCCLUSION, begun: true, issued: true, issueSerial: 3 };
        const first = manager.acquire("ring-query", firstRecord);
        const pass = new FakePassEncoder();
        expect(manager.beginOcclusion("ring-query", pass as unknown as QueryPassEncoder, firstRecord).ok).toBe(true);
        expect(manager.endOcclusion("ring-query", pass as unknown as QueryPassEncoder, firstRecord).ok).toBe(true);
        const encoder = new FakeCommandEncoder();
        const oldBatch = manager.encodeResolves(encoder as unknown as QueryCommandEncoder, ["ring-query"], 3);
        expect(oldBatch.status).toBe("encoded");
        manager.markSubmitted(oldBatch);

        const secondRecord = { type: D3D9_QUERYTYPE_OCCLUSION, begun: false, issued: false, issueSerial: 4 };
        const second = manager.rearm("ring-query", secondRecord);
        // A fresh SLOT, deliberately in the same pool: one render pass binds one query set.
        expect(second).toMatchObject({ mode: "gpu", index: 1 });
        expect(second!.querySet).toBe(first.querySet);
        expect(device.querySets).toHaveLength(1);
        expect(manager.poll("ring-query")).toEqual({ state: "pending", submissionSerial: 4 });

        queue.complete();
        await manager.waitForBatch(oldBatch);

        // The old batch retires only its own generation. The replacement remains
        // current, and the released slot is available to a different logical query.
        expect(manager.poll("ring-query")).toEqual({ state: "pending", submissionSerial: 4 });
        const thirdRecord = { type: D3D9_QUERYTYPE_OCCLUSION, begun: false, issued: false, issueSerial: 5 };
        const third = manager.acquire("other-query", thirdRecord);
        expect(third).toMatchObject({ mode: "gpu", index: 0 });
        expect(third.querySet).toBe(first.querySet);
    });

    test("reclaim is idempotent: a late scope failure cannot free a slot twice", async () => {
        const device = new FakeDevice() as FakeDevice & {
            pushErrorScope: (filter: "validation") => void;
            popErrorScope: () => Promise<{ message?: string } | null>;
        };
        const pendingScopes: Array<(value: { message?: string } | null) => void> = [];
        device.pushErrorScope = () => undefined;
        device.popErrorScope = () => new Promise((resolve) => { pendingScopes.push(resolve); });
        const { manager } = makeManager(device, new FakeQueue(), 2);
        const record = { type: D3D9_QUERYTYPE_OCCLUSION, begun: true, issued: true, issueSerial: 1 };
        const pass = new FakePassEncoder();
        expect(manager.acquire("late", record).index).toBe(0);
        expect(manager.beginOcclusion("late", pass as unknown as QueryPassEncoder, record).ok).toBe(true);
        expect(manager.endOcclusion("late", pass as unknown as QueryPassEncoder, record).ok).toBe(true);
        const encoder = new FakeCommandEncoder();
        const batch = manager.encodeResolves(encoder as unknown as QueryCommandEncoder, ["late"], 1);
        expect(batch.status).toBe("encoded");

        // Released while encoded: the slot is retired by whoever finishes the batch.
        manager.release("late", record);
        manager.abandon(batch);

        // The begin-scope continuation lands afterwards and reports the failure.
        pendingScopes[0]!({ message: "late validation" });
        await Promise.resolve();
        await Promise.resolve();

        // Two fresh queries must get two distinct slots — one slot was retired, once.
        const first = { type: D3D9_QUERYTYPE_OCCLUSION, begun: true, issued: false, issueSerial: 2 };
        const second = { type: D3D9_QUERYTYPE_OCCLUSION, begun: true, issued: false, issueSerial: 2 };
        const a = manager.acquire("a", first);
        const b = manager.acquire("b", second);
        expect(a.mode).toBe("gpu");
        expect(b.mode).toBe("gpu");
        expect(a.querySet === b.querySet && a.index === b.index).toBe(false);
    });
    test("re-arm applies the same capability gate as acquire once the device is lost", async () => {
        const device = new FakeDevice() as FakeDevice & { lost?: Promise<{ reason?: string }> };
        let lose: (info: { reason?: string }) => void = () => undefined;
        device.lost = new Promise((resolve) => { lose = resolve; });
        const { manager } = makeManager(device);
        const record = { type: D3D9_QUERYTYPE_OCCLUSION, begun: false, issued: true, issueSerial: 1 };
        expect(manager.acquire("lost-rearm", record).mode).toBe("gpu");

        lose({ reason: "destroyed" });
        await device.lost;
        await Promise.resolve();
        expect(manager.isDeviceLost()).toBe(true);

        // A GPU slot handed out past the loss gate can only pend forever.
        const second = { type: D3D9_QUERYTYPE_OCCLUSION, begun: false, issued: false, issueSerial: 2 };
        expect(manager.rearm("lost-rearm", second)).toMatchObject({
            mode: "fallback", reason: "device-lost:destroyed",
        });
        expect(manager.poll("lost-rearm")).toEqual({
            state: "fallback", reason: "device-lost:destroyed",
        });
    });

    test("device loss reaches a generation displaced by a re-arm", async () => {
        const device = new FakeDevice() as FakeDevice & { lost?: Promise<{ reason?: string }> };
        let lose: (info: { reason?: string }) => void = () => undefined;
        device.lost = new Promise((resolve) => { lose = resolve; });
        const queue = new FakeQueue();
        const { manager } = makeManager(device, queue, 2);
        const firstRecord = { type: D3D9_QUERYTYPE_OCCLUSION, begun: true, issued: true, issueSerial: 1 };
        manager.acquire("displaced", firstRecord);
        const pass = new FakePassEncoder();
        expect(manager.beginOcclusion("displaced", pass as unknown as QueryPassEncoder, firstRecord).ok).toBe(true);
        expect(manager.endOcclusion("displaced", pass as unknown as QueryPassEncoder, firstRecord).ok).toBe(true);
        const encoder = new FakeCommandEncoder();
        const batch = manager.encodeResolves(encoder as unknown as QueryCommandEncoder, ["displaced"], 1);
        expect(batch.status).toBe("encoded");
        manager.markSubmitted(batch);

        const secondRecord = { type: D3D9_QUERYTYPE_OCCLUSION, begun: false, issued: false, issueSerial: 2 };
        expect(manager.rearm("displaced", secondRecord)).toMatchObject({ mode: "gpu" });
        const old = (batch.entries[0] as unknown as { state: {
            error?: string; index?: number; pool?: { free: number[] };
        } }).state;
        const oldPool = old.pool!;
        const oldIndex = old.index!;
        expect(oldPool.free).not.toContain(oldIndex);

        lose({ reason: "crash" });
        await device.lost;
        await Promise.resolve();
        // The old generation is no longer in `records`; only the displaced walk reaches it.
        expect(old.error).toBe("device-lost:crash");
        expect(old.index).toBeUndefined();
        expect(oldPool.free.filter((slot) => slot === oldIndex)).toHaveLength(1);
        expect(manager.getCounters().displacedLost).toBe(1);

        // The batch retires afterwards and must not free the same slot a second time.
        queue.complete();
        await manager.waitForBatch(batch);
        expect(oldPool.free.filter((slot) => slot === oldIndex)).toHaveLength(1);
    });

    test("an occlusion result carries the pass scale its interval was measured at", async () => {
        // A GPU occlusion query counts PHYSICAL samples. D3D9's answer is a count in the
        // GUEST's pixels, so the only place that knows the conversion — the pass encode —
        // records it here and poll() must hand it back, or the guest silently reads a
        // count scale² too large under an internal render scale.
        const device = new FakeDevice();
        const queue = new FakeQueue();
        const { manager } = makeManager(device, queue);
        const pass = new FakePassEncoder();
        const encoder = new FakeCommandEncoder();
        const record = { type: D3D9_QUERYTYPE_OCCLUSION, begun: true, issued: true, issueSerial: 1 };
        manager.acquire("scaled", record);
        expect(manager.beginOcclusion("scaled", pass as unknown as QueryPassEncoder, record, 2.5).ok).toBe(true);
        expect(manager.endOcclusion("scaled", pass as unknown as QueryPassEncoder, record).ok).toBe(true);
        const batch = manager.encodeResolves(encoder as unknown as QueryCommandEncoder, ["scaled"], 1);
        const readback = device.buffers[device.buffers.length - 1]!;
        new DataView(readback.bytes).setBigUint64(0, 1000n, true);
        manager.submit(encoder as unknown as QueryCommandEncoder, batch);
        queue.complete();
        await manager.waitForBatch(batch);
        expect(manager.poll("scaled")).toMatchObject({
            state: "ready", value: 1000n, sampleScale: 2.5,
        });
        expect((manager.poll("scaled") as { sampleScaleMixed?: boolean }).sampleScaleMixed).toBeUndefined();
    });

    test("a re-begun interval that spans two pass scales says the count is mixed", () => {
        // One factor over a count accumulated at two scales is an approximation, and the
        // only place that can say so is the record that saw both.
        const device = new FakeDevice();
        const { manager } = makeManager(device);
        const pass = new FakePassEncoder();
        const record = { type: D3D9_QUERYTYPE_OCCLUSION, begun: true, issued: false, issueSerial: 1 };
        manager.acquire("mixed", record);
        expect(manager.beginOcclusion("mixed", pass as unknown as QueryPassEncoder, record, 2).ok).toBe(true);
        manager.notifySubmitted(1); // BEGIN encoded in a buffer submitted before END: re-begin.
        expect(manager.beginOcclusion("mixed", pass as unknown as QueryPassEncoder, record, 1).ok).toBe(true);
        expect(manager.endOcclusion("mixed", pass as unknown as QueryPassEncoder, record).ok).toBe(true);
        expect((manager as unknown as { records: Map<string, { sampleScaleMixed?: boolean; sampleScale?: number }> })
            .records.get("string:mixed")).toMatchObject({ sampleScaleMixed: true, sampleScale: 1 });
    });

    test("a re-arm across a full pool falls back for that one query, not for the pass", () => {
        const device = new FakeDevice();
        const queue = new FakeQueue();
        // Capacity 2: one slot for the query that stays, one for the boundary query.
        const { manager } = makeManager(device, queue, 2);
        const keepRecord = { type: D3D9_QUERYTYPE_OCCLUSION, begun: false, issued: true, issueSerial: 1 };
        const keep = manager.acquire("keep", keepRecord);
        const boundaryRecord = { type: D3D9_QUERYTYPE_OCCLUSION, begun: true, issued: true, issueSerial: 1 };
        const boundary = manager.acquire("boundary", boundaryRecord);
        expect(boundary.querySet).toBe(keep.querySet!);
        expect(device.querySets).toHaveLength(1);

        const pass = new FakePassEncoder();
        expect(manager.beginOcclusion("boundary", pass as unknown as QueryPassEncoder, boundaryRecord).ok).toBe(true);
        expect(manager.endOcclusion("boundary", pass as unknown as QueryPassEncoder, boundaryRecord).ok).toBe(true);
        const encoder = new FakeCommandEncoder();
        const batch = manager.encodeResolves(encoder as unknown as QueryCommandEncoder, ["boundary"], 1);
        manager.markSubmitted(batch);

        // The pool is now full, so a second query set would split the pass in two.
        const rearmed = { type: D3D9_QUERYTYPE_OCCLUSION, begun: false, issued: false, issueSerial: 2 };
        expect(manager.rearm("boundary", rearmed)).toMatchObject({
            mode: "fallback", reason: "query-pool-exhausted-in-pass",
        });
        expect(device.querySets).toHaveLength(1);
        expect(manager.getCounters().poolExhaustedFallbacks).toBe(1);
        expect(manager.getCounters().displacedGenerations).toBe(1);

        // Only the boundary query lost its measurement; the pass keeps its set.
        expect(manager.getOcclusionQuerySet(["keep", "boundary"])).toBe(keep.querySet!);
        expect(manager.poll("keep")).toMatchObject({ state: "pending" });
        expect(manager.getCounters().passSplitFallbacks).toBe(0);
    });
});

/**
 * Split D3D9, render-worker arm: IDirect3DQuery9 answers come back from the worker.
 *
 * The front's query.ts sends each query boundary down the stream and answers GetData from the
 * result table; the worker's SplitQueryHost drives a real D3D9QueryManager. Here the "stream"
 * is an array the test delivers to the host by hand, so arrival order and timing are explicit.
 * Before the fix a worker-mode front completed EVENT on its own present counter and answered
 * OCCLUSION with the viewport-sized CPU fallback, whatever the GPU measured. EVENT then waited
 * for the worker's reply instead, one cross-worker round trip per frame; it now takes the base
 * arm's "submitted" contract at the ship of the batch holding its END.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { ThunkGenerator } from "../../src/worker/core/thunking/thunk-generator";
import { System } from "../../src/worker/core/system";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import {
    captureQueries, createQueryExports, getD3D9QueryLedger, notifyDeviceSubmission, resetD3D9QueryLedger, resetQueryState, restoreQuery,
    settleQueries, tryFastGetData,
} from "../../src/worker/modules/d3d9/query";
import { devices, resetD3D9SharedState } from "../../src/worker/modules/d3d9/shared-state";
import {
    D3D9QueryManager, observeQueryBatchSettled, type QueryManagerDevice, type QueryManagerQueue, type QueryCommandEncoder, type QueryPassEncoder,
} from "../../src/worker/modules/d3d9/query-manager";
import { SplitQueryHost } from "../../src/worker/backends/webgpu/d3d9/split-query-host";
import { SplitQueryResultTable, type SplitQueryChannel } from "../../src/worker/render/split/remote-state";

const D3D_OK = 0;
const S_FALSE = 1;
const D3DERR_NOTAVAILABLE = 0x8876086a;
const D3DERR_INVALIDCALL = 0x8876086c;
const EVENT = 8;
const OCCLUSION = 9;
const VCACHE = 4;
const ISSUE_BEGIN = 2;
const ISSUE_END = 1;
const FLUSH = 1;
const DEVICE = 0x100;
const QUERY_OUT = 0x300;
const QUERY_OUT2 = 0x304;
const DATA_OUT = 0x400;

class FakeBuffer {
    readonly bytes: ArrayBuffer;
    /** The GPU still working on this buffer: its map resolves when this does. */
    hold: Promise<void> | null = null;
    constructor(desc: { size: number }) { this.bytes = new ArrayBuffer(desc.size); }
    mapAsync(): Promise<void> { return this.hold ?? Promise.resolve(); }
    getMappedRange(): ArrayBuffer { return this.bytes; }
    unmap(): void {}
    destroy(): void {}
}

class FakeGpu {
    readonly features = new Set<string>();
    readonly buffers: FakeBuffer[] = [];
    createQuerySet(desc: { count: number }): object { return { count: desc.count, destroy() {} }; }
    createBuffer(desc: { size: number }): FakeBuffer {
        const b = new FakeBuffer(desc);
        this.buffers.push(b);
        return b;
    }
}

const fakeQueue: QueryManagerQueue = { submit: () => undefined, onSubmittedWorkDone: () => Promise.resolve() };
const fakePass: QueryPassEncoder = { beginOcclusionQuery: () => undefined, endOcclusionQuery: () => undefined };
const fakeEncoder = {
    resolveQuerySet: () => undefined, copyBufferToBuffer: () => undefined, finish: () => ({}),
} as unknown as QueryCommandEncoder;

/** The render worker: a twin-side manager, the host, and the frame the host records into. */
class FakeWorker {
    readonly gpu = new FakeGpu();
    readonly manager = new D3D9QueryManager({ device: this.gpu as unknown as QueryManagerDevice, queue: fakeQueue });
    readonly frame: Array<[string, number]> = [];
    /** Submits the host asked for before the frame ended on its own. */
    flushes = 0;
    /** Commands recorded at each of them. */
    readonly flushedFrames: number[] = [0];
    readonly host = new SplitQueryHost({
        getQueryManager: () => this.manager,
        flushQueryCommands: () => {
            const recorded = this.frame.length;
            if (recorded === this.flushedFrames.at(-1)) return;
            this.flushes++;
            this.flushedFrames.push(recorded);
        },
        recordQueryBegin: (q) => { this.frame.push(["begin", q]); },
        recordQueryEnd: (q) => { this.frame.push(["end", q]); },
        recordQueryTimestamp: (q) => { this.frame.push(["timestamp", q]); },
    });

    /** What the executor does at a submit: run the frame's query commands, resolve, submit. */
    async submitFrame(samples: Map<number, bigint>): Promise<void> {
        this.submitFrameNoWait(samples);
        await this.manager.settled();
    }

    /** The same submit, returning while its readback is still in flight. */
    submitFrameNoWait(samples: Map<number, bigint>, hold: Promise<void> | null = null): void {
        const serial = this.manager.allocateSubmissionSerial();
        const ids: number[] = [];
        this.flushedFrames.push(0);
        for (const [op, q] of this.frame.splice(0)) {
            if (op === "begin") this.manager.beginOcclusion(q, fakePass);
            else if (op === "end") { this.manager.endOcclusion(q, fakePass); ids.push(q); }
        }
        const batch = this.manager.encodeResolves(fakeEncoder, ids, serial);
        if (batch.status === "encoded") {
            const view = new DataView(this.gpu.buffers[this.gpu.buffers.length - 1]!.bytes);
            batch.entries.forEach((e, i) => view.setBigUint64(i * 8, samples.get(Number(e.state.id)) ?? 0n, true));
            this.gpu.buffers[this.gpu.buffers.length - 1]!.hold = hold;
            this.manager.markSubmitted(batch);
        } else {
            this.manager.notifySubmitted(serial);
        }
    }
}

let memory: Uint8Array;
let originalProcess: unknown;
let exportsTable: Record<string, any>;
let table: SplitQueryResultTable;
let worker: FakeWorker;
/** Recorded boundaries not yet delivered to the worker. */
let stream: Array<[string, number, number]>;
let ships: number;
/** Batches that left for the worker (every `ship()`, FLUSH-driven or not). */
let shipSerial: number;

function call(name: string, ...args: number[]): number {
    return exportsTable[name]!({ esp: 0 }, memory, args) as number;
}

/** Deliver everything recorded so far to the worker (a ship), without collecting results. */
function ship(): void {
    shipSerial++;
    for (const [op, ptr, arg] of stream.splice(0)) worker.host.apply(op, ptr, arg);
    worker.host.submitEnded();
}

/** The worker posts whatever became answerable; the front's table takes it. */
function deliverResults(): void {
    table.accept(worker.host.collect());
}

function channel(): SplitQueryChannel {
    return {
        timestampSupported: () => false,
        create: (q, type) => { stream.push(["create", q, type]); },
        begin: (q, previous) => { table.forget(previous); stream.push(["begin", q, 0]); },
        end: (q, previous, shipReady) => {
            table.forget(previous);
            const token = shipReady ? table.mint() : table.expect();
            stream.push(["end", q, token]);
            return token;
        },
        flush: (q, token) => { stream.push(["flush", q, token]); ships++; ship(); },
        shipMark: () => shipSerial + 1,
        shipped: (mark) => shipSerial >= mark,
        release: (q, token) => { table.forget(token); stream.push(["release", q, 0]); },
        result: (token) => table.result(token),
        settledWithin: (token, ms) => table.settledWithin(token, ms),
        noteAnswered: () => table.noteAnswered(),
        noteShipReadyAnswered: () => table.noteShipReadyAnswered(),
    };
}

beforeEach(() => {
    const system = System.getInstance();
    originalProcess = system.process;
    memory = new Uint8Array(0x200000);
    let next = 0x1f0000;
    const thunkGenerator = new ThunkGenerator();
    thunkGenerator.setBaseAddress(0x1000);
    const alloc = (size: number) => { const p = next; next += Math.max(16, size); return p; };
    system.process = {
        memory: { alloc, allocAt: () => undefined, allocSystemBlock: alloc, free: () => undefined, freeSystemBlock: () => undefined },
        dispatcher: { registerModule: () => undefined, applyPendingRegistrations: () => undefined },
        thunkGenerator,
        getCurrentMemory: () => memory,
    } as any;
    Mem.bind(() => memory, (address, size) => address >= 0 && address + size <= memory.length);
    resetD3D9SharedState();
    table = new SplitQueryResultTable();
    worker = new FakeWorker();
    stream = [];
    ships = 0;
    shipSerial = 0;
    // A split front: no manager of its own, its queries answered through the channel.
    devices.set(DEVICE, {
        getQueryManager: () => null,
        splitQueries: channel(),
        getViewport: () => ({ width: 64, height: 32 }),
        getDrawCount: () => 0,
        resetSubsystemPerf: () => undefined,
    } as any);
    exportsTable = createQueryExports();
    resetD3D9QueryLedger();
});

afterEach(() => {
    resetD3D9SharedState();
    System.getInstance().process = originalProcess as any;
});

function createQuery(type: number, out = QUERY_OUT): number {
    expect(call("IDirect3DDevice9_CreateQuery", DEVICE, type, out)).toBe(D3D_OK);
    return Mem.readUint32(out)!;
}

describe("split D3D9 query results (render-worker arm)", () => {
    test("EVENT is S_FALSE until the batch holding its END ships, then ready without the worker's reply", () => {
        const q = createQuery(EVENT);
        expect(call("IDirect3DQuery9_Issue", q, ISSUE_END)).toBe(D3D_OK);
        // The front's own present counter does not satisfy it.
        notifyDeviceSubmission(DEVICE);
        notifyDeviceSubmission(DEVICE);
        expect(call("IDirect3DQuery9_GetData", q, DATA_OUT, 4, 0)).toBe(S_FALSE);
        expect(tryFastGetData(q, DATA_OUT, 4, 0)).toBe(S_FALSE);

        ship();
        // No result delivered and no worker submit: the ship alone is the fence.
        for (const [i, poll] of [() => tryFastGetData(q, DATA_OUT, 4, 0), () => call("IDirect3DQuery9_GetData", q, DATA_OUT, 4, 0)].entries()) {
            Mem.writeUint32(DATA_OUT, 0);
            expect(poll()).toBe(D3D_OK);
            expect(Mem.readUint32(DATA_OUT)).toBe(1);
            expect(table.counters.answered).toBe(0);
            expect(table.counters.shipReadyAnswered).toBe(i + 1);
        }
    });

    test("EVENT generations are never awaited and the worker posts no result for them: stale stays 0", async () => {
        const q = createQuery(EVENT);
        for (let i = 0; i < 3; i++) {
            call("IDirect3DQuery9_Issue", q, ISSUE_END);
            expect(call("IDirect3DQuery9_GetData", q, DATA_OUT, 4, FLUSH)).toBe(D3D_OK);
            await worker.submitFrame(new Map());
            const results = worker.host.collect();
            expect(results).toEqual([]);
            table.accept(results);
        }
        expect(worker.host.counters.endsByType[EVENT]).toBe(3);
        expect(table.counters).toMatchObject({ ends: 0, shipReadyEnds: 3, arrived: 0, stale: 0, answered: 0, shipReadyAnswered: 3 });
        expect(table.outstanding()).toBe(0);
    });

    test("a re-issued EVENT waits for the NEXT ship, not the one that carried its previous END", () => {
        const q = createQuery(EVENT);
        call("IDirect3DQuery9_Issue", q, ISSUE_END);
        ship();
        expect(call("IDirect3DQuery9_GetData", q, DATA_OUT, 4, 0)).toBe(D3D_OK);
        call("IDirect3DQuery9_Issue", q, ISSUE_END);
        expect(tryFastGetData(q, DATA_OUT, 4, 0)).toBe(S_FALSE);
        expect(call("IDirect3DQuery9_GetData", q, DATA_OUT, 4, 0)).toBe(S_FALSE);
        ship();
        expect(call("IDirect3DQuery9_GetData", q, DATA_OUT, 4, 0)).toBe(D3D_OK);
    });

    test("OCCLUSION does NOT take ship readiness: shipped but unmeasured is still S_FALSE", async () => {
        const q = createQuery(OCCLUSION);
        call("IDirect3DQuery9_Issue", q, ISSUE_BEGIN);
        call("IDirect3DQuery9_Issue", q, ISSUE_END);
        ship();
        expect(tryFastGetData(q, DATA_OUT, 4, 0)).toBe(S_FALSE);
        expect(await call("IDirect3DQuery9_GetData", q, DATA_OUT, 4, FLUSH)).toBe(S_FALSE);
        await worker.submitFrame(new Map([[q, 55n]]));
        deliverResults();
        expect(call("IDirect3DQuery9_GetData", q, DATA_OUT, 4, 0)).toBe(D3D_OK);
        expect(Mem.readUint32(DATA_OUT)).toBe(55);
    });

    test("a repeated poll of a shipped, unmeasured OCCLUSION sleeps until its result arrives", async () => {
        const q = createQuery(OCCLUSION);
        call("IDirect3DQuery9_Issue", q, ISSUE_BEGIN);
        call("IDirect3DQuery9_Issue", q, ISSUE_END);
        // Nothing to wait for before the END has left: only this thread can send it.
        for (let i = 0; i < 3; i++) expect(tryFastGetData(q, DATA_OUT, 4, 0)).toBe(S_FALSE);
        expect(call("IDirect3DQuery9_GetData", q, DATA_OUT, 4, 0)).toBe(S_FALSE);
        ship();
        expect(tryFastGetData(q, DATA_OUT, 4, 0)).toBe(S_FALSE);
        expect(tryFastGetData(q, DATA_OUT, 4, 0)).toBeNull();
        expect(getD3D9QueryLedger().waits).toBe(0);
        const answer = call("IDirect3DQuery9_GetData", q, DATA_OUT, 4, 0) as unknown as Promise<number>;
        expect(answer).toBeInstanceOf(Promise);
        await worker.submitFrame(new Map([[q, 7n]]));
        deliverResults();
        expect(await answer).toBe(D3D_OK);
        expect(Mem.readUint32(DATA_OUT)).toBe(7);
        expect(getD3D9QueryLedger()).toMatchObject({ waits: 1, pending: 5, ready: 1 });

        // The next generation starts over, and a result that stays away ends the wait with S_FALSE.
        call("IDirect3DQuery9_Issue", q, ISSUE_BEGIN);
        call("IDirect3DQuery9_Issue", q, ISSUE_END);
        ship();
        expect(tryFastGetData(q, DATA_OUT, 4, 0)).toBe(S_FALSE);
        expect(await call("IDirect3DQuery9_GetData", q, DATA_OUT, 4, 0)).toBe(S_FALSE);
        expect(getD3D9QueryLedger().waits).toBe(2);
    });

    test("a query released by another thread ends the wait", async () => {
        const q = createQuery(OCCLUSION);
        call("IDirect3DQuery9_Issue", q, ISSUE_END);
        ship();
        expect(tryFastGetData(q, DATA_OUT, 4, 0)).toBe(S_FALSE);
        const answer = call("IDirect3DQuery9_GetData", q, DATA_OUT, 4, 0) as unknown as Promise<number>;
        call("IDirect3DQuery9_Release", q);
        expect(await answer).toBe(D3DERR_INVALIDCALL);
    });

    test("polling pending OCCLUSION queries once per shipped frame never sleeps, a spin over them does", () => {
        const qs = Array.from({ length: 8 }, (_, i) => createQuery(OCCLUSION, QUERY_OUT + i * 4));
        for (const q of qs) {
            call("IDirect3DQuery9_Issue", q, ISSUE_BEGIN);
            call("IDirect3DQuery9_Issue", q, ISSUE_END);
        }
        const poll = (): Array<number | null> => qs.map((q) => tryFastGetData(q, DATA_OUT, 4, 0));
        for (let frame = 0; frame < 4; frame++) {
            ship();
            expect(poll()).toEqual(Array(8).fill(S_FALSE));
        }
        expect(poll()).toEqual(Array(8).fill(null));
    });

    test("reading a pass of queries with FLUSH ships and submits once", () => {
        const qs = Array.from({ length: 100 }, (_, i) => createQuery(OCCLUSION, QUERY_OUT + i * 4 + 0x200));
        for (const q of qs) {
            call("IDirect3DQuery9_Issue", q, ISSUE_BEGIN);
            call("IDirect3DQuery9_Issue", q, ISSUE_END);
        }
        for (const q of qs) expect(call("IDirect3DQuery9_GetData", q, DATA_OUT, 4, FLUSH)).toBe(S_FALSE);
        expect(ships).toBe(1);
        expect(worker.flushes).toBe(1);
    });

    test("an END that shipped for another reason is submitted too, so a FLUSH finds it on its way", async () => {
        const q = createQuery(OCCLUSION);
        call("IDirect3DQuery9_Issue", q, ISSUE_BEGIN);
        call("IDirect3DQuery9_Issue", q, ISSUE_END);
        ship();
        expect(worker.flushes).toBe(1);
        // With nothing left to send, the fast path answers the FLUSH too.
        expect(tryFastGetData(q, DATA_OUT, 4, FLUSH)).toBe(S_FALSE);
        expect(call("IDirect3DQuery9_GetData", q, DATA_OUT, 4, FLUSH)).toBeInstanceOf(Promise);
        expect(ships).toBe(0);
        await worker.submitFrame(new Map([[q, 3n]]));
        ship();
        expect(worker.flushes).toBe(1);
    });

    test("a query issued again inside one frame has its first interval submitted before the second", () => {
        const q = createQuery(OCCLUSION);
        for (let i = 0; i < 2; i++) {
            call("IDirect3DQuery9_Issue", q, ISSUE_BEGIN);
            call("IDirect3DQuery9_Issue", q, ISSUE_END);
        }
        for (const [op, ptr, arg] of stream.splice(0)) worker.host.apply(op, ptr, arg);
        expect(worker.flushedFrames).toEqual([0, 2]);
    });

    test("on one device the wait ends when the readback lands", async () => {
        devices.set(DEVICE, {
            getQueryManager: () => worker.manager,
            splitQueries: null,
            flushQueryCommands: () => undefined,
            recordQueryBegin: (q: number) => { worker.frame.push(["begin", q]); },
            recordQueryEnd: (q: number) => { worker.frame.push(["end", q]); },
            getViewport: () => ({ width: 64, height: 32 }),
            getDrawCount: () => 0,
            resetSubsystemPerf: () => undefined,
        } as any);
        const q = createQuery(OCCLUSION);
        call("IDirect3DQuery9_Issue", q, ISSUE_BEGIN);
        call("IDirect3DQuery9_Issue", q, ISSUE_END);
        expect(call("IDirect3DQuery9_GetData", q, DATA_OUT, 4, FLUSH)).toBe(S_FALSE);
        let release!: () => void;
        worker.submitFrameNoWait(new Map([[q, 9n]]), new Promise<void>((r) => { release = r; }));
        expect(call("IDirect3DQuery9_GetData", q, DATA_OUT, 4, FLUSH)).toBe(S_FALSE);
        const answer = call("IDirect3DQuery9_GetData", q, DATA_OUT, 4, FLUSH) as unknown as Promise<number>;
        expect(answer).toBeInstanceOf(Promise);
        release();
        expect(await answer).toBe(D3D_OK);
        expect(Mem.readUint32(DATA_OUT)).toBe(9);
    });
    test("FLUSH reaches the device executor without fabricating submission or a result", () => {
        const q = createQuery(OCCLUSION);
        call("IDirect3DQuery9_Issue", q, ISSUE_BEGIN);
        call("IDirect3DQuery9_Issue", q, ISSUE_END);
        expect(call("IDirect3DQuery9_GetData", q, DATA_OUT, 4, FLUSH)).toBe(S_FALSE);
        expect(worker.flushes).toBe(1);
        expect(worker.manager.getSubmittedSerial()).toBe(0);
        expect(worker.host.collect()).toEqual([]);
        expect(worker.frame).toEqual([["begin", q], ["end", q]]);
    });

    test("OCCLUSION answers the count the worker measured, not the CPU viewport fallback", async () => {
        const q = createQuery(OCCLUSION);
        expect(call("IDirect3DQuery9_Issue", q, ISSUE_BEGIN)).toBe(D3D_OK);
        expect(call("IDirect3DQuery9_Issue", q, ISSUE_END)).toBe(D3D_OK);
        ship();
        expect(worker.frame).toEqual([["begin", q], ["end", q]]);
        await worker.submitFrame(new Map([[q, 777n]]));
        expect(call("IDirect3DQuery9_GetData", q, DATA_OUT, 4, 0)).toBe(S_FALSE);
        deliverResults();
        expect(call("IDirect3DQuery9_GetData", q, DATA_OUT, 4, 0)).toBe(D3D_OK);
        expect(Mem.readUint32(DATA_OUT)).toBe(777);
    });

    test("results arriving out of order each answer their own query, and a stale generation answers nobody", async () => {
        const a = createQuery(OCCLUSION, QUERY_OUT);
        const b = createQuery(OCCLUSION, QUERY_OUT2);
        call("IDirect3DQuery9_Issue", a, ISSUE_BEGIN);
        call("IDirect3DQuery9_Issue", a, ISSUE_END);
        call("IDirect3DQuery9_Issue", b, ISSUE_BEGIN);
        call("IDirect3DQuery9_Issue", b, ISSUE_END);
        ship();
        await worker.submitFrame(new Map([[a, 100n], [b, 200n]]));
        const results = worker.host.collect();
        expect(results).toHaveLength(2);
        table.accept([...results].reverse());
        expect(call("IDirect3DQuery9_GetData", b, DATA_OUT, 4, 0)).toBe(D3D_OK);
        expect(Mem.readUint32(DATA_OUT)).toBe(200);
        expect(call("IDirect3DQuery9_GetData", a, DATA_OUT, 4, 0)).toBe(D3D_OK);
        expect(Mem.readUint32(DATA_OUT)).toBe(100);

        // A re-issued query waits for its NEW generation; the old result arriving again is stale.
        call("IDirect3DQuery9_Issue", a, ISSUE_BEGIN);
        call("IDirect3DQuery9_Issue", a, ISSUE_END);
        table.accept(results);
        expect(table.counters.stale).toBe(2);
        expect(call("IDirect3DQuery9_GetData", a, DATA_OUT, 4, 0)).toBe(S_FALSE);
        ship();
        await worker.submitFrame(new Map([[a, 300n]]));
        deliverResults();
        expect(call("IDirect3DQuery9_GetData", a, DATA_OUT, 4, 0)).toBe(D3D_OK);
        expect(Mem.readUint32(DATA_OUT)).toBe(300);
    });

    test("GetData(FLUSH) on an EVENT ships the generation once and answers TRUE on that same call", () => {
        const q = createQuery(EVENT);
        call("IDirect3DQuery9_Issue", q, ISSUE_END);
        expect(call("IDirect3DQuery9_GetData", q, DATA_OUT, 4, FLUSH)).toBe(D3D_OK);
        expect(Mem.readUint32(DATA_OUT)).toBe(1);
        expect(ships).toBe(1);
        // Polled again with FLUSH: nothing new to ship, still ready.
        expect(call("IDirect3DQuery9_GetData", q, DATA_OUT, 4, FLUSH)).toBe(D3D_OK);
        expect(ships).toBe(1);
        expect(worker.host.counters.flushes).toBe(1);
    });

    test("an implicit END (GetData before Issue) is recorded and ready once it ships", () => {
        const q = createQuery(EVENT);
        expect(call("IDirect3DQuery9_GetData", q, DATA_OUT, 4, 0)).toBe(S_FALSE);
        expect(stream.map(([op]) => op)).toContain("end");
        ship();
        expect(call("IDirect3DQuery9_GetData", q, DATA_OUT, 4, 0)).toBe(D3D_OK);
    });

    test("a worker manager with no query set answers NOTAVAILABLE, never a synthesized count", async () => {
        worker.gpu.createQuerySet = () => { throw new Error("no occlusion query sets"); };
        const q = createQuery(OCCLUSION);
        call("IDirect3DQuery9_Issue", q, ISSUE_BEGIN);
        call("IDirect3DQuery9_Issue", q, ISSUE_END);
        ship();
        await worker.submitFrame(new Map());
        deliverResults();
        expect(call("IDirect3DQuery9_GetData", q, DATA_OUT, 4, 0)).toBe(D3DERR_NOTAVAILABLE);
    });

    test("a settled readback batch is delivered while a later-finishing batch is still in flight", async () => {
        // The render worker's channel: every settled batch posts what collect() reports.
        const posted: Array<ReturnType<SplitQueryHost["collect"]>> = [];
        const stop = observeQueryBatchSettled(() => {
            const results = worker.host.collect();
            if (results.length) posted.push(results);
        });
        try {
            const a = createQuery(OCCLUSION, QUERY_OUT);
            const b = createQuery(OCCLUSION, QUERY_OUT2);
            call("IDirect3DQuery9_Issue", a, ISSUE_BEGIN);
            call("IDirect3DQuery9_Issue", a, ISSUE_END);
            ship();
            let releaseA!: () => void;
            worker.submitFrameNoWait(new Map([[a, 11n]]), new Promise<void>((r) => { releaseA = r; }));
            call("IDirect3DQuery9_Issue", b, ISSUE_BEGIN);
            call("IDirect3DQuery9_Issue", b, ISSUE_END);
            ship();
            worker.submitFrameNoWait(new Map([[b, 22n]]));
            for (let i = 0; i < 8 && posted.length === 0; i++) await Promise.resolve();

            expect(worker.manager.hasInflight()).toBe(true);
            expect(posted).toHaveLength(1);
            for (const r of posted) table.accept(r);
            expect(call("IDirect3DQuery9_GetData", b, DATA_OUT, 4, 0)).toBe(D3D_OK);
            expect(Mem.readUint32(DATA_OUT)).toBe(22);
            expect(call("IDirect3DQuery9_GetData", a, DATA_OUT, 4, 0)).toBe(S_FALSE);

            releaseA();
            await worker.manager.settled();
            expect(posted).toHaveLength(2);
            table.accept(posted[1]!);
            expect(call("IDirect3DQuery9_GetData", a, DATA_OUT, 4, 0)).toBe(D3D_OK);
            expect(Mem.readUint32(DATA_OUT)).toBe(11);
            // Each generation crossed once, and the retire-time collect has nothing left to send.
            expect(worker.host.collect()).toEqual([]);
            expect(table.counters).toMatchObject({ arrived: 2, stale: 0, answered: 2 });
        } finally {
            stop();
        }
    });

    test("a save waits for the worker's count, and a load answers with it and not the worker", async () => {
        const q = createQuery(OCCLUSION);
        call("IDirect3DQuery9_Issue", q, ISSUE_BEGIN);
        call("IDirect3DQuery9_Issue", q, ISSUE_END);
        ship();
        expect(() => captureQueries()).toThrow("was issued and the GPU has not returned its result");
        const settling = settleQueries(1000);
        await worker.submitFrame(new Map([[q, 37n]]));
        deliverResults();
        await settling;
        const saved = captureQueries();
        expect(saved).toMatchObject([{ ptr: q, issued: true, measurement: { value: "37", sampleScaleMixed: false } }]);
        resetQueryState();
        restoreQuery(saved[0]!);
        expect(tryFastGetData(q, DATA_OUT, 4, FLUSH)).toBeNull();
        expect(call("IDirect3DQuery9_GetData", q, DATA_OUT, 4, FLUSH)).toBe(D3D_OK);
        expect(Mem.readUint32(DATA_OUT)).toBe(37);
        expect(captureQueries()).toEqual(saved);
        call("IDirect3DQuery9_Issue", q, ISSUE_BEGIN);
        call("IDirect3DQuery9_Issue", q, ISSUE_END);
        expect(call("IDirect3DQuery9_GetData", q, DATA_OUT, 4, 0)).toBe(S_FALSE);
    });

    test("a save gives up on a result that does not arrive", async () => {
        const q = createQuery(OCCLUSION);
        call("IDirect3DQuery9_Issue", q, ISSUE_END);
        await settleQueries(5);
        expect(() => captureQueries()).toThrow("was issued and the GPU has not returned its result");
    });

    test("static information queries fence nothing and never reach the worker", () => {
        const q = createQuery(VCACHE);
        call("IDirect3DQuery9_Issue", q, ISSUE_END);
        expect(call("IDirect3DQuery9_GetData", q, DATA_OUT, 16, 0)).toBe(D3D_OK);
        expect(stream).toEqual([]);
    });
});

describe("split query result table", () => {
    test("a result is final, and an unknown token is counted stale", () => {
        const t = new SplitQueryResultTable();
        const a = t.expect();
        expect(t.result(a)).toBeUndefined();
        t.accept([{ token: a, state: "ready", value: 5n }]);
        t.accept([{ token: a, state: "ready", value: 9n }, { token: 999, state: "ready" }]);
        expect(t.result(a)?.value).toBe(5n);
        expect(t.counters.arrived).toBe(1);
        expect(t.counters.stale).toBe(2);
        t.forget(a);
        expect(t.result(a)).toBeUndefined();
    });
});

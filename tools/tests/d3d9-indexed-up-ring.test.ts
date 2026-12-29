/**
 * DrawIndexedPrimitiveUP and IDirect3DQuery9::Issue on the write-buffer ring. Unreal Engine 3
 * draws a box per object that way, between two Issues, to ask whether the object is visible.
 *
 *  - The trampoline, EXECUTED as translated x86, copies the indices and vertices of exactly the
 *    calls it documents and hands every other one to the OUT trap with nothing written. The drain
 *    handler then gives the device the same draw, read from whatever buffer holds the entry.
 *  - Issue runs its ordinary handler on the front, at its place among the ring entries.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { BottleShipMachine } from "../../src/worker/wwt/machine";
import { WwtCompiler } from "../../src/worker/wwt/translator";
import { WwtCpu } from "../../src/worker/wwt/cpu";
import { installWwtHypercall } from "../../src/worker/wwt/hypercall";
import { writeIndexedUpDrawCaptureTrampoline } from "../../src/worker/modules/d3d9/capture-trampolines";
import { WBUF_ARG_UP_DRAW, wbufEntryStride } from "../../src/worker/core/thunking/wbuf-format";
import { registerFastPathD3D9Functions } from "../../src/worker/modules/d3d9/fast-path";
import { devices } from "../../src/worker/modules/d3d9/shared-state";
import { apiCensus } from "../../src/worker/core/diagnostics/api-census";
import { System } from "../../src/worker/core/system";
import { runGuest } from "./helpers/run-guest";

type RingHandler = (mem8: Uint8Array, mem32: Uint32Array, ptr: number) => void;

const asset = (path: string) => Bun.file(new URL(`../../public/${path}`, import.meta.url)).arrayBuffer();
const DEVICE = 0x5f005000;
const INDEX16 = 101, INDEX32 = 102;
const LINES = 2, LINE_STRIP = 3, TRIANGLES = 4, TRIANGLE_STRIP = 5, TRIANGLE_FAN = 6;

/** The ring registrations of one pass, minus the process-wide guest refcount stubs. */
function ringRegistrations(): Map<string, { handler: RingHandler; rest: unknown[] }> {
    const found = new Map<string, { handler: RingHandler; rest: unknown[] }>();
    registerFastPathD3D9Functions(new Proxy({} as Record<string, unknown>, {
        get: (_t, prop) => {
            if (typeof prop !== "string" || prop.includes("Guest")) return undefined;
            if (prop === "registerUpDrawWriteBufferFunction" || prop === "registerWriteBufferFunction") {
                return (_dll: string, name: string, ...rest: unknown[]) => {
                    found.set(name, { handler: rest.find((r) => typeof r === "function") as RingHandler, rest });
                };
            }
            return () => undefined;
        },
    }) as never);
    return found;
}

const sys = System.getInstance() as unknown as { process: unknown };
const processBefore = sys.process;
afterEach(() => { sys.process = processBefore; devices.delete(DEVICE); });

describe("the DrawIndexedPrimitiveUP trampoline, executed", () => {
    const CTRL = 0x30000, RING = 0x30100, CAPACITY = 0x12000, FID = 0x1234;
    const INDICES = 0x50000, VERTICES = 0x60000, STACK = 0x90000, DONE = 0x21000;

    for (const preserveFlags of [false, true]) {
        test(`captures what fits and traps the rest (pushfd frame: ${preserveFlags})`, async () => {
            const ramSize = 4 << 20;
            const machine = new BottleShipMachine(await WwtCompiler.fromBytes(await asset("wwt-provider/wwt_abi11.wasm"), "fast"), ramSize);
            await machine.init();
            const flags = globalThis as { __stubsPreserveEflags?: boolean };
            const flagsBefore = flags.__stubsPreserveEflags;
            flags.__stubsPreserveEflags = preserveFlags;
            try {
                const state = machine.nativeAlloc(4096, 4096);
                const hypercall = await installWwtHypercall(machine, ramSize, state, {
                    hypercall: await asset("wwt-hypercall.wasm"), d3d9Arena: await asset("wwt-d3d9-arena.wasm"),
                });
                const core = new WwtCpu(machine, ramSize, hypercall, state);
                const mem = core.mem8 as Uint8Array;
                const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
                const words = new Uint32Array(mem.buffer, mem.byteOffset, mem.byteLength >>> 2);
                const u32 = (a: number) => view.getUint32(a, true);
                const put = (a: number, v: number) => view.setUint32(a, v >>> 0, true);

                let bump = 0x20000;
                const tramp = writeIndexedUpDrawCaptureTrampoline(
                    { alloc: (n: number) => { const a = bump; bump += (n + 15) & ~15; return a; } },
                    () => mem, CTRL, RING, CAPACITY).trampAddr;
                mem.set([0xba, 0x34, 0x12, 0, 0, 0xef], DONE);        // mov edx,0x1234; out dx,eax
                for (let i = 0; i < 0x8000; i++) mem[INDICES + i] = (i * 7 + 1) & 0xff;
                for (let i = 0; i < 0x20000; i++) mem[VERTICES + i] = (i * 13 + (i >>> 8) + 3) & 0xff;

                const traps: number[] = [];
                let answer = -1;
                core.io.register_write(0xb077, null, undefined, undefined, (v: number) => { traps.push(v >>> 0); });
                core.io.register_write(0x1234, null, undefined, undefined, (v: number) => { answer = v >>> 0; core.requestYield(); });
                core.enterProtectedMode({ eip: DONE, esp: STACK, gdtBase: 0, idtBase: 0 });

                const call = (args: number[], head: number) => {
                    traps.length = 0; answer = -1;
                    put(CTRL, head);
                    mem.fill(0xee, RING + head, RING + CAPACITY + 0x200);
                    put(STACK, DONE);
                    args.forEach((a, i) => put(STACK + 4 + i * 4, a));
                    core.reg32.set([FID, 0x0c0c0c0c, 0x0d0d0d0d, 0x0b0b0b0b, STACK, 0x0e0e0e0e, 0x51515151, 0xd1d1d1d1 | 0]);
                    core.instruction_pointer[0] = tramp;
                    runGuest(core, () => answer >= 0);
                    expect(answer).not.toBe(-1);
                    // stdcall: nine arguments popped, callee-saved registers intact.
                    expect(core.reg32[4]! >>> 0).toBe(STACK + 40);
                    expect([core.reg32[3], core.reg32[5], core.reg32[6], core.reg32[7]].map((r) => r! >>> 0))
                        .toEqual([0x0b0b0b0b, 0x0e0e0e0e, 0x51515151, 0xd1d1d1d1]);
                };

                const ring = ringRegistrations().get("IDirect3DDevice9_DrawIndexedPrimitiveUP")!;
                expect(ring.rest.at(-1)).toBe(true);
                const drawn: unknown[][] = [];
                devices.set(DEVICE, { drawIndexedPrimitiveUP: (...a: unknown[]) => { drawn.push(a); return 0; } } as never);
                // The machine keeps the last page of RAM unmapped.
                const GUARD = ramSize - core.guestLayoutTailGuard;

                for (const [type, primitives, indexCount, vertices, format, stride, head, pIndices, pVertices] of [
                    [TRIANGLES, 12, 36, 8, INDEX16, 12, 0, INDICES, VERTICES],       // Unreal's box
                    [TRIANGLES, 12, 36, 8, INDEX32, 12, 64, INDICES, VERTICES],
                    [TRIANGLES, 1, 3, 3, INDEX16, 16, 8, INDICES, VERTICES],         // odd: padded to a dword
                    [TRIANGLES, 1, 3, 3, INDEX32, 16, 8, INDICES, VERTICES],
                    [TRIANGLE_STRIP, 3, 5, 5, INDEX16, 512, 0, INDICES + 2, VERTICES + 1],
                    [TRIANGLE_FAN, 2, 4, 4, INDEX16, 4, 0, INDICES, VERTICES],
                    [LINES, 4, 8, 1, INDEX16, 24, 0, INDICES, VERTICES],
                    [LINE_STRIP, 4, 5, 5, INDEX32, 24, 0, INDICES, VERTICES],
                    [TRIANGLES, 1, 3, 3, INDEX16, 12, CAPACITY - 24 - 8 - 8 - 36, INDICES, VERTICES],
                    [LINES, 6, 12, 5461 - 3, INDEX16, 12, 0, INDICES, VERTICES],     // 8 + 24 + 65496: under 64 KiB
                    [TRIANGLES, 2, 6, 4, INDEX16, 12, 0, GUARD - 12, GUARD - 48],
                ] as const) {
                    const what = { type, primitives, format, stride, head };
                    const indexBytes = indexCount * (format === INDEX32 ? 4 : 2), padded = (indexBytes + 3) & ~3;
                    const byteCount = 8 + padded + vertices * stride;
                    call([DEVICE, type, 0, vertices, primitives, pIndices, format, pVertices, stride], head);
                    expect({ ...what, traps, answer, head: u32(CTRL) }).toEqual({ ...what, traps: [], answer: 0, head: head + 24 + byteCount });
                    expect(Array.from({ length: 8 }, (_, i) => u32(RING + head + i * 4)))
                        .toEqual([FID, DEVICE, type, primitives, stride, byteCount, vertices, format]);
                    if (padded !== indexBytes) expect(view.getUint16(RING + head + 32 + indexBytes, true)).toBe(0);
                    expect(u32(RING + head + 24 + byteCount)).toBe(0xeeeeeeee);
                    // The drain and the split twin step over the entry by the same rule.
                    expect(wbufEntryStride(words, RING, head, WBUF_ARG_UP_DRAW)).toBe(24 + byteCount);

                    // Drained from a copy of the entry, the device gets the guest's own draw.
                    const at = 32, copy = new Uint8Array(at + 24 + byteCount);
                    copy.set(mem.subarray(RING + head, RING + head + 24 + byteCount), at);
                    drawn.length = 0;
                    ring.handler(copy, new Uint32Array(copy.buffer), at + 4);
                    expect(drawn.length).toBe(1);
                    const [t, min, n, count, idx, is32, vtx, st, from] = drawn[0] as
                        [number, number, number, number, number, boolean, number, number, { index: Uint8Array; vertex: Uint8Array }];
                    expect([t, min, n, count, is32, st]).toEqual([type, 0, vertices, primitives, format === INDEX32, stride]);
                    expect(from.index === copy && from.vertex === copy).toBe(true);
                    expect(Buffer.compare(from.index.subarray(idx, idx + indexBytes), mem.subarray(pIndices, pIndices + indexBytes))).toBe(0);
                    expect(Buffer.compare(from.vertex.subarray(vtx, vtx + n * st), mem.subarray(pVertices, pVertices + n * st))).toBe(0);
                }

                const box = [DEVICE, TRIANGLES, 0, 8, 12, INDICES, INDEX16, VERTICES, 12];
                const but = (changes: Record<number, number>) => box.map((v, i) => changes[i] ?? v);
                for (const [why, args, head] of [
                    ["point list", but({ 1: 1 }), 0],
                    ["unknown primitive type", but({ 1: 7 }), 0],
                    ["first vertex is not 0", but({ 2: 1 }), 0],
                    ["no vertices", but({ 3: 0 }), 0],
                    ["too many vertices", but({ 3: 0x10000, 8: 4 }), 0],
                    ["vertex bytes that wrap", but({ 3: 0x80000001, 8: 4 }), 0],
                    ["no primitives", but({ 4: 0 }), 0],
                    ["too many primitives", but({ 4: 0x4001 }), 0],
                    ["an index count that wraps", but({ 4: 0x55555556 }), 0],
                    ["null indices", but({ 5: 0 }), 0],
                    ["indices past RAM", but({ 5: ramSize }), 0],
                    ["indices end past RAM", but({ 5: ramSize - 68 }), 0],
                    ["indices at the top of the address space", but({ 5: 0xfffffffc }), 0],
                    ["unknown index format", but({ 6: 100 }), 0],
                    ["null vertices", but({ 7: 0 }), 0],
                    ["vertices past RAM", but({ 7: ramSize }), 0],
                    ["vertices end past RAM", but({ 7: ramSize - 92 }), 0],
                    ["vertices at the top of the address space", but({ 7: 0xfffffffc }), 0],
                    ["no stride", but({ 8: 0 }), 0],
                    ["stride of no whole dwords", but({ 8: 14 }), 0],
                    ["stride too large", but({ 8: 516 }), 0],
                    ["more than 64 KiB", but({ 1: LINES, 4: 6, 3: 5461 - 2 }), 0],
                    ["ring full", box, CAPACITY - (24 + 8 + 72 + 96) + 4],
                ] as Array<[string, number[], number]>) {
                    call(args, head);
                    expect({ why, traps, head: u32(CTRL), entry: u32(RING + head) })
                        .toEqual({ why, traps: [FID], head, entry: 0xeeeeeeee });
                }
            } finally {
                flags.__stubsPreserveEflags = flagsBefore;
                machine.dispose();
            }
        });
    }
});

describe("IDirect3DQuery9::Issue on the ring", () => {
    test("runs the ordinary handler on the front, with the entry's own arguments", () => {
        const issue = ringRegistrations().get("IDirect3DQuery9_Issue")!;
        expect(issue.rest.filter((r) => typeof r !== "function")).toEqual([2, true, 0, { barrier: true, readsGuest: true }]);
        const calls: number[][] = [], failures: unknown[][] = [];
        let hr = 0;
        sys.process = { getModule: () => ({ exports: { IDirect3DQuery9_Issue: (_c: unknown, _m: unknown, args: number[]) => { calls.push([...args]); return hr; } } }) };
        const record = apiCensus.recordFailure;
        apiCensus.recordFailure = ((...a: unknown[]) => { failures.push(a); }) as never;
        try {
            const entry = new Uint32Array([9, 0x5f00a000, 2, 9, 0x5f00a000, 1]);
            const bytes = new Uint8Array(entry.buffer);
            issue.handler(bytes, entry, 4);
            issue.handler(bytes, entry, 16);
            expect(calls).toEqual([[0x5f00a000, 2], [0x5f00a000, 1]]);
            expect(failures).toEqual([]);
            // The caller was told D3D_OK long ago; a refusal is still named.
            hr = 0x8876086a | 0;
            issue.handler(bytes, entry, 16);
            expect(failures).toEqual([["d3d9:IDirect3DQuery9_Issue", hr, 0]]);
        } finally {
            apiCensus.recordFailure = record;
        }
    });
});
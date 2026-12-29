/**
 * The D3D9 calls an engine makes per pass and per material that are not plain setters.
 *
 *  - Set{Vertex,Pixel}ShaderConstant{I,B} ride the write-buffer ring. The trampoline, EXECUTED as
 *    translated x86, captures exactly the ranges the handler always accepts and hands every other
 *    call to the OUT trap with nothing written; the drain handler gives the device the captured
 *    registers, from whatever buffer holds the entry.
 *  - SetRenderTarget, SetDepthStencilSurface, Clear, Issue and the rest answer on the fast tier
 *    with their ordinary handler, so its arguments, its HRESULT and its failure record are the same.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { BottleShipMachine } from "../../src/worker/wwt/machine";
import { WwtCompiler } from "../../src/worker/wwt/translator";
import { WwtCpu } from "../../src/worker/wwt/cpu";
import { installWwtHypercall } from "../../src/worker/wwt/hypercall";
import { writeCountedCaptureTrampoline } from "../../src/worker/modules/d3d9/capture-trampolines";
import { WBUF_ARG_UP_DRAW, wbufEntryStride } from "../../src/worker/core/thunking/wbuf-format";
import { registerFastPathD3D9Functions } from "../../src/worker/modules/d3d9/fast-path";
import { createDeviceExports } from "../../src/worker/modules/d3d9/device";
import { createQueryExports } from "../../src/worker/modules/d3d9/query";
import { createStateExports } from "../../src/worker/modules/d3d9/state";
import { devices } from "../../src/worker/modules/d3d9/shared-state";
import { apiCensus } from "../../src/worker/core/diagnostics/api-census";
import { System } from "../../src/worker/core/system";
import { runGuest } from "./helpers/run-guest";

const asset = (path: string) => Bun.file(new URL(`../../public/${path}`, import.meta.url)).arrayBuffer();
const D3DERR_INVALIDCALL = 0x8876086c;
const DEVICE = 0x5f004000;

describe("the counted-capture trampoline, executed", () => {
    const CTRL = 0x30000, RING = 0x30100, CAPACITY = 0x400, FID = 0x1234;
    const DATA = 0x32000, STACK = 0x40000, DONE = 0x21000, LIMIT = 16;

    for (const preserveFlags of [false, true]) for (const unitDwords of [1, 4] as const) {
        test(`captures what fits and traps the rest (units of ${unitDwords}, pushfd frame: ${preserveFlags})`, async () => {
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
                const u32 = (a: number) => view.getUint32(a, true);
                const put = (a: number, v: number) => view.setUint32(a, v >>> 0, true);

                let bump = 0x20000;
                const tramp = writeCountedCaptureTrampoline(
                    { alloc: (n: number) => { const a = bump; bump += (n + 15) & ~15; return a; } },
                    () => mem, CTRL, RING, CAPACITY, { unitDwords, limit: LIMIT }).trampAddr;
                mem.set([0xba, 0x34, 0x12, 0, 0, 0xef], DONE);        // mov edx,0x1234; out dx,eax
                const word = (i: number) => 0xa0000000 + i;
                for (let i = 0; i < 80; i++) put(DATA + i * 4, word(i));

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
                    // stdcall: four arguments popped, callee-saved registers intact.
                    expect(core.reg32[4]! >>> 0).toBe(STACK + 20);
                    expect([core.reg32[3], core.reg32[5], core.reg32[6], core.reg32[7]].map((r) => r! >>> 0))
                        .toEqual([0x0b0b0b0b, 0x0e0e0e0e, 0x51515151, 0xd1d1d1d1]);
                };
                const stride = (count: number) => 24 + count * unitDwords * 4;
                // The machine keeps the last page of RAM unmapped.
                const GUARD = ramSize - core.guestLayoutTailGuard;

                for (const [start, count, pData, head] of [
                    [0, 1, DATA, 0], [3, 2, DATA + 4, 48], [LIMIT - 1, 1, DATA, 0], [0, LIMIT, DATA, 0],
                    [0, LIMIT, DATA, CAPACITY - stride(LIMIT)], [1, LIMIT - 1, DATA, 8], [0, 1, GUARD - unitDwords * 4, 0],
                ] as const) {
                    if (pData > DATA + 4) for (let i = 0; i < unitDwords; i++) put(pData + i * 4, word(i));
                    call([DEVICE, start, pData, count], head);
                    expect({ traps, answer, head: u32(CTRL) }).toEqual({ traps: [], answer: 0, head: head + stride(count) });
                    expect(Array.from({ length: 6 }, (_, i) => u32(RING + head + i * 4)))
                        .toEqual([FID, DEVICE, start, pData, count, count * unitDwords * 4]);
                    const first = pData === DATA + 4 ? 1 : 0;
                    expect(Array.from({ length: count * unitDwords }, (_, i) => u32(RING + head + 24 + i * 4)))
                        .toEqual(Array.from({ length: count * unitDwords }, (_, i) => word(first + i)));
                    expect(u32(RING + head + stride(count))).toBe(0xeeeeeeee);
                    // The drain and the split twin step over the entry by the same rule.
                    expect(wbufEntryStride(new Uint32Array(mem.buffer, mem.byteOffset, mem.byteLength >>> 2), RING, head, WBUF_ARG_UP_DRAW))
                        .toBe(stride(count));
                }

                for (const [why, args, head] of [
                    ["count 0", [DEVICE, 0, DATA, 0], 0],
                    ["count past the bank", [DEVICE, 0, DATA, LIMIT + 1], 0],
                    ["range past the bank", [DEVICE, LIMIT - 1, DATA, 2], 0],
                    ["start past the bank", [DEVICE, LIMIT, DATA, 1], 0],
                    ["negative start", [DEVICE, 0xffffffff, DATA, 1], 0],
                    ["negative count", [DEVICE, 0, DATA, 0xffffffff], 0],
                    ["null data", [DEVICE, 0, 0, 1], 0],
                    ["data past RAM", [DEVICE, 0, ramSize, 1], 0],
                    ["data ends past RAM", [DEVICE, 0, ramSize - unitDwords * 4, 2], 0],
                    ["data at the top of the address space", [DEVICE, 0, 0xfffffffc, 1], 0],
                    ["ring full", [DEVICE, 0, DATA, 1], CAPACITY - stride(1) + 4],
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

type RingHandler = (mem8: Uint8Array, mem32: Uint32Array, ptr: number) => void;
type FastPath = (esp: number, view: DataView, mem: Uint8Array) => number | null;

/** What one registration pass gives a dispatcher, minus the process-wide guest refcount stubs. */
function registrations() {
    const counted = new Map<string, { spec: unknown; handler: RingHandler }>();
    const fast = new Map<string, FastPath>();
    const trivial = new Map<string, boolean>();
    registerFastPathD3D9Functions(new Proxy({} as Record<string, unknown>, {
        get: (_t, prop) => {
            if (typeof prop !== "string" || prop.includes("Guest")) return undefined;
            if (prop === "registerCountedCaptureWriteBufferFunction") {
                return (_dll: string, name: string, spec: unknown, handler: RingHandler) => counted.set(name, { spec, handler });
            }
            if (prop === "registerFastPath") {
                return (_dll: string, name: string, impl: FastPath, opts?: { trivial?: boolean }) => {
                    fast.set(name, impl);
                    trivial.set(name, !!opts?.trivial);
                };
            }
            return () => undefined;
        },
    }) as never);
    return { counted, fast, trivial };
}

const sys = System.getInstance() as unknown as { process: unknown };
const processBefore = sys.process;
afterEach(() => { sys.process = processBefore; devices.delete(DEVICE); });

describe("integer and boolean constants on the ring", () => {
    test("the device gets the captured registers, read from the copy that holds the entry", () => {
        const { counted } = registrations();
        const calls: unknown[] = [];
        devices.set(DEVICE, new Proxy({}, {
            get: (_t, method) => (start: number, data: Int32Array) => { calls.push([method, start, Array.from(data)]); return 0; },
        }) as never);
        expect([...counted].map(([name, r]) => [name, r.spec])).toEqual([
            ["IDirect3DDevice9_SetVertexShaderConstantI", { unitDwords: 4, limit: 16 }],
            ["IDirect3DDevice9_SetVertexShaderConstantB", { unitDwords: 1, limit: 16 }],
            ["IDirect3DDevice9_SetPixelShaderConstantI", { unitDwords: 4, limit: 16 }],
            ["IDirect3DDevice9_SetPixelShaderConstantB", { unitDwords: 1, limit: 16 }],
        ]);
        // [this][start][pData][count][byteCount][payload], at an offset inside a larger copy.
        const at = 64;
        const buffer = new ArrayBuffer(256);
        const u32 = new Uint32Array(buffer, 16);
        for (const [name, count, words] of [
            ["SetVertexShaderConstantI", 2, [1, -2, 3, 4, 5, 6, 7, 8]], ["SetVertexShaderConstantB", 3, [1, 0, 7]],
            ["SetPixelShaderConstantI", 1, [9, 10, 11, -12]], ["SetPixelShaderConstantB", 1, [1]],
        ] as Array<[string, number, number[]]>) {
            u32.fill(0xeeeeeeee);
            u32.set([DEVICE, 5, 0xdead, count, words.length * 4, ...words].map((w) => w >>> 0), at / 4);
            counted.get(`IDirect3DDevice9_${name}`)!.handler(new Uint8Array(buffer, 16), u32, at);
            const method = name[0]!.toLowerCase() + name.slice(1) + "FromArray";
            expect(calls.pop()).toEqual([method, 5, words]);
        }
        expect(calls).toEqual([]);
    });
});

describe("calls answered on the fast tier by their ordinary handler", () => {
    const ORDINARY: Array<[name: string, argCount: number, trivial: boolean]> = [
        ["IDirect3DDevice9_SetRenderTarget", 3, true], ["IDirect3DDevice9_SetDepthStencilSurface", 2, true],
        ["IDirect3DDevice9_Clear", 7, false],
        ["IDirect3DDevice9_SetVertexShaderConstantI", 4, true], ["IDirect3DDevice9_SetVertexShaderConstantB", 4, true],
        ["IDirect3DDevice9_SetPixelShaderConstantI", 4, true], ["IDirect3DDevice9_SetPixelShaderConstantB", 4, true],
        ["IDirect3DDevice9_TestCooperativeLevel", 1, true], ["IDirect3DQuery9_Issue", 2, true],
    ];
    const ESP = 0x100;
    const mem = new Uint8Array(0x1000);
    const view = new DataView(mem.buffer);

    test("same arguments, same answer, and a failure is on record with its caller", () => {
        const { fast, trivial } = registrations();
        for (const [name, argCount, isTrivial] of ORDINARY) {
            const seen: number[][] = [];
            let hr = 0;
            sys.process = { getModule: (dll: string) => dll === "d3d9"
                ? { exports: { [name]: (_ctx: unknown, m: Uint8Array, args: number[]) => { expect(m).toBe(mem); seen.push([...args]); return hr; } } }
                : undefined };
            const args = Array.from({ length: argCount }, (_, i) => (0xf0000000 + i * 3) >>> 0);
            [0x00401234, ...args, 0xbad].forEach((w, i) => view.setUint32(ESP + i * 4, w, true));
            apiCensus.clear();
            expect(fast.get(name)!(ESP, view, mem)).toBe(0);
            expect(apiCensus.failureList()).toEqual([]);
            hr = D3DERR_INVALIDCALL;
            expect(fast.get(name)!(ESP, view, mem)).toBe(D3DERR_INVALIDCALL);
            expect(apiCensus.failureList()).toMatchObject([{ name: `d3d9:${name}`, hr: D3DERR_INVALIDCALL, count: 1, firstCaller: 0x00401234 }]);
            expect(seen).toEqual([args, args]);
            expect(trivial.get(name)).toBe(isTrivial);
        }
        apiCensus.clear();
    });

    test("without a loaded d3d9 the call goes on to the slow path", () => {
        const { fast } = registrations();
        sys.process = { getModule: () => undefined };
        for (const [name] of ORDINARY) expect(fast.get(name)!(ESP, view, mem)).toBeNull();
    });

    test("every such handler is synchronous", () => {
        const exports = { ...createDeviceExports(), ...createStateExports(), ...createQueryExports() } as Record<string, () => unknown>;
        for (const [name] of ORDINARY) {
            expect({ name, kind: exports[name]?.constructor.name }).toEqual({ name, kind: "Function" });
        }
    });
});
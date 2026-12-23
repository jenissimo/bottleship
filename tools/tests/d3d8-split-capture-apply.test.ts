/**
 * Front capture / twin apply (D3D8-PROFILE-DRAFT.md section 6, R6). The front captures what a
 * call left in guest memory; a render twin with its own arena writes those bytes into its
 * storage and runs the same call. The twin must end up where a single device ("both") does:
 * the same upload ranges, the same decoded texels and content version, the same vertex bytes
 * handed to the executor — without ever reading guest memory.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { System } from "../../src/worker/core/system";
import { D3D8DeviceAdapter } from "../../src/worker/backends/webgpu/d3d8/d3d8-device-adapter";
import { D3D8TwinArena } from "../../src/worker/backends/webgpu/d3d8/d3d8-twin-arena";
import type { BitmapTextureSurface } from "../../src/worker/modules/ddraw/com-objects";

const D3DFMT_A8R8G8B8 = 21;
const FVF_XYZ_DIFFUSE = 0x042;
const TRILIST = 4;
const VB = 0x900, TEX = 0xa00;

let mem: Uint8Array, next: number, guestReads: number;
let systemSpy: { mockRestore(): void } | null = null;

beforeEach(() => {
    mem = new Uint8Array(0x20000); next = 0x1000; guestReads = 0;
    systemSpy = spyOn(System, "getInstance").mockReturnValue({
        process: {
            getCurrentMemory: () => { guestReads++; return mem; },
            memory: { alloc: (n: number) => { const p = next; next += (n + 15) & ~15; return p; }, free() {} },
        },
    } as unknown as System);
});
afterEach(() => { systemSpy?.mockRestore(); });

interface Seen { addr: number; count: number; stride: number; bytes: number[] }

function adapter(role: "both" | "front" | "render", seen: Seen[] = []): D3D8DeviceAdapter {
    const executor = {
        setFfpFilterVocabulary() {}, setBytesSource() {}, flush() {}, canUseDirectVertexInput: () => false,
        drawPrimitive(_rt: unknown, _pt: number, _fvf: number, addr: number, count: number, view: Uint8Array,
            ..._rest: unknown[]) {
            const stride = _rest[8] as number;
            seen.push({ addr, count, stride, bytes: Array.from(view.subarray(addr, addr + count * stride)) });
        },
    };
    const a = new D3D8DeviceAdapter(executor as never, 32, 32);
    a.role = role;
    if (role === "render") a.useTwinArena(new D3D8TwinArena(4096));
    return a;
}

/** The same storage-returning call on the front and on the twin, which adopts the front's answer. */
function both<T>(front: D3D8DeviceAdapter, twin: D3D8DeviceAdapter, call: (a: D3D8DeviceAdapter) => T): [T, T] {
    const answer = call(front);
    twin.splitFrontResult = answer;
    try { return [answer, call(twin)]; } finally { twin.splitFrontResult = undefined; }
}

describe("D3D8 front capture / twin apply", () => {
    test("a VB Unlock: the twin's storage and upload range match a single device's", () => {
        const front = adapter("front"), ref = adapter("both"), twin = adapter("render");
        const [frontPtr, twinAnswer] = both(front, twin, (a) => a.allocateResourceStorage(256));
        expect(twinAnswer).toBe(frontPtr);
        const refPtr = ref.allocateResourceStorage(256);
        front.registerVertexBuffer(VB, frontPtr, 256, FVF_XYZ_DIFFUSE, 8, 0);
        twin.registerVertexBuffer(VB, frontPtr, 256, FVF_XYZ_DIFFUSE, 8, 0);
        ref.registerVertexBuffer(VB, refPtr, 256, FVF_XYZ_DIFFUSE, 8, 0);
        const twinStorage = twin.vbData.get(VB)!.guestPtr;
        expect(twinStorage).not.toBe(frontPtr);

        for (const a of [front, ref, twin]) { a.markBufferDirty("vb", VB, 0, 0, 256); a.unlockGeometryBuffer("vb", VB); }
        for (const a of [front, ref, twin]) a.markBufferDirty("vb", VB, 16, 64, 256);
        for (let i = 0; i < 64; i++) { mem[frontPtr + 16 + i] = i + 1; mem[refPtr + 16 + i] = i + 1; }
        expect(front.openGeometryWriteLocks).toBe(1);
        const captured = front.captureLockedGeometry("vb", VB)!;
        expect(captured.start).toBe(16);
        expect(captured.bytes.length).toBe(64);

        guestReads = 0;
        twin.unlockGeometryBufferBytes("vb", VB, captured.start, captured.bytes.slice());
        expect(guestReads).toBe(0);
        front.unlockGeometryBuffer("vb", VB);
        ref.unlockGeometryBuffer("vb", VB);
        expect(front.openGeometryWriteLocks).toBe(0);
        expect(front.captureLockedGeometry("vb", VB)).toBeNull();

        const arena = (twin as unknown as { bytes: D3D8TwinArena }).bytes.view();
        expect(Array.from(arena.subarray(twinStorage, twinStorage + 256))).toEqual(Array.from(mem.subarray(refPtr, refPtr + 256)));
        const dirty = (a: D3D8DeviceAdapter) => (a as unknown as { vbDirty: Map<number, unknown> }).vbDirty.get(VB);
        expect(dirty(twin)).toEqual(dirty(ref));
    });

    for (const kind of ["vb", "ib"] as const) {
        test(`the first ${kind} fill takes the whole buffer, later locks their own range`, () => {
            const front = adapter("front"), twin = adapter("render");
            const [ptr] = both(front, twin, (a) => a.allocateResourceStorage(256));
            for (const a of [front, twin]) {
                if (kind === "vb") a.registerVertexBuffer(VB, ptr, 256, FVF_XYZ_DIFFUSE, 8, 1);
                else a.registerIndexBuffer(VB, ptr, 256, 101, 8, 1);
            }
            const storage = (kind === "vb" ? twin.vbData : twin.ibData).get(VB)!.guestPtr;
            const twinBytes = () => Array.from((twin as unknown as { bytes: D3D8TwinArena }).bytes.view().subarray(storage, storage + 256));
            /** Lock(offset, size), the guest's writes, Unlock; returns what crossed to the twin. */
            const fill = (offset: number, size: number, write: () => void) => {
                for (const a of [front, twin]) a.markBufferDirty(kind, VB, offset, size, 256);
                write();
                const { start, bytes } = front.captureLockedGeometry(kind, VB)!;
                twin.unlockGeometryBufferBytes(kind, VB, start, bytes.slice());
                front.unlockGeometryBuffer(kind, VB);
                return [start, bytes.length];
            };

            expect(fill(32, 8, () => { for (let i = 0; i < 256; i++) mem[ptr + i] = (i * 5 + 1) & 0xff; })).toEqual([0, 256]);
            expect(twinBytes()).toEqual(Array.from(mem.subarray(ptr, ptr + 256)));
            expect(fill(40, 8, () => mem.fill(0xee, ptr + 40, ptr + 48))).toEqual([40, 8]);
            expect(twinBytes()).toEqual(Array.from(mem.subarray(ptr, ptr + 256)));
        });
    }

    test("a texture Unlock: the twin decodes the same texels into the same content version", () => {
        const front = adapter("front"), ref = adapter("both"), twin = adapter("render");
        const desc = { width: 4, height: 4, format: D3DFMT_A8R8G8B8, renderTarget: false };
        const [frontPtr] = both(front, twin, (a) => a.allocateResourceStorage(64));
        const refPtr = ref.allocateResourceStorage(64);
        front.registerTexture(TEX, desc, frontPtr);
        const twinTex = twin.registerTexture(TEX, desc, frontPtr) as BitmapTextureSurface;
        const refTex = ref.registerTexture(TEX, desc, refPtr) as BitmapTextureSurface;
        for (let i = 0; i < 64; i++) { mem[frontPtr + i] = (i * 7) & 0xff; mem[refPtr + i] = (i * 7) & 0xff; }

        ref.noteTextureCpuWrite(TEX);
        const level = front.captureSurfaceBytes(TEX)!.slice();
        guestReads = 0;
        twin.unlockTextureBytes(TEX, level);
        expect(guestReads).toBe(0);
        expect(Array.from(twinTex.rgbaScratch)).toEqual(Array.from(refTex.rgbaScratch));
        expect(twinTex.contentVersion).toBe(refTex.contentVersion);
        expect(twinTex.gpuNeedsUpload).toBe(true);
        expect(twin.copyTextureShadow(TEX)).toEqual(mem.slice(refPtr, refPtr + 64));
    });

    test("DrawPrimitiveUP: the executor sees the same vertex bytes from the twin's arena", () => {
        const refSeen: Seen[] = [], twinSeen: Seen[] = [];
        const front = adapter("front"), ref = adapter("both", refSeen), twin = adapter("render", twinSeen);
        for (const a of [front, ref, twin]) a.setFVF(FVF_XYZ_DIFFUSE);
        const data = 0x8000;
        for (let i = 0; i < 48; i++) mem[data + i] = 0x40 + i;
        expect(ref.drawPrimitiveUP(TRILIST, 1, data, 16)).toBe(0);
        const vertices = front.captureUpVertexBytes(TRILIST, 1, data, 16).slice();
        expect(vertices.length).toBe(48);
        guestReads = 0;
        expect(twin.drawPrimitiveUPBytes(TRILIST, 1, 16, vertices)).toBe(0);
        expect(guestReads).toBe(0);
        expect(twinSeen.map((s) => s.bytes)).toEqual(refSeen.map((s) => s.bytes));
        expect(twinSeen[0]!.addr).not.toBe(data);
    });
});

describe("D3D8TwinArena", () => {
    test("aligned, never 0, reused by size class and kept across growth", () => {
        const arena = new D3D8TwinArena(64);
        const a = arena.alloc(10), b = arena.alloc(100);
        expect(a).toBeGreaterThan(0);
        expect(a % 16).toBe(0);
        expect(b % 16).toBe(0);
        arena.write(a, Uint8Array.of(1, 2, 3));
        const c = arena.alloc(1 << 16);
        expect(Array.from(arena.view().subarray(a, a + 3))).toEqual([1, 2, 3]);
        arena.release(b);
        expect(arena.alloc(100)).toBe(b);
        expect(c).toBeGreaterThan(b);
        expect(arena.isGuestMemory).toBe(false);
    });
});

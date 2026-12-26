/**
 * Every d3d8 ring handler reads only its own entry — the condition for listing 'd3d8' in
 * WBUF_TRANSPORT_SAFE_MODULES. A split stream replays ring entries out of a TRANSPORT COPY:
 * a buffer that is not guest memory, with `ptr` an offset into it. A handler that read guest
 * memory, a neighbouring entry or anything past its own words would drive the render twin
 * with the wrong values while the front looked right. The exception is an entry registered as a
 * guest reader (buffer Unlock): the front records it and its ring bytes are never copied.
 */
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { registerFastPathD3D8Functions } from "../../src/worker/modules/d3d8/fast-path";
import { beginD3D8SplitReplay, devices, endD3D8SplitReplay, resourceToDevice } from "../../src/worker/modules/d3d8/shared-state";
import { System } from "../../src/worker/core/system";

type RingHandler = (mem8: Uint8Array, mem32: Uint32Array, ptr: number) => void;
interface Ring { name: string; argc: number; payloadWords: number; readsGuest?: boolean; handler: RingHandler }

const DEVICE = 0x5d001000;
const AT = 256;

function ringHandlers(): Ring[] {
    const rings: Ring[] = [];
    const dispatcher = new Proxy({} as Record<string, unknown>, {
        get: (_t, prop) => {
            if (prop === "registerWriteBufferFunction") {
                return (_dll: string, name: string, argc: number, handler: RingHandler, _stdcall?: boolean, _mask?: number, opts?: { readsGuest?: boolean }) =>
                    rings.push({ name, argc, payloadWords: 0, readsGuest: opts?.readsGuest, handler });
            }
            if (prop === "registerMappedLockWriteBufferFunction") {
                return (_dll: string, name: string, handler: RingHandler) => rings.push({ name, argc: 5, payloadWords: 0, handler });
            }
            if (prop === "registerStructCaptureWriteBufferFunction") {
                return (_dll: string, name: string, argc: number, _ptrArg: number, words: number, handler: RingHandler) =>
                    rings.push({ name, argc, payloadWords: words, handler });
            }
            return typeof prop === "string" && prop.startsWith("register") ? () => undefined : undefined;
        },
    });
    registerFastPathD3D8Functions(dispatcher as never);
    return rings;
}

/** A device that records what each handler asked of it. */
function recorder(log: unknown[][]) {
    const buffers = new Map([[DEVICE, { size: 0x1000 }]]);
    return new Proxy({ recordingStateBlock: false, vbData: buffers, ibData: buffers } as Record<string, unknown>, {
        get: (t, prop) => prop in t ? t[prop as string] : (...args: unknown[]) => {
            log.push([String(prop), ...args.map((a) => ArrayBuffer.isView(a) ? Array.from(a as Float32Array) : a)]);
            return 0;
        },
    });
}

/** One entry at AT in a copy whose other words are `poison`. */
function copyWith(ring: Ring, poison: number): { u8: Uint8Array; u32: Uint32Array } {
    const u32 = new Uint32Array(1024).fill(poison);
    u32[AT >> 2] = DEVICE;
    for (let i = 1; i < ring.argc; i++) u32[(AT >> 2) + i] = 0x100 + i;
    for (let i = 0; i < ring.payloadWords; i++) u32[(AT >> 2) + ring.argc + i] = 0x3f800000 + i;
    return { u8: new Uint8Array(u32.buffer), u32 };
}

let systemSpy: { mockRestore(): void } | null = null;
beforeEach(() => {
    systemSpy = spyOn(System, "getInstance").mockReturnValue({
        process: { getCurrentMemory: () => { throw new Error("a ring handler read guest memory"); } },
    } as unknown as System);
});
afterEach(() => { devices.delete(DEVICE); resourceToDevice.delete(DEVICE); systemSpy?.mockRestore(); });

test("only the buffer Unlock entries are registered as guest readers", () => {
    expect(ringHandlers().filter((r) => r.readsGuest).map((r) => r.name).sort()).toEqual([
        "IDirect3DIndexBuffer8_Unlock", "IDirect3DVertexBuffer8_Unlock",
    ]);
});

test("every other d3d8 ring handler reads its own entry from the copy it is handed, and nothing else", () => {
    const rings = ringHandlers().filter((r) => !r.readsGuest);
    expect(rings.map((r) => r.name).sort()).toEqual([
        "IDirect3DDevice8_DrawIndexedPrimitive", "IDirect3DDevice8_DrawPrimitive", "IDirect3DDevice8_LightEnable",
        "IDirect3DDevice8_SetClipPlane", "IDirect3DDevice8_SetIndices", "IDirect3DDevice8_SetLight",
        "IDirect3DDevice8_SetMaterial", "IDirect3DDevice8_SetRenderState", "IDirect3DDevice8_SetStreamSource",
        "IDirect3DDevice8_SetTexture", "IDirect3DDevice8_SetTextureStageState", "IDirect3DDevice8_SetTransform",
        "IDirect3DIndexBuffer8_Lock", "IDirect3DVertexBuffer8_Lock",
    ]);
    for (const ring of rings) {
        const runs = [0xdeadbeef, 0x01234567].map((poison) => {
            const log: unknown[][] = [];
            devices.set(DEVICE, recorder(log) as never);
            resourceToDevice.set(DEVICE, recorder(log) as never);
            const { u8, u32 } = copyWith(ring, poison);
            ring.handler(u8, u32, AT);
            return log;
        });
        expect(runs[0]!.length).toBe(1);
        expect(runs[1]).toEqual(runs[0]!);
        const first = runs[0]![0]![1];
        if (ring.name.endsWith("_Lock")) {
            // Words 1, 2 and 4 of the entry; word 3 is the guest's out-pointer.
            expect(runs[0]![0]).toEqual(["markBufferDirty", ring.name.includes("Vertex") ? "vb" : "ib", DEVICE, 0x101, 0x102, 0x1000, 0x104]);
        } else if (ring.argc === 2 && ring.payloadWords > 0) {
            // The struct pointer is the only argument: what crosses is the payload, never the
            // pointer word (0x101), and the payload's first float is 0x3f800000 = 1.0.
            expect((first as { diffuse: { r: number } }).diffuse.r).toBe(1);
        } else {
            // The first argument a handler forwards is the entry's first word after the device.
            expect(typeof first === "number" ? first >>> 0 : first).toBe(0x101);
        }
    }
});

test("an entry naming a device the registry does not resolve is a no-op", () => {
    for (const ring of ringHandlers()) {
        const { u8, u32 } = copyWith(ring, 0);
        expect(() => ring.handler(u8, u32, AT)).not.toThrow();
    }
});

test("during a split replay the registry answers with the render twin, or with nothing", () => {
    const twin = { name: "twin" };
    const front = { name: "front", renderTwin: twin };
    const unsplit = { name: "unsplit", renderTwin: null };
    devices.set(DEVICE, front as never);
    devices.set(DEVICE + 0x100, unsplit as never);
    try {
        expect(devices.get(DEVICE)).toBe(front as never);
        beginD3D8SplitReplay();
        try {
            expect(devices.get(DEVICE)).toBe(twin as never);
            expect(devices.get(DEVICE + 0x100)).toBeUndefined();
        } finally {
            endD3D8SplitReplay();
        }
        expect(devices.get(DEVICE + 0x100)).toBe(unsplit as never);
    } finally {
        devices.delete(DEVICE + 0x100);
    }
});
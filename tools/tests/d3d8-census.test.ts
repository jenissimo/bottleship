/**
 * The D3D8 census counts at the boundary where the three dispatch routes (slow thunk,
 * FastPath, WBUF drain) converge, so each counter below is driven through every route that
 * reaches it — a counter wired on one route only would read as "the guest did less".
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { System } from "../../src/worker/core/system";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { D3D8DeviceAdapter } from "../../src/worker/backends/webgpu/d3d8/d3d8-device-adapter";
import { guestMemoryBytes } from "../../src/worker/core/memory/guest-bytes";
import { createResourcesExports } from "../../src/worker/modules/d3d8/resources";
import { registerFastPathD3D8Functions } from "../../src/worker/modules/d3d8/fast-path";
import { createStateExports } from "../../src/worker/modules/d3d8/state";
import { KeyedStateBlockRecorder } from "../../src/worker/backends/webgpu/shared/state-block-recorder";
import { d3d8EntryKey, type D3D8StateBlockEntry } from "../../src/worker/backends/webgpu/d3d8/d3d8-state-block";
import { createComObject, devices, forgetComObject, resourceToDevice } from "../../src/worker/modules/d3d8/shared-state";
import { checkDrawSource } from "../../src/worker/backends/webgpu/d3d8/d3d8-source-check";
import {
    d3d8Census, noteD3D8BufferLock, resetD3D8Census, snapshotD3D8Census,
} from "../../src/worker/modules/d3d8/census";

const D3DLOCK_READONLY = 0x10;
const D3DLOCK_NOOVERWRITE = 0x1000;
const D3DLOCK_DISCARD = 0x2000;
const DEVICE = 0xabc;

const api = { ...createResourcesExports(), ...createStateExports() };
let oldProcess: unknown, oldMem: any, mem: Uint8Array, adapter: any, created: number[], next: number;
let fast: Map<string, Function>, wbuf: Map<string, Function>;

beforeEach(() => {
    resetD3D8Census();
    oldProcess = System.getInstance().process; oldMem = (Mem as any).memoryGetter;
    mem = new Uint8Array(0x20000); Mem.bind(() => mem); created = []; next = 0x1000;
    System.getInstance().process = {
        getCurrentMemory: () => mem,
        memory: {
            allocSystemBlock: (size: number) => { const p = next; next += size; return p; },
            freeSystemBlock: () => {}, free: () => {},
        },
    } as never;
    adapter = Object.assign(Object.create(D3D8DeviceAdapter.prototype), {
        vbData: new Map(), ibData: new Map(), vbGpuBuffers: new Map(), ibGpuBuffers: new Map(),
        vbDirty: new Map(), ibDirty: new Map(), streamSources: [{ vb: 0, stride: 16 }],
        stateBlockRecorder: new KeyedStateBlockRecorder<D3D8StateBlockEntry>(d3d8EntryKey),
        stateBlocks: new Map(), nextStateBlockToken: 1,
        indexIB: 0, baseVertexIndex: 0, submitProgrammablePending: () => {}, bytes: guestMemoryBytes,
    });
    devices.set(DEVICE, adapter);
    fast = new Map(); wbuf = new Map();
    registerFastPathD3D8Functions({
        registerFastPath: (_dll: string, name: string, fn: Function) => fast.set(name, fn),
        registerWriteBufferFunction: (_dll: string, name: string, _argc: number, fn: Function) => wbuf.set(name, fn),
        registerMappedLockWriteBufferFunction: (_dll: string, name: string, fn: Function) => wbuf.set(name, fn),
    } as never);
});

afterEach(() => {
    devices.delete(DEVICE);
    for (const p of created) { resourceToDevice.delete(p); forgetComObject(p); }
    System.getInstance().process = oldProcess as never; Mem.bind(oldMem);
    resetD3D8Census();
});

function vertexBuffer(): number {
    const p = createComObject(0x10000); created.push(p);
    resourceToDevice.set(p, adapter);
    adapter.vbData.set(p, { guestPtr: 0x18000, size: 256 });
    return p;
}

/** Lay a stdcall frame at 0x200 (return address at 0x1fc) for a FastPath handler. */
function fastCall(name: string, args: number[]): number | null {
    args.forEach((a, i) => Mem.writeUint32(0x200 + i * 4, a));
    return fast.get(name)!(0x1fc, new DataView(mem.buffer), mem);
}

/** Lay a ring entry's arguments at 0x400 for a drain handler. */
function ringCall(name: string, args: number[]): void {
    args.forEach((a, i) => Mem.writeUint32(0x400 + i * 4, a));
    wbuf.get(name)!(mem, new Uint32Array(mem.buffer), 0x400);
}

test("reset zeroes every counter and a snapshot does not alias the live counters", () => {
    noteD3D8BufferLock(false, D3DLOCK_DISCARD | D3DLOCK_NOOVERWRITE);
    noteD3D8BufferLock(true, D3DLOCK_READONLY);
    const snap = snapshotD3D8Census();
    expect(snap).toMatchObject({ vbLocks: 1, ibLocks: 1, bufLockDiscard: 1, bufLockNoOverwrite: 1, bufLockReadOnly: 1 });
    resetD3D8Census();
    expect(Object.values(d3d8Census).every((v) => v === 0)).toBe(true);
    expect(snap.vbLocks).toBe(1);
});

test("VB Lock/Unlock count on all three routes, with the written range", () => {
    const vb = vertexBuffer();
    expect(api.IDirect3DVertexBuffer8_Lock!({} as never, mem, [vb, 0, 64, 0x300, D3DLOCK_DISCARD])).toBe(0);
    expect(api.IDirect3DVertexBuffer8_Unlock!({} as never, mem, [vb])).toBe(0);
    expect(fastCall("IDirect3DVertexBuffer8_Lock", [vb, 64, 32, 0x304, D3DLOCK_NOOVERWRITE])).toBe(0);
    expect(fastCall("IDirect3DVertexBuffer8_Unlock", [vb])).toBe(0);
    ringCall("IDirect3DVertexBuffer8_Lock", [vb, 96, 0, 0x304, D3DLOCK_NOOVERWRITE]);
    ringCall("IDirect3DVertexBuffer8_Unlock", [vb]);
    // A read-only lock is a lock, but writes nothing an Unlock payload would carry.
    expect(fastCall("IDirect3DVertexBuffer8_Lock", [vb, 0, 0, 0x308, D3DLOCK_READONLY])).toBe(0);
    expect(snapshotD3D8Census()).toMatchObject({
        vbLocks: 4, vbUnlocks: 3, vbLockWriteBytes: 64 + 32 + (256 - 96),
        bufLockDiscard: 1, bufLockNoOverwrite: 2, bufLockReadOnly: 1,
    });
});

test("a setter counts once per applied call on all three dispatch routes", () => {
    const vb = vertexBuffer();
    expect(api.IDirect3DDevice8_SetStreamSource!({} as never, mem, [DEVICE, 0, vb, 16])).toBe(0);
    expect(fastCall("IDirect3DDevice8_SetStreamSource", [DEVICE, 0, 0, 16])).toBe(0);
    [DEVICE, 0, vb, 16].forEach((a, i) => Mem.writeUint32(0x400 + i * 4, a));
    wbuf.get("IDirect3DDevice8_SetStreamSource")!(mem, new Uint32Array(mem.buffer), 0x400);
    expect(d3d8Census.setStreamSource).toBe(3);
    adapter.setStreamSource(0, 0, 16);
});

test("source check flags VB bytes that changed outside Lock/Unlock, once per write", () => {
    const flags = globalThis as { __d3d8SourceCheck?: boolean };
    flags.__d3d8SourceCheck = true;
    try {
        const vb = vertexBuffer();
        const data = adapter.vbData.get(vb);
        const draw = () => checkDrawSource(data, 0, 64, false, false, mem);
        draw();                                                   // baseline
        expect(api.IDirect3DVertexBuffer8_Lock!({} as never, mem, [vb, 0, 32, 0x300, 0])).toBe(0);
        mem[data.guestPtr + 4] = 0x55;                            // inside the locked range
        expect(api.IDirect3DVertexBuffer8_Unlock!({} as never, mem, [vb])).toBe(0);
        draw();
        expect(d3d8Census.sourceChangedVb).toBe(0);
        mem[data.guestPtr + 40] = 0x66;                           // after Unlock, outside any lock
        draw(); draw();
        expect(d3d8Census).toMatchObject({ sourceCheckRanges: 4, sourceChangedVb: 1, sourceChangedBytes: 1 });
        checkDrawSource(data, 0, 64, false, true, mem);
        expect(d3d8Census.sourceDrawsWhileLocked).toBe(1);
    } finally {
        delete flags.__d3d8SourceCheck;
    }
});

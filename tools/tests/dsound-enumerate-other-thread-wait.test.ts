import { afterEach, describe, expect, test } from "bun:test";
import { DSound } from "../../src/worker/modules/dsound/dsound";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { System } from "../../src/worker/core/system";

const restore: Array<() => void> = [];
afterEach(() => { while (restore.length) restore.pop()!(); });

function setup(busyThread: number, currentThread: number) {
    const mem = new Uint8Array(1 << 22);
    Mem.bind(() => mem);
    let next = 0x100000;
    const alloc = (n: number) => { const p = next; next += n + 16; return p; };
    const invoked: number[][] = [];
    const callbackManager = {
        saveSuspendedThunkContext() {},
        invokeCallback(_fn: number, args: number[]) { invoked.push(args); return { callbackId: invoked.length }; },
        getPendingCallback() { return null; },
    };
    const process = {
        getCurrentMemory: () => mem,
        memory: { alloc, allocSystemBlock: alloc, allocAt() {}, getSize: () => 0, free() {}, freeSystemBlock() {} },
        dispatcher: {
            registerModule() {}, applyPendingRegistrations() {}, callbackManager,
            hasActiveAsyncThunks: () => true,
            hasActiveAsyncThunkForThread: (t: number | null) => t === busyThread,
        },
        thunkGenerator: {
            generateStubDll(_module: string, methods: { name: string }[]) {
                const baseAddress = alloc(methods.length);
                return { baseAddress, stubCode: new Uint8Array(methods.length).fill(0xB8), exportTable: new Map(methods.map((m, i) => [m.name.toLowerCase(), baseAddress + i])) };
            },
            allocateVTableMemory: alloc,
        },
    };
    const sys = System.getInstance() as any;
    const old = { process: sys.process, scheduler: sys.scheduler, isExiting: sys.isExiting };
    sys.process = process; sys.scheduler = { getCurrentThreadId: () => currentThread }; sys.isExiting = false;
    restore.push(() => { sys.process = old.process; sys.scheduler = old.scheduler; sys.isExiting = old.isExiting; });
    const ds = new DSound();
    (ds as any).startNotificationPump = () => {};
    const g = globalThis as any;
    const oldPost = g.postMessage;
    g.postMessage = () => {};
    try { ds.initialize(process as any); } finally { g.postMessage = oldPost; }
    const enumerate = (name: string) => ((ds.exports as any)[name.toLowerCase()]({}, mem, [0x401000, 0x1234]));
    return { enumerate, invoked };
}

describe("DirectSoundEnumerate while another thread waits in an async thunk", () => {
    test("reports devices when only a different thread is parked", () => {
        const { enumerate, invoked } = setup(7, 1);
        enumerate("DirectSoundEnumerateA");
        expect(invoked.length).toBe(1);
        expect(invoked[0][3]).toBe(0x1234);
    });
    test("stays silent when the calling thread itself has a thunk in flight", () => {
        const { enumerate, invoked } = setup(1, 1);
        expect(enumerate("DirectSoundEnumerateA") >>> 0).toBe(0);
        expect(invoked.length).toBe(0);
    });
    test("capture enumeration follows the same rule", () => {
        const { enumerate, invoked } = setup(7, 1);
        enumerate("DirectSoundCaptureEnumerateA");
        expect(invoked.length).toBe(1);
    });
});

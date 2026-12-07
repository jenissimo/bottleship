import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { comApartments } from "../../src/worker/core/com/apartment";
import { disconnectApartment, hasApartmentCalls, pumpApartmentCalls } from "../../src/worker/core/com/apartment-dispatch";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { writeGuidToMem } from "../../src/worker/core/com/typelib/typelib-types";
import { CallbackManager } from "../../src/worker/core/thunking/callback-manager";
import { ThunkGenerator } from "../../src/worker/core/thunking/thunk-generator";
import type { ThunkImplementation, ThunkResult, X86Context } from "../../src/worker/core/thunking/thunk-dispatcher";
import { System } from "../../src/worker/core/system";
import { HGlobalStreams } from "../../src/worker/modules/ole32-hglobal-stream";
import { InterThreadMarshaling, type MarshaledReference } from "../../src/worker/modules/ole32-interthread-marshaling";

const system = System.getInstance();
const previous = { process: system.process, scheduler: system.scheduler, exiting: system.isExiting };
const memoryBinding = Object.getOwnPropertyDescriptors(Mem);
let apartmentState: ReturnType<typeof comApartments.captureState>;
const unknownIid = "00000000-0000-0000-c000-000000000046";
const eventIid = "fafa35b0-8b72-11d2-90b2-00c04fc2c602";
const iid = 0x20000, out = 0x20100, native = 0x21000, event = 0x21004;
const nativeTable = 0x21100, eventTable = 0x21120, guestQuery = 0x22000, guestRelease = 0x22020, guestEvent = 0x22040;
const caller = 0x22300, pump = 0x22400, stack = 0x3f000;

let mem: Uint8Array;
let cpu: { reg32: Int32Array; instruction_pointer: Int32Array; is_jumping: boolean };
let manager: CallbackManager;
let runtime: InterThreadMarshaling;
let streams: HGlobalStreams<MarshaledReference>;
let currentThread: number;
let modules: Map<string, Record<string, ThunkImplementation>>;

function start(thread: number): X86Context {
    currentThread = thread;
    cpu.reg32[4] = stack;
    Mem.writeUint32(stack, caller);
    return { esp: stack } as X86Context;
}

function finish(callbackId: number, value: number): void {
    const call = manager.getPendingCallback(callbackId)!;
    cpu.reg32[4] = call.espBeforeInvoke! - 4;
    Mem.writeUint32(cpu.reg32[4], value);
    manager.handleCallbackReturn(callbackId);
}

beforeEach(() => {
    apartmentState = comApartments.captureState();
    comApartments.reset();
    mem = new Uint8Array(0x100000);
    Mem.bind(() => mem, (p, n) => p > 0 && p + n <= mem.length);
    cpu = { reg32: new Int32Array(8), instruction_pointer: new Int32Array(1), is_jumping: false };
    const generator = new ThunkGenerator();
    generator.setBaseAddress(0x1000);
    const getDataExportAddress = generator.getDataExportAddress.bind(generator);
    generator.getDataExportAddress = (module, name) =>
        module === "user32" && name === "PeekMessageW" ? pump : getDataExportAddress(module, name);
    manager = new CallbackManager({ cpu }, generator, () => mem);
    manager.initialize({ getRegions: () => ({ callbackStubPoolBase: 0x8000, callbackStubPoolSize: 0x8000 }) } as never);
    let next = 0x50000;
    let global = 0x80000;
    const alloc = (size: number) => {
        const address = next;
        next += (size + 15) & ~15;
        return address;
    };
    modules = new Map();
    system.scheduler = {
        getCurrentThreadId: () => currentThread,
        getThreadStackBounds: () => ({ base: 0x3c000, top: 0x40000 }),
        getThreadStateById: () => ({ state: 1 }),
        wakeMessageWaiters: () => undefined,
        wakeEarlyFromIdleYield: () => undefined,
    } as never;
    system.process = {
        dispatcher: {
            callbackManager: manager, thunkGenerator: generator,
            registerModule: (name: string, handlers: Record<string, ThunkImplementation>) => modules.set(name, handlers),
            applyPendingRegistrations: () => undefined,
        },
        thunkGenerator: generator,
        getCurrentMemory: () => mem,
        addressSpace: { validateRange: (p: number, n: number) => p > 0 && p + n <= mem.length },
        memory: { alloc, allocAt: () => undefined, allocSystemBlock: alloc, free: () => undefined, freeSystemBlock: () => undefined },
        getModule: () => ({ exports: { GlobalAlloc: () => ++global, GlobalFree: () => 0 } }),
        resetGeneration: 1, onReset: () => () => undefined,
    } as never;
    system.isExiting = false;
    streams = new HGlobalStreams(system.process!);
    runtime = new InterThreadMarshaling(system.process!, streams);
    Mem.writeUint32(native, nativeTable);
    Mem.writeUint32(event, eventTable);
    Mem.writeUint32(nativeTable, guestQuery);
    Mem.writeUint32(nativeTable + 8, guestRelease);
    Mem.writeUint32(eventTable + 8, guestRelease);
    Mem.writeUint32(eventTable + 12, guestEvent);
    writeGuidToMem(mem, iid, unknownIid);
});

afterEach(() => {
    manager.reset();
    comApartments.restoreState(apartmentState);
    system.process = previous.process;
    system.scheduler = previous.scheduler;
    system.isExiting = previous.exiting;
    for (const key of ["memoryGetter", "validateRange", "getRegion"]) {
        Object.defineProperty(Mem, key, memoryBinding[key]!);
    }
});

function marshal(): number {
    const result = runtime.marshal(start(1), mem, [iid, native, out]) as ThunkResult;
    const id = result.callbackId!;
    const call = manager.getPendingCallback(id)!;
    expect(call.callbackAddress).toBe(guestQuery);
    expect(call.ownerThreadId).toBe(1);
    Mem.writeUint32(call.args[2], native);
    finish(id, 0);
    expect(cpu.reg32[0]).toBe(0);
    return Mem.readUint32(out)!;
}

test("DirectXEvent calls enter the owning STA and restart its original PeekMessage", async () => {
    comApartments.enter(1, "sta");
    comApartments.enter(2, "sta");
    const stream = marshal();
    expect(streams.owns(stream)).toBe(true);
    expect(runtime.unmarshal(start(2), mem, [stream, iid, out])).toBe(0);
    expect(streams.owns(stream)).toBe(false);
    const proxy = Mem.readUint32(out)!;
    expect(proxy).not.toBe(native);
    const unknown = modules.get("ole32_proxy_iunknown")!;
    const callback = modules.get("ole32_proxy_directxevent")!;

    writeGuidToMem(mem, iid, eventIid);
    const acquiring = unknown.QueryInterface(start(2), mem, [proxy, iid, out]) as Promise<ThunkResult>;
    expect(Mem.readUint32(out)).toBe(0);
    expect(hasApartmentCalls(system.process, 1)).toBe(true);
    expect(hasApartmentCalls(system.process, 2)).toBe(false);

    const qi = pumpApartmentCalls(system.process, 1, start(1), mem, "PeekMessageW", 20)!;
    const query = manager.getPendingCallback(qi.callbackId!)!;
    expect(query.ownerThreadId).toBe(1);
    expect(query.callbackAddress).toBe(guestQuery);
    expect(query.args[0]).toBe(native);
    Mem.writeUint32(query.args[2], event);
    finish(qi.callbackId!, 0);
    expect(cpu.reg32[4]).toBe(stack);
    expect(Mem.readUint32(stack)).toBe(caller);
    const reentry = cpu.instruction_pointer[0];
    expect(mem[reentry]).toBe(0xe9);
    expect(reentry + 5 + new DataView(mem.buffer).getInt32(reentry + 1, true)).toBe(pump);

    start(2);
    const acquired = await acquiring;
    expect(acquired.resumeOnOwner!({ mem, esp: stack, returnAddr: caller })).toBe(0);
    const eventProxy = Mem.readUint32(out)!;
    expect(eventProxy).not.toBe(event);

    const pending = callback.DXCallback(start(2), mem, [eventProxy, 0xfffff93f]);
    const dispatch = pumpApartmentCalls(system.process, 1, start(1), mem, "PeekMessageW", 20)!;
    const invocation = manager.getPendingCallback(dispatch.callbackId!)!;
    expect(invocation.ownerThreadId).toBe(1);
    expect(invocation.callbackAddress).toBe(guestEvent);
    expect(invocation.args).toEqual([event, 0xfffff93f]);
    finish(dispatch.callbackId!, 0x80070057);
    expect(await pending).toBe(0x80070057);
    expect(hasApartmentCalls(system.process)).toBe(false);

    expect(unknown.Release(start(2), mem, [proxy])).toBe(1);
    expect(callback.Release(start(2), mem, [eventProxy])).toBe(0);
    const released = pumpApartmentCalls(system.process, 1, start(1), mem, "PeekMessageW", 20)!;
    expect(manager.getPendingCallback(released.callbackId!)?.args).toEqual([event]);
    const invoke = spyOn(manager, "invokeCallback");
    finish(released.callbackId!, 1);
    expect(manager.getPendingSlotSummary().bySource["COM Release"]).toBe(1);
    const nextId = invoke.mock.results[0]?.value?.callbackId;
    expect(manager.getPendingCallback(nextId!)?.args).toEqual([native]);
    finish(nextId!, 0);
    invoke.mockRestore();
    expect(runtime.hasOpenObjects).toBe(false);
});

test("abandoning a marshal packet releases the original reference exactly once", () => {
    comApartments.enter(1, "sta");
    comApartments.enter(2, "sta");
    const stream = marshal();
    expect(runtime.releaseMarshalData(start(2), mem, [stream])).toBe(0x8001010e);
    const result = runtime.releaseMarshalData(start(1), mem, [stream]) as ThunkResult;
    expect(manager.getPendingCallback(result.callbackId!)?.args).toEqual([native]);
    finish(result.callbackId!, 0);
    expect(runtime.releaseMarshalData(start(1), mem, [stream])).toBe(0x80004005);
    expect(streams.release(start(1), mem, stream)).toBe(0);
    expect(manager.getPendingCount()).toBe(0);
});

test("the old proxy cannot enter an STA after its owner leaves and reinitializes", async () => {
    comApartments.enter(1, "sta");
    comApartments.enter(2, "sta");
    const stream = marshal();
    expect(runtime.unmarshal(start(2), mem, [stream, iid, out])).toBe(0);
    const proxy = Mem.readUint32(out)!;
    const unknown = modules.get("ole32_proxy_iunknown")!;
    writeGuidToMem(mem, iid, eventIid);
    const queued = unknown.QueryInterface(start(2), mem, [proxy, iid, out]) as Promise<ThunkResult>;
    expect(hasApartmentCalls(system.process, 1)).toBe(true);
    disconnectApartment(system.process, 1);
    comApartments.leave(1);
    comApartments.enter(1, "sta");
    expect((await queued).value).toBe(0x80010108);
    expect(unknown.QueryInterface(start(2), mem, [proxy, iid, out])).toBe(0x80010108);
    expect(unknown.Release(start(2), mem, [proxy])).toBe(0);
    expect(hasApartmentCalls(system.process)).toBe(false);
});

test("an unsupported MTA owner fails without publishing a stream", () => {
    comApartments.enter(1, "mta");
    Mem.writeUint32(out, 0xdeadbeef);
    expect(runtime.marshal(start(1), mem, [iid, native, out])).toBe(0x80004001);
    expect(Mem.readUint32(out)).toBe(0);
    expect(manager.getPendingCount()).toBe(0);
});

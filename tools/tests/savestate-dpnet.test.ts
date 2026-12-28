import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { DirectPlay8NetworkApi } from "../../src/worker/modules/dpnet/network-api";
import { DirectPlayCallbackExecutor } from "../../src/worker/modules/dpnet/executor";
import { DirectPlayAddressApi } from "../../src/worker/modules/dpnet/address-api";
import { DirectPlayAddress } from "../../src/worker/modules/dpnet/address";
import { Dpnet, DPNET_FIELDS, DirectPlay8ComObject } from "../../src/worker/modules/dpnet/dpnet";
import { DPN, DP8_PEER, DP8_TCPIP, utf16 } from "../../src/worker/modules/dpnet/constants";
import { dpnetModule } from "../../src/worker/api/dpnet.api";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { BaseComObject, ComObjectFactory } from "../../src/worker/core/com/base-com-object";
import { allocateComObject } from "../../src/worker/core/com/com-memory";
import { SystemResourceProvider } from "../../src/worker/core/resources/system-resource-provider";
import { System } from "../../src/worker/core/system";
import { ThunkGenerator } from "../../src/worker/core/thunking/thunk-generator";
import { restartableCheck } from "../../src/worker/core/thunking/restartable";
import { LanNetwork } from "../../src/worker/net/lan-network";
import { objectCodecs } from "../../src/worker/savestate/object-codecs";
import { encodeValue, type SaveValue } from "../../src/worker/savestate/value-codec";
import type { Process } from "../../src/worker/core/process";
import type { ThunkImplementation, ThunkResult, X86Context } from "../../src/worker/core/thunking/thunk-dispatcher";
import type { VTableInfo } from "../../src/worker/api/adapters/module-adapter";

const system = System.getInstance(), scheduler = system.scheduler, resource = SystemResourceProvider.getInstance();
const oldProcess = system.process, oldCreate = scheduler.createThread, oldThreadId = scheduler.getThreadIdByHandle;
type Internals = Record<string, unknown>;
let ram: Uint8Array, process: Process, network: LanNetwork, tables: Record<string, VTableInfo>;
let objects: BaseComObject[], allocated: number, methods: Map<string, ThunkImplementation>, threads: number;
let calls: { args: number[]; done: (hr: number) => number | null }[];
const ctx = () => ({ esp: 0x9000, eip: 0x7000, eax: 0, ebx: 0, ecx: 0, edx: 0, edi: 0, esi: 0, ebp: 0, eflags: 0x202 }) as X86Context;
const write = (p: number, n: number) => new DataView(ram.buffer).setUint32(p, n >>> 0, true);
const settle = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };

class Session {
    addresses = new DirectPlayAddressApi(process, () => tables, network);
    api = new DirectPlay8NetworkApi(process, () => tables, this.addresses, network);
    exports: Record<string, ThunkImplementation> = {};
    constructor() { this.addresses.install(this.exports); this.api.install(this.exports); }
    call(ptr: number, method: string, args: number[] = []) {
        const slots = [ptr, ...args]; while (slots.length < 32) slots.push(0xdeadbeef);
        return this.exports["IDirectPlay8Peer_" + method](ctx(), ram, slots);
    }
    capture() {
        return { addresses: this.addresses.captureSavestate(), peers: this.api.captureSavestate(), executor: DirectPlayCallbackExecutor.existing(process)?.captureSavestate() ?? null };
    }
    restore(saved: ReturnType<Session["capture"]>) {
        this.addresses.restoreSavestate(saved.addresses);
        this.api.restoreSavestate(saved.peers);
        DirectPlayCallbackExecutor.existing(process)!.restoreSavestate(saved.executor!);
    }
    reset() { this.api.reset(); this.addresses.reset(); DirectPlayCallbackExecutor.existing(process)?.reset(); }
}

function pump(name: string, handler: (message: number) => number = () => 0): number {
    let delivered = 0;
    for (;;) {
        const result = methods.get(name)!(ctx(), ram, []) as ThunkResult | Promise<ThunkResult>;
        if (result instanceof Promise) return delivered;
        expect(result.suspendedForCallback).toBe(true);
        const invocation = calls.at(-1)!;
        expect(invocation.args[0]).toBe(0x1234);
        invocation.done(handler(invocation.args[1] & 0xffff));
        delivered++;
    }
}

beforeEach(() => {
    ram = new Uint8Array(8 << 20); Mem.bind(() => ram); objects = []; allocated = 0x600000; methods = new Map(); calls = []; threads = 0;
    const alloc = (size: number) => { const p = allocated; allocated += (size + 15) & ~15; return p; };
    const generator = new ThunkGenerator(); generator.setBaseAddress(0x500000);
    process = { resetGeneration: 0, thunkGenerator: generator, getCurrentMemory: () => ram,
        memory: { alloc, allocSystemBlock: alloc, free() {}, freeSystemBlock() {} },
        addressSpace: { validateRange: (p: number, n: number, perms: string) => p >= 0x1000 && p + n <= ram.length && (!perms.includes("x") || (p >= 0x7000 && p < 0x8000)) },
        resourceProvider: { unregisterKernelObject() {} },
        onReset: () => () => {},
        dispatcher: { register: (_dll: string, name: string, fn: ThunkImplementation) => methods.set(name, fn),
            callbackManager: { saveSuspendedThunkContext: () => 1, abandonSuspendedFrame() {}, getPendingCallback: (id: number) => calls[id - 1],
                invokeCallback: (_routine: number, args: number[], _cleanup: number, done: (hr: number) => number | null) => {
                    calls.push({ args, done }); return { callbackId: calls.length };
                } } },
    } as unknown as Process;
    system.process = process; scheduler.createThread = () => { threads++; return 0x1234; }; scheduler.getThreadIdByHandle = () => 52;
    tables = Object.fromEntries(dpnetModule.interfaces!.map((i, n) => [i.name, { address: 0x20000 + n * 0x100, size: i.methods.length }])) as Record<string, VTableInfo>;
    for (const iface of dpnetModule.interfaces!) {
        if (!iface.iid) continue;
        const iid = iface.iid;
        ComObjectFactory.register(iid, class extends DirectPlay8ComObject {
            constructor(vtable: number) { super(iid, vtable); objects.push(this); }
        });
    }
    network = new LanNetwork(new Uint8Array([2, 0, 0, 0, 0, 1]));
});
afterEach(() => {
    DirectPlayCallbackExecutor.existing(process)?.reset();
    for (const obj of objects) resource.unregisterComObject(obj.handle);
    system.process = oldProcess; scheduler.createThread = oldCreate; scheduler.getThreadIdByHandle = oldThreadId;
});

function peer(): number {
    const obj = ComObjectFactory.create(DP8_PEER, tables.IDirectPlay8Peer.address)!;
    const ptr = allocateComObject(process.memory, ram, tables.IDirectPlay8Peer.address); resource.mapAddressToHandle(ptr, obj.handle);
    return ptr;
}

describe("dpnet participant", () => {
    test("every instance field has a policy", () => {
        expect(Object.keys(new Dpnet()).sort()).toEqual(Object.keys(DPNET_FIELDS).sort());
    });

    test("an initialized peer with a parked callback thread comes back on the same thread and keeps delivering", async () => {
        const a = new Session(), ptr = peer();
        expect(a.call(ptr, "Initialize", [0x1234, 0x7000, 1])).toBe(DPN.OK);
        write(0x3000, 24); write(0x3004, 1); write(0x3008, 0x3100); ram.set(utf16("Rifleman\0"), 0x3100);
        expect(a.call(ptr, "SetPeerInfo", [0x3000, 0xabc, 0x4000, 0])).toBe(DPN.PENDING);
        await settle();
        const name = [...methods.keys()].find(n => n.startsWith("ModuleCallbackPump"))!;
        expect(threads).toBe(1);
        expect(pump(name)).toBe(1);
        const parked = methods.get(name)!(ctx(), ram, []) as Promise<ThunkResult>;
        expect(parked).toBeInstanceOf(Promise);
        expect(restartableCheck(parked)?.()).toBe(true);
        const address = new DirectPlayAddress(); address.setGuid("provider", DP8_TCPIP);
        a.addresses.create(address);

        const saved = a.capture();
        expect(() => encodeValue(saved as unknown as SaveValue)).not.toThrow();
        expect(saved.executor).toEqual({ target: 1, queues: [{ name, handle: 0x1234, entry: expect.any(Number) }] });
        expect(saved.peers).toHaveLength(1);
        expect(saved.peers[0]).toMatchObject({ role: "peer", initialized: true, routine: 0x7000, userContext: 0x1234, localInfo: { name: "Rifleman", nameNull: false } });
        expect(saved.addresses).toHaveLength(1);

        const oldPump = methods.get(name);
        a.reset();
        const b = new Session();
        b.restore(saved);
        expect(threads).toBe(1);
        expect(methods.get(name)).not.toBe(oldPump);
        expect(b.addresses.captureSavestate()).toEqual(saved.addresses);
        const state = [...(b.api as unknown as { states: Map<number, { session: { localInfo: { name: string } }; callbacks?: { routine: number; userContext: number } }> }).states.values()][0]!;
        expect(state.session.localInfo.name).toBe("Rifleman");
        expect([state.callbacks?.routine, state.callbacks?.userContext]).toEqual([0x7000, 0x1234]);

        expect(b.call(ptr, "SetPeerInfo", [0x3000, 0xdef, 0x4000, 0])).toBe(DPN.PENDING);
        await settle();
        const messages: number[] = [];
        expect(pump(name, message => { messages.push(message); return 0; })).toBe(1);
        expect(messages).toEqual([3]);
        expect(threads).toBe(1);
        b.reset();
    });

    test("a peer with work in flight is refused, and so is a busy callback thread", async () => {
        const a = new Session(), ptr = peer();
        expect(a.call(ptr, "Initialize", [0x1234, 0x7000, 0])).toBe(DPN.OK);
        write(0x3000, 24); write(0x3004, 1); write(0x3008, 0x3100); ram.set(utf16("A\0"), 0x3100);
        expect(a.call(ptr, "SetPeerInfo", [0x3000, 0xabc, 0x4000, 0])).toBe(DPN.PENDING);
        expect(() => a.api.captureSavestate()).toThrow("1 async operation(s)");
        await settle();
        expect(() => a.api.captureSavestate()).toThrow("queued callback(s)");
        expect(() => DirectPlayCallbackExecutor.existing(process)!.captureSavestate()).toThrow("not idle");
        a.reset();
    });

    test("an uninitialized module saves an empty state", () => {
        expect((new Dpnet() as Dpnet & Internals).captureSavestate()).toEqual({ addresses: [], peers: [], threadpoolViews: [], executor: null });
    });

    test("a DirectPlay8 COM object round-trips through its codec", () => {
        new Dpnet().registerSavestate()();
        const obj = new DirectPlay8ComObject(DP8_PEER, 0x4000);
        objects.push(obj);
        const codec = objectCodecs.codecFor(obj)!;
        expect(codec.tag).toBe("dpnet-object");
        const data = codec.capture(obj, () => 0, () => "");
        const back = (codec.restore as (d: unknown, c: unknown) => DirectPlay8ComObject)(data, {});
        expect(back).toBeInstanceOf(DirectPlay8ComObject);
        expect(BaseComObject.captureComBase(back)).toEqual(BaseComObject.captureComBase(obj));
    });
});

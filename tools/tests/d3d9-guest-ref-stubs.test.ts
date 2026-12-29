/**
 * D3D9 AddRef/Release answered in guest code (guest-ref-stubs.ts), EXECUTED
 * as translated x86 against a plain model of the counts. The same script runs a second time with
 * every call trapping to the JS handlers, so both routes are held to the same answers, the same
 * destruction order and the same final state.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { BottleShipMachine } from "../../src/worker/wwt/machine";
import { WwtCompiler } from "../../src/worker/wwt/translator";
import { WwtCpu } from "../../src/worker/wwt/cpu";
import { installWwtHypercall } from "../../src/worker/wwt/hypercall";
import { writeDecRefStubTrampoline, writeIncRefStubTrampoline } from "../../src/worker/modules/d3d9/capture-trampolines";
import { registerFastPathD3D9Functions } from "../../src/worker/modules/d3d9/fast-path";
import { publishGuestRefVtables, registerGuestRefStubs, resetGuestRefStubsForTests } from "../../src/worker/modules/d3d9/guest-ref-stubs";
import { resetGuestAddRefStubForTests } from "../../src/worker/modules/d3d9/guest-addref-stub";
import { resetGuestReleaseStubForTests } from "../../src/worker/modules/d3d9/guest-release-stub";
import {
    addBindingRef, addComRef, D3D9_COM_REFCOUNT_OFFSET, D3D9_SURFACE_REF_OWNER_OFFSET, d3d9RefcountStorageStats, getComRefCount,
    pinGuestRefcountStore, registerComFinalizer, releaseBindingRef, releaseComRef, trackComObject,
    unpinGuestRefcountStoreForTests,
} from "../../src/worker/modules/d3d9/com-refs";
import { clearTextureSubresourceSurfaces, releaseSurfaceMetadata, surfaceMeta, type SurfaceMeta } from "../../src/worker/modules/d3d9/resource-registry";
import { resetD3D9SharedState, restoreVTables } from "../../src/worker/modules/d3d9/shared-state";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { runGuest } from "./helpers/run-guest";

const asset = (path: string) => Bun.file(new URL(`../../public/${path}`, import.meta.url)).arrayBuffer();
const RAM = 4 << 20, STACK = 0x40000, DONE = 0x21000, GATES = 0x22000;
const SURFACE_VT = 0x51000, TEXTURE_VT = 0x52000;
const ADD = 1, RELEASE = 2;
/** The interfaces that count themselves; their methods follow the surface's in FN. */
const OWN_COUNT = ["CubeTexture9", "VertexBuffer9", "IndexBuffer9", "VertexDeclaration9", "VertexShader9", "PixelShader9", "StateBlock9"];
const FN = Object.fromEntries(["Surface9", ...OWN_COUNT].flatMap((name, i) =>
    [[ADD + i * 2, `IDirect3D${name}_AddRef`], [RELEASE + i * 2, `IDirect3D${name}_Release`]])) as Record<number, string>;
const vtableOf = (iface: string) => iface === "IDirect3DSurface9" ? SURFACE_VT : 0x53000 + OWN_COUNT.indexOf(iface.slice(9)) * 0x100;

const flags = globalThis as Record<string, unknown>;
const FLAGS = ["__d3d9NoGuestComStubs", "__d3d9MirrorRefcount", "__d3d9AddRefStubVerify", "__d3d9ReleaseStubVerify", "__stubsPreserveEflags"];
const reset = () => {
    for (const f of FLAGS) delete flags[f];
    resetD3D9SharedState();
    resetGuestRefStubsForTests();
    resetGuestAddRefStubForTests();
    resetGuestReleaseStubForTests();
    unpinGuestRefcountStoreForTests();
};
let plain: Uint8Array;
beforeEach(() => { plain = new Uint8Array(0x80000); Mem.bind(() => plain); reset(); });
afterEach(() => { Mem.bind(() => plain); reset(); });

const meta = (extra: Partial<SurfaceMeta> = {}): SurfaceMeta => ({
    format: 21, type: 1, usage: 0, pool: 0, multiSampleType: 0, multiSampleQuality: 0, width: 4, height: 4, ...extra,
});

/** A guest with the two method bodies installed; `call` runs one and returns its EAX. */
async function guest(inGuestCode: boolean) {
    const machine = new BottleShipMachine(await WwtCompiler.fromBytes(await asset("wwt-provider/wwt_abi11.wasm"), "fast"), RAM);
    await machine.init();
    const state = machine.nativeAlloc(4096, 4096);
    const hypercall = await installWwtHypercall(machine, RAM, state, {
        hypercall: await asset("wwt-hypercall.wasm"), d3d9Arena: await asset("wwt-d3d9-arena.wasm"),
    });
    const cpu = new WwtCpu(machine, RAM, hypercall, state);
    const mem = cpu.mem8 as Uint8Array;
    const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
    Mem.bind(() => mem);
    let bump = 0x20000;
    const allocator = { alloc: (n: number) => { const a = bump; bump += (n + 15) & ~15; return a; } };

    // The production registration, with a dispatcher that emits the real bodies where it is asked to.
    const handlers = new Map<string, Function>(), stubs = new Map<string, number>(), gates = new Map<string, number>();
    registerFastPathD3D9Functions({
        registerFastPath: (_d: string, fn: string, impl: Function) => { handlers.set(fn, impl); },
        registerGuestIncRefStub(_d: string, fn: string, spec: { fieldOffset: number; popBytes: number; kind?: string; ownerField?: number }) {
            const gate = GATES + gates.size * 4;
            gates.set(fn, gate);
            const emit = spec.kind === "dec" ? writeDecRefStubTrampoline : writeIncRefStubTrampoline;
            stubs.set(fn, emit(allocator, () => mem, { ...spec, expectVtableAddr: gate }).trampAddr);
        },
        setIncRefExpectedVtable(_d: string, fn: string, addr: number) { view.setUint32(gates.get(fn)!, addr, true); },
        incRefStubStatus: () => ({ installed: true, verify: false, vtable: 0 }),
    });
    if (!inGuestCode) for (const fn of Object.values(FN)) {
        const at = allocator.alloc(16);
        mem.set([0xba, 0x77, 0xb0, 0, 0, 0xef, 0xc2, 4, 0], at);      // mov edx,0xB077; out dx,eax; ret 4
        stubs.set(fn, at);
    }
    publishGuestRefVtables(vtableOf);
    mem.set([0xba, 0x34, 0x12, 0, 0, 0xef], DONE);                    // mov edx,0x1234; out dx,eax

    let answer: number | null = null, traps = 0;
    cpu.io.register_write(0xb077, null, undefined, undefined, (fid: number) => {
        traps++;
        cpu.reg32[0] = handlers.get(FN[fid]!)!(cpu.reg32[4]! >>> 0, view, mem);
    });
    cpu.io.register_write(0x1234, null, undefined, undefined, (v: number) => { answer = v >>> 0; cpu.requestYield(); });
    cpu.enterProtectedMode({ eip: DONE, esp: STACK, gdtBase: 0, idtBase: 0 });
    return {
        mem, view, stubs, traps: () => traps, dispose: () => machine.dispose(),
        call(method: number, self: number): number {
            answer = null;
            view.setUint32(STACK - 8, DONE, true);
            view.setUint32(STACK - 4, self, true);
            cpu.reg32.set([method, 0x0c0c0c0c, 0x0d0d0d0d, 0x0b0b0b0b, STACK - 8, 0x0e0e0e0e, 0x51515151, 0x71717171]);
            cpu.instruction_pointer[0] = stubs.get(FN[method]!)!;
            runGuest(cpu, () => answer !== null);
            expect(cpu.reg32[4]! >>> 0).toBe(STACK);
            expect([1, 3, 5, 6, 7].map((r) => cpu.reg32[r]! >>> 0))
                .toEqual([0x0c0c0c0c, 0x0b0b0b0b, 0x0e0e0e0e, 0x51515151, 0x71717171]);
            return answer!;
        },
    };
}

const TEXTURE = 0x60000, LEVEL0 = 0x60200, LEVEL1 = 0x60400, PLAIN = 0x60600, BARE = 0x60800, BYSTANDER = 0x60a00;

function populate(view: DataView, destroyed: string[]): void {
    const make = (ptr: number, vtable: number) => {
        view.setUint32(ptr, vtable, true);
        trackComObject(ptr, () => destroyed.push(`free ${ptr.toString(16)}`));
    };
    make(TEXTURE, TEXTURE_VT); make(BYSTANDER, TEXTURE_VT);
    for (const s of [LEVEL0, LEVEL1, PLAIN, BARE]) make(s, SURFACE_VT);
    surfaceMeta.set(LEVEL0, meta({ texturePtr: TEXTURE, level: 0 }));
    surfaceMeta.set(LEVEL1, meta({ texturePtr: TEXTURE, level: 1 }));
    surfaceMeta.set(PLAIN, meta());
    registerComFinalizer(TEXTURE, () => { destroyed.push("texture"); clearTextureSubresourceSurfaces(TEXTURE); });
    registerComFinalizer(PLAIN, () => { destroyed.push("plain"); releaseSurfaceMetadata(PLAIN); });
}

describe("Surface9 AddRef/Release in guest code", () => {
    for (const preserveFlags of [false, true]) {
        test(`answers what the handlers answer, on the object that is counted (pushfd frame: ${preserveFlags})`, async () => {
            const runs = [];
            for (const inGuestCode of [true, false]) {
                reset();
                flags.__stubsPreserveEflags = preserveFlags;
                const g = await guest(inGuestCode);
                try {
                    const destroyed: string[] = [];
                    populate(g.view, destroyed);
                    const owner = (s: number) => (s === PLAIN || s === BARE ? s : TEXTURE);
                    const model = new Map([[TEXTURE, 1], [PLAIN, 1], [BARE, 1]]);
                    const answers: number[] = [];
                    let seed = 0x2545f491, expectedTraps = 0;
                    const random = (n: number) => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 16) % n; };
                    const step = (method: number, self: number) => {
                        const counted = owner(self), before = model.get(counted)!;
                        const next = method === ADD ? before + 1 : before - 1;
                        model.set(counted, next);
                        // BARE carries the vtable but was never registered; a last Release is JS's.
                        if (!inGuestCode || self === BARE || next === 0) expectedTraps++;
                        const got = g.call(method, self);
                        answers.push(got);
                        expect(got).toBe(next);
                        if (next !== 0) expect(getComRefCount(counted)).toBe(next);
                    };
                    for (let i = 0; i < 400; i++) {
                        const self = [LEVEL0, LEVEL1, PLAIN, BARE][random(4)]!;
                        // JS moves the same counts between two guest calls: a binding taking or dropping its own.
                        if (random(5) === 0) {
                            const counted = owner(self);
                            if (random(2) === 0 || model.get(counted)! < 2) { expect(addBindingRef(counted)).toBe(true); model.set(counted, model.get(counted)! + 1); }
                            else { releaseBindingRef(counted); model.set(counted, model.get(counted)! - 1); }
                        }
                        step(random(2) === 0 || model.get(owner(self))! < 2 ? ADD : RELEASE, self);
                    }
                    // A level surface's own word never carries a count that anyone moved.
                    expect([LEVEL0, LEVEL1].map((s) => g.view.getUint32(s + D3D9_COM_REFCOUNT_OFFSET, true))).toEqual([1, 1]);
                    expect(destroyed).toEqual([]);

                    // The last reference through a level destroys the texture and every level with it.
                    while (model.get(TEXTURE)! > 0) step(RELEASE, LEVEL1);
                    while (model.get(PLAIN)! > 0) step(RELEASE, PLAIN);
                    expect(destroyed).toEqual([
                        "texture", `free ${LEVEL0.toString(16)}`, `free ${LEVEL1.toString(16)}`, `free ${TEXTURE.toString(16)}`,
                        "plain", `free ${PLAIN.toString(16)}`,
                    ]);
                    expect([LEVEL0, LEVEL1, PLAIN].map((s) => g.view.getUint32(s + D3D9_SURFACE_REF_OWNER_OFFSET, true))).toEqual([0, 0, 0]);

                    // A stale surface, another interface and NULL go to JS and move nothing.
                    const bystander = g.mem.slice(BYSTANDER, BYSTANDER + 0x40);
                    const trapsBefore = g.traps();
                    expect([g.call(ADD, LEVEL0), g.call(RELEASE, PLAIN), g.call(ADD, 0), g.call(RELEASE, 0)]).toEqual([0, 0, 0, 0]);
                    expect(g.traps() - trapsBefore).toBe(4);
                    expect([g.call(ADD, BYSTANDER), g.call(RELEASE, BYSTANDER)]).toEqual([2, 1]);
                    expect(g.traps() - trapsBefore).toBe(6);
                    expect(g.mem.slice(BYSTANDER, BYSTANDER + 0x40)).toEqual(bystander);
                    expect(trapsBefore).toBe(expectedTraps);
                    runs.push({ answers, destroyed });
                } finally {
                    Mem.bind(() => plain);
                    g.dispose();
                }
            }
            expect(runs[0]).toEqual(runs[1]!);
        });
    }

    test("objects that count themselves: no trap until the last Release, and only through their own interface", async () => {
        for (const inGuestCode of [true, false]) {
            reset();
            const g = await guest(inGuestCode);
            try {
                const destroyed: string[] = [];
                for (const [i, name] of OWN_COUNT.entries()) {
                    const self = 0x60000 + i * 0x200, add = ADD + (i + 1) * 2, release = add + 1;
                    g.view.setUint32(self, vtableOf(`IDirect3D${name}`), true);
                    trackComObject(self, () => destroyed.push(name));
                    const before = g.traps();
                    expect([g.call(add, self), g.call(add, self), g.call(release, self), g.call(release, self)]).toEqual([2, 3, 2, 1]);
                    expect(getComRefCount(self)).toBe(1);
                    expect(g.traps() - before).toBe(inGuestCode ? 0 : 4);
                    // Another interface's method leaves the object to JS.
                    expect([g.call(ADD, self), g.call(RELEASE, self)]).toEqual([2, 1]);
                    expect(g.traps() - before).toBe(inGuestCode ? 2 : 6);
                    expect(g.call(release, self)).toBe(0);
                    expect(g.traps() - before).toBe(inGuestCode ? 3 : 7);
                    expect(destroyed.at(-1)).toBe(name);
                }
                expect(destroyed).toEqual(OWN_COUNT);
            } finally {
                Mem.bind(() => plain);
                g.dispose();
            }
        }
    });

    test("nothing is answered in guest code once the vtable is withdrawn", async () => {
        const g = await guest(true);
        try {
            populate(g.view, []);
            expect(g.call(ADD, LEVEL0)).toBe(2);
            expect(g.traps()).toBe(0);
            publishGuestRefVtables(() => 0);
            expect(g.call(ADD, LEVEL0)).toBe(3);
            expect(g.traps()).toBe(1);
        } finally {
            Mem.bind(() => plain);
            g.dispose();
        }
    });

    for (const flag of FLAGS.slice(0, 4)) test(`stays off under ${flag}`, () => {
        flags[flag] = true;
        const asked: string[] = [];
        registerGuestRefStubs({ registerGuestIncRefStub: (_d: string, fn: string) => { asked.push(fn); } });
        expect(asked).toEqual([]);
        delete flags[flag];
        registerGuestRefStubs({ registerGuestIncRefStub: (_d: string, fn: string) => { asked.push(fn); } });
        expect(asked.sort()).toEqual(Object.values(FN).sort());
    });
});

describe("installation", () => {
    test("pins the guest word as the count, and follows the vtable through a restore and a reset", () => {
        const gates: Record<string, number> = {};
        const both = (addr: number) => ({ [FN[ADD]!]: addr, [FN[RELEASE]!]: addr });
        restoreVTables([["IDirect3DTexture9", TEXTURE_VT, 88], ["IDirect3DSurface9", SURFACE_VT, 68]]);
        expect(d3d9RefcountStorageStats().guestStorePinned).toBe(false);
        registerGuestRefStubs({
            registerGuestIncRefStub() { },
            setIncRefExpectedVtable: (_d: string, fn: string, addr: number) => { if (fn.includes("Surface9")) gates[fn] = addr; },
        });
        expect(d3d9RefcountStorageStats().guestStorePinned).toBe(true);
        // Published before the stubs existed, and still theirs.
        expect(gates).toEqual(both(SURFACE_VT));
        restoreVTables(null);
        expect(gates).toEqual(both(0));
        restoreVTables([["IDirect3DSurface9", SURFACE_VT + 0x100, 68]]);
        expect(gates).toEqual(both(SURFACE_VT + 0x100));
        resetD3D9SharedState();
        expect(gates).toEqual(both(0));
    });
});

describe("the owner word", () => {
    const word = (a: number) => new DataView(plain.buffer).getUint32(a, true);
    test("follows the registration, and a cleared registry leaves guest memory alone", () => {
        surfaceMeta.set(LEVEL0, meta({ texturePtr: TEXTURE }));
        surfaceMeta.set(PLAIN, meta());
        expect([word(LEVEL0 + 8), word(PLAIN + 8)]).toEqual([TEXTURE, PLAIN]);
        surfaceMeta.set(PLAIN, meta({ texturePtr: TEXTURE }));
        expect(word(PLAIN + 8)).toBe(TEXTURE);
        surfaceMeta.delete(PLAIN);
        expect(word(PLAIN + 8)).toBe(0);
        // Not registered: the word belongs to whatever object lives there now.
        plain.fill(0x77, PLAIN, PLAIN + 16);
        surfaceMeta.delete(PLAIN);
        expect(word(PLAIN + 8)).toBe(0x77777777);
        surfaceMeta.clear();
        expect(word(LEVEL0 + 8)).toBe(TEXTURE);
    });
});

describe("a pinned count", () => {
    test("moves as the two-store path moves it, down to the destruction", () => {
        const runs = [false, true].map((pinned) => {
            reset();
            if (pinned) pinGuestRefcountStore();
            const log: Array<number | string | boolean | undefined> = [];
            trackComObject(PLAIN, () => log.push("free"));
            registerComFinalizer(PLAIN, () => log.push("finalize"));
            log.push(addComRef(PLAIN), addBindingRef(PLAIN), getComRefCount(PLAIN), releaseComRef(PLAIN));
            releaseBindingRef(PLAIN);
            log.push(getComRefCount(PLAIN), releaseComRef(PLAIN), getComRefCount(PLAIN), releaseComRef(PLAIN), addComRef(PLAIN), addBindingRef(PLAIN));
            return log;
        });
        expect(runs[1]).toEqual(runs[0]!);
        expect(runs[0]).toEqual([2, true, 3, 2, "finalize", "free", 1, 0, undefined, undefined, undefined, false]);
    });

    test("only a pinned store trusts the guest word when the mirror is asked for", () => {
        const answers = [false, true].map((pinned) => {
            reset();
            flags.__d3d9MirrorRefcount = true;
            if (pinned) pinGuestRefcountStore();
            trackComObject(PLAIN);
            new DataView(plain.buffer).setUint32(PLAIN + D3D9_COM_REFCOUNT_OFFSET, 40, true);
            return [addComRef(PLAIN), releaseComRef(PLAIN)];
        });
        expect(answers).toEqual([[2, 1], [41, 40]]);
    });

    test("a word already at zero ends the object instead of wrapping", () => {
        pinGuestRefcountStore();
        const log: string[] = [];
        trackComObject(PLAIN, () => log.push("free"));
        new DataView(plain.buffer).setUint32(PLAIN + D3D9_COM_REFCOUNT_OFFSET, 0, true);
        expect(releaseComRef(PLAIN)).toBe(0);
        expect(log).toEqual(["free"]);
        expect(getComRefCount(PLAIN)).toBeUndefined();
    });

    test("an unreachable word falls back to the mirror", () => {
        pinGuestRefcountStore();
        trackComObject(PLAIN);
        Mem.bind(() => plain, (address) => address < PLAIN);
        expect([addComRef(PLAIN), addComRef(PLAIN), releaseComRef(PLAIN)]).toEqual([2, 3, 2]);
    });
});

describe("Mem.addUint32", () => {
    test("is one checked read-modify-write", () => {
        const checks: string[] = [];
        Mem.bind(() => plain, (address, size, perms) => { checks.push(`${address.toString(16)}+${size} ${perms}`); return address < 0x1000; });
        new DataView(plain.buffer).setUint32(0x100, 0xfffffffe, true);
        expect([Mem.addUint32(0x100, 1), Mem.addUint32(0x100, 1), Mem.addUint32(0x100, -1)]).toEqual([0xffffffff, 0, 0xffffffff]);
        expect(checks).toEqual(Array(3).fill("100+4 rw"));
        plain.fill(0x11, 0x2000, 0x2004);
        expect(Mem.addUint32(0x2000, 1)).toBeNull();
        expect(plain.slice(0x2000, 0x2004)).toEqual(new Uint8Array(4).fill(0x11));
    });
});
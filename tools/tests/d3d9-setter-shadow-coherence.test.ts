/**
 * The setter shadows across state blocks, executed.
 *
 * A shadowed setter returns in guest code when the value equals its shadow slot, while Capture
 * and Apply are ring entries that run when the ring drains. So the slots must follow the guest's
 * own program order through every Capture and Apply, or a setter is skipped that the device
 * needs. Here the emitted stubs run on the shipped WWT translator against the real dispatcher and
 * the real D3D9Device, and the device is compared with a plain model of the D3D9 contract.
 * Everything runs twice: with the plain drain, and with a split front's, which holds setters back.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { ThunkDispatcher } from '../../src/worker/core/thunking/thunk-dispatcher';
import { System } from '../../src/worker/core/system';
import { BottleShipMachine } from '../../src/worker/wwt/machine';
import { WwtCompiler } from '../../src/worker/wwt/translator';
import { registerFastPathD3D9Functions } from '../../src/worker/modules/d3d9/fast-path';
import { ownSetterShadows, resetSetterShadows } from '../../src/worker/modules/d3d9/device';
import { resetD3D9SharedState } from '../../src/worker/modules/d3d9/shared-state';
import { D3D9_STATE_BLOCK_SHADOW_LIST_OFFSET } from '../../src/worker/modules/d3d9/state-block-shadow-list';
import { resetStateBlockShadowWindowForTests } from '../../src/worker/modules/d3d9/state-block-shadow-window';
import { CONSTANT_SHADOW_SENTINEL, SHADOW_LIST_STALE } from '../../src/worker/modules/d3d9/capture-trampolines';
import { makeRig, OUT_ADDR, scopeRigToFile, type Rig } from './helpers/d3d9-savestate-rig';
import { D3DFMT_A8R8G8B8, ok, PS_TOKENS, reg, VS_TOKENS } from './helpers/d3d9-savestate-scene';

scopeRigToFile();

const GUEST_SIZE = 8 << 20;
const STUB_BASE = 0x20000;
const RING_CTRL = 0x28000, RING_DATA = 0x30000, RING_CAPACITY = 0x20000;
const STUB_ARENA = 0x60000;
const RIG_HEAP = 0x100000;
const STACK = 0x5f000;
const VECTORS = 0x24000, SCRATCH = 0x24800;
/** How an OUT ends here, where no trap handler is attached: STATUS_PRIVILEGED_INSTRUCTION. */
const OUT_TRAP = 'exception 0xc0000096';

const DEV = 'IDirect3DDevice9_';
const SETTERS: Record<string, number> = {
    [`${DEV}SetRenderState`]: 3, [`${DEV}SetSamplerState`]: 4, [`${DEV}SetTextureStageState`]: 4,
    [`${DEV}SetTexture`]: 3, [`${DEV}SetVertexShader`]: 2, [`${DEV}SetPixelShader`]: 2,
    [`${DEV}SetVertexShaderConstantF`]: 4, [`${DEV}SetPixelShaderConstantF`]: 4,
    IDirect3DStateBlock9_Capture: 1, IDirect3DStateBlock9_Apply: 1,
};
const D3D9_FUNCTIONS = Object.keys(SETTERS);

interface Guest {
    rig: Rig;
    dispatcher: any;
    machine: BottleShipMachine;
    /** Call a stub the way the title does: stdcall, on the guest CPU. */
    call(fn: string, ...args: number[]): void;
    /** What every OUT trap does first. */
    drain(): void;
    /** A trap that reads no device state: a split front goes on holding its setters. */
    pass(): void;
    /** A method without a ring stub: the trap drains, then the handler runs. */
    trap(fn: string, ...args: number[]): Promise<number>;
    ringWords(): number;
    skipped(): number;
    gate(): number;
}

const guests: Guest[] = [];
const FRONTS = [['a plain drain', false], ['a split front', true]] as const;
let splitFront = false;
/** A trapping name outside the ring functions above. */
const QUERY_ISSUE = 59;

async function bootGuest(): Promise<Guest> {
    const wasm = await Bun.file(new URL('../../public/wwt-provider/wwt_abi11.wasm', import.meta.url)).arrayBuffer();
    const machine = new BottleShipMachine(await WwtCompiler.fromBytes(wasm, "fast"), GUEST_SIZE);
    await machine.init();
    const cpu = machine.newCpu();
    const mem = new Uint8Array(machine.memory.buffer, 0, GUEST_SIZE);
    const words = new Uint32Array(machine.memory.buffer);
    resetD3D9SharedState();
    resetStateBlockShadowWindowForTests();
    const rig = await makeRig({ mem, allocator: { next: RIG_HEAP } });

    const stubs = D3D9_FUNCTIONS.map((functionName, i) => ({
        dllName: 'd3d9', functionName, functionId: 60 + i, address: STUB_BASE + i * 16,
        argCount: SETTERS[functionName]!, stackCleanupBytes: SETTERS[functionName]! * 4,
    }));
    const dv = new DataView(mem.buffer);
    for (const s of stubs) {
        mem[s.address] = 0xb8;                                  // mov eax, functionId
        dv.setUint32(s.address + 1, s.functionId, true);
    }
    const generator = {
        findStubsByName: (dll: string, fn: string) => stubs.filter(s =>
            s.dllName === dll.toLowerCase() && s.functionName.toLowerCase() === fn.toLowerCase()),
        getAllStubs: () => stubs,
        getStubById: (id: number) => stubs.find(s => s.functionId === id),
    };
    const d = new ThunkDispatcher({ add_listener: () => { } } as never, generator as never) as any;
    d.cachedMem8 = mem;
    d.cachedDataView = dv;
    d.cachedMem32 = words;
    d.cachedWasmBuffer = mem.buffer;
    d.cachedReg32Raw = new Int32Array(8);
    d.memLength = mem.length;
    d.writeBufControlAddr = RING_CTRL;
    d.writeBufDataBase = RING_DATA;
    d.writeBufCapacity = RING_CAPACITY;
    d.updateMemoryCache = () => undefined;
    d.getMemory = () => mem;
    let arena = STUB_ARENA;
    const alloc = (size: number): number => {
        const at = arena;
        arena = (arena + size + 15) & ~15;
        if (arena > RIG_HEAP) throw new Error('test stub arena exhausted');
        return at;
    };
    d.thunkMemoryManager = { stubAllocator: { alloc }, allocShadowOwnerGlobal: () => alloc(4) };
    d.guestOwnsSetterRing = true;
    for (const s of stubs) d.register('d3d9', s.functionName, () => 0);
    // The guest refcount stubs pin a process-wide store for every later test file.
    const withoutGuestStubs = new Proxy(d, {
        get: (t, prop) => {
            if (typeof prop === 'string' && (prop.includes('Guest') || prop.includes('IncRef'))) return undefined;
            const v = t[prop];
            return typeof v === 'function' ? v.bind(t) : v;
        },
    });
    (System.getInstance().process as unknown as { dispatcher: object }).dispatcher = d;
    registerFastPathD3D9Functions(withoutGuestStubs as never);
    ownSetterShadows(rig.devicePtr);
    d.namesTable[QUERY_ISSUE] = 'd3d9:IDirect3DQuery9_Issue';
    if (splitFront) {
        d.setWbufSplitClient({
            armed: () => true, drainBegin: () => { }, drainEnd: () => { }, replayBegin: () => { }, replayEnd: () => { }, ship: () => true,
        });
    }
    const drain = () => { if (splitFront) d.drainSplitRing(0); else d.drainWriteBuffer(); };

    const byName = new Map(stubs.map(s => [s.functionName, s]));
    const { GPR, PREEMPT_AT } = machine.abi.cpu;
    const guest: Guest = {
        rig, dispatcher: d, machine,
        call(fn, ...args) {
            const esp = STACK - (args.length + 1) * 4;
            words[esp >>> 2] = machine.stopAddress;
            args.forEach((a, i) => { words[(esp >>> 2) + 1 + i] = a >>> 0; });
            words[(cpu + GPR + 16) >>> 2] = esp;
            words[(cpu + PREEMPT_AT) >>> 2] = 0x70000000;
            const at = machine.run(cpu, byName.get(fn)!.address);
            if (at !== machine.stopAddress) throw new Error(`${fn} stopped at 0x${at.toString(16)}`);
            if (words[(cpu + GPR + 16) >>> 2] !== STACK) throw new Error(`${fn} left the stack unbalanced`);
            if (words[(cpu + GPR) >>> 2] !== 0) throw new Error(`${fn} did not return D3D_OK`);
        },
        drain,
        pass: () => { if (splitFront) d.drainSplitRing(QUERY_ISSUE); },
        async trap(fn, ...args) {
            drain();
            return await rig.call(fn, ...args);
        },
        ringWords: () => words[RING_CTRL >>> 2]! >>> 2,
        skipped: () => Object.values(d.getShadowStats() as Record<string, number>).reduce((a, b) => a + b, 0),
        gate: () => words[d.shadowOwnerGlobal >>> 2]!,
    };
    guests.push(guest);
    return guest;
}

afterEach(() => {
    while (guests.length) {
        const g = guests.pop()!;
        g.rig.off();
        g.machine.dispose();
    }
    resetD3D9SharedState();
    resetStateBlockShadowWindowForTests();
});

async function made(g: Guest, name: string, ...args: number[]): Promise<number> {
    await ok(g.rig, name, ...args);
    return g.rig.u32(OUT_ADDR);
}

/** Record a block through the guest's own setters, as BeginStateBlock..EndStateBlock does. */
async function record(g: Guest, sets: Array<[string, ...number[]]>, more?: () => void): Promise<number> {
    const dev = g.rig.devicePtr;
    expect(await g.trap(`${DEV}BeginStateBlock`, dev)).toBe(0);
    for (const [fn, ...args] of sets) g.call(fn, dev, ...args);
    more?.();
    expect(await g.trap(`${DEV}EndStateBlock`, dev, OUT_ADDR)).toBe(0);
    return g.rig.u32(OUT_ADDR);
}

const RS = `${DEV}SetRenderState`;
const VSC = `${DEV}SetVertexShaderConstantF`, PSC = `${DEV}SetPixelShaderConstantF`;
const APPLY = 'IDirect3DStateBlock9_Apply', CAPTURE = 'IDirect3DStateBlock9_Capture';

describe.each(FRONTS)('setter shadows across Capture and Apply, %s', (_name, split) => {
    beforeEach(() => { splitFront = split; });

    test('a bracketed material keeps skipping, and nothing it needs is skipped', async () => {
        const g = await bootGuest();
        const dev = g.rig.devicePtr;
        g.call(RS, dev, 7, 1);
        g.call(RS, dev, 27, 0);
        const block = await record(g, [[RS, 7, 0], [RS, 27, 1]]);

        // Save, change, restore, without a single drain in between.
        g.call(CAPTURE, block);
        g.call(RS, dev, 7, 0);
        g.call(RS, dev, 27, 1);
        g.call(APPLY, block);
        expect(g.gate()).toBe(dev);

        const before = { ring: g.ringWords(), skipped: g.skipped() };
        g.call(RS, dev, 7, 1);          // what the block has just restored
        g.call(RS, dev, 27, 0);
        expect(g.ringWords()).toBe(before.ring);
        expect(g.skipped()).toBe(before.skipped + 2);

        g.call(RS, dev, 7, 0);          // what it was before the block restored it
        expect(g.ringWords()).toBe(before.ring + 4);
        g.drain();
        expect([g.rig.device.getRenderState(7), g.rig.device.getRenderState(27)]).toEqual([0, 0]);
    });

    test('an Apply that cannot restore the tables closes the gate, and the drain reopens it', async () => {
        const g = await bootGuest();
        const { rig } = g;
        const dev = rig.devicePtr;
        const words = new Uint32Array(g.machine.memory.buffer);
        const TSS = `${DEV}SetTextureStageState`, SS = `${DEV}SetSamplerState`;
        const before: Array<[string, ...number[]]> = [[RS, 7, 1], [SS, 0, 1, 3], [TSS, 0, 1, 4]];
        const block = await record(g, [[RS, 7, 0], [SS, 0, 1, 2], [TSS, 0, 1, 2]]);
        const state = () => [rig.device.getRenderState(7), rig.device.getSamplerState(0, 1), rig.device.getTextureStageState(0, 1)];
        for (const [fn, ...args] of before) g.call(fn, dev, ...args);
        g.drain();

        words[(block + D3D9_STATE_BLOCK_SHADOW_LIST_OFFSET) >>> 2] = 0;     // no list
        g.call(APPLY, block);
        expect(g.gate()).toBe(0);
        g.drain();
        expect(g.gate()).toBe(dev);
        expect(state()).toEqual([0, 2, 2]);
        // The drain moved the tables to the block's values, so the old ones are changes again.
        for (const [fn, ...args] of before) g.call(fn, dev, ...args);
        g.drain();
        expect(state()).toEqual([1, 3, 4]);
    });

    test('a Capture behind a closed gate leaves its list unusable until JS rewrites it', async () => {
        const g = await bootGuest();
        const dev = g.rig.devicePtr;
        const words = new Uint32Array(g.machine.memory.buffer);
        const block = await record(g, [[RS, 7, 0]]);
        const list = words[(block + D3D9_STATE_BLOCK_SHADOW_LIST_OFFSET) >>> 2]!;
        g.call(RS, dev, 7, 1);
        g.dispatcher.setShadowOwner(0);
        g.call(CAPTURE, block);
        expect(words[list >>> 2]).toBe(SHADOW_LIST_STALE);
        g.dispatcher.resumeShadowOwner();
        g.call(APPLY, block);
        expect(g.gate()).toBe(0);
        g.drain();
        expect([words[list >>> 2], g.gate()]).toEqual([dev, dev]);

        g.call(RS, dev, 7, 0);
        g.call(APPLY, block);                                               // back to the captured 1
        g.call(RS, dev, 7, 0);
        g.drain();
        expect(g.rig.device.getRenderState(7)).toBe(0);
    });

    test('a value equal to the table\'s "unknown" marker always reaches the device', async () => {
        const g = await bootGuest();
        const dev = g.rig.devicePtr;
        const TEXTUREFACTOR = 60, HALF_ALPHA_BLACK = 0x80000000;
        resetSetterShadows();
        g.call(RS, dev, TEXTUREFACTOR, HALF_ALPHA_BLACK);
        g.drain();
        expect(g.rig.device.getRenderState(TEXTUREFACTOR) >>> 0).toBe(HALF_ALPHA_BLACK);
    });

    test('a constant upload is skipped only when every register of it is unchanged', async () => {
        const g = await bootGuest();
        const { rig } = g;
        const dev = rig.devicePtr;
        const words = new Uint32Array(g.machine.memory.buffer);
        const put = (...values: number[]) => values.forEach((v, i) => { words[(SCRATCH >>> 2) + i] = v; });
        const bank = (fn: string) => fn === VSC ? rig.device.vertexConstantWords : rig.device.pixelConstantWords;
        const NAN = 0xffc12345, NEGATIVE_ZERO = 0x80000000;
        const vectors = [1, 2, 3, 4, NAN, NEGATIVE_ZERO, 0, 5, 6, 7, 8, CONSTANT_SHADOW_SENTINEL];
        for (const fn of [VSC, PSC]) {
            put(...vectors);
            g.call(fn, dev, 10, SCRATCH, 3);
            g.drain();
            expect([...bank(fn).subarray(40, 52)]).toEqual(vectors);

            // The two registers without the "unknown" marker are known now, one by one and together.
            const skipped = g.skipped();
            g.call(fn, dev, 10, SCRATCH, 2);
            g.call(fn, dev, 11, SCRATCH + 16, 1);
            expect([g.ringWords(), g.skipped()]).toEqual([0, skipped + 2]);
            g.call(fn, dev, 12, SCRATCH + 32, 1);
            expect(g.ringWords()).toBe(4 + 4);
            g.drain();

            // One differing dword, in the first and in the last register of a call.
            for (const at of [0, 7]) {
                put(...vectors);
                words[(SCRATCH >>> 2) + at] = 0x3f800000;
                g.call(fn, dev, 10, SCRATCH, 2);
                expect(g.ringWords()).toBe(4 + 8);
                put(0, 0, 0, 0, 0, 0, 0, 0);                    // the call has captured its data
                g.drain();
                expect(bank(fn)[40 + at]).toBe(0x3f800000);
            }
        }
        expect([bank(VSC)[40], bank(PSC)[40]]).toEqual([1, 1]);
    });

    test('a block restores the last value recorded for a register, whatever range set it', async () => {
        const g = await bootGuest();
        const { rig } = g;
        const dev = rig.devicePtr;
        const words = new Uint32Array(g.machine.memory.buffer);
        const set = (start: number, ...values: number[]) => {
            values.forEach((v, i) => words.fill(v, (SCRATCH >>> 2) + i * 4, (SCRATCH >>> 2) + i * 4 + 4));
            g.call(VSC, dev, start, SCRATCH, values.length);
        };
        const block = await record(g, [], () => { set(1, 5); set(0, 1, 2, 3); });
        g.call(APPLY, block);
        set(1, 5);                                              // not what the block restores
        g.drain();
        expect(rig.device.vertexConstantWords[4]).toBe(5);
        g.call(APPLY, block);
        g.drain();
        expect([0, 4, 8].map(i => rig.device.vertexConstantWords[i])).toEqual([1, 2, 3]);
    });

    test('a constant upload past the table reaches the device, one across its end by the trap', async () => {
        const g = await bootGuest();
        const { rig } = g;
        const dev = rig.devicePtr;
        const words = new Uint32Array(g.machine.memory.buffer);
        words.fill(7, SCRATCH >>> 2, (SCRATCH >>> 2) + 8);
        g.call(VSC, dev, 256, SCRATCH, 1);
        g.call(VSC, dev, 256, SCRATCH, 1);
        expect(g.ringWords()).toBe(2 * 8);
        g.drain();

        for (const [start, count] of [[255, 2], [0, 0], [0, 257]] as const) {
            expect(() => g.call(VSC, dev, start, SCRATCH, count)).toThrow(OUT_TRAP);
        }
        expect(g.ringWords()).toBe(0);
        expect(await g.trap(VSC, dev, 255, SCRATCH, 1)).toBe(0);
        const skipped = g.skipped();
        g.call(VSC, dev, 255, SCRATCH, 1);                      // the trap handler has told the table
        expect([g.ringWords(), g.skipped()]).toEqual([0, skipped + 1]);
    });

    test('a setter behind an Apply is not left waiting while the table holds the block\'s value', async () => {
        const g = await bootGuest();
        const dev = g.rig.devicePtr;
        const block = await record(g, [[RS, 7, 1]]);
        g.call(RS, dev, 7, 0);
        g.drain();
        g.call(APPLY, block);
        g.call(RS, dev, 7, 0);
        g.pass();
        g.call(RS, dev, 7, 1);
        g.drain();
        expect(g.rig.device.getRenderState(7)).toBe(1);
    });

    test('a second device does not write its state into the tables of the first', async () => {
        const g = await bootGuest();
        const dev = g.rig.devicePtr;
        g.call(RS, dev, 7, 1);
        g.drain();
        const other = Object.create(g.rig.device) as { guestPointer: number };
        other.guestPointer = dev + 0x1000;
        (other as any).syncSetterShadow(RS, 7, 0);
        g.call(RS, dev, 7, 0);
        g.drain();
        expect(g.rig.device.getRenderState(7)).toBe(0);
    });
});

/** xorshift32: a failure prints its seed and replays exactly. */
function rng(seed: number): (n: number) => number {
    let x = seed | 1;
    return (n) => {
        x ^= x << 13; x ^= x >>> 17; x ^= x << 5;
        return (x >>> 0) % n;
    };
}

describe.each(FRONTS)('a random program ends in the state D3D9 defines, %s', (_name, split) => {
    beforeEach(() => { splitFront = split; });

    for (const seed of [1, 2, 3, 4]) {
        test(`seed ${seed}`, async () => {
            const g = await bootGuest();
            const { rig } = g;
            const dev = rig.devicePtr;
            const pick = rng(seed * 0x9e3779b1);
            const one = <T>(list: readonly T[]): T => list[pick(list.length)]!;

            const textures = [0];
            for (let i = 0; i < 2; i++) textures.push(await made(g, `${DEV}CreateTexture`, dev, 4, 4, 1, 0, D3DFMT_A8R8G8B8, 1, OUT_ADDR, 0));
            const shader = async (create: string, tokens: number[]) => {
                const dv = new DataView(rig.mem.buffer);
                tokens.forEach((t, i) => dv.setUint32(0x3000 + i * 4, t >>> 0, true));
                return made(g, `${DEV}${create}`, dev, 0x3000, OUT_ADDR);
            };
            const psTokens = (r: number) => PS_TOKENS.map(t => (t === reg(8, 0) ? reg(8, r) : t));
            const vs = [0, await shader('CreateVertexShader', VS_TOKENS), await shader('CreateVertexShader', VS_TOKENS)];
            const ps = [0, await shader('CreatePixelShader', psTokens(0)), await shader('CreatePixelShader', PS_TOKENS)];

            // [setter, key args, values, how the device answers]
            type Key = { fn: string; key: number[]; values: readonly number[]; read(): number; register?: number };
            const keys: Key[] = [];
            for (const [state, values] of [[7, [0, 1]], [14, [0, 1]], [22, [1, 2, 3]], [24, [0, 8, 128]], [27, [0, 1]], [60, [0, 0x80000000, 0xffffffff]]] as const) {
                keys.push({ fn: RS, key: [state], values, read: () => rig.device.getRenderState(state) });
            }
            for (const sampler of [0, 1, 15]) for (const type of [1, 5, 6]) {
                keys.push({ fn: `${DEV}SetSamplerState`, key: [sampler, type], values: [1, 2, 3], read: () => rig.device.getSamplerState(sampler, type) });
            }
            for (const stage of [0, 1, 7]) for (const type of [1, 2, 4]) {
                keys.push({ fn: `${DEV}SetTextureStageState`, key: [stage, type], values: [1, 2, 4], read: () => rig.device.getTextureStageState(stage, type) });
            }
            for (const stage of [0, 1]) {
                keys.push({ fn: `${DEV}SetTexture`, key: [stage], values: textures, read: () => rig.device.getBoundTexturePtr(stage) });
            }
            keys.push({ fn: `${DEV}SetVertexShader`, key: [], values: vs, read: () => rig.device.getVertexShaderComPtr() });
            keys.push({ fn: `${DEV}SetPixelShader`, key: [], values: ps, read: () => rig.device.getPixelShaderComPtr() });

            // One key per register; its values are the addresses of the vectors.
            const words = new Uint32Array(g.machine.memory.buffer);
            const vectors = [[0, 0, 0, 0], [1, 2, 3, 4], [1, 2, 3, 5], [0x80000000, 0x7fc00001, CONSTANT_SHADOW_SENTINEL, 0]];
            vectors.flat().forEach((w, i) => { words[(VECTORS >>> 2) + i] = w; });
            const pointers = vectors.map((_, i) => VECTORS + i * 16);
            const constants: Key[] = [];
            for (const [fn, registers] of [[VSC, [0, 1, 2, 3, 254, 255]], [PSC, [0, 1, 2, 3, 222, 223]]] as const) {
                for (const register of registers) {
                    constants.push({
                        fn, key: [register], values: pointers, register,
                        read: () => {
                            const bank = fn === VSC ? rig.device.vertexConstantWords : rig.device.pixelConstantWords;
                            return pointers[vectors.findIndex(v => v.every((w, i) => bank[register * 4 + i] === w))] ?? 0;
                        },
                    });
                }
            }
            keys.push(...constants);
            const argsOf = (k: Key, v: number): number[] => k.register === undefined ? [...k.key, v] : [k.register, v, 1];
            /** One upload of up to four neighbouring registers; the caller's buffer is reused at once. */
            const upload = (into: Map<Key, number>) => {
                const at = pick(constants.length);
                const run = [constants[at]!];
                const wanted = 1 + pick(4);
                for (let next = constants[at + 1]; run.length < wanted && next?.fn === run[0]!.fn
                    && next.register === run[0]!.register! + run.length; next = constants[at + run.length]) run.push(next);
                run.forEach((k, i) => {
                    const v = pick(3) ? state.get(k)! : one(k.values);
                    into.set(k, v);
                    words.copyWithin((SCRATCH >>> 2) + i * 4, v >>> 2, (v >>> 2) + 4);
                });
                g.call(run[0]!.fn, dev, run[0]!.register!, SCRATCH, run.length);
            };

            const state = new Map<Key, number>(keys.map(k => [k, k.read() >>> 0]));
            const blocks: Array<{ ptr: number; values: Map<Key, number> }> = [];
            const newBlock = async () => {
                if (pick(3) === 0) {
                    expect(await g.trap(`${DEV}CreateStateBlock`, dev, 1, OUT_ADDR)).toBe(0);
                    blocks.push({ ptr: rig.u32(OUT_ADDR), values: new Map(state) });
                    return;
                }
                const values = new Map<Key, number>();
                for (let i = 0; i < 6; i++) { const k = one(keys); values.set(k, one(k.values)); }
                const ptr = await record(g, [...values].map(([k, v]) => [k.fn, ...argsOf(k, v)] as [string, ...number[]]),
                    () => { for (let i = pick(4); i > 0; i--) upload(values); });
                blocks.push({ ptr, values });
            };
            const check = (step: number) => {
                const got = keys.map(k => `${k.fn}(${k.key}) = ${k.read() >>> 0}`);
                expect({ seed, step, got }).toEqual({ seed, step, got: keys.map(k => `${k.fn}(${k.key}) = ${state.get(k)! >>> 0}`) });
            };

            let sent = 0, blockOps = 0;
            for (let step = 0; step < 6000; step++) {
                const op = pick(1000);
                if (op < 200) {
                    upload(state);
                    sent++;
                } else if (op < 800) {
                    const k = one(keys), v = one(k.values);
                    g.call(k.fn, dev, ...argsOf(k, v));
                    state.set(k, v);
                    sent++;
                } else if (op < 970 && blocks.length > 0) {
                    const b = one(blocks);
                    blockOps++;
                    if (op < 880) {
                        g.call(CAPTURE, b.ptr);
                        for (const k of b.values.keys()) b.values.set(k, state.get(k)!);
                    } else {
                        g.call(APPLY, b.ptr);
                        for (const [k, v] of b.values) state.set(k, v);
                    }
                } else if (op < 980 && blocks.length < 12) {
                    await newBlock();
                } else if (op === 980) {
                    // A DLL load re-emits every trampoline; the tables have to survive it.
                    g.dispatcher.applyPendingRegistrations();
                    g.machine.invalidateTranslationPages(STUB_BASE >>> 12, RIG_HEAP >>> 12);
                } else if (op > 980) {
                    g.drain();
                    check(step);
                }
                if (step % 5 === 0) g.pass();
            }
            g.drain();
            check(-1);
            const front = g.dispatcher.getWbufDeferStats();
            if (splitFront) {
                expect(front.frontTrapsPassed).toBeGreaterThan(200);
                expect(front.frontOverwritten).toBeGreaterThan(100);
            } else expect(front.frontHeld).toBe(0);
            expect(blockOps).toBeGreaterThan(500);
            // A third of the values are repeats by construction; most of them must not reach the ring.
            expect(g.skipped() / sent).toBeGreaterThan(0.25);
        }, 60_000);
    }
});

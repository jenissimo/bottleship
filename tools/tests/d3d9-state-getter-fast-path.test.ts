import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { registerFastPathD3D9Functions } from "../../src/worker/modules/d3d9/fast-path";
import { createStateExports } from "../../src/worker/modules/d3d9/state";
import { devices } from "../../src/worker/modules/d3d9/shared-state";
import { preserveMemBinding } from "./helpers/scoped-process-state";

preserveMemBinding();

const D3D_OK = 0;
const D3DERR_INVALIDCALL = 0x8876086c;
const DEVICE_PTR = 0x2a;
const ESP = 0x40;

type FastPath = (esp: number, view: DataView, mem: Uint8Array) => number | null;

let mem: Uint8Array;
let view: DataView;
const fast = new Map<string, FastPath>();
const trivial = new Set<string>();

function call(name: string, ...args: number[]): number | null {
    args.forEach((a, i) => view.setUint32(ESP + 4 + 4 * i, a, true));
    return fast.get(name)!(ESP, view, mem);
}

beforeEach(() => {
    mem = new Uint8Array(0x1000);
    view = new DataView(mem.buffer);
    Mem.bind(() => mem, (address, size) => address >= 0 && address + size <= mem.length);
    devices.set(DEVICE_PTR, {
        getRenderState: (state: number) => 0xf0000000 + state,
        getTextureStageState: (stage: number, type: number) => 0xe0000000 + stage * 256 + type,
        getSamplerState: (sampler: number, type: number) => 0xd0000000 + sampler * 256 + type,
    } as never);
    const dispatcher = new Proxy({}, {
        get: (_t, key) => key === "registerFastPath"
            ? (_dll: string, fn: string, impl: FastPath, options?: { trivial?: boolean }) => {
                fast.set(fn, impl);
                if (options?.trivial) trivial.add(fn);
            }
            : () => undefined,
    });
    registerFastPathD3D9Functions(dispatcher as never);
});

afterEach(() => {
    devices.delete(DEVICE_PTR);
});

const GETTERS: Array<[string, number[], number[]]> = [
    ["GetRenderState", [27], []],
    ["GetTextureStageState", [7, 1], [8, 1]],
    ["GetSamplerState", [257, 5], [16, 5]],
];

describe("D3D9 state getters on the fast path", () => {
    for (const [method, good, badStage] of GETTERS) {
        const name = `IDirect3DDevice9_${method}`;
        test(`${method} answers what the full thunk answers`, () => {
            const slow = createStateExports()[name]!;
            expect(call(name, DEVICE_PTR, ...good, 0x100)).toBe(D3D_OK);
            expect(slow(null, mem, [DEVICE_PTR, ...good, 0x200])).toBe(D3D_OK);
            expect(view.getUint32(0x100, true)).not.toBe(0);
            expect(view.getUint32(0x100, true)).toBe(view.getUint32(0x200, true));
            expect(trivial.has(name)).toBe(true);
        });

        test(`${method} leaves what the full thunk rejects to it`, () => {
            const slow = createStateExports()[name]!;
            const bad = [[0xdead, ...good, 0x100], [DEVICE_PTR, ...good, 0], [DEVICE_PTR, ...good, mem.length - 2]];
            if (badStage.length) bad.push([DEVICE_PTR, ...badStage, 0x100]);
            for (const args of bad) {
                expect(call(name, ...args)).toBeNull();
                expect(slow(null, mem, args)! >>> 0).toBe(D3DERR_INVALIDCALL);
            }
            expect(view.getUint32(0x100, true)).toBe(0);
        });
    }
});
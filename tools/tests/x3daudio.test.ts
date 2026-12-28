/**
 * X3DAUDIO1_7.dll through its 32-bit structures, against what the DLL of Windows answers to the
 * same cases (fixtures/x3daudio-native.ts measures them).
 */

import { beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { x3daudio1_7Module } from "../../src/worker/api/x3daudio1_7.api";
import { resolveThunkedDllAlias } from "../../src/worker/core/dll-aliases";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import type { Process } from "../../src/worker/core/process";
import { X3DAudio1_7 } from "../../src/worker/modules/x3daudio1_7";
import { UNTOUCHED, type X3DCase, type X3DResult } from "./fixtures/x3daudio-native";

const measured = JSON.parse(readFileSync(new URL("./fixtures/x3daudio-native.json", import.meta.url), "utf8")) as { case: X3DCase; result: X3DResult }[];

const END = 0x4000, HANDLE = 0x100, LISTENER = 0x200, EMITTER = 0x300, SETTINGS = 0x400, FREE = 0x500;
const module = new X3DAudio1_7();
let mem: Uint8Array, view: DataView, free = FREE;

beforeAll(() => module.initialize({} as Process));

function newMemory(): void {
    mem = new Uint8Array(END);
    view = new DataView(mem.buffer);
    free = FREE;
    Mem.bind(() => mem, (address, size) => address >= 0x100 && address + size <= END);
}
const call = (name: string, ...args: number[]) =>
    module.exports[name]!({} as Parameters<(typeof module.exports)[string]>[0], mem, args);
const putFloats = (at: number, values: readonly number[]): void => values.forEach((value, i) => view.setFloat32(at + 4 * i, value, true));
const getFloats = (at: number, count: number): number[] => Array.from({ length: count }, (_, i) => view.getFloat32(at + 4 * i, true));
/** Writes the words behind everything written so far; 0 for a pointer that the case leaves out. */
function floats(values: readonly number[] | undefined): number {
    if (!values) return 0;
    const at = free;
    free += 4 * values.length;
    putFloats(at, values);
    return at;
}
function curve(points: [number, number][] | undefined): number {
    if (!points) return 0;
    const values = floats(points.flat()), at = free;
    free += 8;
    view.setUint32(at, values, true);
    view.setUint32(at + 4, points.length, true);
    return at;
}
const vectors = (body: X3DCase["listener"]): number[] =>
    [...body.front ?? [0, 0, 1], ...body.top ?? [0, 1, 0], ...body.position ?? [0, 0, 0], ...body.velocity ?? [0, 0, 0]];
const speedBits = (speed: number): number => { putFloats(HANDLE, [speed]); return view.getUint32(HANDLE, true); };

function run(one: X3DCase): X3DResult {
    newMemory();
    const { listener: L, emitter: E, sources, speakers } = one;
    putFloats(LISTENER, vectors(L));
    view.setUint32(LISTENER + 48, floats(L.cone), true);
    view.setUint32(EMITTER, floats(E.cone), true);
    putFloats(EMITTER + 4, [...vectors(E), E.innerRadius ?? 0, E.innerRadiusAngle ?? 0]);
    view.setUint32(EMITTER + 60, sources, true);
    putFloats(EMITTER + 64, [E.channelRadius ?? 0]);
    [floats(E.azimuths), curve(E.volume), curve(E.lfe), curve(E.lpfDirect), curve(E.lpfReverb), curve(E.reverb)]
        .forEach((pointer, i) => view.setUint32(EMITTER + 68 + 4 * i, pointer, true));
    putFloats(EMITTER + 92, [E.distanceScaler ?? 1, E.dopplerScaler ?? 1]);
    const matrix = floats(new Array(sources * speakers).fill(UNTOUCHED)), delays = floats(new Array(speakers).fill(UNTOUCHED));
    [matrix, delays, sources, speakers].forEach((value, i) => view.setUint32(SETTINGS + 4 * i, value, true));
    putFloats(SETTINGS + 16, new Array(8).fill(UNTOUCHED));

    call("X3DAudioInitialize", one.mask, speedBits(one.speed), HANDLE);
    const handle = Array.from({ length: 5 }, (_, i) => view.getUint32(HANDLE + 4 * i, true));
    call("X3DAudioCalculate", HANDLE, LISTENER, EMITTER, one.flags, SETTINGS);
    return { handle, matrix: getFloats(matrix, sources * speakers), delays: getFloats(delays, speakers), values: getFloats(SETTINGS + 16, 8) };
}

/** The DLL works with approximations of the angles. */
const TOLERANCE = 2e-3;
function differences(ours: readonly number[], native: readonly number[]): string[] {
    return native.flatMap((value, i) => Math.abs(ours[i]! - value) <= TOLERANCE * Math.max(1, Math.abs(value)) ? [] : [`[${i}] ${ours[i]}, Windows ${value}`]);
}

describe("X3DAudio1_7", () => {
    test("answers as the DLL of Windows, and leaves alone what the flags do not ask for", () => {
        expect(measured.length).toBeGreaterThan(70);
        for (const { case: one, result: native } of measured) {
            const ours = run(one);
            const wrong = (["matrix", "delays", "values"] as const).flatMap(part => differences(ours[part], native[part]).map(text => `${part}${text}`));
            expect({ one, wrong }).toEqual({ one, wrong: [] });
            expect(ours.handle).toEqual(native.handle);
        }
    });

    test("writes nothing when it cannot read what it is given", () => {
        const one = measured.find(({ case: { sources, emitter } }) => sources > 1 && emitter.volume)!.case;
        run(one);
        for (const [at, what] of [[EMITTER + 68, "azimuths"], [SETTINGS + 8, "channel count"]] as const) {
            run(one);
            view.setUint32(at, 0xffffff00, true);
            putFloats(SETTINGS + 16, new Array(8).fill(UNTOUCHED));
            const before = mem.slice();
            call("X3DAudioCalculate", HANDLE, LISTENER, EMITTER, one.flags, SETTINGS);
            expect({ what, same: Buffer.compare(mem, before) === 0 }).toEqual({ what, same: true });
        }
    });

    test("exports two cdecl functions under the ordinals of the DLL", () => {
        expect(x3daudio1_7Module.functions.map(({ name, ordinal, callingConvention, params }) => [name, ordinal, callingConvention, params.length]))
            .toEqual([["X3DAudioCalculate", 1, "cdecl", 5], ["X3DAudioInitialize", 2, "cdecl", 3]]);
    });

    test("stands for the versions that give the same results, not for the older ones", () => {
        for (const version of [4, 5, 6, 7]) expect(resolveThunkedDllAlias(`X3DAudio1_${version}.dll`)).toBe("x3daudio1_7");
        for (const version of [0, 1, 2, 3]) expect(resolveThunkedDllAlias(`X3DAudio1_${version}.dll`)).not.toBe("x3daudio1_7");
    });
});

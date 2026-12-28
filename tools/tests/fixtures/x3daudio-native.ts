/**
 * Measures x3daudio-native.json: what the X3DAUDIO1_7.dll of this Windows answers to a list
 * of cases. Windows only: `bun tools/tests/fixtures/x3daudio-native.ts`.
 */

import { dlopen, FFIType as T, ptr } from "bun:ffi";
import { writeFileSync } from "node:fs";

type Vector = [number, number, number];
type Curve = [number, number][];
/** In the order of X3DAUDIO_CONE. */
type Cone = [number, number, number, number, number, number, number, number];
interface Body { front?: Vector; top?: Vector; position?: Vector; velocity?: Vector; cone?: Cone }

/** Vectors default to a body at the origin that looks to the front, the scalers and the channel count to 1, the rest to 0. */
export interface X3DCase {
    mask: number; speed: number; flags: number; sources: number; speakers: number;
    listener: Body;
    emitter: Body & {
        innerRadius?: number; innerRadiusAngle?: number; channelRadius?: number; azimuths?: number[];
        volume?: Curve; lfe?: Curve; lpfDirect?: Curve; lpfReverb?: Curve; reverb?: Curve; distanceScaler?: number; dopplerScaler?: number;
    };
}
/** What was in the output before the call. */
export const UNTOUCHED = -99;
export interface X3DResult {
    handle: number[]; matrix: number[]; delays: number[];
    /** LPFDirectCoefficient and the seven values after it. */
    values: number[];
}

function measure(calls: ReturnType<typeof open>, one: X3DCase): X3DResult {
    const alive: ArrayBufferView[] = [];
    const address = (view: ArrayBufferView): bigint => { alive.push(view); return BigInt(ptr(view)); };
    const floats = (values?: number[]): bigint => values ? address(new Float32Array(values)) : 0n;
    const curve = (points?: Curve): bigint => {
        if (!points) return 0n;
        const view = new DataView(new ArrayBuffer(12));
        view.setBigUint64(0, floats(points.flat()), true);
        view.setUint32(8, points.length, true);
        return address(view);
    };
    const { listener: L, emitter: E, sources, speakers } = one;
    const vectors = (view: DataView, at: number, body: Body): void =>
        [...body.front ?? [0, 0, 1], ...body.top ?? [0, 1, 0], ...body.position ?? [0, 0, 0], ...body.velocity ?? [0, 0, 0]]
            .forEach((value, i) => view.setFloat32(at + 4 * i, value, true));

    // The 64-bit structures; the pointers make them longer than the 32-bit ones.
    const handle = new Uint32Array(5), listener = new DataView(new ArrayBuffer(56));
    const emitter = new DataView(new ArrayBuffer(128)), settings = new DataView(new ArrayBuffer(56));
    vectors(listener, 0, L);
    listener.setBigUint64(48, floats(L.cone), true);
    emitter.setBigUint64(0, floats(E.cone), true);
    vectors(emitter, 8, E);
    emitter.setFloat32(56, E.innerRadius ?? 0, true);
    emitter.setFloat32(60, E.innerRadiusAngle ?? 0, true);
    emitter.setUint32(64, sources, true);
    emitter.setFloat32(68, E.channelRadius ?? 0, true);
    [floats(E.azimuths), curve(E.volume), curve(E.lfe), curve(E.lpfDirect), curve(E.lpfReverb), curve(E.reverb)]
        .forEach((pointer, i) => emitter.setBigUint64(72 + 8 * i, pointer, true));
    emitter.setFloat32(120, E.distanceScaler ?? 1, true);
    emitter.setFloat32(124, E.dopplerScaler ?? 1, true);
    const matrix = new Float32Array(sources * speakers).fill(UNTOUCHED), delays = new Float32Array(speakers).fill(UNTOUCHED);
    settings.setBigUint64(0, address(matrix), true);
    settings.setBigUint64(8, address(delays), true);
    settings.setUint32(16, sources, true);
    settings.setUint32(20, speakers, true);
    for (let i = 0; i < 8; i++) settings.setFloat32(24 + 4 * i, UNTOUCHED, true);

    calls.X3DAudioInitialize(one.mask, one.speed, ptr(handle));
    calls.X3DAudioCalculate(ptr(handle), ptr(listener), ptr(emitter), one.flags, ptr(settings));
    const short = (value: number): number => Number(value.toPrecision(7));
    return {
        handle: [...handle], matrix: [...matrix].map(short), delays: [...delays].map(short),
        values: Array.from({ length: 8 }, (_, i) => short(settings.getFloat32(24 + 4 * i, true))),
    };
}

const open = () => dlopen("C:\\Windows\\System32\\X3DAudio1_7.dll", {
    X3DAudioInitialize: { args: [T.u32, T.f32, T.ptr], returns: T.void },
    X3DAudioCalculate: { args: [T.ptr, T.ptr, T.ptr, T.u32, T.ptr], returns: T.void },
}).symbols;

const LAYOUTS = [[4, 1], [3, 2], [0xb, 3], [0x107, 4], [0x33, 4], [0x3b, 5], [0x3f, 6], [0x60f, 6], [0xff, 8], [0x63f, 8]] as const;
const HAS_LFE = 0x8, HAS_CENTER = 0x4, EVERYTHING = 0x7d, DELAY = 0x2, ZEROCENTER = 0x10000, REDIRECT_TO_LFE = 0x20000;

/** Cases with every field in use, the same ones in every run. */
function mixed(count: number): X3DCase[] {
    let seed = 1;
    const next = (): number => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32;
    const between = (low: number, high: number): number => Number((low + next() * (high - low)).toFixed(3));
    const pick = <X>(from: readonly X[]): X => from[Math.floor(next() * from.length)]!;
    const maybe = <X>(chance: number, make: () => X): X | undefined => next() < chance ? make() : undefined;
    const vector = (size: number): Vector => [between(-size, size), between(-size, size), between(-size, size)];
    const turned = (): Pick<Body, "front" | "top"> => {
        const a = next() * 6, b = next() * 3 - 1.5, sinA = Math.sin(a), cosA = Math.cos(a), sinB = Math.sin(b), cosB = Math.cos(b);
        return { front: [sinA * cosB, sinB, cosA * cosB], top: [-sinA * sinB, cosB, -cosA * sinB] };
    };
    const curve = (): Curve => { const n = pick([2, 3, 4]); return Array.from({ length: n }, (_, i) => [i / (n - 1), between(0, 1)]); };
    const cone = (): Cone => {
        const inner = between(0, 6.2), outer = between(inner, 6.28);
        return [inner, outer, between(0, 2), between(0, 2), between(0, 1), between(0, 1), between(0, 2), between(0, 2)];
    };
    return Array.from({ length: count }, (_, i): X3DCase => {
        const [mask, speakers] = LAYOUTS[i % LAYOUTS.length]!, sources = next() < 0.6 ? 1 : pick([2, 3, 4, 5]);
        return {
            mask, speakers, sources, speed: pick([343.5, 100, 1]),
            flags: EVERYTHING | (speakers === 2 ? DELAY : 0) | (mask & HAS_LFE && next() < 0.3 ? REDIRECT_TO_LFE : 0)
                | (mask & HAS_CENTER && speakers > 1 && next() < 0.3 ? ZEROCENTER : 0),
            listener: { ...maybe(0.5, turned), position: maybe(0.5, () => vector(5)), velocity: maybe(0.5, () => vector(60)), cone: maybe(0.3, cone) },
            emitter: {
                ...maybe(0.5, turned), position: vector(pick([1, 5, 50])), velocity: maybe(0.5, () => vector(60)), cone: maybe(0.3, cone),
                innerRadius: maybe(0.4, () => between(0, 10)), innerRadiusAngle: maybe(0.4, () => between(0, 0.78)), channelRadius: maybe(0.7, () => between(0, 5)),
                azimuths: sources > 1 ? Array.from({ length: sources }, () => next() < 0.15 ? 2 * Math.PI : between(0, 6.28)) : undefined,
                volume: maybe(0.4, curve), lfe: maybe(0.4, curve), lpfDirect: maybe(0.4, curve), lpfReverb: maybe(0.4, curve), reverb: maybe(0.4, curve),
                distanceScaler: pick([1, 10, 3.5]), dopplerScaler: pick([1, 0, 0.5, 3]),
            },
        };
    });
}

function edges(): X3DCase[] {
    const cone: Cone = [0, 0, 1.5, 0.5, 0.7, 0.2, 2, 0.2], full: Cone = [6.2831855, 6.2831855, 1.5, 0.5, 0.7, 0.2, 2, 0.2];
    const quad = (emitter: X3DCase["emitter"], listener: Body = {}, flags = EVERYTHING): X3DCase =>
        ({ mask: 0x33, speakers: 4, sources: 1, speed: 343.5, flags, listener, emitter });
    const stereo = (emitter: X3DCase["emitter"]): X3DCase => ({ ...quad(emitter, {}, EVERYTHING | DELAY), mask: 3, speakers: 2 });
    return [
        // At the place of the listener, and just apart from it.
        quad({}), quad({ position: [1e-7, 0, 0], velocity: [3, 1, 2] }), stereo({ position: [1e-7, 1, 0] }), stereo({ position: [1e-5, 0, 0], velocity: [3, 1, 2] }),
        quad({ cone }, { cone }), quad({ cone: full }, { cone: full }),
        // Above, on the axis of a speaker, behind.
        quad({ position: [0, 3, 0], distanceScaler: 10 }), quad({ position: [1, 0, 1] }), quad({ position: [0, 0, -2], cone }), quad({ position: [0, 0, 2], cone: full }),
        // Faster than sound.
        quad({ position: [0, 0, 2], velocity: [0, 0, -500] }), quad({ position: [0, 0, 2] }, { velocity: [0, 0, 500] }),
        // Inside the inner radius, and in its inner half.
        quad({ position: [2, 0, 1], innerRadius: 3 }), quad({ position: [0.5, 0, 0.25], innerRadius: 3 }), quad({ position: [1, 5, 1], innerRadius: 3, innerRadiusAngle: 0.5 }),
        // Two points of a curve at one distance.
        quad({ position: [0, 0, 4], distanceScaler: 10, volume: [[0, 0.5], [0.4, 0.2], [0.4, 0.9], [1, 1]] }),
        // Only the distance, and only the filter of the direct path.
        quad({ position: [1, 2, 3] }, {}, 0), quad({ position: [1, 2, 3] }, {}, 0x4),
        // A mask that names no layout.
        { ...quad({ position: [1, 0, 3] }), mask: 7, speakers: 3 },
    ];
}

if (import.meta.main) {
    const calls = open();
    const lines = [...edges(), ...mixed(60)].map(one => JSON.stringify({ case: one, result: measure(calls, one) }));
    writeFileSync(new URL("./x3daudio-native.json", import.meta.url), `[\n${lines.join(",\n")}\n]\n`);
}

import type { D3D1xSink } from "../../src/worker/backends/d3d1x/commands";
import type { WwtCompiler } from "../../src/worker/wwt/translator";
import { installD3D1x } from "../../src/worker/wwt/win64/d3d";
import { Win64Machine, type Win64Options } from "../../src/worker/wwt/win64/machine";
import { fakeScreen } from "../tests/helpers/fake-screen";

export const variants = ["d3d10", "d3d10_1", "d3d11"] as const;
export const pixelBytes = 64 * 64 * 4;
export const recordBytes = 36 + pixelBytes;

export function isIndexed(name: string) {
    return name.startsWith("indexed-") || name.startsWith("resize-");
}

const palette = [[32, 64, 128, 255], [53, 230, 204, 255], [255, 120, 76, 255]];

function pixelColor(pixels: Uint8Array, offset: number): number {
    for (let color = 0; color < palette.length; ++color) {
        const rgba = palette[color];
        let i = 0;
        while (i < 4 && Math.abs(pixels[offset + i] - rgba[i]) <= 1) ++i;
        if (i === 4) return color;
    }
    return -1;
}

/** Independently classify the observed colors, then check the near square wins the overlap. */
export function verifyIndexedPixels(pixels: Uint8Array, source: string) {
    if (pixels.length !== pixelBytes) throw new Error(`${source}: invalid RGBA extent`);
    const counts = [0, 0, 0];
    for (let y = 0; y < 64; ++y) {
        for (let x = 0; x < 64; ++x) {
            const offset = (y * 64 + x) * 4;
            const color = pixelColor(pixels, offset);
            const near = x >= 8 && x < 40 && y >= 8 && y < 40;
            const far = x >= 24 && x < 56 && y >= 24 && y < 56;
            const parity = ((x >> 3) ^ (y >> 3)) & 1;
            const expected = near ? 1 + parity : far ? 2 - parity : 0;
            if (color !== expected) {
                throw new Error(`${source} (${x},${y}): RGBA ${pixels.subarray(offset, offset + 4)}, expected ${palette[expected]}`);
            }
            ++counts[color];
        }
    }
    const [background, cyan, orange] = counts;
    if (background !== 2304 || cyan !== 896 || orange !== 896) {
        throw new Error(`${source}: incorrect background, cyan and orange pixel totals: ${counts}`);
    }
    return { background, cyan, orange };
}

export function verifyIndexedWork(name: string, frames: number, com: ReturnType<typeof installD3D1x>,
    indexedDraws: number, indices: number) {
    const d11 = name.endsWith("d3d11");
    const probes = name.startsWith("resize-") ? frames : 0;
    // The D3D11 probe releases the application's RTV before attempt three.
    const resizes = (d11 ? 2 : 1) * probes;
    const releases = (d11 ? 16 : 15) * frames + probes + resizes;
    if (com.resizes !== resizes || com.resizeFailures !== 4 * probes - resizes || com.clears !== frames + probes ||
        com.depthClears !== frames || com.indexedDraws !== frames || com.released !== releases ||
        indexedDraws !== frames || indices !== frames * 12) {
        throw new Error(`${name}: expected ${frames} indexed draws, got ${indexedDraws}, ${indices} indices, COM ${JSON.stringify(com)}`);
    }
}

/** Cross-check the fixed input script independently of the game executable and its reported state. */
export function verifyTranscript(name: string, trace: Uint8Array, vertices: number) {
    const frames = trace.length / recordBytes;
    if (isIndexed(name)) {
        if (vertices !== 12 * frames) throw new Error("Unexpected indexed vertex count");
        const invalid = 0x887a0001; // DXGI_ERROR_INVALID_CALL
        const resize = new Uint32Array([invalid, invalid, name.endsWith("d3d11") ? 0 : invalid, 0, 32, 32, 64, 64]);
        let counts: ReturnType<typeof verifyIndexedPixels> | undefined;
        for (let i = 0; i < frames; ++i) {
            const input = traceInput(trace, i);
            if (name.startsWith("resize-")) input.check(resize);
            counts = verifyIndexedPixels(input.pixels, `${name} Windows frame ${i}`);
        }
        return counts;
    }
    if (!name.startsWith("game-")) {
        if (vertices !== 3 * frames) throw new Error("Unexpected triangle count");
        return;
    }
    const standard = "4" + "1".repeat(16) + "0".repeat(16) + "2".repeat(16);
    const script = frames === 65 ? standard + "0".repeat(16) : frames === 206 ? standard + "0".repeat(156) + "4" : "";
    if (!script || [...script].some((key, i) => Number(key) !== traceInput(trace, i).keys)) return;
    if (vertices !== (frames === 65 ? 44142 : 136164)) throw new Error("Unexpected number of submitted vertices");
    const reset = [0, 0, 3, 32, 0, 1, 696, 0x5970f26c];
    const end = [203, 11, 0, 32, 1, 1, 1236, 0xaa538558];
    for (const [index, state] of [
        [0, reset],
        [16, [16, 0, 3, 16, 0, 1, 696, 0x3d49b89c]],
        [32, [32, 5, 3, 16, 0, 1, 678, 0x8127ac77]],
        [48, [48, 6, 2, 32, 0, 1, 624, 0x0f38c0fc]],
        [64, [64, 6, 2, 32, 0, 1, 654, 0xc7a7df00]],
        [203, end], [204, end], [205, reset],
    ] as const) {
        if (index < frames) traceInput(trace, index).check(new Uint32Array(state));
    }
}

export function boot(compiler: WwtCompiler, sink: D3D1xSink, exe: Uint8Array, options?: Win64Options, base?: bigint) {
    const machine = new Win64Machine(compiler, options);
    const com = installD3D1x(machine.imports, machine.memory, sink, fakeScreen().screen);
    const entry = machine.load(exe, base);
    const out = machine.memory.allocate(32);
    const state = new Uint32Array(8);
    let serial = 0;
    function frame(keys: number, clearsPerFrame = 1) {
        const result = Number(machine.invoke([1n, BigInt(keys), out]) & 0xffffffffn);
        ++serial;
        if (result !== 0 || com.invalidCalls || com.liveObjects || com.created !== com.released ||
            com.clears !== serial * clearsPerFrame || com.draws !== serial || com.presents !== serial) {
            throw new Error(`Frame ${serial}, HRESULT 0x${result.toString(16)}, COM ${JSON.stringify(com)}`);
        }
        const view = machine.memory.view(out, 32);
        for (let i = 0; i < 8; ++i) state[i] = view.getUint32(4 * i, true);
        return state;
    }
    return { machine, com, entry, frame };
}

export function traceInput(trace: Uint8Array, index: number) {
    const offset = index * recordBytes;
    if (trace.length % recordBytes || offset + recordBytes > trace.length) throw new Error("Invalid native trace size");
    const record = new DataView(trace.buffer, trace.byteOffset + offset, recordBytes);
    return {
        keys: record.getUint32(0, true),
        pixels: trace.subarray(offset + 36, offset + recordBytes),
        check(state: Uint32Array) {
            for (let i = 0; i < 8; ++i) {
                const expected = record.getUint32(4 + 4 * i, true);
                if (expected !== state[i]) {
                    throw new Error(`Frame ${index}, state[${i}] is ${state[i]}, expected ${expected}`);
                }
            }
        },
    };
}

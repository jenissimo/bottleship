import { readFileSync } from "node:fs";
import { strict as assert } from "node:assert";
import { WwtCompiler } from "../../src/worker/wwt/translator";
import type { D3D1xDepth, D3D1xDraw } from "../../src/worker/backends/d3d1x/commands";
import { DxbcTranslator } from "../../src/worker/backends/d3d1x/translator";
import { boot, recordBytes, traceInput, variants, verifyIndexedWork, verifyTranscript } from "./fixture";

function checkIndexed(command: D3D1xDraw, clearedDepth?: D3D1xDepth) {
    const { index, vertices } = command;
    assert(index && clearedDepth);
    assert.equal(command.depth, clearedDepth);
    assert.equal(vertices.length, 8 * 32);
    assert.deepEqual([index.format, index.offset, index.firstIndex, index.indexCount, index.baseVertex], [57, 2, 1, 12, -1]);
    const ib = new DataView(index.bytes.buffer, index.bytes.byteOffset, index.bytes.length);
    assert.deepEqual(Array.from({ length: ib.byteLength / 2 }, (_, i) => ib.getUint16(i * 2, true)),
        [8, 7, 1, 2, 3, 3, 2, 4, 5, 6, 7, 7, 6, 8]);
    const constants = command.vsConstants?.[0], texture = command.psTextures?.[0];
    assert(constants && texture);
    const cb = new DataView(constants.buffer, constants.byteOffset, constants.length);
    assert.deepEqual(Array.from({ length: cb.byteLength / 4 }, (_, i) => cb.getFloat32(i * 4, true)),
        [0.125, -0.125, 0, 0]);
    assert.deepEqual([texture.width, texture.height, texture.format, texture.rowPitch], [4, 4, 28, 16]);
    const texels = new DataView(texture.bytes.buffer, texture.bytes.byteOffset, texture.bytes.length);
    for (let i = 0; i < 16; ++i) {
        assert.equal(texels.getUint32(4 * i, true), (i ^ (i >> 2)) & 1 ? 0xff4c78ff : 0xffcce635);
    }
    assert.deepEqual(command.psSamplers?.[0], {
        filter: 0, addressU: 3, addressV: 3, addressW: 3, minLOD: 0, maxLOD: 0,
    });
    return index.indexCount;
}

const read = (path: string) => new Uint8Array(readFileSync(path));
const compiler = await WwtCompiler.fromBytes(read("public/wwt-provider/wwt_abi11.wasm"), "fast");
const dxbc = new DxbcTranslator(new WebAssembly.Module(read("public/wwt-dxbc.wasm")));
const high = process.argv.includes("--high");
const resize = process.argv.includes("--resize");
const indexed = resize || process.argv.includes("--indexed");
const memory64 = high || process.argv.includes("--memory64");
const root = "tools/wwt64-fixtures/out/";
const prefixes = resize ? ["resize-"] : indexed ? ["indexed-"] : high ? ["game-"] : ["", "game-"];
for (const variant of high && !indexed ? ["d3d11"] : variants) {
    for (const prefix of prefixes) {
        const name = prefix + variant;
        const trace = read(root + name + ".trace");
        const frames = trace.length / recordBytes;
        if (!frames || !Number.isInteger(frames)) throw new Error(`Incomplete ${name} reference`);
        let draws = 0, clears = 0, presents = 0, vertices = 0, expectedVertices = 0;
        let depthClears = 0, indexedDraws = 0, indices = 0, targetResizes = 0;
        const resizesPerFrame = variant === "d3d11" ? 2 : 1;
        let clearedDepth: D3D1xDepth | undefined;
        const run = boot(compiler, {
            clear(target, color) {
                assert.equal(target.api, variant === "d3d11" ? 110 : variant === "d3d10" ? 100 : 101);
                const initial = resize && clears % 2 === 0;
                const size = initial ? 32 : 64;
                assert.deepEqual([target.format, target.width, target.height], [28, size, size]);
                if (indexed) assert.deepEqual(color, initial ? [1, 0, 1, 1] : [0.125, 0.25, 0.5, 1]);
                ++clears;
            },
            resizeBuffers(old, next) {
                assert(resize);
                assert.equal(clears, 2 * presents + 1);
                assert.equal(next.api, old.api);
                const oldSize = targetResizes % resizesPerFrame === 0 ? 32 : 64;
                assert.deepEqual([old.width, old.height, old.format], [oldSize, oldSize, 28]);
                assert.deepEqual([next.width, next.height, next.format], [64, 64, 28]);
                ++targetResizes;
                return 0;
            },
            clearDepthStencil(depth, flags, value, stencil) {
                assert(indexed);
                assert.deepEqual([depth.width, depth.height, depth.format, flags, value, stencil], [64, 64, 40, 1, 1, 0]);
                clearedDepth = depth;
                ++depthClears;
            },
            draw(target, command) {
                if (resize) assert.deepEqual([target.width, target.height], [64, 64]);
                assert.equal(command.stride, 32);
                assert.equal(command.topology, 4);
                if (indexed) {
                    const count = checkIndexed(command, clearedDepth);
                    clearedDepth = undefined;
                    ++indexedDraws;
                    indices += count;
                    vertices += count;
                } else {
                    assert.equal(command.vertices.length, command.vertexCount * 32);
                    vertices += command.vertexCount;
                }
                if (!draws) {
                    const program = dxbc.translate(command.vertexShader, command.pixelShader);
                    assert.equal(program.inputs.length, 2);
                    if (indexed) {
                        assert(program.vertex.bindings.some(b => b.kind === "constant-buffer" && b.slot === 0 && b.size === 16));
                        assert(program.pixel.bindings.some(b => b.kind === "texture" && b.slot === 0 && b.dimension === "2d"));
                        assert(program.pixel.bindings.some(b => b.kind === "sampler" && b.slot === 0 && !b.comparison));
                    }
                }
                ++draws;
            },
            present(target) {
                if (resize) assert.deepEqual([target.width, target.height], [64, 64]);
                ++presents;
                return 0;
            },
        }, read(root + name + ".exe"), { memory64, guestMiB: high ? 4128 : 32 }, high ? 0x100400000n : undefined);
        if (high) assert(run.entry > 0xffffffffn && run.machine.memory.thunkBase > 0xffffffff);
        for (let i = 0; i < frames; ++i) {
            const input = traceInput(trace, i);
            const state = run.frame(input.keys, resize ? 2 : 1);
            input.check(state);
            if (resize) assert.equal(targetResizes, (i + 1) * resizesPerFrame);
            if (indexed) {
                assert.equal(depthClears, i + 1);
                verifyIndexedWork(name, i + 1, run.com, indexedDraws, indices);
            }
            expectedVertices += indexed ? 12 : prefix === "game-" ? state[6] : 3;
        }
        assert.deepEqual([clears, draws, presents, vertices], [resize ? 2 * frames : frames, frames, frames, expectedVertices]);
        const referencePixelsPerFrame = verifyTranscript(name, trace, vertices);
        console.log({ name, memory64, entry: "0x" + run.entry.toString(16), frames, vertices,
            ...(indexed && { clears, depthClears, indexedDraws, indices, presents, referencePixelsPerFrame }),
            ...(resize && { resizes: run.com.resizes, resizeFailures: run.com.resizeFailures, targetResizes }),
            releases: run.com.released, ...run.machine.stats });
    }
}

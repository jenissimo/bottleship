import { readFileSync } from "node:fs";
import { strict as assert } from "node:assert";
import { WwtCompiler } from "../../src/worker/wwt/translator";
import { DxbcTranslator } from "../../src/worker/backends/d3d1x/translator";
import { boot, recordBytes, traceInput, variants, verifyTranscript } from "./fixture";

const read = (path: string) => new Uint8Array(readFileSync(path));
const compiler = await WwtCompiler.fromBytes(read("public/wwt-provider/wwt_abi11.wasm"), "fast");
const dxbc = new DxbcTranslator(new WebAssembly.Module(read("public/wwt-dxbc.wasm")));
const high = process.argv.includes("--high");
const memory64 = high || process.argv.includes("--memory64");
const root = "tools/wwt64-fixtures/out/";
for (const variant of high ? ["d3d11"] : variants) {
    for (const game of high ? [true] : [false, true]) {
        const name = (game ? "game-" : "") + variant;
        const trace = read(root + name + ".trace");
        const frames = trace.length / recordBytes;
        if (!frames || !Number.isInteger(frames)) throw new Error(`Incomplete ${name} reference`);
        let draws = 0, clears = 0, presents = 0, vertices = 0, expectedVertices = 0;
        const run = boot(compiler, {
            clear(target) {
                assert.equal(target.api, variant === "d3d11" ? 110 : variant === "d3d10" ? 100 : 101);
                assert.deepEqual([target.format, target.width, target.height], [28, 64, 64]);
                ++clears;
            },
            draw(_, command) {
                assert.equal(command.stride, 32);
                assert.equal(command.topology, 4);
                assert.equal(command.vertices.length, command.vertexCount * 32);
                if (!draws) {
                    const program = dxbc.translate(command.vertexShader, command.pixelShader);
                    assert.equal(program.inputs.length, 2);
                }
                ++draws;
                vertices += command.vertexCount;
            },
            present() { ++presents; return 0; },
        }, read(root + name + ".exe"), { memory64, guestMiB: high ? 4128 : 32 }, high ? 0x100400000n : undefined);
        if (high) assert(run.entry > 0xffffffffn && run.machine.memory.thunkBase > 0xffffffff);
        for (let i = 0; i < frames; ++i) {
            const input = traceInput(trace, i);
            const state = run.frame(input.keys);
            input.check(state);
            expectedVertices += game ? state[6] : 3;
        }
        assert.deepEqual([clears, draws, presents, vertices], [frames, frames, frames, expectedVertices]);
        verifyTranscript(name, trace, vertices);
        console.log({ name, memory64, entry: "0x" + run.entry.toString(16), frames, vertices,
            releases: run.com.released, ...run.machine.stats });
    }
}

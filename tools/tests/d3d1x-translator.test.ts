import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { parseDxbcShader } from "../../src/worker/backends/d3d1x/dxbc";
import { DxbcError, DxbcTranslator } from "../../src/worker/backends/d3d1x/translator";

const wasm = new URL("../../public/wwt-dxbc.wasm", import.meta.url);
const corpus = new URL("../../vendor/webwindows/crates/d3dgpu-dxbc/tests/fixtures/", import.meta.url);
const fixture = (name: string) => readFileSync(new URL(`${name}.dxbc`, corpus));
const translator = new DxbcTranslator(new WebAssembly.Module(readFileSync(wasm)));

function pixel(...instructions: number[]): Uint8Array {
    const words = new Uint32Array(13 + instructions.length);
    words[0] = 0x43425844; // DXBC
    words.set([1, words.byteLength, 1, 36, 0x52444853, words.byteLength - 44, 0x41, words.length - 11], 5);
    words.set(instructions, 13);
    return new Uint8Array(words.buffer);
}

test("rejects invalid extents, unbounded declarations and unsupported opcodes, then resumes", () => {
    const validate = (...words: number[]) => translator.validate(pixel(...words), "pixel");
    expect(() => validate(0x0000003e)).toThrow(/instruction length/);
    expect(() => validate(0x00000035, 0xffffffff)).toThrow(/instruction length/);
    expect(() => validate(0x02000068, 0xffffffff, 0x0100003e)).toThrow(/register limit/);
    expect(() => validate(0x010007ff)).toThrow(/unknown opcode/);
    expect(() => validate(0x01000030, 0x0100003e)).toThrow(/control flow/);
    expect(() => validate(0x01000068)).toThrow(DxbcError);
    validate(0x0100003e);
});

describe.skipIf(!existsSync(corpus))("WebWindows DXBC fixtures", () => {
    for (const model of ["4_0", "5_0"]) {
        test(`SM${model} links flat and float varyings and reflects only IA inputs`, () => {
            const vs = fixture(`basic.vs.vs_${model}`);
            const ps = fixture(`basic.ps.ps_${model}`);
            translator.validate(vs, "vertex");
            translator.validate(ps, "pixel");
            const { vertex, pixel, inputs } = translator.translate(vs, ps);
            expect(inputs).toEqual(translator.vertexInputs(vs));
            expect(inputs).toEqual(["POSITION", "TEXCOORD", "COLOR"].map((semanticName, shaderLocation) => ({
                semanticName, semanticIndex: 0, shaderLocation, componentType: "float",
            })));
            expect(vertex.usesDriver).toBe(true);
            expect(pixel.usesDriver).toBe(false);
            expect(vertex.wgsl).toContain(`@vertex\nfn ${vertex.entryPoint}(`);
            expect(pixel.wgsl).toContain(`@fragment\nfn ${pixel.entryPoint}(`);
            for (const stage of [vertex, pixel]) {
                expect(stage.varyings).toBe(3);
                expect(stage.wgsl).toContain("@location(2) @interpolate(flat)");
            }
            expect(vertex.bindings[0]).toMatchObject({ group: 0, binding: 0, slot: 0, kind: "constant-buffer" });
            expect(pixel.bindings).toContainEqual({
                group: 1, binding: 16, slot: 0, kind: "texture",
                dimension: "2d", sampleType: "float", multisampled: false,
            });
            expect(pixel.bindings).toContainEqual({ group: 1, binding: 144, slot: 0, kind: "sampler", comparison: false });
            expect(pixel.targets).toEqual([{ location: 0, componentType: "float" }]);
        });
    }

    test("links by case-insensitive semantic and index across register permutations", () => {
        const vs = parseDxbcShader(fixture("outputs.vs.vs_5_0"));
        const ps = fixture("outputs.ps.ps_5_0");
        const output = vs.chunks.find(c => c.fourCC === "OSGN")!.data;
        const table = new DataView(output.buffer, output.byteOffset, output.byteLength);
        const uv = 8 + 24, depth = uv + 24;
        output.set(new TextEncoder().encode("texcoord"), table.getUint32(uv, true));
        table.setUint32(uv + 16, 2, true);
        table.setUint32(depth + 16, 1, true);
        const linked = translator.translate(vs.bytes, ps);
        expect(linked.vertex.wgsl).toMatch(/out\.l0 = .*o\[2\]\.x, o\[2\]\.y/);
        expect(linked.vertex.wgsl).toMatch(/out\.l1 = .*o\[1\]\.x/);
        expect(linked.inputs[1]).toMatchObject({ semanticName: "BLENDINDICES", componentType: "uint" });
        expect(linked.pixel.targets.map(t => t.componentType)).toEqual(["float", "uint", "sint"]);
        table.setUint32(depth + 4, 2, true);
        expect(() => translator.translate(vs.bytes, ps)).toThrow(/missing VS output TEXCOORD1/i);
        table.setUint32(depth + 4, 1, true);
        table.setUint32(depth + 12, 1, true);
        expect(() => translator.translate(vs.bytes, ps)).toThrow(/incompatible VS output TEXCOORD1/i);
    });

    test("drops unused varyings and declines incompatible stages or format-dependent views", () => {
        const vs = fixture("outputs.vs.vs_5_0");
        const ps = fixture("outputs.ps2.ps_5_0");
        const linked = translator.translate(vs, ps);
        expect(linked.vertex.varyings).toBe(0);
        expect(linked.pixel.varyings).toBe(0);
        expect(() => translator.translate(ps, vs)).toThrow(/Expected vertex shader/);
        expect(() => translator.translate(vs, fixture("basic.ps.ps_5_0"))).toThrow(/missing VS output COLOR0/i);
        expect(() => translator.validate(fixture("textures.ps.ps_4_1"), "pixel")).toThrow(/bound view format/);
        expect(() => translator.validate(fixture("compute.cs.cs_5_0"), "pixel")).toThrow(/got compute/);
    });
});

// tools/wwt64-fixtures/build.ps1 embeds both FXC blobs into each PE32+ image.
for (const api of ["d3d10", "d3d10_1", "d3d11"]) {
    const exe = new URL(`../wwt64-fixtures/out/${api}.exe`, import.meta.url);
    test.skipIf(!existsSync(exe))(`${api} translates both original FXC shaders from PE32+`, () => {
        const image = readFileSync(exe);
        const stages = new Map<string, Uint8Array>();
        for (let p = image.indexOf("DXBC"); p >= 0; p = image.indexOf("DXBC", p + 4)) {
            const dxbc = parseDxbcShader(image.subarray(p));
            stages.set(dxbc.shader.stage, dxbc.bytes);
        }
        const { vertex, pixel, inputs } = translator.translate(stages.get("vertex")!, stages.get("pixel")!);
        expect(inputs.map(i => i.semanticName.toUpperCase())).toEqual(["POSITION", "COLOR"]);
        for (const stage of [vertex, pixel]) {
            expect(stage.bindings).toEqual([]);
            expect(stage.usesDriver).toBe(false);
            expect(stage.varyings).toBe(1);
        }
        expect(pixel.targets).toEqual([{ location: 0, componentType: "float" }]);
    });
}

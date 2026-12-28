import { expect, test } from "bun:test";
import { recordPass, type Pipeline } from "../../src/worker/backends/webgl2/render";
import { Texture } from "../../src/worker/backends/webgl2/resources";
import { applyTransfer, createTranslator, encodeSrgb } from "../../src/worker/backends/webgl2/shaders";

const VERTEX = "@vertex fn vs() -> @builtin(position) vec4f { return vec4f(0.0); }";
const FRAGMENT = `
    @group(0) @binding(0) var linear_image: texture_2d<f32>;
    @group(0) @binding(1) var srgb_image: texture_2d<f32>;
    @group(0) @binding(2) var filtering: sampler;
    struct Out { @location(0) a: vec4f, @location(1) b: vec4f }
    @fragment fn fs(@builtin(position) at: vec4f) -> Out {
        var out: Out;
        out.a = textureSample(srgb_image, filtering, (at.xy + vec2f(1.0)) * 0.5);
        out.b = textureSample(linear_image, filtering, at.xy) + textureLoad(srgb_image, vec2i(at.xy), 0);
        if (at.x > 4.0) { return out; }
        out.a *= f32(textureDimensions(srgb_image).x);
        return out;
    }
`;

async function translator() {
    const binary = await Bun.file(new URL("../../public/webgl2-shaders.wasm", import.meta.url)).arrayBuffer();
    return createTranslator((await WebAssembly.instantiate(binary, {})).instance);
}

function recorder() {
    const calls: Record<string, unknown[][]> = {};
    const gl = new Proxy({} as WebGL2RenderingContext, {
        get: (_, key: string) =>
            /^[A-Z0-9_]+$/.test(key)
                ? key
                : (...args: unknown[]) => {
                      (calls[key] ??= []).push(args);
                      if (/^(create|getUniformLocation)/.test(key)) return {};
                      if (/^get(Program|Shader)Parameter$/.test(key)) return true;
                      return /^get/.test(key) ? 0 : undefined;
                  },
    });
    return { gl, calls };
}

test("an sRGB view of a linear texture asks for conversion, a natively sRGB texture does not", () => {
    const { gl } = recorder();
    const usage = 0x14;
    const linear = new Texture(gl, { size: [4, 4], format: "rgba8unorm", usage, viewFormats: ["rgba8unorm-srgb"] });
    const native = new Texture(gl, { size: [4, 4], format: "rgba8unorm-srgb", usage });
    expect(linear.createView({ format: "rgba8unorm-srgb" }).srgb).toBe(true);
    expect(linear.createView({ format: "rgba8unorm" }).srgb).toBe(false);
    expect(linear.createView().srgb).toBe(false);
    expect(native.createView({ format: "rgba8unorm-srgb" }).srgb).toBe(false);
});

test("decode only the sRGB texture's reads and encode only the sRGB outputs, after every return", async () => {
    const info = (await translator())(FRAGMENT, "fs", false);
    const name = (binding: number) => info.textures.find(([, key]) => key[1] === binding)![0];
    const code = applyTransfer(info.code, info.textures, { encode: [0], decode: [[0, 1]] });
    expect(code.startsWith("#version 300 es")).toBe(true);
    expect(code.match(new RegExp(`srgb_decode_\\(texture\\(${name(1)}`, "g"))).toHaveLength(1);
    expect(code.match(new RegExp(`srgb_decode_\\(texelFetch\\(${name(1)}`, "g"))).toHaveLength(1);
    expect(code).not.toContain(`srgb_decode_(texture(${name(0)}`);
    expect(code).toContain(`textureSize(${name(1)}`);
    expect(code).not.toContain(`srgb_decode_(textureSize`);
    const main = code.slice(code.indexOf("void main()"));
    expect(main.match(/srgb_encode_\(/g)).toHaveLength(1);
    expect(main).toMatch(/linear_main_\(\);\s+_fs2p_location0 = srgb_encode_\(_fs2p_location0\);/);
    expect(applyTransfer(info.code, info.textures, { encode: [], decode: [] })).toBe(info.code);
});

test("one pipeline keeps separate programs for linear and sRGB passes and clears in the target's encoding", async () => {
    const translate = await translator();
    const { gl, calls } = recorder();
    const pipeline = {
        vertex: { module: { code: VERTEX }, entryPoint: "vs", buffers: [] },
        fragment: { module: { code: "@fragment fn fs() -> @location(0) vec4f { return vec4f(0.5); }" }, entryPoint: "fs" },
        configureColor() {},
    } as unknown as Pipeline;
    const texture = { width: 4, height: 4, face: () => 0 };
    const compile = (...args: Parameters<typeof translate>) => translate(...args);
    const run = (srgb: boolean) => {
        const commands: (() => void)[] = [];
        const view = { texture, mipLevel: 0, layer: 0, srgb };
        const desc = { colorAttachments: [{ view, loadOp: "clear", clearValue: [0.5, 0, 1, 0.5] }] };
        const pass = recordPass(gl, compile, desc as unknown as Parameters<typeof recordPass>[2], commands, () => {});
        pass.setPipeline(pipeline);
        pass.draw(3);
        pass.end();
        for (const command of commands) command();
    };
    run(false);
    run(true);
    run(false);
    run(true);
    expect(calls.linkProgram).toHaveLength(2);
    const [linear, srgb, linearAgain, srgbAgain] = calls.useProgram.map(([program]) => program);
    expect(linear).not.toBe(srgb);
    expect(linearAgain).toBe(linear);
    expect(srgbAgain).toBe(srgb);
    expect(calls.shaderSource.filter(([, code]) => String(code).includes("srgb_encode_"))).toHaveLength(1);
    const clears = calls.clearBufferfv.map(c => Array.from(c[2] as ArrayLike<number>));
    expect(clears[0]).toEqual([0.5, 0, 1, 0.5]);
    expect(clears[1][0]).toBeCloseTo(0.7354, 3);
    expect(clears[1].slice(1)).toEqual([0, encodeSrgb(1), 0.5]);
});

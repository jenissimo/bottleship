import { expect, test } from "bun:test";
import { createTranslator, link } from "../../src/worker/backends/webgl2/shaders";
import { LINEAR_DEPTH_FUNCTION } from "../../src/worker/modules/opengl32/glsl/helpers";

const VERTEX = "@vertex fn vs() -> @builtin(position) vec4f { return vec4f(0.0); }";
const fragment = (body: string, helpers = "") => `
    @group(0) @binding(0) var image: texture_2d<f32>;
    @group(0) @binding(1) var filtering: sampler;
    ${helpers}
    @fragment fn fs(@builtin(position) at: vec4f) -> @location(0) vec4f { return ${body}; }
`;

/** Links a program and returns the text that the browser is given for its fragment stage. */
async function linkedFragment(body: string, helpers?: string) {
    const binary = await Bun.file(new URL("../../public/webgl2-shaders.wasm", import.meta.url)).arrayBuffer();
    const translate = createTranslator((await WebAssembly.instantiate(binary, {})).instance);
    const sources: string[] = [];
    const gl = new Proxy({} as WebGL2RenderingContext, {
        get: (_, key: string) =>
            /^[A-Z0-9_]+$/.test(key)
                ? key
                : (...args: unknown[]) => {
                      if (key === "shaderSource") sources.push(args[1] as string);
                      if (/^(create|getUniformLocation)/.test(key)) return {};
                      if (/^get(Program|Shader)Parameter$/.test(key)) return true;
                      return /^get/.test(key) ? 0 : undefined;
                  },
    });
    link(gl, translate, { module: { code: VERTEX }, entryPoint: "vs" }, { module: { code: fragment(body, helpers) }, entryPoint: "fs" });
    return sources[1];
}

test("a filtered depth read reaches WebGL2 without textureGather, which GLSL ES 3.00 does not have", async () => {
    const code = await linkedFragment("bsLinearDepth(image, filtering, at.xy)", LINEAR_DEPTH_FUNCTION);
    expect(code.startsWith("#version 300 es")).toBe(true);
    expect(code).not.toContain("textureGather");
    expect(code.match(/\bgather_\(/g)).toHaveLength(2);
    expect(code.indexOf("vec4 gather_(")).toBeGreaterThan(code.lastIndexOf("precision "));
    expect(code.indexOf("vec4 gather_(")).toBeLessThan(code.indexOf("bsLinearDepth("));
});

test("the four values come in the order of textureGather", async () => {
    const code = await linkedFragment("textureGather(1, image, filtering, at.xy)");
    expect(code).toMatch(/= gather_\(\w+, .+, 1\);/);
    const reads = [...code.matchAll(/textureLod\(t, (vec2\((\w+)\.x, (\w+)\.y\)|\w+), 0\.0\)\[c\]/g)];
    expect(reads.map(([, at, x, y]) => [x ?? at, y ?? at])).toEqual([["low", "high"], ["high", "high"], ["high", "low"], ["low", "low"]]);
});

test("a shader without a gathering read is passed on as it is", async () => {
    expect(await linkedFragment("textureSample(image, filtering, at.xy)")).not.toContain("gather_");
});

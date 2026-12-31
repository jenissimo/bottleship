import { expect, test } from "bun:test";
import { sampler } from "../../src/worker/backends/webgl2/resources";

test("WebGL2 enables reference comparisons only on depth comparison samplers", () => {
    const calls: number[][] = [];
    const gl = {
        TEXTURE_COMPARE_MODE: 0x884c, TEXTURE_COMPARE_FUNC: 0x884d, COMPARE_REF_TO_TEXTURE: 0x884e,
        LEQUAL: 0x0203, GREATER: 0x0204,
        createSampler: () => ({}),
        samplerParameteri(_: WebGLSampler, key: number, value: number) {
            if (key === gl.TEXTURE_COMPARE_MODE || key === gl.TEXTURE_COMPARE_FUNC) calls.push([key, value]);
        },
        samplerParameterf() {},
    } as unknown as WebGL2RenderingContext;
    sampler(gl);
    expect(calls).toEqual([]);
    for (const compare of ["less-equal", "greater"] as const) {
        calls.length = 0;
        sampler(gl, { compare });
        expect(calls).toContainEqual([gl.TEXTURE_COMPARE_MODE, gl.COMPARE_REF_TO_TEXTURE]);
        expect(calls).toContainEqual([gl.TEXTURE_COMPARE_FUNC, compare === "less-equal" ? gl.LEQUAL : gl.GREATER]);
    }
});

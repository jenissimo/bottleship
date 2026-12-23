import { createWebGL2Device } from "../src/worker/backends/webgl2/device";

async function check(forceFallback: boolean) {
    const canvas = new OffscreenCanvas(2, 2);
    const gl = canvas.getContext("webgl2", { alpha: false, antialias: false })!;
    const getExtension = gl.getExtension.bind(gl);
    if (forceFallback) {
        gl.getExtension = ((name: string) => name === "OES_draw_buffers_indexed" ? null : getExtension(name)) as typeof gl.getExtension;
    }
    const indexed = !!gl.getExtension("OES_draw_buffers_indexed");
    const { device } = await createWebGL2Device(canvas);
    const textures = [0, 1].map(() => device.createTexture({
        size: [2, 2], format: "rgba8unorm", usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    }));
    const module = device.createShaderModule({ code: `
        @vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
            let p = array(vec2f(-1, -1), vec2f(3, -1), vec2f(-1, 3));
            return vec4f(p[i], 0, 1);
        }
        struct Colors { @location(0) a: vec4f, @location(1) b: vec4f }
        @fragment fn fs() -> Colors { return Colors(vec4f(1, 0, 0, 1), vec4f(0, 1, 0, 1)); }
    ` });
    async function draw(first: number, second: number, blend: boolean, expected: number[][]) {
        const add: GPUBlendComponent = { srcFactor: "one", dstFactor: "one" };
        const pipeline = device.createRenderPipeline({
            layout: "auto", vertex: { module, entryPoint: "vs" },
            fragment: { module, entryPoint: "fs", targets: [
                { format: "rgba8unorm", writeMask: first },
                { format: "rgba8unorm", writeMask: second, blend: blend ? { color: add, alpha: add } : undefined },
            ] },
        });
        const encoder = device.createCommandEncoder();
        const pass = encoder.beginRenderPass({ colorAttachments: textures.map(t => ({
            view: t.createView(), loadOp: "clear", clearValue: [0, 0, 1, 1], storeOp: "store",
        })) });
        pass.setPipeline(pipeline);
        pass.draw(3);
        pass.end();
        const read = device.createBuffer({ size: 1024, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
        textures.forEach((texture, i) => encoder.copyTextureToBuffer(
            { texture }, { buffer: read, offset: i * 512, bytesPerRow: 256 }, [2, 2]));
        device.queue.submit([encoder.finish()]);
        await read.mapAsync(GPUMapMode.READ);
        const pixels = new Uint8Array(read.getMappedRange());
        for (let t = 0; t < 2; t++) for (const k of [0, 4, 256, 260]) {
            const offset = t * 512 + k;
            const actual = pixels.slice(offset, offset + 4);
            if (actual.some((v, j) => v !== expected[t][j])) throw new Error(`RT${t} got ${actual} expected ${expected[t]}`);
        }
        read.unmap();
        read.destroy();
        if (gl.getError() !== gl.NO_ERROR) throw new Error("WebGL2 error");
    }
    const red = [255, 0, 0, 255], blue = [0, 0, 255, 255], green = [0, 255, 0, 255];
    await draw(0, 15, false, [blue, green]);
    await draw(15, 0, false, [red, blue]);
    await draw(15, 15, false, [red, green]);
    if (indexed) {
        await draw(1, 2, false, [[255, 0, 255, 255], [0, 255, 255, 255]]);
        await draw(15, 15, true, [red, [0, 255, 255, 255]]);
        await draw(15, 15, false, [red, green]);
    } else {
        for (const blend of [false, true]) {
            try {
                await draw(blend ? 15 : 1, blend ? 15 : 2, blend, []);
                throw new Error("Accepted incompatible targets");
            } catch (error) {
                if (!String(error).includes("OES_draw_buffers_indexed")) throw error;
            }
        }
    }
    return { indexed, forceFallback };
}

export async function run() {
    return [await check(false), await check(true)];
}

Object.assign(globalThis, { run });

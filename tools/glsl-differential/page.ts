/** Runs every case on WebGL2 and, translated, on WebGPU, and compares the pixels. */

import { assembleProgram } from "../../src/worker/modules/opengl32/arb";
import {
    BIND_GROUP_TEXTURES, BIND_GROUP_UNIFORMS, BINDING_DEFAULT_BLOCK, BINDING_DRIVER, compileShader, componentOffsets, linkProgram,
    STAGE_BIT, vertexModuleText, type LinkedProgram, type ShaderStage, type ShaderUnit,
} from "../../src/worker/modules/opengl32/glsl";
import { ASSEMBLY_CASES } from "./assembly-cases";
import { DIFFERENTIAL_CASES, FULLSCREEN, type DifferentialCase, type UniformValue } from "./cases";

const SIZE = 8;
const IMAGE = 8;
const LEVELS = 4;

/** Repeatable texels, different in every channel, layer and level. */
const texel = (x: number, y: number, z: number, level: number): number[] =>
    [x * 37 + y * 11 + z * 5 + level * 60, y * 41 + x * 3 + level * 20, x * y * 7 + z * 50, 255 - x * 19 - level * 30].map(v => v & 255);
function image(size: number, z: number, level: number): Uint8Array<ArrayBuffer> {
    const data = new Uint8Array(size * size * 4);
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) data.set(texel(x, y, z, level), (y * size + x) * 4);
    return data;
}
function depths(z: number): Uint16Array<ArrayBuffer> {
    return Uint16Array.from({ length: IMAGE * IMAGE }, (_, i) => (i * 7919 + z * 3000) & 0xffff);
}
/** Every sampler of a name gets its own picture. */
const variantOf = (name: string): number => name === "plain" ? 3 : Number(/\[(\d+)\]/.exec(name)?.[1] ?? 0) + (name.startsWith("stack") ? 1 : 0);

const CELLS = Int16Array.from([1, -2, 300, 4, 5, 6, -700, 8, 9, 10, 11, 12]);
const WEIGHTS = Float32Array.from([0.5, 0.25, 1.5, 0.75, -1, 2]);

// ---- WebGL2

const gl = new OffscreenCanvas(SIZE, SIZE).getContext("webgl2")!;

function referenceTexture(kind: number, name: string, nearest: boolean): void {
    const z = variantOf(name);
    const targets: Record<number, number> = {
        [gl.SAMPLER_2D]: gl.TEXTURE_2D, [gl.SAMPLER_2D_SHADOW]: gl.TEXTURE_2D, [gl.SAMPLER_CUBE]: gl.TEXTURE_CUBE_MAP,
        [gl.SAMPLER_CUBE_SHADOW]: gl.TEXTURE_CUBE_MAP, [gl.SAMPLER_3D]: gl.TEXTURE_3D, [gl.SAMPLER_2D_ARRAY]: gl.TEXTURE_2D_ARRAY,
    };
    const target = targets[kind];
    const shadow = kind === gl.SAMPLER_2D_SHADOW || kind === gl.SAMPLER_CUBE_SHADOW;
    gl.bindTexture(target, gl.createTexture());
    const levels = shadow ? 1 : LEVELS;
    if (target === gl.TEXTURE_3D || target === gl.TEXTURE_2D_ARRAY) {
        gl.texStorage3D(target, levels, gl.RGBA8, IMAGE, IMAGE, IMAGE);
        for (let level = 0; level < levels; level++) {
            const size = IMAGE >> level;
            for (let layer = 0; layer < (target === gl.TEXTURE_3D ? size : IMAGE); layer++) {
                gl.texSubImage3D(target, level, 0, 0, layer, size, size, 1, gl.RGBA, gl.UNSIGNED_BYTE, image(size, layer, level));
            }
        }
    } else {
        gl.texStorage2D(target, levels, shadow ? gl.DEPTH_COMPONENT16 : gl.RGBA8, IMAGE, IMAGE);
        for (let face = 0; face < (target === gl.TEXTURE_2D ? 1 : 6); face++) for (let level = 0; level < levels; level++) {
            const side = target === gl.TEXTURE_2D ? target : gl.TEXTURE_CUBE_MAP_POSITIVE_X + face;
            const size = IMAGE >> level;
            if (shadow) gl.texSubImage2D(side, 0, 0, 0, size, size, gl.DEPTH_COMPONENT, gl.UNSIGNED_SHORT, depths(z + face));
            else gl.texSubImage2D(side, level, 0, 0, size, size, gl.RGBA, gl.UNSIGNED_BYTE, image(size, z + face, level));
        }
    }
    const smooth = nearest ? gl.NEAREST : gl.LINEAR;
    gl.texParameteri(target, gl.TEXTURE_MAG_FILTER, smooth);
    gl.texParameteri(target, gl.TEXTURE_MIN_FILTER, shadow || nearest ? smooth : gl.LINEAR_MIPMAP_LINEAR);
    if (shadow) gl.texParameteri(target, gl.TEXTURE_COMPARE_MODE, gl.COMPARE_REF_TO_TEXTURE);
    if (shadow) gl.texParameteri(target, gl.TEXTURE_COMPARE_FUNC, gl.LEQUAL);
}

function setUniform(type: number, location: WebGLUniformLocation, values: readonly number[]): void {
    const setters: Record<number, () => void> = {
        [gl.FLOAT]: () => gl.uniform1fv(location, values), [gl.FLOAT_VEC2]: () => gl.uniform2fv(location, values),
        [gl.FLOAT_VEC3]: () => gl.uniform3fv(location, values), [gl.FLOAT_VEC4]: () => gl.uniform4fv(location, values),
        [gl.INT]: () => gl.uniform1iv(location, values), [gl.BOOL]: () => gl.uniform1iv(location, values),
        [gl.BOOL_VEC3]: () => gl.uniform3iv(location, values), [gl.UNSIGNED_INT]: () => gl.uniform1uiv(location, values),
        [gl.FLOAT_MAT2]: () => gl.uniformMatrix2fv(location, false, values), [gl.FLOAT_MAT3]: () => gl.uniformMatrix3fv(location, false, values),
        [gl.FLOAT_MAT4]: () => gl.uniformMatrix4fv(location, false, values), [gl.FLOAT_MAT4x3]: () => gl.uniformMatrix4x3fv(location, false, values),
        [gl.FLOAT_MAT2x4]: () => gl.uniformMatrix2x4fv(location, false, values),
    };
    const set = setters[type];
    if (!set) throw new Error(`no setter for uniform type 0x${type.toString(16)}`);
    set();
}

interface Reference { pixels: Float32Array; offsets: Map<string, readonly number[]> }

function runReference(test: DifferentialCase): Reference {
    const program = gl.createProgram()!;
    for (const [type, text] of [
        [gl.VERTEX_SHADER, test.referenceVertex ?? test.vertex ?? FULLSCREEN], [gl.FRAGMENT_SHADER, test.reference ?? test.source],
    ] as const) {
        const shader = gl.createShader(type)!;
        gl.shaderSource(shader, text);
        gl.compileShader(shader);
        if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(`WebGL2: ${gl.getShaderInfoLog(shader)}`);
        gl.attachShader(program, shader);
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(`WebGL2: ${gl.getProgramInfoLog(program)}`);
    gl.useProgram(program);
    let unit = 0;
    const offsets = new Map<string, readonly number[]>();
    for (let i = 0; i < gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS); i++) {
        const { name, type, size } = gl.getActiveUniform(program, i)!;
        const info = [gl.UNIFORM_OFFSET, gl.UNIFORM_ARRAY_STRIDE, gl.UNIFORM_MATRIX_STRIDE].map(what => gl.getActiveUniforms(program, [i], what)[0] as number);
        if (info[0] >= 0) { offsets.set(name, info); continue; }
        const values = test.uniforms?.[name] ?? test.uniforms?.[name.replace(/\[0\]$/, "")];
        if (values) { setUniform(type, gl.getUniformLocation(program, name)!, values); continue; }
        for (let element = 0; element < size; element++) {
            const full = size > 1 ? name.replace("[0]", `[${element}]`) : name;
            gl.activeTexture(gl.TEXTURE0 + unit);
            referenceTexture(type, full, !!test.nearest);
            gl.uniform1i(gl.getUniformLocation(program, full), unit++);
        }
    }
    Object.entries(test.blocks ?? {}).forEach(([name, values], i) => {
        gl.uniformBlockBinding(program, gl.getUniformBlockIndex(program, name), i);
        gl.bindBufferBase(gl.UNIFORM_BUFFER, i, gl.createBuffer());
        gl.bufferData(gl.UNIFORM_BUFFER, Float32Array.from(values), gl.STATIC_DRAW);
    });
    for (const [name, data, size, type] of [["cell", CELLS, 4, gl.SHORT], ["weight", WEIGHTS, 2, gl.FLOAT]] as const) {
        const location = gl.getAttribLocation(program, name);
        if (location < 0) continue;
        gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
        gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
        gl.enableVertexAttribArray(location);
        gl.vertexAttribPointer(location, size, type, false, 0, 0);
    }
    gl.clearBufferfv(gl.COLOR, 0, [0, 0, 0, 0]);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    const pixels = new Float32Array(SIZE * SIZE * 4);
    gl.readPixels(0, 0, SIZE, SIZE, gl.RGBA, gl.FLOAT, pixels);
    const error = gl.getError();
    if (error) throw new Error(`WebGL2 error 0x${error.toString(16)}`);
    return { pixels, offsets };
}

// ---- WebGPU

let device: GPUDevice;

function assembled(stage: ShaderStage, text: string, test: DifferentialCase, uniforms: Record<string, UniformValue>): ShaderUnit {
    const { program, log } = assembleProgram(stage, text);
    if (!program) throw new Error(`assemble: ${log}`);
    uniforms[program.parameterArray] = program.parameters.flatMap(({ count, source }): readonly number[] => {
        if (source.kind === "constant") return source.value;
        if (source.kind !== "state") return test.uniforms![source.kind].slice(source.index * 4, (source.index + count) * 4);
        const value = test.state?.[source.name];
        if (!value) throw new Error(`no value for ${source.name}`);
        return value;
    });
    return program.unit;
}

/** The linked program and the values of its uniforms, those of an assembly program included. */
function translate(test: DifferentialCase): { program: LinkedProgram; uniforms: Readonly<Record<string, UniformValue>> } {
    const uniforms: Record<string, UniformValue> = { ...test.uniforms, gl_ModelViewProjectionMatrix: test.uniforms?.mvp ?? [] };
    const units = ([["vertex", test.vertex ?? FULLSCREEN], ["fragment", test.source]] as const).map(([stage, text]) => {
        if (text.startsWith("!!")) return assembled(stage, text, test, uniforms);
        const { unit, log } = compileShader(stage, text, { extensions: ["GL_ARB_texture_rectangle"] });
        if (!unit) throw new Error(`compile: ${log}`);
        return unit;
    });
    const { program, log } = linkProgram(units);
    if (!program) throw new Error(`link: ${log}`);
    return { program, uniforms };
}

function uniformBuffer(data: ArrayBuffer): GPUBuffer {
    const buffer = device.createBuffer({ size: Math.max(16, Math.ceil(data.byteLength / 16) * 16), usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(buffer, 0, data);
    return buffer;
}

function defaultBlock(program: LinkedProgram, test: DifferentialCase): ArrayBuffer {
    const data = new ArrayBuffer(program.defaultBlockSize);
    const view = new DataView(data);
    for (const entry of program.uniforms) {
        const values = test.uniforms?.[entry.name] ?? test.uniforms?.[entry.name.replace(/\[0\]$/, "")];
        if (!values) throw new Error(`no value for uniform ${entry.name}`);
        const offsets = componentOffsets(entry);
        const scalar = entry.type.kind === "matrix" ? "float" : (entry.type as { scalar: string }).scalar;
        values.forEach((value, i) => {
            const at = entry.offset + Math.floor(i / offsets.length) * entry.arrayStride + offsets[i % offsets.length] * 4;
            if (scalar === "float") view.setFloat32(at, value, true);
            else view.setInt32(at, value, true);
        });
    }
    return data;
}

function translatedTexture(type: { dim: string; shadow: boolean }, name: string): GPUTextureView {
    const z = variantOf(name);
    const volume = type.dim === "3d";
    const layers = type.dim === "cube" ? 6 : type.dim === "2d-array" || volume ? IMAGE : 1;
    const levels = type.shadow || type.dim === "rect" ? 1 : LEVELS;
    const texture = device.createTexture({
        size: [IMAGE, IMAGE, layers], mipLevelCount: levels, dimension: volume ? "3d" : "2d",
        format: type.shadow ? "depth16unorm" : "rgba8unorm", usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    for (let level = 0; level < levels; level++) {
        const size = IMAGE >> level;
        for (let layer = 0; layer < (volume ? size : layers); layer++) {
            const data = type.shadow ? depths(z + layer) : image(size, (layers === IMAGE ? 0 : z) + layer, level);
            device.queue.writeTexture({ texture, mipLevel: level, origin: [0, 0, layer] }, data, { bytesPerRow: size * (type.shadow ? 2 : 4) }, [size, size]);
        }
    }
    return texture.createView({ dimension: type.dim === "cube" ? "cube" : volume ? "3d" : type.dim === "2d-array" ? "2d-array" : "2d" });
}

/** `flipped`: into a texture, rows counted upwards; otherwise like the default framebuffer, top row first. */
async function runTranslated(program: LinkedProgram, test: DifferentialCase, flipped: boolean): Promise<Float32Array> {
    const visibility = (stages: number): number => (stages & STAGE_BIT.vertex ? GPUShaderStage.VERTEX : 0) | (stages & STAGE_BIT.fragment ? GPUShaderStage.FRAGMENT : 0);
    const buffers: [number, number, ArrayBuffer][] = [];
    const driver = new Float32Array(program.driverBlockSize / 4);
    driver.set(flipped ? [1, 1, 0, 0] : [1, -1, 0, SIZE]);
    driver[5] = SIZE;
    program.textures.forEach((_, slot) => {
        driver.set(test.border ?? [], 8 + slot * 8);
        driver[12 + slot * 8] = test.lodBias ?? 0;
    });
    buffers.push([BINDING_DRIVER, 3, driver.buffer as ArrayBuffer]);
    if (program.defaultBlockSize) buffers.push([BINDING_DEFAULT_BLOCK, 3, defaultBlock(program, test)]);
    for (const { name, binding, stages } of program.blocks) buffers.push([binding, stages, Float32Array.from(test.blocks![name]).buffer as ArrayBuffer]);
    const uniformLayout = device.createBindGroupLayout({ entries: buffers.map(([binding, stages]) => ({ binding, visibility: visibility(stages), buffer: {} })) });
    const textureLayout = device.createBindGroupLayout({
        entries: program.textures.flatMap(({ type, stages }, slot): GPUBindGroupLayoutEntry[] => [
            {
                binding: slot * 2, visibility: visibility(stages),
                texture: { sampleType: type.shadow ? "depth" : "float", viewDimension: type.dim === "cube" ? "cube" : type.dim === "3d" ? "3d" : type.dim === "2d-array" ? "2d-array" : "2d" },
            },
            { binding: slot * 2 + 1, visibility: visibility(stages), sampler: { type: type.shadow ? "comparison" : "filtering" } },
        ]),
    });
    const names = program.samplers.flatMap(({ name, slots }) => slots.map((slot, i) => ({ slot, name: name.replace("[0]", `[${i}]`) }))).filter(({ slot }) => slot >= 0);
    const constantsFor = (overrides: readonly string[]): Record<string, number> => {
        const values: Record<string, number> = { bsYFlip: flipped ? -1 : 1 };
        for (const { slot, name } of names) values[`bsTex${slot}`] = test.flags?.[name] ?? 0;
        return Object.fromEntries(overrides.filter(name => name in values).map(name => [name, values[name]]));
    };
    const shader = (code: string): GPUShaderModule => device.createShaderModule({ code });
    const classes = program.vertexInputs.map(({ attribute }) => program.attributes.find(({ location }) => location === attribute)?.name.match(/^(cell|gl_Vertex)$/) ? "int" as const : "float" as const);
    const pipeline = device.createRenderPipeline({
        layout: device.createPipelineLayout({ bindGroupLayouts: [uniformLayout, textureLayout] }),
        vertex: {
            module: shader(vertexModuleText(program, classes)), constants: constantsFor(program.vertex.overrides),
            buffers: program.vertexInputs.map((_, i) => classes[i] === "int"
                ? { arrayStride: 8, attributes: [{ shaderLocation: i, offset: 0, format: "sint16x4" }] }
                : { arrayStride: 8, attributes: [{ shaderLocation: i, offset: 0, format: "float32x2" }] }),
        },
        fragment: { module: shader(program.fragment.text), constants: constantsFor(program.fragment.overrides), targets: [{ format: "rgba32float" }] },
        primitive: { frontFace: flipped ? "cw" : "ccw" },
    });
    const target = device.createTexture({ size: [SIZE, SIZE], format: "rgba32float", usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginRenderPass({ colorAttachments: [{ view: target.createView(), loadOp: "clear", storeOp: "store" }] });
    pass.setPipeline(pipeline);
    pass.setBindGroup(BIND_GROUP_UNIFORMS, device.createBindGroup({
        layout: uniformLayout, entries: buffers.map(([binding, , data]) => ({ binding, resource: { buffer: uniformBuffer(data) } })),
    }));
    pass.setBindGroup(BIND_GROUP_TEXTURES, device.createBindGroup({
        layout: textureLayout, entries: names.flatMap(({ slot, name }) => {
            const { type } = program.textures[slot];
            const filter = test.nearest ? "nearest" : "linear";
            const clamped = (test.flags?.[name] ?? 0) & 7;
            const address = clamped ? "clamp-to-edge" : "repeat";
            return [
                { binding: slot * 2, resource: translatedTexture(type, name) },
                {
                    binding: slot * 2 + 1, resource: device.createSampler({
                        magFilter: filter, minFilter: filter, mipmapFilter: filter, addressModeU: address, addressModeV: address, addressModeW: address,
                        ...(type.shadow ? { compare: "less-equal" as const } : {}),
                    }),
                },
            ];
        }),
    }));
    program.vertexInputs.forEach((_, i) => {
        const data = classes[i] === "int" ? CELLS : WEIGHTS;
        const buffer = device.createBuffer({ size: data.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
        device.queue.writeBuffer(buffer, 0, data);
        pass.setVertexBuffer(i, buffer);
    });
    pass.draw(3);
    pass.end();
    const read = device.createBuffer({ size: 256 * SIZE, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    encoder.copyTextureToBuffer({ texture: target }, { buffer: read, bytesPerRow: 256 }, [SIZE, SIZE]);
    device.queue.submit([encoder.finish()]);
    await read.mapAsync(GPUMapMode.READ);
    const rows = new Float32Array(read.getMappedRange());
    const pixels = new Float32Array(SIZE * SIZE * 4);
    for (let y = 0; y < SIZE; y++) {
        const row = flipped ? y : SIZE - 1 - y;
        pixels.set(rows.subarray(row * 64, row * 64 + SIZE * 4), y * SIZE * 4);
    }
    return pixels;
}

function difference(got: Float32Array, want: Float32Array, tolerance: number): string | null {
    for (let i = 0; i < want.length; i++) {
        if (Object.is(got[i], want[i]) || Math.abs(got[i] - want[i]) <= tolerance * Math.max(1, Math.abs(want[i]))) continue;
        const at = i & ~3;
        return `pixel ${(at / 4) % SIZE},${Math.floor(at / 4 / SIZE)}: got ${[...got.subarray(at, at + 4)]}, want ${[...want.subarray(at, at + 4)]}`;
    }
    return null;
}

async function runCase(test: DifferentialCase): Promise<string[]> {
    const { pixels, offsets } = runReference(test);
    if (new Set(pixels).size === 1) return ["the reference is one flat value, so the case shows nothing"];
    const { program, uniforms } = translate(test);
    const problems: string[] = [];
    for (const { entries } of program.blocks) for (const entry of entries) {
        const want = offsets.get(entry.name);
        const got = [entry.offset, entry.arrayStride, entry.matrixStride];
        if (want && want.some((value, i) => value !== got[i])) problems.push(`layout of ${entry.name}: got ${got}, want ${want}`);
    }
    for (const flipped of [false, true]) {
        device.pushErrorScope("validation");
        const result = await runTranslated(program, { ...test, uniforms }, flipped).catch(error => String(error));
        const error = await device.popErrorScope();
        const problem = error?.message ?? (typeof result === "string" ? result : difference(result, pixels, test.tolerance ?? 1e-4));
        if (problem) problems.push(`${flipped ? "texture target" : "default framebuffer"}: ${problem}`);
    }
    return problems;
}

async function run(): Promise<unknown> {
    if (!gl.getExtension("EXT_color_buffer_float")) throw new Error("no float targets in WebGL2");
    const adapter = await navigator.gpu?.requestAdapter();
    if (!adapter) throw new Error("no WebGPU adapter");
    device = await adapter.requestDevice();
    const target = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, target);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32F, SIZE, SIZE);
    gl.bindFramebuffer(gl.FRAMEBUFFER, gl.createFramebuffer());
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, target, 0);
    gl.viewport(0, 0, SIZE, SIZE);
    const results: { name: string; problems: string[] }[] = [];
    for (const test of [...DIFFERENTIAL_CASES, ...ASSEMBLY_CASES]) {
        results.push({ name: test.name, problems: await runCase(test).catch(error => [String(error)]) });
    }
    return { adapter: `${adapter.info.vendor} ${adapter.info.architecture}`, results };
}

const answer = await run().catch(error => ({ error: String(error?.stack ?? error) }));
await fetch("/result", { method: "POST", body: JSON.stringify(answer) });

/**
 * One GL for both sides of a scene. The reference is the browser's WebGL2; on our side the same
 * calls go through the exports of opengl32 as a guest program makes them: names for objects,
 * pointers into guest memory, raw dwords on the stack.
 */

import type { WebGPUBackend } from "../../src/worker/backends/webgpu/webgpu-backend";
import { OpenGLBackendExecutor } from "../../src/worker/backends/webgpu/opengl/opengl-backend-executor";
import { EmulatorConfig } from "../../src/worker/core/emulator-config-manager";
import { openglIcdModule } from "../../src/worker/api/openglicd.api";
import { CI_TYPE, CMD_I32, GLDrawCommandType } from "../../src/worker/modules/opengl32/context";
import { OpenGLRemoteExecutor } from "../../src/worker/modules/opengl32/remote-executor";
import { forgetTextures } from "../../src/worker/modules/opengl32/texture-object";
import type { GLWorkExecutorAudit } from "../../src/worker/modules/opengl32/work-digest";
import { openGLRig } from "../tests/helpers/opengl-rig";
import { doubleWords } from "../tests/helpers/stack-words";

export const SIZE = 64;

type Data = Float32Array | Int32Array | Uint32Array | Int16Array | Uint16Array | Uint8Array | Int8Array | Float64Array;

/** What a scene can do beyond plain WebGL2 calls. */
interface SceneExtras {
    /** Links two shaders written in what GLSL 1.50 and GLSL ES 3.00 share; `attributes` gives locations. Without a
     *  fragment shader the reference gets one that writes black: WebGL2 insists on it. */
    program(vertex: string, fragment: string | null, attributes?: Readonly<Record<string, number>>): WebGLProgram;
    /** Writes to the bound buffer: through a mapping on our side. */
    write(target: number, offset: number, data: Data): void;
    /** An array in client memory, which WebGL2 gets as a buffer. */
    clientPointer(location: number, size: number, type: number, normalized: boolean, stride: number, data: Data, offset?: number): void;
    /** Ends a batch: what follows is a later submit. */
    submit(): void;
    /** Every level of the bound 2D texture, without texels. WebGL2 draws only into those of texStorage2D. */
    levels(count: number, format: number, width: number, height: number): void;
    /** Without a draw buffer and a read buffer, which OpenGL wants for a frame buffer object without colours. */
    drawNothing(): void;
    /** Only our side has it. */
    texParameterfv(target: number, name: number, values: Float32Array): void;
}
export type SceneGL = WebGL2RenderingContext & SceneExtras;

const NOTHING = "out vec4 nothing; void main() { nothing = vec4(0.0); }";

export function referenceGL(): SceneGL {
    const gl = new OffscreenCanvas(SIZE, SIZE).getContext("webgl2", {
        alpha: true, depth: true, stencil: true, antialias: false, premultipliedAlpha: false, preserveDrawingBuffer: true,
    })!;
    gl.getExtension("WEBGL_compressed_texture_s3tc");
    const extras: SceneExtras = {
        program(vertex, fragment, attributes = {}) {
            const program = gl.createProgram()!;
            for (const [type, text] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]] as const) {
                const shader = gl.createShader(type)!;
                gl.shaderSource(shader, `#version 300 es\nprecision highp float; precision highp int; precision highp sampler3D;\n${text ?? NOTHING}`);
                gl.compileShader(shader);
                if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(`WebGL2: ${gl.getShaderInfoLog(shader)}`);
                gl.attachShader(program, shader);
            }
            for (const [name, location] of Object.entries(attributes)) gl.bindAttribLocation(program, location, name);
            gl.linkProgram(program);
            if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(`WebGL2: ${gl.getProgramInfoLog(program)}`);
            return program;
        },
        write: (target, offset, data) => gl.bufferSubData(target, offset, data),
        clientPointer(location, size, type, normalized, stride, data, offset = 0) {
            const bound = gl.getParameter(gl.ARRAY_BUFFER_BINDING) as WebGLBuffer | null;
            gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
            gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
            gl.vertexAttribPointer(location, size, type, normalized, stride, offset);
            gl.bindBuffer(gl.ARRAY_BUFFER, bound);
        },
        submit: () => gl.flush(),
        levels: (count, format, width, height) => gl.texStorage2D(gl.TEXTURE_2D, count, format, width, height),
        drawNothing: () => gl.drawBuffers([gl.NONE]),
        texParameterfv() { throw new Error("WebGL2 has no texParameterfv"); },
    };
    return Object.assign(gl, extras);
}

/** Arguments that are not integers: `i` integer, `f` float, `d` double. */
const SIGNATURES: Readonly<Record<string, string>> = {
    clearColor: "ffff", blendColor: "ffff", clearDepth: "d", depthRange: "dd", polygonOffset: "ff", alphaFunc: "if", lineWidth: "f", texParameterf: "iif", sampleCoverage: "fi", clearBufferfi: "iifi",
    uniform1f: "if", uniform2f: "iff", uniform3f: "ifff", uniform4f: "iffff", vertexAttrib2f: "iff", vertexAttrib4f: "iffff",
    color4f: "ffff", vertex2f: "ff", texCoord4f: "ffff",
};
const floatWord = (value: number): number => new Uint32Array(Float32Array.of(value).buffer)[0];

const MAP_WRITE_BIT = 2;
const SCRATCH = 0x1000, CLIENT = 0x4000, CLIENT_END = 0x10000;

/** The renderer in this thread, the one behind frame packets, and the first at twice the resolution. */
export type ExecutorKind = "direct" | "packet" | "scaled";

/** What a scene does to our side alone. */
export interface Guest {
    readonly gl: SceneGL;
    /** Calls an export as it is. */
    readonly call: ReturnType<typeof openGLRig>["call"];
    /** Puts data into client memory and returns its address. */
    store(data: Data): number;
    /** The same for the next call alone. */
    lend(data: Data): number;
    /** Dwords of client memory. */
    words(address: number, count: number): Uint32Array;
    /** The renderer loses every object, as after a lost device. `told` false: the front learns it only from a failed frame. */
    lose(told: boolean): void;
    /** Bytes that the batch so far takes along. */
    batchBytes(): number;
    /** glReadPixels of RGBA bytes, after everything so far. */
    read(x: number, y: number, width: number, height: number): Promise<Uint8Array>;
    /** Calls an export that waits for the renderer, after everything so far. */
    later(name: string, ...args: number[]): Promise<void>;
    /** Waits for the last call, if that has to wait. */
    settled(): Promise<unknown>;
    /** Waits for the renderer's answers to every batch so far. */
    answered(): Promise<unknown>;
    /** `lost` counts frames without their objects, `lostTextures` those without texels. */
    finish(): Promise<{ pixels: Uint8Array; lost: number; lostTextures: number; draws: number; encoded: number }>;
}

export function guestGL(backend: WebGPUBackend, kind: ExecutorKind, context?: "plain" | "plain with programs", intoImage = false): Guest {
    const rig = openGLRig(openglIcdModule.functions.map(({ name }) => name));
    const { mem, view, writeText } = rig;
    let waiting: unknown = null;
    const call = (name: string, ...args: number[]): number => {
        const answer = (rig.gl.exports[name] as (...args: unknown[]) => unknown)({ esp: 0 }, mem, args);
        waiting = answer instanceof Promise ? answer : null;
        return waiting ? 0 : Number(answer) >>> 0;
    };
    Object.assign(globalThis, { __glPlainPrograms: context === "plain with programs" });
    rig.makeCurrent(call("wglCreateContext", 0xdc));
    if (!context) {
        // A compatibility context of version 3.2, which has the functions of every version before it.
        mem.set(new Uint8Array(Uint32Array.of(0x2091, 3, 0x2092, 2, 0x9126, 2, 0).buffer), SCRATCH);
        const newer = call("wglCreateContextAttribsARB", 0xdc, 0, SCRATCH);
        if (!newer || !rig.makeCurrent(newer)) throw new Error("no 3.2 context");
    }
    EmulatorConfig.getInstance().quality.internalScale = kind === "scaled" ? 2 : 1;
    const ctx = rig.context();
    const audit: GLWorkExecutorAudit = { encodedDraws: 0, encodedVertices: 0, submissions: 0 };
    let client = CLIENT, lost = 0, lostTextures = 0, draws = 0, encoded = 0;
    const pending: Promise<unknown>[] = [];

    const createExecutor = () => {
        const executor = kind === "packet" ? new OpenGLRemoteExecutor(backend, Promise.resolve(null), () => true) : new OpenGLBackendExecutor(backend);
        executor.setDrawableSize(SIZE, SIZE);
        executor.onObjectsLost = () => { lost++; ctx.frame.forget(); };
        executor.onTexturesLost = () => { lostTextures++; forgetTextures(ctx.textures.values()); };
        executor.onQueryResults = samples => { if (samples) ctx.objects.queryAnswers.accept(samples); else ctx.objects.queryAnswers.lose(); };
        ctx.executor = executor;
        return executor;
    };
    let executor = createExecutor();
    ctx.backend = backend;

    const bytesOf = (data: Data): Uint8Array => new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    const put = (data: Data, at = SCRATCH): number => { mem.set(bytesOf(data), at); return at; };
    const store = (data: Data): number => {
        const at = client;
        client = Math.ceil((at + data.byteLength) / 16) * 16;
        if (client > CLIENT_END) throw new Error("the scene has too much client memory");
        return put(data, at);
    };
    const generate = (kinds: string) => () => { call(`glGen${kinds}`, 1, SCRATCH); return view.getUint32(SCRATCH, true); };
    const remove = (kinds: string) => (name: number) => call(`glDelete${kinds}`, 1, put(Uint32Array.of(name)));
    const vector = (name: string, components: number) => (location: number, values: Data | number[]) => {
        const data = Array.isArray(values) ? Float32Array.from(values) : values;
        return call(name, location, data.length / components, put(data));
    };
    const matrix = (name: string, components: number) => (location: number, transpose: boolean, values: number[]) =>
        call(name, location, values.length / components, +transpose, put(Float32Array.from(values)));

    const submit = (): void => {
        const { commands, vertArena, textures, frame, objects } = ctx;
        for (let c = 0; c < commands.count; c++) {
            const type = commands.i32[c * CMD_I32 + CI_TYPE];
            if (type === GLDrawCommandType.PROGRAM_DRAW || type === GLDrawCommandType.DRAW) draws++;
        }
        const own = { ...audit };
        const submitted = executor.executeFrame({ commands, vertArena: vertArena.data, usedVertices: vertArena.used, textures, programs: frame.packet(), queries: objects.queryAnswers.take() }, own, false);
        pending.push(Promise.resolve(submitted).then(() => { encoded += own.encodedDraws; }));
        commands.reset();
        vertArena.reset();
        frame.next();
    };

    const special: Record<string, unknown> = {
        program(vertex: string, fragment: string | null, attributes: Record<string, number> = {}) {
            const program = call("glCreateProgram");
            for (const [type, text] of [[0x8B31, vertex], [0x8B30, fragment]] as const) {
                if (text === null) continue;
                const shader = call("glCreateShader", type);
                writeText(`#version 150\n${text}`, SCRATCH + 16);
                view.setUint32(SCRATCH, SCRATCH + 16, true);
                call("glShaderSource", shader, 1, SCRATCH, 0);
                call("glCompileShader", shader);
                call("glGetShaderInfoLog", shader, 0x2000, 0, SCRATCH);
                call("glAttachShader", program, shader);
                if (rig.readText(SCRATCH)?.includes("error")) throw new Error(`shader: ${rig.readText(SCRATCH)}`);
            }
            for (const [name, location] of Object.entries(attributes)) call("glBindAttribLocation", program, location, writeText(name));
            call("glLinkProgram", program);
            call("glGetProgramiv", program, 0x8B82, SCRATCH);
            if (!view.getInt32(SCRATCH, true)) { call("glGetProgramInfoLog", program, 0x2000, 0, SCRATCH); throw new Error(`link: ${rig.readText(SCRATCH)}`); }
            return program;
        },
        write(target: number, offset: number, data: Data) {
            const at = call("glMapBufferRange", target, offset, data.byteLength, MAP_WRITE_BIT);
            put(data, at);
            call("glUnmapBuffer", target);
        },
        clientPointer(location: number, size: number, type: number, normalized: boolean, stride: number, data: Data, offset = 0) {
            call("glBindBuffer", 0x8892, 0);
            call("glVertexAttribPointer", location, size, type, +normalized, stride, store(data) + offset);
        },
        submit,
        levels(count: number, format: number, width: number, height: number) {
            for (let level = 0; level < count; level++) call("glTexImage2D", 0x0DE1, level, format, width >> level, height >> level, 0, 0x1908, 0x1401, 0);
        },
        drawNothing() {
            call("glDrawBuffer", 0);
            call("glReadBuffer", 0);
        },
        clearBufferfv: (buffer: number, output: number, values: number[]) => call("glClearBufferfv", buffer, output, put(Float32Array.from(values))),
        clearBufferiv: (buffer: number, output: number, values: number[]) => call("glClearBufferiv", buffer, output, put(Int32Array.from(values))),
        drawBuffers: (buffers: number[]) => call("glDrawBuffers", buffers.length, put(Int32Array.from(buffers))),
        createFramebuffer: generate("Framebuffers"), createRenderbuffer: generate("Renderbuffers"), deleteFramebuffer: remove("Framebuffers"), deleteRenderbuffer: remove("Renderbuffers"),
        createBuffer: generate("Buffers"), createTexture: generate("Textures"), createVertexArray: generate("VertexArrays"),
        deleteBuffer: remove("Buffers"), deleteTexture: remove("Textures"), deleteVertexArray: remove("VertexArrays"),
        bufferData(target: number, data: Data | number, usage: number) {
            if (typeof data === "number") return call("glBufferData", target, data, 0, usage);
            return call("glBufferData", target, data.byteLength, store(data), usage);
        },
        bufferSubData: (target: number, offset: number, data: Data) => call("glBufferSubData", target, offset, data.byteLength, put(data)),
        // A number is an offset into the buffer for pixels.
        texImage2D: (target: number, level: number, internal: number, width: number, height: number, border: number, format: number, type: number, data: Data | number | null) =>
            call("glTexImage2D", target, level, internal, width, height, border, format, type, typeof data === "number" ? data : data ? store(data) : 0),
        texSubImage2D: (target: number, level: number, x: number, y: number, width: number, height: number, format: number, type: number, data: Data | number) =>
            call("glTexSubImage2D", target, level, x, y, width, height, format, type, typeof data === "number" ? data : put(data)),
        texImage3D: (target: number, level: number, internal: number, width: number, height: number, depth: number, border: number, format: number, type: number, data: Data | number | null) =>
            call("glTexImage3D", target, level, internal, width, height, depth, border, format, type, typeof data === "number" ? data : data ? store(data) : 0),
        texSubImage3D: (target: number, level: number, x: number, y: number, z: number, width: number, height: number, depth: number, format: number, type: number, data: Data | number) =>
            call("glTexSubImage3D", target, level, x, y, z, width, height, depth, format, type, typeof data === "number" ? data : put(data)),
        // Only our side has these two.
        texImage1D: (target: number, level: number, internal: number, width: number, border: number, format: number, type: number, data: Data) =>
            call("glTexImage1D", target, level, internal, width, border, format, type, store(data)),
        texSubImage1D: (target: number, level: number, x: number, width: number, format: number, type: number, data: Data) => call("glTexSubImage1D", target, level, x, width, format, type, put(data)),
        texParameterfv: (target: number, name: number, values: Float32Array) => call("glTexParameterfv", target, name, put(values)),
        compressedTexImage2D: (target: number, level: number, format: number, width: number, height: number, border: number, data: Data | number, offset = 0) =>
            call("glCompressedTexImage2D", target, level, format, width, height, border, ...typeof data === "number" ? [data, offset] : [data.byteLength, put(data)]),
        compressedTexSubImage2D: (target: number, level: number, x: number, y: number, width: number, height: number, format: number, data: Data | number, offset = 0) =>
            call("glCompressedTexSubImage2D", target, level, x, y, width, height, format, ...typeof data === "number" ? [data, offset] : [data.byteLength, put(data)]),
        getUniformLocation: (program: number, name: string) => call("glGetUniformLocation", program, writeText(name)) | 0,
        getAttribLocation: (program: number, name: string) => call("glGetAttribLocation", program, writeText(name)) | 0,
        getUniformBlockIndex: (program: number, name: string) => call("glGetUniformBlockIndex", program, writeText(name)),
        uniform4fv: vector("glUniform4fv", 4), uniform3fv: vector("glUniform3fv", 3), uniform2fv: vector("glUniform2fv", 2), uniform1fv: vector("glUniform1fv", 1),
        uniformMatrix4fv: matrix("glUniformMatrix4fv", 16), uniformMatrix3fv: matrix("glUniformMatrix3fv", 9), uniformMatrix2fv: matrix("glUniformMatrix2fv", 4),
    };
    const plain = (name: string) => (...args: number[]): number => {
        const words = args.flatMap((value, i): number[] => {
            const kind = SIGNATURES[name]?.[i] ?? "i";
            return kind === "f" ? [floatWord(value)] : kind === "d" ? doubleWords(value) : [Number(value) >>> 0];
        });
        return call(`gl${name[0].toUpperCase()}${name.slice(1)}`, ...words);
    };
    const gl = new Proxy(special, {
        get: (known, name: string) => known[name] ?? (WebGL2RenderingContext as unknown as Record<string, number>)[name] ?? plain(name),
    }) as unknown as SceneGL;

    let image = 0;
    if (intoImage) {
        const { TEXTURE_2D, RGBA, UNSIGNED_BYTE, FRAMEBUFFER, RENDERBUFFER } = gl;
        image = gl.createTexture() as unknown as number;
        gl.bindTexture(TEXTURE_2D, image as never);
        gl.texImage2D(TEXTURE_2D, 0, RGBA, SIZE, SIZE, 0, RGBA, UNSIGNED_BYTE, null);
        gl.bindTexture(TEXTURE_2D, null);
        gl.bindRenderbuffer(RENDERBUFFER, gl.createRenderbuffer());
        gl.renderbufferStorage(RENDERBUFFER, gl.DEPTH24_STENCIL8, SIZE, SIZE);
        gl.bindFramebuffer(FRAMEBUFFER, gl.createFramebuffer());
        gl.framebufferTexture2D(FRAMEBUFFER, gl.COLOR_ATTACHMENT0, TEXTURE_2D, image as never, 0);
        gl.framebufferRenderbuffer(FRAMEBUFFER, gl.DEPTH_STENCIL_ATTACHMENT, RENDERBUFFER, 1 as never);
    }

    const later = async (name: string, ...args: number[]): Promise<void> => {
        submit();
        await (rig.gl.exports[name] as (...args: unknown[]) => unknown)({ esp: 0 }, mem, args);
    };

    return {
        gl, call, store, later, lend: data => put(data), words: (address, count) => new Uint32Array(mem.slice(address, address + count * 4).buffer),
        lose(told) {
            executor.destroy();
            executor = createExecutor();
            if (!told) return;
            ctx.frame.forget();
            forgetTextures(ctx.textures.values());
        },
        batchBytes: () => ctx.frame.used,
        async read(x, y, width, height) {
            const at = store(new Uint8Array(width * height * 4));
            await later("glReadPixels", x, y, width, height, gl.RGBA, gl.UNSIGNED_BYTE, at);
            return mem.slice(at, at + width * height * 4);
        },
        settled: () => Promise.resolve(waiting),
        answered: () => Promise.all(pending),
        async finish() {
            if (ctx.commands.count) submit();
            const last = executor;
            await Promise.all(pending);
            const pixels = image ? await last.readTexture(image, 0) : await last.readPixels(0, 0, SIZE, SIZE);
            last.destroy();
            if (!pixels) throw new Error("no pixels");
            return { pixels, lost, lostTextures, draws, encoded };
        },
    };
}

/** Times a frame of draws with programs, and one with the fixed functions: the calls themselves, then the renderer. */

import type { WebGPUBackend } from "../../src/worker/backends/webgpu/webgpu-backend";
import { compileShader, linkProgram } from "../../src/worker/modules/opengl32/glsl";
import { guestGL, SIZE, type Guest, type SceneGL } from "./guest-gl";

const DRAWS = 2000, FRAMES = 60, WARM_UP = 20, PROGRAMS = 8, MESHES = 60, MESH_VERTICES = 60, INDICES = 180;
const ARRAY = 0x8892, ELEMENT = 0x8893, UNIFORM = 0x8A11, FLOAT = 0x1406, UBYTE = 0x1401, HALF = 0x140B, USHORT = 0x1403, TRIANGLES = 4;
const VERTEX_BYTES = 32, BLOCK_BYTES = 6528, BLOCK_STEP = 6656;

const VERTEX = `in vec4 position; in vec2 at; in vec4 normal; in vec4 tangent; in vec4 color; in vec4 color2;
uniform vec4 va[20]; layout(std140) uniform matrices { vec4 bones[408]; };
out vec4 result0; out vec4 result1; out vec2 coordinates;
void main() {
    vec4 local = position + bones[int(color.x * 3.0)] * 0.0;
    gl_Position = vec4(dot(local, va[0]), dot(local, va[1]), dot(local, va[2]), dot(local, va[3]));
    result0 = normal * va[4] + color2; result1 = tangent * va[5]; coordinates = at * va[6].xy;
}`;
const FRAGMENT = (i: number) => `in vec4 result0; in vec4 result1; in vec2 coordinates; uniform vec4 fa[8];
uniform sampler2D bump; uniform sampler2D light; uniform sampler2D diffuse; out vec4 result;
void main() { result = texture(bump, coordinates) * fa[0] + texture(light, coordinates.yx) * fa[1] + texture(diffuse, coordinates) * (result0 + result1) * ${i}.5; }`;

interface Kind { name: string; /** Writes every mesh of the frame anew, through a mapping of the whole buffer. */ dynamic: boolean; /** Sets every array for every draw. */ pointers: boolean }
const KINDS: readonly Kind[] = [
    { name: "static meshes", dynamic: false, pointers: false },
    { name: "static meshes, arrays set for every draw", dynamic: false, pointers: true },
    { name: "every mesh written anew", dynamic: true, pointers: false },
];

const median = (values: number[]): number => values.sort((a, b) => a - b)[values.length >> 1];

interface Cost { calls: number; renderer: number; bytes: number }

/** `merges`: the front may put draws together. */
async function timeFrames(device: GPUDevice, { gl, call, batchBytes, finish }: Guest, drawFrame: () => void, merges = false): Promise<Cost> {
    const calls: number[] = [], renderer: number[] = [];
    let bytes = 0;
    for (let frame = 0; frame < WARM_UP + FRAMES; frame++) {
        gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
        const start = performance.now();
        drawFrame();
        const drawn = performance.now();
        bytes = batchBytes();
        gl.submit();
        const submitted = performance.now();
        await device.queue.onSubmittedWorkDone();
        if (frame < WARM_UP) continue;
        calls.push(drawn - start);
        renderer.push(submitted - drawn);
    }
    const error = call("glGetError");
    const { draws, encoded } = await finish();
    if (error || draws !== encoded || (!merges && draws !== DRAWS * (WARM_UP + FRAMES))) throw new Error(`error ${error}, ${encoded} of ${draws} draws`);
    return { calls: median(calls), renderer: median(renderer), bytes };
}

const createTextures = (gl: SceneGL): number[] => Array.from({ length: 12 }, (_, i) => {
    const texture = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 2, 2, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(16).fill(i * 20));
    return texture as unknown as number;
});

function createBuffer(gl: SceneGL, target: number, size: number): number {
    const name = gl.createBuffer();
    gl.bindBuffer(target, name);
    gl.bufferData(target, size, gl.STATIC_DRAW);
    return name as unknown as number;
}

/** Creates and binds the buffers of the meshes; the result fills them. */
function createMeshes(gl: SceneGL): () => void {
    createBuffer(gl, ARRAY, MESHES * MESH_VERTICES * VERTEX_BYTES);
    createBuffer(gl, ELEMENT, MESHES * INDICES * 2);
    const vertices = new Float32Array(MESH_VERTICES * VERTEX_BYTES / 4).fill(0.01), indices = Uint16Array.from({ length: INDICES }, (_, i) => i * 7 % MESH_VERTICES);
    return () => {
        for (let mesh = 0; mesh < MESHES; mesh++) {
            gl.write(ARRAY, mesh * vertices.byteLength, vertices);
            gl.write(ELEMENT, mesh * indices.byteLength, indices);
        }
    };
}

async function measure(device: GPUDevice, backend: WebGPUBackend, { dynamic, pointers }: Kind): Promise<Cost> {
    const guest = guestGL(backend, "direct"), { gl, call, store } = guest;
    const programs = Array.from({ length: PROGRAMS }, (_, i) => gl.program(VERTEX, FRAGMENT(i), { position: 0, at: 1, normal: 2, tangent: 3, color: 4, color2: 5 }) as unknown as number);
    const locations = programs.map(program => [gl.getUniformLocation(program as never, "va"), gl.getUniformLocation(program as never, "fa")] as unknown as number[]);
    programs.forEach(program => { gl.useProgram(program as never); ["bump", "light", "diffuse"].forEach((name, unit) => gl.uniform1i(gl.getUniformLocation(program as never, name), unit)); });
    const textures = createTextures(gl), write = createMeshes(gl), uniforms = createBuffer(gl, UNIFORM, 4 * BLOCK_STEP);
    write();
    const arrays = (): void => {
        call("glVertexAttribPointer", 0, 3, FLOAT, 0, VERTEX_BYTES, 0);
        call("glVertexAttribPointer", 1, 2, HALF, 0, VERTEX_BYTES, 12);
        for (let i = 0; i < 4; i++) call("glVertexAttribPointer", 2 + i, 4, UBYTE, 1, VERTEX_BYTES, 16 + i * 4);
    };
    arrays();
    for (let i = 0; i < 6; i++) call("glEnableVertexAttribArray", i);
    // Values that differ from draw to draw, as those of a game do.
    const parameters = Array.from({ length: 16 }, (_, i) => store(new Float32Array(20 * 4).fill(0.5 + i / 64)));

    return timeFrames(device, guest, () => {
        if (dynamic) write();
        for (let i = 0; i < DRAWS; i++) {
            const program = (i >> 5) % PROGRAMS, mesh = i % MESHES;
            if (!(i & 31)) call("glUseProgram", programs[program]);
            call("glUniform4fv", locations[program][0], 20, parameters[i & 15]);
            call("glUniform4fv", locations[program][1], 8, parameters[i & 15]);
            if (!(i & 7)) call("glBindBufferRange", UNIFORM, 0, uniforms, (i >> 3 & 3) * BLOCK_STEP, BLOCK_BYTES);
            for (let unit = 0; unit < 3; unit++) { call("glActiveTexture", 0x84C0 + unit); call("glBindTexture", 0xDE1, textures[(mesh + unit * 4) % 12]); }
            if (pointers) arrays();
            call("glDrawElementsBaseVertex", TRIANGLES, INDICES, USHORT, mesh * INDICES * 2, mesh * MESH_VERTICES);
        }
    });
}

/** Lit meshes with two textures; every eighth draw has another matrix and another material. */
async function measureFixed(device: GPUDevice, backend: WebGPUBackend, asPrograms: boolean): Promise<Cost> {
    const guest = guestGL(backend, "direct", asPrograms ? "plain with programs" : "plain"), { gl, call, store } = guest;
    const textures = createTextures(gl);
    for (const texture of textures) {
        gl.bindTexture(gl.TEXTURE_2D, texture as never);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    }
    createMeshes(gl)();
    call("glVertexPointer", 3, FLOAT, VERTEX_BYTES, 0);
    call("glNormalPointer", 0x1400, VERTEX_BYTES, 12);
    for (const array of [0x8074, 0x8075]) call("glEnableClientState", array);
    for (let unit = 0; unit < 2; unit++) {
        call("glClientActiveTexture", 0x84C0 + unit);
        call("glTexCoordPointer", 2, FLOAT, VERTEX_BYTES, 16 + unit * 8);
        call("glEnableClientState", 0x8078);
        call("glActiveTexture", 0x84C0 + unit);
        gl.enable(gl.TEXTURE_2D);
    }
    for (const name of [0x0B50, 0x4000]) gl.enable(name);
    const matrices = Array.from({ length: 16 }, (_, i) => store(Float32Array.of(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, i / 64, 0, 0, 1)));
    return timeFrames(device, guest, () => {
        for (let i = 0; i < DRAWS; i++) {
            const mesh = i % MESHES;
            if (!(i & 7)) {
                call("glLoadMatrixf", matrices[i >> 3 & 15]);
                call("glMaterialfv", 0x0408, 0x1201, matrices[i >> 3 & 15]);
            }
            for (let unit = 0; unit < 2; unit++) { call("glActiveTexture", 0x84C0 + unit); call("glBindTexture", 0xDE1, textures[(mesh + unit * 4) % 12]); }
            call("glDrawElementsBaseVertex", TRIANGLES, INDICES, USHORT, mesh * INDICES * 2, mesh * MESH_VERTICES);
        }
    });
}

/** Pictures of four vertices each, every eighth with another texture. */
async function measureQuads(device: GPUDevice, backend: WebGPUBackend, asPrograms: boolean): Promise<Cost> {
    const guest = guestGL(backend, "direct", asPrograms ? "plain with programs" : "plain"), { gl, call } = guest;
    const textures = createTextures(gl);
    for (const texture of textures) {
        gl.bindTexture(gl.TEXTURE_2D, texture as never);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    }
    gl.enable(gl.TEXTURE_2D);
    const words = Array.from({ length: 9 }, (_, i) => new Uint32Array(Float32Array.of(i / 8).buffer)[0]);
    return timeFrames(device, guest, () => {
        for (let i = 0; i < DRAWS; i++) {
            if (!(i & 7)) call("glBindTexture", 0xDE1, textures[(i >> 3) % 12]);
            call("glBegin", 7);
            call("glColor4f", words[i & 7], words[8], words[8], words[8]);
            for (let corner = 0; corner < 4; corner++) {
                const x = words[corner === 1 || corner === 2 ? 1 : 0], y = words[corner >> 1];
                call("glTexCoord2f", x, y);
                call("glVertex3f", x, y, 0);
            }
            call("glEnd");
        }
    }, true);
}

/** Compiling and linking on their own, with every text a new one. */
function compileTimes(): string {
    const once = (i: number): number => {
        const start = performance.now();
        const vertex = compileShader("vertex", `#version 150\n${VERTEX}// ${i}`);
        const fragment = compileShader("fragment", `#version 150\n${FRAGMENT(i)}`);
        const { program, log } = linkProgram([vertex.unit!, fragment.unit!]);
        if (!program) throw new Error(log);
        return performance.now() - start;
    };
    const times = Array.from({ length: 200 }, (_, i) => once(i));
    return `compile and link: the first program ${times[0].toFixed(1)} ms, the first 34 ${times.slice(0, 34).reduce((a, b) => a + b).toFixed(1)} ms, later ones ${median(times.slice(100)).toFixed(2)} ms each`;
}

async function run(): Promise<string[]> {
    const device = await (await navigator.gpu.requestAdapter())!.requestDevice();
    const context = new OffscreenCanvas(SIZE, SIZE).getContext("webgpu")!;
    context.configure({ device, format: "bgra8unorm" });
    const backend = { getDevice: () => device, getContext: () => context, getQueue: () => device.queue, getFormat: () => "bgra8unorm", supportsBC: () => false } as unknown as WebGPUBackend;
    device.pushErrorScope("validation");
    const lines: string[] = [];
    const report = (name: string, { calls, renderer, bytes }: Cost): void => {
        const each = (ms: number): string => `${(ms * 1000 / DRAWS).toFixed(2)} us`;
        lines.push(`${name}: calls ${each(calls)}, renderer ${each(renderer)} per draw (${(bytes / 1024).toFixed(0)} KB per frame of ${DRAWS} draws)`);
    };
    for (const kind of KINDS) report(kind.name, await measure(device, backend, kind));
    for (const asPrograms of [false, true]) report(`fixed functions${asPrograms ? ", as generated programs" : ""}`, await measureFixed(device, backend, asPrograms));
    for (const asPrograms of [false, true]) report(`glBegin with four vertices${asPrograms ? ", as generated programs" : ""}`, await measureQuads(device, backend, asPrograms));
    const error = await device.popErrorScope();
    if (error) throw new Error(error.message);
    return [...lines, compileTimes()];
}

const answer = await run().then(lines => ({ lines }), error => ({ error: String(error?.stack ?? error) }));
await fetch("/result", { method: "POST", body: JSON.stringify(answer) });

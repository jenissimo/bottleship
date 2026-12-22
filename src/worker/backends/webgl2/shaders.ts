type Compiler = {
    memory: WebAssembly.Memory;
    reserve(n: number): number;
    translate(vertex: number): number;
    result(): number;
};

type Key = [number, number];
type Reflection = {
    error?: string;
    code: string;
    uniforms: [string, Key][];
    textures: [string, Key, Key | null][];
};

export async function shaderCompiler() {
    const response = await fetch(import.meta.env.BASE_URL + "webgl2-shaders.wasm");
    if (!response.ok) throw new Error("Cannot load WebGL2 shader translator");
    const { instance } = await WebAssembly.instantiate(await response.arrayBuffer(), {});
    return createTranslator(instance);
}

export function createTranslator(instance: WebAssembly.Instance) {
    const compiler = instance.exports as unknown as Compiler;
    const cache = new Map<string, Reflection>();
    return (source: string, entry: string, vertex: boolean): Reflection => {
        const input = JSON.stringify([source, entry]);
        const key = Number(vertex) + input;
        const old = cache.get(key);
        if (old) return old;
        const bytes = new TextEncoder().encode(input);
        const offset = compiler.reserve(bytes.length);
        new Uint8Array(compiler.memory.buffer, offset, bytes.length).set(bytes);
        const n = compiler.translate(Number(vertex));
        const reflection: Reflection = JSON.parse(
            new TextDecoder().decode(new Uint8Array(compiler.memory.buffer, compiler.result(), n)),
        );
        if (reflection.error) throw new Error(`WebGL2 ${entry}: ${reflection.error}`);
        if (cache.size >= 256) cache.delete(cache.keys().next().value!);
        cache.set(key, reflection);
        return reflection;
    };
}

type Compile = Awaited<ReturnType<typeof shaderCompiler>>;
export type Stage = { module: { code: string }; entryPoint?: string };

export function link(gl: WebGL2RenderingContext, compile: Compile, vs: Stage, fs?: Stage) {
    const program = gl.createProgram();
    if (!program) throw new Error("WebGL2 program allocation failed");
    const blocks: { index: number; key: Key; size: number }[] = [];
    const images: { key: Key; sampler: Key | null; location: WebGLUniformLocation }[] = [];
    const shaders: Reflection[] = [];
    for (const vertex of [true, false]) {
        const stage = vertex ? vs : fs;
        const source = stage?.module.code ?? "";
        const entry =
            stage?.entryPoint ?? source.match(vertex ? /@vertex\s+fn\s+(\w+)/ : /@fragment\s+fn\s+(\w+)/)?.[1];
        const info = stage
            ? compile(source, entry ?? "main", vertex)
            : { code: "#version 300 es\nvoid main() {}", textures: [], uniforms: [] };
        shaders.push(info);
        const shader = gl.createShader(vertex ? gl.VERTEX_SHADER : gl.FRAGMENT_SHADER)!;
        gl.shaderSource(shader, info.code);
        gl.compileShader(shader);
        gl.attachShader(program, shader);
        gl.deleteShader(shader);
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
        const details = gl
            .getAttachedShaders(program)
            ?.map((s) => gl.getShaderInfoLog(s))
            .join(" ");
        const message = gl.getProgramInfoLog(program);
        gl.deleteProgram(program);
        throw new Error(`WebGL2 link: ${message} ${details}`);
    }
    for (const info of shaders) {
        for (const [name, key] of info.uniforms) {
            const index = gl.getUniformBlockIndex(program, name);
            if (index === gl.INVALID_INDEX) continue;
            const size = gl.getActiveUniformBlockParameter(program, index, gl.UNIFORM_BLOCK_DATA_SIZE);
            const slot = blocks.findIndex(b => b.key[0] === key[0] && b.key[1] === key[1] && b.size === size);
            gl.uniformBlockBinding(program, index, slot < 0 ? blocks.length : slot);
            if (slot < 0) blocks.push({ index, key, size });
        }
        for (const [name, key, sampler] of info.textures) {
            const location = gl.getUniformLocation(program, name);
            if (location) images.push({ key, sampler, location });
        }
    }
    return { program, blocks, images, readsVertexId: /\bgl_VertexID\b/.test(shaders[0].code) };
}

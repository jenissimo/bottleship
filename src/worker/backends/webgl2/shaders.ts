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

/** @transient(constant shader text) */
const SRGB_DECODE = `vec4 srgb_decode_(vec4 c) {
    return vec4(mix(c.rgb / 12.92, pow((max(c.rgb, 0.04045) + 0.055) / 1.055, vec3(2.4)), greaterThan(c.rgb, vec3(0.04045))), c.a);
}
`;
/** @transient(constant shader text) */
const SRGB_ENCODE = `vec4 srgb_encode_(vec4 v) {
    vec3 c = clamp(v.rgb, 0.0, 1.0);
    return vec4(mix(c * 12.92, 1.055 * pow(max(c, 0.0031308), vec3(1.0 / 2.4)) - 0.055, greaterThan(c, vec3(0.0031308))), v.a);
}
`;

function decodeSamples(code: string, image: string) {
    const calls = new RegExp(`\\b(?:texture(?!Size)\\w*|texelFetch\\w*)\\(${image}\\b`, "g");
    let out = "";
    let from = 0;
    for (let call = calls.exec(code); call; call = calls.exec(code)) {
        let end = code.indexOf("(", call.index) + 1;
        for (let depth = 1; depth > 0; end++) {
            if (code[end] === "(") depth++;
            else if (code[end] === ")") depth--;
        }
        out += code.slice(from, call.index) + "srgb_decode_(" + code.slice(call.index, end) + ")";
        from = calls.lastIndex = end;
    }
    return out + code.slice(from);
}

function withDefinition(code: string, definition: string) {
    const at = code.search(/^(?!#|precision\b|\s*$)/m);
    return code.slice(0, at) + definition + code.slice(at);
}

/** @transient(constant shader text) GLSL ES 3.00 has no textureGather. Reads at the centres of the four texels give the same values for every filter. */
const GATHER = `vec4 gather_(highp sampler2D t, highp vec2 at, int c) {
    highp vec2 size = vec2(textureSize(t, 0));
    highp vec2 low = (floor(at * size - 0.5) + 0.5) / size;
    highp vec2 high = low + 1.0 / size;
    return vec4(textureLod(t, vec2(low.x, high.y), 0.0)[c], textureLod(t, high, 0.0)[c],
        textureLod(t, vec2(high.x, low.y), 0.0)[c], textureLod(t, low, 0.0)[c]);
}
`;

export function withGather(code: string) {
    const out = code.replace(/\btextureGather\(/g, "gather_(");
    return out === code ? code : withDefinition(out, GATHER);
}

export type Transfer = { encode: readonly number[]; decode: readonly Key[] };

export function applyTransfer(code: string, textures: Reflection["textures"], { encode, decode }: Transfer) {
    const images = textures.filter(([, key]) => decode.some(([group, id]) => key[0] === group && key[1] === id));
    let out = code;
    for (const [name] of images) out = decodeSamples(out, name);
    if (out !== code) out = withDefinition(out, SRGB_DECODE);
    const targets = [...code.matchAll(/layout\(location\s*=\s*(\d+)\)\s*out\s+(?:(?:low|medium|high)p\s+)?vec4\s+(\w+)/g)]
        .filter(match => encode.includes(Number(match[1])));
    if (!targets.length) return out;
    out = withDefinition(out, SRGB_ENCODE).replace(/\bvoid main\(\)/, "void linear_main_()");
    return `${out}\nvoid main() {\n    linear_main_();\n${targets.map(([, , name]) => `    ${name} = srgb_encode_(${name});\n`).join("")}}\n`;
}

export function encodeSrgb(value: number) {
    const c = Math.min(1, Math.max(0, value));
    return c > 0.0031308 ? 1.055 * c ** (1 / 2.4) - 0.055 : c * 12.92;
}

export function link(gl: WebGL2RenderingContext, compile: Compile, vs: Stage, fs?: Stage, transfer?: Transfer) {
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
        const code = withGather(info.code);
        gl.shaderSource(shader, transfer ? applyTransfer(code, info.textures, vertex ? { ...transfer, encode: [] } : transfer) : code);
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
    return { program, blocks, images, unitsAssigned: false, readsVertexId: /\bgl_VertexID\b/.test(shaders[0].code) };
}

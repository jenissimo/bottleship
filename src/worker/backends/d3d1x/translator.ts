import { DxbcError, parseDxbcShader } from "./dxbc";

export { DxbcError };

export type DxbcComponent = "float" | "uint" | "sint";

export interface DxbcVertexInput {
    semanticName: string;
    semanticIndex: number;
    shaderLocation: number;
    componentType: DxbcComponent;
}

export type DxbcBinding = {
    group: number;
    binding: number;
    /** Direct3D register index, independent of the WebGPU binding number. */
    slot: number;
} & (
    | { kind: "constant-buffer"; size: number }
    | { kind: "texture"; dimension: "2d" | "2d-array" | "3d" | "cube" | "cube-array";
        sampleType: DxbcComponent | "depth"; multisampled: boolean }
    | { kind: "sampler"; comparison: boolean }
    | { kind: "storage-buffer"; readOnly: true }
);

export interface DxbcTranslation {
    wgsl: string;
    entryPoint: string;
    bindings: DxbcBinding[];
    /** Group 2 binding 0, two vec4s. misc.xy at byte 16 holds the instance and vertex bases. */
    usesDriver: boolean;
    varyings: number;
    targets: { location: number; componentType: DxbcComponent }[];
}

export interface DxbcProgram {
    vertex: DxbcTranslation;
    pixel: DxbcTranslation;
    inputs: DxbcVertexInput[];
}

interface TranslationResult {
    stages: DxbcTranslation[];
    inputs: DxbcVertexInput[];
    error?: string;
}

type DxbcExports = WebAssembly.Exports & {
    memory: WebAssembly.Memory;
    dxbc_reserve(size: number): number;
    dxbc_translate(vertexSize: number): void;
};

const dimensions = ["2d", "2d-array", "3d", "cube", "cube-array"] as const;
const samples = ["depth", "uint", "sint", "float"] as const;
// @transient(non-streaming shader text decoder, reset by each decode)
const decoder = new TextDecoder("utf-8", { fatal: true });

function component(type: number): DxbcComponent {
    if (type < 1 || type > 3) throw new DxbcError("Unknown DXBC component type");
    return samples[type] as DxbcComponent;
}

function preflight(source: Uint8Array, stage: "vertex" | "pixel"): Uint8Array {
    const { bytes, chunks, shader: { tokens } } = parseDxbcShader(source, stage);
    for (const { fourCC, data } of chunks) {
        if (/^(ISGN|ISG1|OSGN|OSG1|OSG5)$/.test(fourCC)
            && (data.length < 8 || new DataView(data.buffer, data.byteOffset, 8).getUint32(4, true) !== 8)) {
            // The pinned Rust decoder uses the canonical row offset for every signature layout.
            throw new DxbcError(`Unsupported ${fourCC} table offset`);
        }
    }
    if (tokens.length > 256 * 1024) throw new DxbcError("DXBC token limit exceeded");
    let count = 0;
    for (let pos = 2; pos < tokens.length;) {
        if (++count > 32768) throw new DxbcError("DXBC instruction limit exceeded");
        const token = tokens[pos];
        const custom = (token & 0x7ff) === 0x35;
        // Only custom data can exceed the seven-bit length in supported VS/PS programs.
        const size = custom ? tokens[pos + 1] : (token >>> 24) & 127;
        if (!size || (custom && size < 2) || pos + size > tokens.length) {
            throw new DxbcError(`Invalid DXBC instruction length at token ${pos}`);
        }
        pos += size;
    }
    return bytes;
}

/** One private Wasm heap per worker. No guest pointers or Wasm views survive a translation. */
export class DxbcTranslator {
    private wasm?: DxbcExports;
    private pending?: TranslationResult;

    constructor(private readonly module: WebAssembly.Module) {}

    validate(bytes: Uint8Array, stage: "vertex" | "pixel"): void {
        if (stage === "vertex") this.run(bytes, undefined);
        else this.run(undefined, bytes);
    }

    vertexInputs(bytes: Uint8Array): DxbcVertexInput[] {
        return this.run(bytes, undefined).inputs;
    }

    translate(vs: Uint8Array, ps: Uint8Array): DxbcProgram {
        const { stages: [vertex, pixel], inputs } = this.run(vs, ps);
        return { vertex, pixel, inputs };
    }

    private run(vs?: Uint8Array, ps?: Uint8Array): TranslationResult {
        const vertex = vs && preflight(vs, "vertex");
        const pixel = ps && preflight(ps, "pixel");
        const vsSize = vertex?.length ?? 0;
        const size = vsSize + (pixel?.length ?? 0);
        const result: TranslationResult = { stages: [], inputs: [] };
        this.pending = result;
        try {
            const wasm = this.wasm ??= this.instantiate();
            const ptr = wasm.dxbc_reserve(size);
            const data = new Uint8Array(wasm.memory.buffer, ptr, size);
            if (vertex) data.set(vertex);
            if (pixel) data.set(pixel, vsSize);
            wasm.dxbc_translate(vsSize);
        } catch (cause) {
            // A trap can leave the Rust allocator and input borrow live. Retire that instance.
            this.wasm = undefined;
            throw new DxbcError(`DXBC translation failed: ${String(cause)}`, { cause });
        } finally {
            this.pending = undefined;
        }
        if (result.error) throw new DxbcError(result.error);
        if ((vs && !result.stages[0]) || (ps && !result.stages[1])) throw new DxbcError("Missing WGSL stage");
        return result;
    }

    private instantiate(): DxbcExports {
        const text = (ptr: number, size: number) =>
            decoder.decode(new Uint8Array(this.wasm!.memory.buffer, ptr, size));
        return new WebAssembly.Instance(this.module, { dxbc: {
            diagnostic: (ptr: number, size: number) => { this.pending!.error = text(ptr, size); },
            source: (stage: number, ptr: number, size: number, entry: number, len: number,
                varyings: number, driver: number) => {
                this.pending!.stages[stage] = {
                    wgsl: text(ptr, size), entryPoint: text(entry, len), usesDriver: !!driver,
                    varyings, targets: [], bindings: [],
                };
            },
            input: (ptr: number, size: number, index: number, location: number, ty: number) => {
                this.pending!.inputs.push({
                    semanticName: text(ptr, size), semanticIndex: index >>> 0,
                    shaderLocation: location, componentType: component(ty),
                });
            },
            target: (location: number, ty: number) => {
                this.pending!.stages[1].targets.push({ location, componentType: component(ty) });
            },
            binding: (group: number, binding: number, slot: number, kind: number, a: number, b: number, c: number) => {
                const base = { group, binding, slot };
                const out = this.pending!.stages[group].bindings;
                switch (kind) {
                    case 0: out.push({ ...base, kind: "constant-buffer", size: a }); break;
                    case 1: out.push({ ...base, kind: "texture", dimension: dimensions[a],
                        sampleType: samples[b], multisampled: !!c }); break;
                    case 2: out.push({ ...base, kind: "sampler", comparison: !!a }); break;
                    case 3: out.push({ ...base, kind: "storage-buffer", readOnly: true }); break;
                    default: throw new DxbcError("Unknown DXBC binding");
                }
            },
        } }).exports as DxbcExports;
    }
}

/** DXBC preflight and reflection. Instruction decoding belongs to d3dgpu-dxbc. */
export class DxbcError extends Error {
    override name = "DxbcError";
}

// Bound guest-controlled work before taking a snapshot or allocating reflection records.
export const DXBC_MAX_BYTES = 4 * 1024 * 1024;
const MAX_CHUNKS = 256;
const MAX_SIGNATURE_ROWS = 128;
const MAX_SEMANTIC_BYTES = 256;

export interface DxbcChunk {
    readonly fourCC: string;
    /** Start of the chunk header, relative to the container. */
    readonly offset: number;
    readonly data: Uint8Array;
}

export interface DxbcSignatureParameter {
    readonly semanticName: string;
    readonly semanticIndex: number;
    readonly register: number;
    readonly systemValueType: number;
    readonly componentType: number;
    readonly mask: number;
    /** Bits always read on input, never written on output. */
    readonly readWriteMask: number;
    readonly stream: number;
    readonly minPrecision: number;
}

const stages = ["pixel", "vertex", "geometry", "hull", "domain", "compute"] as const;
export type DxbcStage = typeof stages[number];

export interface DxbcShader {
    readonly stage: DxbcStage;
    readonly major: number;
    readonly minor: number;
    /** Includes both program version and DWORD count. */
    readonly tokens: Uint32Array;
}

export interface DxbcContainer {
    readonly bytes: Uint8Array;
    readonly chunks: readonly DxbcChunk[];
    readonly inputSignature: readonly DxbcSignatureParameter[];
    readonly outputSignature: readonly DxbcSignatureParameter[];
    readonly patchConstantSignature: readonly DxbcSignatureParameter[];
    readonly shader: DxbcShader | null;
}

// @transient(non-streaming semantic name decoder, reset by each decode)
const decoder = new TextDecoder();

function signature(chunk: DxbcChunk | undefined): DxbcSignatureParameter[] {
    if (!chunk) return [];
    const { data, fourCC } = chunk;
    if (data.length < 8) throw new DxbcError(`Truncated ${fourCC} header`);
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const count = view.getUint32(0, true);
    const start = view.getUint32(4, true);
    // OSG5 prefixes each legacy row with a stream. *SG1 also appends MinPrecision.
    const stride = fourCC.endsWith("1") ? 32 : fourCC === "OSG5" ? 28 : 24;
    const end = start + stride * count;
    if (count > MAX_SIGNATURE_ROWS || start < 8 || end > data.length) throw new DxbcError(`Invalid ${fourCC} record table`);
    const rows: DxbcSignatureParameter[] = [];
    for (let row = start; row < end; row += stride) {
        const base = stride === 24 ? row : row + 4;
        const name = view.getUint32(base, true);
        if (name < end || name >= data.length) throw new DxbcError(`Invalid ${fourCC} name offset`);
        let nul = name;
        while (nul < data.length && data[nul] !== 0) {
            if (nul - name >= MAX_SEMANTIC_BYTES || data[nul] < 0x20 || data[nul] > 0x7e) {
                throw new DxbcError(`Invalid ${fourCC} semantic name`);
            }
            ++nul;
        }
        if (nul === name || nul === data.length) throw new DxbcError(`Empty or unterminated ${fourCC} name`);
        rows.push({
            semanticName: decoder.decode(data.subarray(name, nul)),
            semanticIndex: view.getUint32(base + 4, true),
            systemValueType: view.getUint32(base + 8, true),
            componentType: view.getUint32(base + 12, true),
            register: view.getUint32(base + 16, true),
            mask: data[base + 20],
            readWriteMask: data[base + 21],
            stream: stride === 24 ? 0 : view.getUint32(row, true),
            minPrecision: stride === 32 ? view.getUint32(row + 28, true) : 0,
        });
    }
    return rows;
}

function program(data: Uint8Array): DxbcShader {
    if (data.length < 12 || data.length % 4) throw new DxbcError("Invalid shader byte length");
    const words = data.byteOffset % 4 ? data.slice() : data;
    const tokens = new Uint32Array(words.buffer, words.byteOffset, words.length / 4);
    if (tokens[1] !== tokens.length) throw new DxbcError("Shader token count does not match chunk size");
    const version = tokens[0];
    const stage = stages[version >>> 16];
    const major = (version >>> 4) & 15;
    const minor = version & 15;
    if (!stage || (version & 0xff00) || !((major === 4 && minor <= 1) || (major === 5 && minor === 0))
        || (major === 4 && (stage === "hull" || stage === "domain"))) {
        throw new DxbcError(`Unsupported D3D10/11 shader version 0x${version.toString(16)}`);
    }
    return { stage, major, minor, tokens };
}

/** Signature-only blobs from D3DGetInputSignatureBlob are valid containers. */
export function parseDxbc(source: Uint8Array): DxbcContainer {
    if (source.length < 32) throw new DxbcError("Truncated DXBC header");
    const size = new DataView(source.buffer, source.byteOffset, 32).getUint32(24, true);
    if (size < 32 || size > DXBC_MAX_BYTES || size > source.length) throw new DxbcError("Invalid DXBC container size");
    // COM creation may outlive both the caller's storage and the current Wasm memory view.
    const bytes = new Uint8Array(source.subarray(0, size));
    const view = new DataView(bytes.buffer);
    if (view.getUint32(0, true) !== 0x43425844 || view.getUint32(20, true) !== 1
        || view.getUint32(24, true) !== size) throw new DxbcError("Invalid DXBC header");
    const count = view.getUint32(28, true);
    const tableEnd = 32 + count * 4;
    if (count > MAX_CHUNKS || tableEnd > size) throw new DxbcError("Invalid DXBC chunk table");
    const chunks: DxbcChunk[] = [];
    for (let i = 0; i < count; ++i) {
        const offset = view.getUint32(32 + i * 4, true);
        if (offset < tableEnd || offset + 8 > size) throw new DxbcError("Invalid DXBC chunk offset");
        const fourCC = String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]);
        const end = offset + 8 + view.getUint32(offset + 4, true);
        if (end > size) throw new DxbcError(`Truncated ${fourCC} chunk`);
        chunks.push({ fourCC, offset, data: bytes.subarray(offset + 8, end) });
    }
    let previousEnd = tableEnd;
    for (const chunk of [...chunks].sort((a, b) => a.offset - b.offset)) {
        if (chunk.offset < previousEnd) throw new DxbcError("Overlapping DXBC chunks");
        previousEnd = chunk.offset + 8 + chunk.data.length;
    }
    const find = (id: string) => chunks.find(chunk => chunk.fourCC === id);
    const code = chunks.filter(chunk => chunk.fourCC === "SHEX" || chunk.fourCC === "SHDR");
    if (code.length > 1) throw new DxbcError("Ambiguous DXBC shader program");
    return {
        bytes, chunks,
        inputSignature: signature(find("ISG1") ?? find("ISGN")),
        outputSignature: signature(find("OSG1") ?? find("OSG5") ?? find("OSGN")),
        patchConstantSignature: signature(find("PSG1") ?? find("PCSG")),
        shader: code.length ? program(code[0].data) : null,
    };
}

export function parseDxbcShader(bytes: Uint8Array, expectedStage?: DxbcStage): DxbcContainer & { shader: DxbcShader } {
    const container = parseDxbc(bytes);
    const { shader } = container;
    if (!shader) throw new DxbcError("Missing SHDR/SHEX shader program");
    if (expectedStage && shader.stage !== expectedStage) {
        throw new DxbcError(`Expected ${expectedStage} shader, got ${shader.stage}`);
    }
    return { ...container, shader };
}

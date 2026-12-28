import {
    CI_PROGRAM_BASE, CI_PROGRAM_COUNT, CI_PROGRAM_FIRST, CI_PROGRAM_INDEX_BUFFER, CI_PROGRAM_INDEX_SIZE, CI_PROGRAM_INSTANCES,
    CI_PROGRAM_LINKS, CI_PROGRAM_PIPELINE, CI_PROGRAM_UNIFORMS, CI_TYPE, CMD_I32, GLDrawCommandType, type OpenGLContext,
} from "../../../src/worker/modules/opengl32/context";
import { BUFFER_PADDING, FRAME_BYTES, UNIFORM_ALIGNMENT, type GLProgramPacket } from "../../../src/worker/modules/opengl32/frame-data";
import { PipelineWord, TOPOLOGIES, unpackVertexInput } from "../../../src/worker/modules/opengl32/pipeline-key";

export interface ProgramDraw {
    readonly topology: (typeof TOPOLOGIES)[number];
    readonly instances: number;
    /** In the order of the draw: for every input of the shader the four values it gets. */
    readonly vertices: readonly (readonly (readonly number[])[])[];
    /** What gl_VertexID is for each of them. */
    readonly numbers: readonly number[];
    readonly pipeline: number;
    readonly key: Int32Array;
    readonly defaultBlock: Uint8Array;
    readonly blocks: readonly Uint8Array[];
    readonly textures: readonly number[];
}

/** One component of a WebGPU vertex format as the shader gets it. */
function component(view: DataView, at: number, name: string, bytes: number): number {
    if (name === "float32") return view.getFloat32(at, true);
    if (name === "float16") return (view as DataView & { getFloat16(at: number, little: boolean): number }).getFloat16(at, true);
    const signed = name.startsWith("s");
    const value = bytes === 1 ? (signed ? view.getInt8(at) : view.getUint8(at)) : bytes === 2 ? (signed ? view.getInt16(at, true) : view.getUint16(at, true))
        : signed ? view.getInt32(at, true) : view.getUint32(at, true);
    if (!name.includes("norm")) return value;
    return signed ? Math.max(-1, value / (2 ** (bytes * 8 - 1) - 1)) : value / (2 ** (bytes * 8) - 1);
}

const aligned = (value: number, to: number, what: string): number => {
    if (value % to) throw new Error(`${what} ${value} is no multiple of ${to}`);
    return value;
};

/** Stands in for the renderer: keeps the copies that the packets bring and reads the draws of a batch from
 *  them. As on a GPU, all uploads of a batch come before its first draw, and what WebGPU refuses throws. */
export class PacketReader {
    readonly buffers = new Map<number, Uint8Array>();
    readonly programs = new Map<number, GLProgramPacket>();
    readonly pipelines = new Map<number, Int32Array>();
    /** Bytes that the last batch brought into the copies. */
    uploaded = 0;

    /** Takes the batch of a context and begins the next one. */
    take(ctx: OpenGLContext): ProgramDraw[] {
        const { commands, frame } = ctx;
        const packet = frame.packet();
        this.uploaded = 0;
        const draws: ProgramDraw[] = [];
        if (packet) {
            if (packet.reset) { this.buffers.clear(); this.programs.clear(); this.pipelines.clear(); }
            for (let i = 0; i < packet.buffers.length; i += 2) this.buffers.set(packet.buffers[i], new Uint8Array((packet.buffers[i + 1] + 3 & ~3) + BUFFER_PADDING));
            for (let i = 0; i < packet.uploads.length; i += 4) {
                const [id, offset, at, length] = packet.uploads.subarray(i, i + 4);
                this.buffers.get(aligned(id, 1, "buffer"))!.set(packet.bytes.subarray(at, at + aligned(length, 4, "upload")), aligned(offset, 4, "upload"));
                this.uploaded += length;
            }
            packet.programs.forEach(program => this.programs.set(program.id, program));
            packet.pipelines.forEach(({ id, key }) => this.pipelines.set(id, key));
            for (let c = 0; c < commands.count; c++) {
                if (commands.i32[c * CMD_I32 + CI_TYPE] === GLDrawCommandType.PROGRAM_DRAW) draws.push(this.read(commands.i32.subarray(c * CMD_I32, (c + 1) * CMD_I32), packet.bytes, packet.links));
            }
            packet.removedBuffers.forEach(id => this.buffers.delete(id));
            packet.removedPrograms.forEach(id => this.programs.delete(id));
        }
        commands.reset();
        ctx.vertArena.reset();
        frame.next();
        return draws;
    }

    private read(record: Int32Array, bytes: Uint8Array, links: Int32Array): ProgramDraw {
        const pipeline = record[CI_PROGRAM_PIPELINE], key = this.pipelines.get(pipeline);
        if (!key) throw new Error(`no pipeline ${pipeline}`);
        const program = this.programs.get(key[PipelineWord.PROGRAM])!;
        const buffer = (id: number): Uint8Array => {
            const found = id === FRAME_BYTES ? bytes : this.buffers.get(id);
            if (!found) throw new Error(`no buffer ${id}`);
            return found;
        };
        let link = record[CI_PROGRAM_LINKS], at = PipelineWord.LAYOUT as number;
        const streams = Array.from({ length: key[PipelineWord.STREAMS] }, () => ({ stride: aligned(key[at++], 4, "stride"), data: buffer(links[link++]), offset: aligned(links[link++], 4, "vertex buffer") }));
        const inputs = program.vertexInputs.map(() => unpackVertexInput(key[at++]));

        const count = record[CI_PROGRAM_COUNT], first = record[CI_PROGRAM_FIRST], size = record[CI_PROGRAM_INDEX_SIZE], base = record[CI_PROGRAM_BASE];
        const numbers = Array.from({ length: count }, (_, i) => {
            if (!size) return first + i;
            const data = buffer(record[CI_PROGRAM_INDEX_BUFFER]), view = new DataView(data.buffer, data.byteOffset, data.byteLength);
            return base + (size === 2 ? view.getUint16((first + i) * 2, true) : view.getUint32((first + i) * 4, true));
        });
        const vertices = numbers.map(number => {
            if (number < 0) throw new Error(`vertex ${number}`);
            return inputs.map(({ format, stream, offset }) => {
                const { stride, data, offset: start } = streams[stream];
                aligned(offset, Math.min(4, format.bytes), "attribute");
                if (stride && offset + format.bytes > stride) throw new Error("an attribute is longer than its stream");
                const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
                const bytesEach = format.bytes / format.components;
                return [0, 1, 2, 3].map(k => k < format.components ? component(view, start + number * stride + offset + k * bytesEach, format.name.split("x")[0], bytesEach) : +(k === 3));
            });
        });
        const cut = (id: number, offset: number, length: number): Uint8Array => {
            const data = buffer(id), end = aligned(offset, UNIFORM_ALIGNMENT, "uniform buffer") + length;
            if (end > data.length + (id === FRAME_BYTES ? BUFFER_PADDING : 0)) throw new Error("a uniform buffer ends too early");
            return data.slice(offset, end);
        };
        return {
            topology: TOPOLOGIES[key[PipelineWord.TOPOLOGY]], instances: record[CI_PROGRAM_INSTANCES], vertices, numbers, pipeline, key,
            defaultBlock: cut(FRAME_BYTES, record[CI_PROGRAM_UNIFORMS], program.defaultBlockSize),
            blocks: program.blocks.map(({ size: length }) => cut(links[link++], links[link++], length)),
            textures: program.textures.map(() => links[link++]),
        };
    }
}

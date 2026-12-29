/**
 * What draws with programs need besides their records, collected from one submit of the command
 * stream to the next: the bytes they read (vertices, indices, uniforms) and every object the
 * renderer has not seen yet. Everything is copied during the call, so the program may write to its
 * buffers right after it, and a fence behind the call is true at once.
 */

import { GL_MAP_WRITE_BIT } from "./constants";
import type { ShaderModuleText, VertexInput } from "./glsl";
import type { GLBuffer } from "./objects";
import { IndexRanges } from "./primitive-indices";
import type { GLExecutable } from "./uniforms";

/** The buffer id that stands for the bytes of the batch itself. */
export const FRAME_BYTES = 0;
/** WebGPU binds uniform data at multiples of this. */
export const UNIFORM_ALIGNMENT = 256;
/** Room behind every buffer, so that a format may be wider than the last element. */
export const BUFFER_PADDING = 16;

const PAGE_SHIFT = 12;
const PAGE_SIZE = 1 << PAGE_SHIFT;

/** What the renderer needs to build the pipelines of one linked program. Plain data. */
export interface GLProgramPacket {
    readonly id: number;
    readonly vertex: ShaderModuleText;
    readonly fragment: ShaderModuleText;
    readonly vertexInputs: readonly VertexInput[];
    readonly defaultBlockSize: number;
    readonly driverBlockSize: number;
    readonly blocks: readonly { readonly size: number; readonly stages: number }[];
    readonly textures: readonly { readonly dim: string; readonly scalar: string; readonly shadow: boolean; readonly stages: number }[];
    /** Component class of the colour output, null when there is none. */
    readonly output: string | null;
}

export interface GLPipelinePacket { readonly id: number; readonly key: Int32Array }

export interface GLFramePacket {
    /** The renderer has to drop all it has: every object comes again. */
    readonly reset: boolean;
    readonly bytes: Uint8Array;
    readonly links: Int32Array;
    /** Quadruples: buffer, offset in it, offset in `bytes`, length. */
    readonly uploads: Int32Array;
    /** Pairs: id, size. */
    readonly buffers: readonly number[];
    readonly programs: readonly GLProgramPacket[];
    readonly pipelines: readonly GLPipelinePacket[];
    /** Where driver blocks are in `bytes`: the renderer puts in what depends on its target. */
    readonly driverBlocks: readonly number[];
    /** Gone after this batch, whose draws may still use them. */
    readonly removedBuffers: readonly number[];
    readonly removedPrograms: readonly number[];
}

/** What the renderer holds of one buffer, page by page. */
export class GLBufferCopy {
    staleCount: number;
    private readonly stale: Uint8Array;
    /** The last batch that drew from a page: its uploads run before all of its draws. */
    private readonly usedIn: Uint32Array;
    private allUsedIn = 0;

    constructor(readonly id: number, readonly size: number, readonly epoch: number) {
        const pages = Math.ceil(size / PAGE_SIZE);
        this.stale = new Uint8Array(pages).fill(1);
        this.staleCount = pages;
        this.usedIn = new Uint32Array(pages);
    }

    changed(offset: number, length: number): void {
        const { stale } = this;
        const last = Math.min(stale.length, Math.ceil((offset + length) / PAGE_SIZE));
        for (let page = offset >>> PAGE_SHIFT; page < last; page++) {
            this.staleCount += stale[page] ^ 1;
            stale[page] = 1;
        }
    }

    /** Everything is up to date and may be read by this batch. */
    useAll(batch: number): void { this.allUsedIn = batch; }

    /** Marks [from, to) as read by this batch and hands every run of changed pages to `upload`.
     *  False when an earlier draw of the batch still needs what a changed page held before. */
    use(batch: number, from: number, to: number, upload: (offset: number, length: number) => void): boolean {
        const { stale, usedIn } = this;
        const first = from >>> PAGE_SHIFT, end = Math.min(stale.length, Math.ceil(to / PAGE_SIZE));
        if (this.staleCount) {
            for (let page = first; page < end; page++) {
                if (stale[page] && (usedIn[page] === batch || this.allUsedIn === batch)) return false;
            }
            for (let page = first; page < end; page++) {
                if (!stale[page]) continue;
                const start = page;
                while (page < end && stale[page]) stale[page++] = 0;
                this.staleCount -= page - start;
                upload(start * PAGE_SIZE, Math.min(this.size, page * PAGE_SIZE) - start * PAGE_SIZE);
            }
        }
        for (let page = first; page < end; page++) usedIn[page] = batch;
        return true;
    }
}

const INITIAL_BYTES = 1 << 18;
/** Room that a single large batch made, like the first frame of a level, goes back when it is above this. */
export const KEPT_BYTES = 1 << 24;

export class GLFrameData {
    bytes = new Uint8Array(INITIAL_BYTES);
    /** Views over `bytes`. */
    words = new Uint32Array(this.bytes.buffer);
    floats = new Float32Array(this.bytes.buffer);
    halves = new Uint16Array(this.bytes.buffer);
    used = 0;
    links = new Int32Array(1024);
    linkCount = 0;
    /** Changes with every submit. */
    batch = 1;
    readonly indexRanges = new IndexRanges();

    /** Changes when the renderer lost its objects. */
    private epoch = 1;
    private reset = true;
    private lost = false;
    private hasDraws = false;
    private nextBuffer = FRAME_BYTES + 1;
    private uploads = new Int32Array(256);
    private uploadCount = 0;
    private buffers: number[] = [];
    private programs: GLProgramPacket[] = [];
    private pipelines: GLPipelinePacket[] = [];
    private driverBlocks: number[] = [];
    private removedBuffers: number[] = [];
    private removedPrograms: number[] = [];

    private readonly knownPrograms = new Set<number>();
    private readonly knownPipelines = new Map<number, GLPipelinePacket[]>();
    private nextPipeline = 1;
    private lastPipeline: GLPipelinePacket | null = null;

    /** The buffer and the guest memory that `upload` copies from. */
    private source: GLBuffer | null = null;
    private memory: Uint8Array = this.bytes;
    private readonly upload = (offset: number, length: number): void => {
        const { address, copy } = this.source!;
        // Writes to a GPU buffer come in whole dwords.
        const size = (length + 3) & ~3;
        const at = this.copy(this.memory, address + offset, size, 4);
        const last = this.uploadCount - 4;
        const { uploads } = this;
        if (last >= 0 && uploads[last] === copy!.id && uploads[last + 1] + uploads[last + 3] === offset && uploads[last + 2] + uploads[last + 3] === at) {
            uploads[last + 3] += size;
            return;
        }
        if (this.uploadCount + 4 > uploads.length) {
            this.uploads = new Int32Array(uploads.length * 2);
            this.uploads.set(uploads);
        }
        this.uploads[this.uploadCount++] = copy!.id;
        this.uploads[this.uploadCount++] = offset;
        this.uploads[this.uploadCount++] = at;
        this.uploads[this.uploadCount++] = size;
    };

    /** Room for `length` bytes; may replace the views. */
    reserve(length: number, alignment: number): number {
        const at = Math.ceil(this.used / alignment) * alignment;
        const end = at + length;
        if (end > this.bytes.length) {
            let capacity = this.bytes.length;
            while (capacity < end) capacity *= 2;
            this.useBytes(new Uint8Array(capacity));
        }
        this.used = end;
        return at;
    }

    private useBytes(bytes: Uint8Array<ArrayBuffer>): void {
        bytes.set(this.bytes.subarray(0, this.used));
        this.bytes = bytes;
        this.words = new Uint32Array(bytes.buffer);
        this.floats = new Float32Array(bytes.buffer);
        this.halves = new Uint16Array(bytes.buffer);
    }

    copy(source: Uint8Array, from: number, length: number, alignment: number): number {
        const at = this.reserve(length, alignment);
        this.bytes.set(source.subarray(from, from + length), at);
        return at;
    }

    /** Where a driver block with these values is: at `last` if they are the same there, -1 for no such place. */
    driverBlock(values: Float32Array, length: number, last: number): number {
        let same = last >= 0;
        for (let i = 0; same && i < length; i++) same = this.floats[(last >>> 2) + i] === values[i];
        if (same) return last;
        const at = this.reserve(length * 4, UNIFORM_ALIGNMENT);
        this.floats.set(values.subarray(0, length), at >>> 2);
        this.driverBlocks.push(at);
        return at;
    }

    link(value: number): void {
        if (this.linkCount === this.links.length) {
            const links = new Int32Array(this.links.length * 2);
            links.set(this.links);
            this.links = links;
        }
        this.links[this.linkCount++] = value;
    }

    /** The renderer's copy of a buffer; a buffer that is mapped for writing may have changed by now. */
    copyOf(buffer: GLBuffer): GLBufferCopy {
        let { copy } = buffer;
        if (!copy || copy.epoch !== this.epoch || copy.size !== buffer.size) {
            this.drop(buffer);
            copy = buffer.copy = new GLBufferCopy(this.nextBuffer++, buffer.size, this.epoch);
            this.buffers.push(copy.id, buffer.size);
        } else if (buffer.mapAccess & GL_MAP_WRITE_BIT) copy.changed(buffer.mapOffset, buffer.mapLength);
        return copy;
    }

    /** Whether draws of this batch can read [from, to) from the renderer's copy, which is brought up to date. */
    resident(memory: Uint8Array, buffer: GLBuffer, from: number, to: number): boolean {
        const copy = this.copyOf(buffer);
        this.source = buffer;
        this.memory = memory;
        return copy.use(this.batch, from, to, this.upload);
    }

    /** The buffer lost its storage. */
    drop(buffer: GLBuffer): void {
        if (buffer.copy?.epoch === this.epoch) this.removedBuffers.push(buffer.copy.id);
        buffer.copy = null;
    }

    useProgram({ id, program }: GLExecutable): void {
        if (this.knownPrograms.has(id)) return;
        this.knownPrograms.add(id);
        this.programs.push({
            id, vertex: program.vertex, fragment: program.fragment, vertexInputs: program.vertexInputs,
            defaultBlockSize: program.defaultBlockSize, driverBlockSize: program.driverBlockSize,
            blocks: program.blocks.map(({ size, stages }) => ({ size, stages })),
            textures: program.textures.map(({ type: { dim, scalar, shadow }, stages }) => ({ dim, scalar, shadow, stages })),
            output: program.outputs.find(({ location }) => location === 0)?.scalar ?? null,
        });
    }

    dropProgram({ id }: GLExecutable): void {
        if (!this.knownPrograms.delete(id)) return;
        this.removedPrograms.push(id);
        for (const [hash, pipelines] of this.knownPipelines) {
            const kept = pipelines.filter(({ key }) => key[0] !== id);
            if (kept.length) this.knownPipelines.set(hash, kept);
            else this.knownPipelines.delete(hash);
        }
    }

    /** The number of the pipeline that the first `length` words describe; word 0 is its program. */
    pipeline(key: Int32Array, length: number): number {
        this.hasDraws = true;
        if (this.lastPipeline && sameWords(this.lastPipeline.key, key, length)) return this.lastPipeline.id;
        let hash = 0;
        for (let i = 0; i < length; i++) hash = Math.imul(hash ^ key[i], 0x01000193) + (hash >>> 15) | 0;
        let pipelines = this.knownPipelines.get(hash);
        if (!pipelines) this.knownPipelines.set(hash, pipelines = []);
        let known = pipelines.find(entry => sameWords(entry.key, key, length));
        if (!known) {
            pipelines.push(known = { id: this.nextPipeline++, key: key.slice(0, length) });
            this.pipelines.push(known);
        }
        this.lastPipeline = known;
        return known.id;
    }

    /** What the submit takes along, null when nothing drew with a program. The arrays are views of this object. */
    packet(): GLFramePacket | null {
        if (!this.hasPacket()) return null;
        return {
            reset: this.reset,
            bytes: this.bytes.subarray(0, (this.used + 3) & ~3),
            links: this.links.subarray(0, this.linkCount),
            uploads: this.uploads.subarray(0, this.uploadCount),
            buffers: this.buffers, programs: this.programs, pipelines: this.pipelines, driverBlocks: this.driverBlocks,
            removedBuffers: this.removedBuffers, removedPrograms: this.removedPrograms,
        };
    }

    /** Also true for a batch whose only draw was left out after it had brought its data. */
    private hasPacket(): boolean {
        return this.hasDraws || this.uploadCount > 0 || this.buffers.length > 0 || this.programs.length > 0
            || this.removedBuffers.length > 0 || this.removedPrograms.length > 0;
    }

    /** The descriptions by number, for whoever looks at the records of a batch. */
    pipelineKeys(): Map<number, Int32Array> {
        return new Map([...this.knownPipelines.values()].flat().map(({ id, key }) => [id, key]));
    }

    /** The renderer does not have the objects any more, or never got them: they come again, from the next
     *  batch on when this one has draws that count on them. */
    forget(): void {
        this.lost = true;
        if (!this.hasDraws) this.next();
    }

    /** Begins the next batch, after the packet went out. */
    next(): void {
        if (this.lost) {
            this.epoch++;
            this.knownPrograms.clear();
            this.knownPipelines.clear();
            this.lastPipeline = null;
        }
        this.reset = this.lost || (this.reset && !this.hasPacket());
        this.lost = this.hasDraws = false;
        this.batch++;
        const { used } = this;
        this.used = this.linkCount = this.uploadCount = 0;
        if (this.bytes.length > KEPT_BYTES && used < this.bytes.length >>> 2) this.useBytes(new Uint8Array(KEPT_BYTES));
        this.buffers = [];
        this.programs = [];
        this.pipelines = [];
        this.driverBlocks = [];
        this.removedBuffers = [];
        this.removedPrograms = [];
    }
}

function sameWords(known: Int32Array, key: Int32Array, length: number): boolean {
    if (known.length !== length) return false;
    for (let i = 0; i < length; i++) if (known[i] !== key[i]) return false;
    return true;
}

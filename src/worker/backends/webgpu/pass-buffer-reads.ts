/**
 * What the draws of the open pass read from each vertex or index buffer.
 *
 * A pass is encoded as one block, so every upload queued while it was recorded runs before its
 * first draw. Direct3D orders them as issued: a draw reads the bytes that were there when it was
 * called. An upload into bytes a recorded draw reads therefore needs another buffer, and this
 * tells it so.
 *
 * Coverage is 32 equal blocks per buffer: one word per draw, no allocation, and wrong only in the
 * safe direction (a neighbour in the same block counts as read).
 */
export class PassBufferReads {
    private masks = new Uint32Array(64);
    private passes = new Uint32Array(64);
    private pass = 1;

    note(index: number, start: number, end: number, size: number): void {
        const mask = blockMask(start, end, size);
        if (mask === 0) return;
        if (index >= this.masks.length) this.grow(index);
        if (this.passes[index] === this.pass) {
            this.masks[index]! |= mask;
        } else {
            this.passes[index] = this.pass;
            this.masks[index] = mask;
        }
    }

    any(index: number): boolean {
        return this.passes[index] === this.pass;
    }

    overlaps(index: number, start: number, end: number, size: number): boolean {
        return this.any(index) && (this.masks[index]! & blockMask(start, end, size)) !== 0;
    }

    /** The buffer behind `index` changed: no draw reads the new one yet. */
    forget(index: number): void {
        if (index < this.passes.length) this.passes[index] = 0;
    }

    nextPass(): void {
        if (++this.pass > 0xffffffff) {
            this.passes.fill(0);
            this.pass = 1;
        }
    }

    private grow(index: number): void {
        const length = Math.max(index + 1, this.masks.length * 2);
        const masks = new Uint32Array(length);
        const passes = new Uint32Array(length);
        masks.set(this.masks);
        passes.set(this.passes);
        this.masks = masks;
        this.passes = passes;
    }
}

const BLOCKS = 32;

function blockMask(start: number, end: number, size: number): number {
    const from = Math.max(0, start);
    const to = Math.min(end, size);
    if (!(to > from)) return 0;
    const first = Math.floor(from * BLOCKS / size);
    const count = Math.floor((to - 1) * BLOCKS / size) - first + 1;
    return count >= BLOCKS ? 0xffffffff : (((1 << count) - 1) << first) >>> 0;
}

/** Idle memory kept for reuse; a guest that streams meshes comes back for the same sizes. */
const SPARE_BYTES_MAX = 8 * 1024 * 1024;

/**
 * Buffers replaced while the open pass still draws from them. Once that pass is on its way to the
 * queue they can be written again: a later upload is ordered after its submit.
 */
export class SpareBuffers {
    private retired: GPUBuffer[] = [];
    private free: GPUBuffer[] = [];
    private freeBytes = 0;

    take(device: GPUDevice, size: number, usage: GPUBufferUsageFlags): GPUBuffer {
        const at = this.free.findIndex((buffer) => buffer.size === size && buffer.usage === usage);
        if (at < 0) return device.createBuffer({ size, usage });
        this.freeBytes -= size;
        return this.free.splice(at, 1)[0]!;
    }

    retire(buffer: GPUBuffer): void {
        this.retired.push(buffer);
    }

    /** The pass was closed. `destroyLater` takes what is not worth keeping; the pass still names
     *  it, so it must outlive the submit. */
    passClosed(destroyLater: (buffer: GPUBuffer) => void): void {
        if (this.retired.length === 0) return;
        for (const buffer of this.retired) {
            this.free.push(buffer);
            this.freeBytes += buffer.size;
        }
        this.retired.length = 0;
        while (this.freeBytes > SPARE_BYTES_MAX) {
            const oldest = this.free.shift()!;
            this.freeBytes -= oldest.size;
            destroyLater(oldest);
        }
    }

    /** Device loss: the handles are dead. */
    drop(): void {
        this.retired.length = 0;
        this.free.length = 0;
        this.freeBytes = 0;
    }
}

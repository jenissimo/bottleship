/**
 * Front-side record of which resources the GPU has written since their CPU copy was last
 * current. It answers the one question a guest-visible read of GPU-authored data asks —
 * "serve from CPU memory, or read back?" — without executor state, so it keeps answering
 * when the executor runs on another worker: whoever SUBMITS GPU work that writes a resource
 * records it here, and whoever makes the CPU copy current (a CPU write the GPU is then
 * refreshed from, or a completed readback) records that.
 *
 * Serials are per ledger and strictly increasing. A readback takes a checkpoint before it
 * submits; its bytes are current as of that serial, so a write recorded after it keeps the
 * resource dirty even though the readback lands later.
 */
export class GpuWriteLedger {
    private serial = 0;
    private readonly gpuWrittenAt = new WeakMap<object, number>();
    private readonly cpuCurrentAt = new WeakMap<object, number>();
    private readonly cpuWrittenAt = new WeakMap<object, number>();
    /** The resource whose last GPU write is already recorded and newer than any checkpoint:
     *  a run of draws into one target costs one compare each. */
    private lastGpuWritten: object | null = null;

    get currentSerial(): number {
        return this.serial;
    }

    noteGpuWrite(resource: object): void {
        if (resource === this.lastGpuWritten) return;
        this.lastGpuWritten = resource;
        this.gpuWrittenAt.set(resource, ++this.serial);
    }

    /** The CPU copy was rewritten and is now authoritative (the GPU is refreshed from it). */
    noteCpuWrite(resource: object): void {
        if (resource === this.lastGpuWritten) this.lastGpuWritten = null;
        const at = ++this.serial;
        this.cpuWrittenAt.set(resource, at);
        this.cpuCurrentAt.set(resource, at);
    }

    /** True when the GPU holds contents the CPU copy does not. */
    needsReadback(resource: object): boolean {
        return (this.gpuWrittenAt.get(resource) ?? 0) > (this.cpuCurrentAt.get(resource) ?? 0);
    }

    /** A serial that every later write exceeds — taken before a readback submits, or to mark
     *  a point (a Present) that later writes are compared against. */
    checkpoint(): number {
        this.lastGpuWritten = null;
        return this.serial;
    }

    /** A readback whose copy was submitted at `token` landed in the CPU copy. */
    completeReadback(resource: object, token: number): void {
        if (token > (this.cpuCurrentAt.get(resource) ?? 0)) this.cpuCurrentAt.set(resource, token);
    }

    gpuWroteSince(resource: object, serial: number): boolean {
        return (this.gpuWrittenAt.get(resource) ?? 0) > serial;
    }

    cpuWroteSince(resource: object, serial: number): boolean {
        return (this.cpuWrittenAt.get(resource) ?? 0) > serial;
    }

    changedSince(resource: object, serial: number): boolean {
        return this.gpuWroteSince(resource, serial) || this.cpuWroteSince(resource, serial);
    }

    /** `to` names the same storage as `from` (an alias, a surface sharing its pixels): it
     *  takes `from`'s record. */
    copy(from: object, to: object): void {
        if (from === to) return;
        this.lastGpuWritten = null;
        moveEntry(this.gpuWrittenAt, from, to);
        moveEntry(this.cpuCurrentAt, from, to);
        moveEntry(this.cpuWrittenAt, from, to);
    }

    /**
     * The storage behind `resources[0..count-1]` moved one position towards the front
     * (a DirectDraw Flip): each takes its successor's record and the first's lands on the
     * last, so the record follows the pixels rather than the identity that names them.
     */
    rotate(resources: readonly object[], count = resources.length): void {
        const n = Math.min(count, resources.length);
        if (n < 2) return;
        this.lastGpuWritten = null;
        for (const map of [this.gpuWrittenAt, this.cpuCurrentAt, this.cpuWrittenAt]) {
            const first = map.get(resources[0]!);
            for (let i = 0; i < n - 1; i++) moveEntry(map, resources[i + 1]!, resources[i]!);
            if (first === undefined) map.delete(resources[n - 1]!);
            else map.set(resources[n - 1]!, first);
        }
    }
}

function moveEntry(map: WeakMap<object, number>, from: object, to: object): void {
    const value = map.get(from);
    if (value === undefined) map.delete(to);
    else map.set(to, value);
}


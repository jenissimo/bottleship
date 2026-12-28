import type { Win64Machine } from "./machine";
import type { Win64Call, Win64Handler } from "./abi";
import { WRITE, type Win64Memory } from "./memory";

interface Block { ptr: bigint; size: number }
interface Allocation extends Block { requested: number; segment: Segment }
interface Segment extends Block { free: Block[] }
const ARENA = 2 ** 20;
const align = (n: number) => Math.ceil(Math.max(n, 1) / 16) * 16;
const HEAP_ZERO_MEMORY = 8, GMEM_MOVEABLE = 2, GMEM_ZEROINIT = 64;

export class Win64Heap {
    private readonly blocks = new Map<bigint, Allocation>();
    private readonly segments = new Set<Segment>();
    private readonly globals = new Map<bigint, { ptr: bigint; locks: number }>();
    private committed = 0;
    private used = 0;
    private highWater = 0;
    private heap = 0n;
    private readonly memory: Win64Memory;

    constructor(private readonly machine: Win64Machine) {
        this.memory = machine.memory;
        const api = (name: string, fn: Win64Handler) => machine.imports.define("kernel32.dll", name, fn);
        const fail = (c: Win64Call, code: number) => { c.memory.set32(c.teb + 0x68n, code); return 0; };
        const owned = (c: Win64Call) => c.arg(0) === this.processHeap(c);
        api("GetProcessHeap", c => this.processHeap(c));
        api("HeapAlloc", c => owned(c) ? this.alloc(Number(c.arg(2)), !!(c.u32(1) & HEAP_ZERO_MEMORY)) : 0);
        api("HeapFree", c => +(owned(c) && (!c.arg(2) || this.free(c.arg(2)))));
        api("HeapSize", c => owned(c) ? BigInt(this.blocks.get(c.arg(2))?.size ?? -1) : -1n);
        api("HeapDestroy", c => fail(c, owned(c) ? 87 : 6));
        api("HeapReAlloc", c => owned(c) ? this.resize(c.arg(2), Number(c.arg(3)), c.u32(1)) : 0);
        for (const family of ["Global", "Local"]) {
            api(family + "Alloc", c => {
                const flags = c.u32(0), size = Number(c.arg(1));
                const moveable = !!(flags & GMEM_MOVEABLE);
                const ptr = moveable && !size ? 0n : this.alloc(size, !!(flags & GMEM_ZEROINIT));
                if (!ptr && (!moveable || size)) return fail(c, 8);
                if (!moveable) return ptr;
                const handle = this.alloc(16, true);
                if (!handle) { this.free(ptr); return fail(c, 8); }
                this.memory.set64(handle, ptr);
                this.globals.set(handle, { ptr, locks: 0 });
                return handle;
            });
            api(family + "Lock", c => {
                const handle = c.arg(0), g = this.globals.get(handle);
                if (!g) return this.blocks.has(handle) ? handle : fail(c, 6);
                if (!g.ptr) return fail(c, 157);
                ++g.locks;
                return g.ptr;
            });
            api(family + "Unlock", c => {
                const handle = c.arg(0), g = this.globals.get(handle);
                if (!g) return this.blocks.has(handle) && family === "Global" ? 1 : fail(c, 158);
                if (!g.locks) return fail(c, 158);
                return --g.locks ? 1 : fail(c, 0);
            });
            api(family + "Free", c => {
                if (!c.arg(0) || this.freeGlobal(c.arg(0))) return 0;
                return fail(c, 6) || c.arg(0);
            });
            api(family + "Size", c => {
                const h = c.arg(0), ptr = this.globals.get(h)?.ptr ?? h;
                if (h && !ptr) return 0;
                return this.blocks.get(ptr)?.size ?? fail(c, 6);
            });
        }
    }

    processHeap(c: Win64Call): bigint {
        if (!this.heap) {
            this.heap = this.memory.allocate(4096);
            const peb = this.memory.u64(c.teb + 0x60n);
            this.memory.set64(peb + 0x30n, this.heap);
        }
        return this.heap;
    }

    snapshot() { return { blocks: this.blocks.size, used: this.used, committed: this.committed, highWater: this.highWater }; }

    alloc(requested: number, zero = false): bigint {
        if (!Number.isSafeInteger(requested) || requested < 0 || requested > this.memory.limit) return 0n;
        const size = align(requested);
        let segment: Segment | undefined, index = -1;
        for (const candidate of this.segments) {
            if (candidate.size < size) continue;
            index = candidate.free.findIndex(span => span.size >= size);
            if (index < 0) continue;
            segment = candidate;
            break;
        }
        if (!segment) {
            const span = Math.max(ARENA, Math.ceil(size / 65536) * 65536);
            let ptr: bigint;
            try { ptr = this.memory.allocate(span); }
            catch (e) { if (e instanceof RangeError) return 0n; throw e; }
            segment = { ptr, size: span, free: [{ ptr, size: span }] };
            this.committed += span;
            this.segments.add(segment);
            index = 0;
        }
        const part = segment.free[index];
        const ptr = part.ptr;
        part.ptr += BigInt(size);
        if (!(part.size -= size)) segment.free.splice(index, 1);
        if (zero) this.memory.bytes(ptr, size, WRITE).fill(0);
        this.blocks.set(ptr, { ptr, size, requested, segment });
        this.used += size;
        this.highWater = Math.max(this.highWater, this.used);
        return ptr;
    }

    resize(ptr: bigint, requested: number, flags: number): bigint {
        const old = this.blocks.get(ptr);
        if (!old || !Number.isSafeInteger(requested) || requested < 0 || requested > this.memory.limit) return 0n;
        const size = align(requested), zero = !!(flags & HEAP_ZERO_MEMORY);
        const after = ptr + BigInt(old.size);
        const spans = old.segment.free;
        const tail = spans.findIndex(f => f.ptr === after);
        if (size <= old.size || (tail >= 0 && spans[tail].size >= size - old.size)) {
            if (size > old.size) {
                const extra = size - old.size;
                spans[tail].ptr += BigInt(extra);
                if (!(spans[tail].size -= extra)) spans.splice(tail, 1);
                this.used += extra;
                this.highWater = Math.max(this.used, this.highWater);
            } else if (size < old.size) {
                this.returnSpan(old.segment, ptr + BigInt(size), old.size - size);
            }
            if (zero && requested > old.requested) {
                this.memory.bytes(ptr + BigInt(old.requested), requested - old.requested, WRITE).fill(0);
            }
            old.size = size;
            old.requested = requested;
            return ptr;
        }
        if (flags & 16) return 0n;
        const next = this.alloc(requested, zero);
        if (!next) return 0n;
        this.memory.bytes(next, old.requested, WRITE).set(this.memory.bytes(ptr, old.requested));
        this.free(ptr);
        return next;
    }

    freeGlobal(handle: bigint): boolean {
        const g = this.globals.get(handle);
        if (g) {
            this.globals.delete(handle);
            if (g.ptr) this.free(g.ptr);
        }
        return this.free(handle);
    }

    free(ptr: bigint): boolean {
        const block = this.blocks.get(ptr);
        if (!block) return false;
        this.blocks.delete(ptr);
        this.returnSpan(block.segment, ptr, block.size);
        return true;
    }

    private returnSpan(segment: Segment, ptr: bigint, size: number): void {
        this.used -= size;
        const list = segment.free;
        let i = list.findIndex(b => b.ptr > ptr);
        if (i < 0) i = list.length;
        if (i < list.length && ptr + BigInt(size) === list[i].ptr) size += list.splice(i, 1)[0].size;
        if (i && list[i - 1].ptr + BigInt(list[i - 1].size) === ptr) list[i - 1].size += size;
        else list.splice(i, 0, { ptr, size });
        if (list.length === 1 && list[0].size === segment.size && this.committed > ARENA) {
            this.memory.free(segment.ptr);
            this.committed -= segment.size;
            this.segments.delete(segment);
        }
    }
}

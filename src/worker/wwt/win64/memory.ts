import type { GuestMemory } from "../../winapi/guest";
import type { MappedPe64 } from "./pe64";

export const PAGE = 4096;
export const READ = 1, WRITE = 2, EXECUTE = 4;
const GRANULARITY = 0x10000;

/** Code that came with the first Win64 version still passes 64-bit registers on. New code uses numbers. */
type Address = number | bigint;

export class Win64AccessViolation extends Error {
    readonly address: bigint;
    constructor(address: Address, readonly length: number, readonly access: number) {
        super(`Win64 access violation at 0x${address.toString(16)} (${length} bytes, permissions ${access})`);
        this.address = BigInt(address);
    }
}

/** A private, fixed-size WWT address space. Native tables and CPU state above limit are never guest buffers. */
export class Win64Memory implements GuestMemory {
    readonly pointerSize = 8;
    private everything: DataView;
    private readonly permissions: Uint8Array;
    private readonly ranges: { start: number; end: number }[] = [];
    private readonly allocations = new Set<number>();
    readonly thunkBase: number;

    constructor(readonly wasm: WebAssembly.Memory, readonly limit: number) {
        if (!Number.isSafeInteger(limit) || limit < 4 * GRANULARITY || limit % GRANULARITY || limit > wasm.buffer.byteLength) {
            throw new RangeError("Invalid Win64 address space");
        }
        this.permissions = new Uint8Array(limit / PAGE);
        this.everything = new DataView(wasm.buffer);
        this.thunkBase = limit - GRANULARITY;
        this.reserve(0, GRANULARITY);
        this.reserve(this.thunkBase, GRANULARITY);
    }

    private reserve(start: number, length: number): void {
        const end = start + length;
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(length) || start < 0 || length <= 0 || end > this.limit ||
            this.ranges.some(range => range.start < end && range.end > start)) {
            throw new RangeError("Invalid or overlapping Win64 allocation");
        }
        this.ranges.push({ start, end });
        this.ranges.sort((a, b) => a.start - b.start);
    }

    canMap(base: bigint, size: number): boolean {
        if (base < 0n || base % BigInt(GRANULARITY) || !Number.isSafeInteger(size) ||
            size <= 0 || base + BigInt(size) > BigInt(this.limit)) return false;
        const start = Number(base);
        return !this.ranges.some(r => r.start < start + size && r.end > start);
    }

    findSpace(size: number): bigint {
        if (!Number.isSafeInteger(size) || size <= 0) throw new RangeError("Invalid Win64 allocation size");
        let start = GRANULARITY;
        for (const range of this.ranges) {
            if (start + size <= range.start) return BigInt(start);
            start = Math.ceil(range.end / GRANULARITY) * GRANULARITY;
        }
        throw new RangeError("Win64 guest address space exhausted");
    }

    allocate(size: number): bigint {
        return this.allocateAt(this.findSpace(Math.ceil(size / PAGE) * PAGE), size);
    }

    allocateAt(address: bigint, size: number): bigint {
        const reserved = Math.ceil(size / PAGE) * PAGE;
        if (!this.canMap(address, reserved)) throw new RangeError("Unavailable Win64 allocation");
        const base = Number(address);
        this.reserve(base, reserved);
        this.allocations.add(base);
        this.permissions.fill(READ | WRITE, base / PAGE, (base + reserved) / PAGE);
        return BigInt(base);
    }

    /** Only data allocations can be recycled. The PE and host thunk ranges stay pinned. */
    free(address: bigint): boolean {
        const base = Number(address);
        if (!this.allocations.delete(base)) return false;
        const index = this.ranges.findIndex(r => r.start === base);
        const end = this.ranges[index].end;
        this.permissions.fill(0, base / PAGE, end / PAGE);
        new Uint8Array(this.wasm.buffer, base, end - base).fill(0);
        this.ranges.splice(index, 1);
        return true;
    }

    /** Only fresh ranges are published. No cached translation can refer to a previous occupant. */
    writeGuestCode(image: MappedPe64): void {
        const base = Number(image.baseAddress);
        if (base % GRANULARITY) throw new RangeError("Unaligned PE image");
        this.reserve(base, image.image.length);
        for (const region of image.regions) {
            const start = Math.floor((base + region.rva) / PAGE);
            const end = Math.ceil((base + region.rva + region.size) / PAGE);
            const access = (region.read ? READ : 0) | (region.write ? WRITE : 0) | (region.execute ? EXECUTE : 0);
            for (let i = start; i < end; ++i) this.permissions[i] |= access;
        }
        new Uint8Array(this.wasm.buffer, base, image.image.length).set(image.image);
    }

    valid(address: Address, length: number, access = READ): boolean {
        const ptr = Number(address);
        if (ptr < GRANULARITY || !Number.isSafeInteger(length) || length < 0 || ptr >= this.limit || length > this.limit - ptr) return false;
        const end = Math.ceil((ptr + length) / PAGE);
        for (let i = Math.floor(ptr / PAGE); i < end; ++i) {
            if ((this.permissions[i] & access) !== access) return false;
        }
        return true;
    }

    view(ptr: Address, length: number, access = READ): DataView {
        if (!this.valid(ptr, length, access)) throw new Win64AccessViolation(ptr, length, access);
        return new DataView(this.wasm.buffer, Number(ptr), length);
    }

    bytes(ptr: Address, length: number, access = READ): Uint8Array {
        if (!this.valid(ptr, length, access)) throw new Win64AccessViolation(ptr, length, access);
        return new Uint8Array(this.wasm.buffer, Number(ptr), length);
    }

    u64(at: Address): bigint { return this.view(at, 8).getBigUint64(0, true); }
    u32(at: Address): number { return this.view(at, 4).getUint32(0, true); }
    set64(at: Address, value: bigint): void { this.view(at, 8, WRITE).setBigUint64(0, value, true); }
    set32(at: Address, value: number): void { this.view(at, 4, WRITE).setUint32(0, value, true); }

    readable(address: number, size: number): boolean { return this.valid(address, size); }
    writable(address: number, size: number): boolean { return this.valid(address, size, READ | WRITE); }
    usable(address: number, size: number): boolean {
        this.view(address, size, READ | WRITE);
        return true;
    }
    u8(address: number): number { return this.view(address, 1).getUint8(0); }
    u16(address: number): number { return this.view(address, 2).getUint16(0, true); }
    i32(address: number): number { return this.view(address, 4).getInt32(0, true); }
    pointer(address: number): number {
        const view = this.view(address, 8);
        return view.getUint32(0, true) + view.getUint32(4, true) * 2 ** 32;
    }
    data(): DataView {
        if (this.everything.buffer !== this.wasm.buffer) this.everything = new DataView(this.wasm.buffer);
        return this.everything;
    }
    setU32(address: number, value: number): void { this.set32(address, value); }
    setPointer(address: number, value: number): void {
        const view = this.view(address, 8, WRITE);
        view.setUint32(0, value, true);
        view.setUint32(4, Math.floor(value / 2 ** 32), true);
    }
}

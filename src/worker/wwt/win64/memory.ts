import type { GuestMemory } from "../../winapi/guest";
import { isExecutable, isPrivate, isWritable } from "../../winapi/kernel32/sections";
import type { MappedPe64 } from "./pe64";

export const PAGE = 4096;
export const READ = 1, WRITE = 2, EXECUTE = 4;
const GRANULARITY = 0x10000;
const PAGE_NOACCESS = 1, PAGE_READONLY = 2, PAGE_READWRITE = 4, PAGE_EXECUTE = 0x10, PAGE_EXECUTE_READ = 0x20, PAGE_EXECUTE_READWRITE = 0x40;
const PAGE_EXECUTE_WRITECOPY = 0x80;

/** Code that came with the first Win64 version still passes 64-bit registers on. New code uses numbers. */
type Address = number | bigint;

export class Win64AccessViolation extends Error {
    readonly address: bigint;
    constructor(address: Address, readonly length: number, readonly access: number) {
        super(`Win64 access violation at 0x${address.toString(16)} (${length} bytes, permissions ${access})`);
        this.address = BigInt(address);
    }
}

/** Whose memory it is. The program can give back only its own, and nothing ever has the place of the thunks. */
export type RangeKind = "program" | "view" | "host" | "image" | "thunks";

/** A part of the address space with a purpose. Only some of its pages may be committed. */
export interface Range {
    readonly base: number;
    readonly size: number;
    readonly kind: RangeKind;
    /** The protection that it was made with. */
    readonly given: number;
}

/** What a program may do in a page. No access of guest code is stopped, so a guard page would never lose its guard. */
function accessOf(protection: number): number {
    const kind = protection & 0xff;
    if (kind === PAGE_NOACCESS) return 0;
    return READ | (isWritable(kind) || isPrivate(kind) ? WRITE : 0) | (isExecutable(kind) ? EXECUTE : 0);
}

function protectionOfImage({ read, write, execute }: MappedPe64["regions"][number]): number {
    if (execute) return write ? PAGE_EXECUTE_READWRITE : read ? PAGE_EXECUTE_READ : PAGE_EXECUTE;
    return write ? PAGE_READWRITE : read ? PAGE_READONLY : PAGE_NOACCESS;
}

/** A private, fixed-size WWT address space. Native tables and CPU state above limit are never guest buffers. */
export class Win64Memory implements GuestMemory {
    readonly pointerSize = 8;
    private everything: DataView;
    private readonly permissions: Uint8Array;
    /** The Windows protection of each page, 0 when it is not committed. Such a page is always zero. */
    private readonly protections: Uint16Array;
    /** Sorted, and none overlaps another one. */
    private readonly ranges: Range[] = [];
    readonly thunkBase: number;
    /** Bytes in committed pages. */
    committed = 0;
    /** The code in an executable page changes, or somebody may be about to change it. */
    codeChanged?: (page: number) => void;

    constructor(readonly wasm: WebAssembly.Memory, readonly limit: number) {
        if (!Number.isSafeInteger(limit) || limit < 4 * GRANULARITY || limit % GRANULARITY || limit > wasm.buffer.byteLength) {
            throw new RangeError("Invalid Win64 address space");
        }
        this.permissions = new Uint8Array(limit / PAGE);
        this.protections = new Uint16Array(limit / PAGE);
        this.everything = new DataView(wasm.buffer);
        this.thunkBase = limit - GRANULARITY;
        this.add(this.thunkBase, GRANULARITY, "thunks", PAGE_EXECUTE_WRITECOPY);
        // There is nothing to translate, so it is executable only for who asks Windows.
        this.protections.fill(PAGE_EXECUTE_READ, this.thunkBase / PAGE);
        this.permissions.fill(READ, this.thunkBase / PAGE);
    }

    /** The first range that ends above the address. */
    private indexAt(address: number): number {
        let low = 0, high = this.ranges.length;
        while (low < high) {
            const middle = (low + high) >>> 1, { base, size } = this.ranges[middle]!;
            if (base + size > address) high = middle;
            else low = middle + 1;
        }
        return low;
    }

    /** The range around the address, or the one that comes next. */
    nextRange(address: number): Range | undefined { return this.ranges[this.indexAt(address)]; }

    rangeAt(address: number): Range | undefined {
        const range = this.nextRange(address);
        return range && range.base <= address ? range : undefined;
    }

    private isFree(base: number, size: number): boolean {
        const next = this.nextRange(base);
        return base >= GRANULARITY && base + size <= this.limit && (!next || next.base >= base + size);
    }

    /** Reserves whole pages. False when there is no room. */
    add(base: number, size: number, kind: RangeKind, given: number): boolean {
        if (!this.isFree(base, size)) return false;
        this.ranges.splice(this.indexAt(base), 0, { base, size, kind, given });
        return true;
    }

    /** Gives up the range that begins there. */
    remove(base: number): void {
        const index = this.indexAt(base), range = this.ranges[index];
        if (range?.base !== base) return;
        this.decommit(base, range.size);
        this.ranges.splice(index, 1);
    }

    /** Where `size` bytes have room, 0 for nowhere. */
    room(size: number, topDown = false): number {
        if (topDown) {
            for (let i = this.ranges.length - 1; i >= 0; --i) {
                const start = Math.floor((this.ranges[i]!.base - size) / GRANULARITY) * GRANULARITY, before = this.ranges[i - 1];
                if (start >= Math.max(GRANULARITY, before ? before.base + before.size : 0)) return start;
            }
            return 0;
        }
        let start = GRANULARITY;
        for (const { base, size: taken } of this.ranges) {
            if (start + size <= base) return start;
            start = Math.ceil((base + taken) / GRANULARITY) * GRANULARITY;
        }
        return 0;
    }

    /** Pages that are committed already keep their bytes. */
    commit(base: number, size: number, protection: number): void {
        const access = accessOf(protection), end = (base + size) / PAGE;
        for (let page = base / PAGE; page < end; ++page) {
            const before = this.protections[page];
            if (!before) this.committed += PAGE;
            else if (before !== protection && this.permissions[page]! & EXECUTE) this.codeChanged?.(page);
            this.protections[page] = protection;
            this.permissions[page] = access;
        }
    }

    decommit(base: number, size: number): void {
        const end = (base + size) / PAGE;
        for (let page = base / PAGE; page < end; ++page) {
            const first = page;
            for (; page < end && this.protections[page]; ++page) {
                if (this.permissions[page]! & EXECUTE) this.codeChanged?.(page);
                this.protections[page] = this.permissions[page] = 0;
            }
            if (page === first) continue;
            new Uint8Array(this.wasm.buffer, first * PAGE, (page - first) * PAGE).fill(0);
            this.committed -= (page - first) * PAGE;
        }
    }

    /** 0 when the page is not committed. */
    protectionAt(address: number): number { return this.protections[Math.floor(address / PAGE)]!; }

    /** Where the pages with the protection of the first one end. */
    sameProtection(base: number, end: number): number {
        const protection = this.protectionAt(base), last = end / PAGE;
        let page = base / PAGE + 1;
        while (page < last && this.protections[page] === protection) ++page;
        return page * PAGE;
    }

    canMap(base: bigint, size: number): boolean {
        if (base < 0n || base % BigInt(GRANULARITY) || !Number.isSafeInteger(size) ||
            size <= 0 || base + BigInt(size) > BigInt(this.limit)) return false;
        return this.isFree(Number(base), size);
    }

    findSpace(size: number): bigint {
        if (!Number.isSafeInteger(size) || size <= 0) throw new RangeError("Invalid Win64 allocation size");
        const start = this.room(size);
        if (!start) throw new RangeError("Win64 guest address space exhausted");
        return BigInt(start);
    }

    /** Memory that the host has for the program: heaps, stacks and what functions return. */
    allocate(size: number): bigint {
        return this.allocateAt(this.findSpace(Math.ceil(size / PAGE) * PAGE), size);
    }

    allocateAt(address: bigint, size: number): bigint {
        const reserved = Math.ceil(size / PAGE) * PAGE, base = Number(address);
        if (!this.canMap(address, reserved)) throw new RangeError("Unavailable Win64 allocation");
        this.add(base, reserved, "host", PAGE_READWRITE);
        this.commit(base, reserved, PAGE_READWRITE);
        return address;
    }

    /** Only for what `allocate` returned. */
    free(address: bigint): boolean {
        const base = Number(address), range = this.rangeAt(base);
        if (range?.base !== base || range.kind !== "host") return false;
        this.remove(base);
        return true;
    }

    /** Only fresh ranges are published. No cached translation can refer to a previous occupant. */
    writeGuestCode(image: MappedPe64): void {
        const base = Number(image.baseAddress);
        if (base % GRANULARITY || !this.add(base, Math.ceil(image.image.length / PAGE) * PAGE, "image", PAGE_EXECUTE_WRITECOPY)) {
            throw new RangeError("Unaligned or overlapping PE image");
        }
        for (const region of image.regions) {
            this.commit(base + region.rva, Math.ceil(region.size / PAGE) * PAGE, protectionOfImage(region));
        }
        new Uint8Array(this.wasm.buffer, base, image.image.length).set(image.image);
    }

    valid(address: Address, length: number, access = READ): boolean {
        const ptr = Number(address);
        if (ptr < GRANULARITY || !Number.isSafeInteger(length) || length < 0 || ptr >= this.limit || length > this.limit - ptr) return false;
        const end = Math.ceil((ptr + length) / PAGE);
        for (let i = Math.floor(ptr / PAGE); i < end; ++i) {
            if ((this.permissions[i] & access) !== access) return false;
            if (access & WRITE && this.permissions[i] & EXECUTE) this.codeChanged?.(i);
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

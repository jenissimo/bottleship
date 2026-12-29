import type { ComGuest } from "../../winapi/com";
import { PARKED, type SharedExports } from "../../winapi/guest";
import type { Win64Imports } from "./abi";
import type { Win64Memory } from "./memory";
import { bindShared } from "./shared";

const ARENA = 0x10000;

/** An AMD64 program with COM objects: one thunk per method, and one slot per object that the next one can have again. */
export class Win64ComGuest implements ComGuest {
    upper = 0;
    private readonly slots: number[] = [];
    private next = 0;
    private end = 0;

    constructor(private readonly imports: Win64Imports, readonly memory: Win64Memory, private readonly suspend: (work: Promise<number>) => void) {}

    private carve(bytes: number): number {
        if (this.next + bytes > this.end) {
            this.next = Number(this.memory.allocate(ARENA));
            this.end = this.next + ARENA;
        }
        const address = this.next;
        this.next += bytes;
        return address;
    }

    vtable(name: string, methods: SharedExports<ComGuest>): number {
        const entries = Object.entries(methods), table = this.carve(entries.length * 8);
        for (const [slot, [method, shared]] of entries.entries()) {
            this.memory.set64(table + slot * 8, this.imports.thunk(bindShared(shared, this), `${name}.${method}`));
        }
        return table;
    }

    addObject(table: number): number {
        const address = this.slots.pop() ?? this.carve(8);
        this.memory.setPointer(address, table);
        return address;
    }

    removeObject(address: number): void {
        this.memory.setPointer(address, 0);
        this.slots.push(address);
    }

    allocate(size: number): number {
        try {
            return Number(this.memory.allocate(size));
        } catch (error) {
            if (error instanceof RangeError) return 0;
            throw error;
        }
    }

    free(address: number): void { this.memory.free(BigInt(address)); }

    park(work: Promise<number>): number {
        this.suspend(work);
        return PARKED;
    }
}

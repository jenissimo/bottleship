/** Where the bits of DIB sections are: the memory of the program, whatever ABI it has. */
import { toPlainGuestMemory } from "../../core/memory/guest-memory";
import { System } from "../../core/system";

export interface BitmapMemory {
    /** All of it, good until something is allocated. Undefined when there is no program. */
    bytes(): Uint8Array | undefined;
    /** Cleared memory, or 0 when there is no room. */
    allocate(size: number): number;
    release(address: number): void;
}

const i386: BitmapMemory = {
    bytes() {
        const process = System.getInstance().process;
        const memory = process?.getCurrentMemory?.() ?? process?.v86?.mem8 ?? process?.v86?.v86?.cpu?.mem8;
        return memory && toPlainGuestMemory(memory);
    },
    allocate(size) {
        const address = System.getInstance().process?.memory.alloc(size, "HEAP", "rw") ?? 0;
        if (address) this.bytes()?.fill(0, address, address + size);
        return address;
    },
    release(address) { System.getInstance().process?.memory.free(address); },
};

// @transient(an AMD64 program sets its own while it runs, and has no savestates)
let current = i386;

export const bitmapMemory = (): BitmapMemory => current;
/** Without an argument it is the memory of an i386 program again. */
export function useBitmapMemory(memory = i386): void { current = memory; }

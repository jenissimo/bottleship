/** Where the bits of DIB sections are: the memory of the program, whatever ABI it has. */
import { System } from "../../core/system";

export interface BitmapMemory {
    /** All of it, good until something is allocated. Undefined when there is no program. */
    allBytes(): Uint8Array | undefined;
    /** Cleared memory, or 0 when there is no room. */
    allocate(size: number): number;
    release(address: number): void;
}

const i386: BitmapMemory = {
    allBytes: () => System.getInstance().process?.getCurrentMemory(),
    allocate(size) {
        const address = System.getInstance().process?.memory.alloc(size, "HEAP", "rw") ?? 0;
        if (address) this.allBytes()?.fill(0, address, address + size);
        return address;
    },
    release(address) { System.getInstance().process?.memory.free(address); },
};

// @transient(an AMD64 program sets its own while it runs, and has no savestates)
let current = i386;

export const bitmapMemory = (): BitmapMemory => current;
/** Without an argument it is the memory of an i386 program again. */
export function useBitmapMemory(memory = i386): void { current = memory; }

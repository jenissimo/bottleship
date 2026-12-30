/**
 * What the main worker and the worker of one more guest processor share.
 *
 * The main worker owns the scheduler, the host functions and the translator. A processor only
 * runs translated code. Whatever else its thread needs is one blocking call, and the answer says
 * where the guest goes on, so the translated frames stay where they are meanwhile.
 */

/** Words of a processor's control block. */
export const STATE = 0;
export const KIND = 1;
export const ARG_A = 2;
export const ARG_B = 3;
export const ARG_C = 4;
/** What the waiting import returns: a guest address, a table slot, or whether to leave the frames. */
export const RESULT = 5;
/** Where to go on once the frames are gone. 0: back to the event loop. */
export const NEXT = 6;
/** Counts the calls. The main worker sleeps on it. */
export const DOORBELL = 7;
/** The main worker sleeps, or is about to. */
export const LISTENING = 8;
/** The length the function table has to have before the guest goes on. */
export const TABLE_LENGTH = 9;
/** The translation that goes with a slot: where it starts, and its bytes in the transfer buffer (0: none). */
export const MODULE_FIRST = 10;
export const MODULE_BYTES = 11;
export const MODULE_LOCKED = 12;
/** The trap of a contended EnterCriticalSection, and where to try again. 0 until the guest has them. */
export const ENTER_TRAP = 13;
export const ENTER_RETRY = 18;
/** Changes when the guest's clock was set, so that it may go back. */
export const CLOCK_SETTING = 19;
/** Whether the thread signalled events that threads of the main worker wait for: a bit for each, by its slot in the event table. */
export const SIGNALLED = 22;
/** Threads take turns on the processor, so none may sleep there. */
export const SHARED = 23;
/** Whether a thread's code or a call of it is on the processor's stack. STATE says which. */
export const IN_GUEST = 29;
/** How many translations are gone for good since the processor last looked, and for each its first slot and their number. */
export const RELEASED = 28;
export const RELEASES = 96;
export const RELEASE_LIMIT = 16;
export const SIGNALS = 32;
export const SIGNAL_WORDS = 64;
/**
 * Float64 values, by their index in the block: the guest's clock in ms at the last answer, at the
 * last call, and when RDTSC's tick was 0. How long the processor has slept for want of an object, and
 * since when it does, 0 if it does not.
 */
export const ANSWERED_AT = 7;
export const CALLED_AT = 8;
export const TICK_ORIGIN = 10;
export const SLEPT = 12;
export const ASLEEP_SINCE = 13;
export const CONTROL_BYTES = 512;

/** The guest runs, or the main worker has answered. */
export const RUNNING = 1;
/** A call waits, and the processor looks for the answer. */
export const POSTED = 2;
/** A call waits, and the processor has to be woken. */
export const ASLEEP = 3;

/** The import `fault`: code, address, info. */
export const CALL_FAULT = 1;
/** The import `preempt`: address. Only the main worker makes a processor ask. */
export const CALL_PREEMPT = 2;
/** No function in the table: address. */
export const CALL_MISS = 3;
/** A trap in translated code: address of its function, offset in the module, index of the function there. The frames are gone. */
export const CALL_TRAP = 4;
/** The processor cannot go on: length of the message in the transfer buffer. */
export const CALL_FAILED = 5;

/** RTL_CRITICAL_SECTION.OwningThread */
const SECTION_OWNER = 12;
/** Looks this often whether the owner has left. To block the thread and wake it costs more. */
const SECTION_SPINS = 4000;

/**
 * Waits a moment for the owner of a critical section, a thread on the other processor, to leave it.
 * Returns whether to try again. `runs`: whether that thread runs right now. `stop`: whether something else is due.
 */
export function waitForSection(ints: Int32Array, section: number, runs: (owner: number) => boolean, stop: () => boolean): boolean {
    if (section & 3) return false;
    const word = (section + SECTION_OWNER) >>> 2;
    for (let i = 0; i < SECTION_SPINS; i++) {
        const owner = Atomics.load(ints, word);
        if (owner === 0) return true;
        if (stop() || !runs(owner)) return false;
    }
    return false;
}

/** Deadlines in ABI 11's PREEMPT_AT, which compares them with a clock: always due, and never. */
export const DUE = 0;
export const NEVER = 0xffffffff;

/** A translation that goes as a message: a PE image, which is too large for the transfer buffer, or one from before the worker started. */
export interface ProcessorImage {
    module: WebAssembly.Module;
    firstSlot: number;
    slotCount: number;
    /** How many of its functions run under the stub lock: all or none. */
    lockedSlots: number;
}

export interface ProcessorStart {
    memory: WebAssembly.Memory;
    kernel: WebAssembly.Module;
    hypercall: WebAssembly.Module;
    /** The number that holds the stub lock for this processor. */
    lockOwner: number;
    /** Byte addresses in `memory`. */
    control: number;
    cpu: number;
    mainPreemptAt: number;
    transfer: number;
    lock: number;
    hypercallConfig: number;
    hypercallPage: number;
    hypercallStackTop: number;
    /** The processor's compatibility CPU state, which its host functions read. */
    hostState: number;
    tick: number;
    lookupL1: number;
    storeMap: number;
    zeroL2: number;
    /** Highest address that a translated access may start at (the import `guest_limit`). */
    accessLimit: number;
    yieldAddress: number;
    bootUptimeMs: number;
    /** Where a TEB has the thread's id. */
    tebThreadId: number;
    /** Random waits (processor-chaos.ts). */
    chaos: boolean;
    cpuFields: { EIP: number; GPR: number; FS_BASE: number; CALL_DEPTH: number; PREEMPT_AT: number };
}

export type ProcessorMessage = { start: ProcessorStart } | { images: ProcessorImage[] } | { run: number };

type WasmFn = (...args: number[]) => number;

const leb = (value: number): number[] => {
    const out: number[] = [];
    do {
        const byte = value & 0x7f;
        value >>>= 7;
        out.push(value ? byte | 0x80 : byte);
    } while (value);
    return out;
};
const text = (value: string) => [value.length, ...new TextEncoder().encode(value)];
const section = (id: number, data: number[]) => [id, ...leb(data.length), ...data];

/** Tries before a processor gives way: the other one may have lost its host thread inside a stub. */
const PATIENCE = 4096;

/** The same for the native handlers, which count their tries themselves (heap_slab.rs). Nobody notifies. */
export function lockWaiter(memory: WebAssembly.Memory): (address: number, owner: number) => void {
    const cells = new Int32Array(memory.buffer);
    return (address, owner) => { Atomics.wait(cells, address >>> 2, owner, 1); };
}

/** For native handlers that changed an object while a processor waits for one. `changes`: a word that counts. */
export function processorWaker(memory: WebAssembly.Memory): (changes: number) => void {
    const cells = new Int32Array(memory.buffer);
    return changes => {
        Atomics.add(cells, changes >>> 2, 1);
        Atomics.notify(cells, changes >>> 2);
    };
}

/**
 * (func (param $cpu i32) (result i32) (local $next i32) (local $tries i32))
 * Takes the lock, unless this processor has it already, around the call of `original`.
 */
function trampoline(memoryPages: number): Uint8Array<ArrayBuffer> {
    const LOCK = [0x23, 0], OWNER = [0x23, 1];                       // global.get
    const LOAD = [0xfe, 0x10, 2, 0], STORE = [0xfe, 0x17, 2, 0], CMPXCHG = [0xfe, 0x48, 2, 0], WAIT = [0xfe, 0x01, 2, 0];
    const mine = [...LOCK, ...LOAD, ...OWNER, 0x46];
    const body = [
        1, 2, 0x7f,
        ...mine, 0x04, 0x40, 0x20, 0, 0x10, 0, 0x0f, 0x0b,           // if mine: return original(cpu)
        0x03, 0x40,                                                  // loop
        ...LOCK, 0x41, 0, ...OWNER, ...CMPXCHG, 0x22, 1, 0x04, 0x40, //   if (next = cmpxchg(lock, 0, owner))
        0x20, 2, 0x41, 1, 0x6a, 0x22, 2, 0x41, ...leb(PATIENCE), 0x4e, 0x04, 0x40, // if (++tries >= PATIENCE)
        // Nobody notifies: this only gives way for 1 ms.
        ...LOCK, 0x20, 1, 0x42, ...leb(1_000_000), ...WAIT, 0x1a,    //       drop(wait(lock, next, 1 ms))
        0x0b, 0x0c, 1, 0x0b, 0x0b,                                   //     end; br loop; end; end
        0x20, 0, 0x10, 0, 0x21, 1,                                   // next = original(cpu)
        ...mine, 0x04, 0x40, ...LOCK, 0x41, 0, ...STORE, 0x0b,       // if still mine: free
        0x20, 1, 0x0b,
    ];
    return Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0,
        ...section(1, [1, 0x60, 1, 0x7f, 1, 0x7f]),
        ...section(2, [4,
            ...text("env"), ...text("memory"), 2, 3, ...leb(memoryPages), ...leb(memoryPages),
            ...text("env"), ...text("original"), 0, 0,
            ...text("env"), ...text("lock"), 3, 0x7f, 0,
            ...text("env"), ...text("owner"), 3, 0x7f, 0]),
        ...section(3, [1, 0]), ...section(7, [1, ...text("enter"), 0, 1]),
        ...section(10, [1, ...leb(body.length), ...body]));
}

/**
 * Keeps the processors out of each other's guest stubs that a thread switch must not split: the
 * uncontended critical section and the heap slab (Scheduler.registerNonPreemptibleRange). On one
 * processor the scheduler alone does that. Host code that changes the same data takes it too.
 */
export class StubLock {
    private readonly module: WebAssembly.Module;
    private readonly cell: Int32Array;

    constructor(private readonly memory: WebAssembly.Memory, readonly address: number, private readonly owner: number) {
        this.module = new WebAssembly.Module(trampoline(memory.buffer.byteLength / 65536));
        this.cell = new Int32Array(memory.buffer, address, 1);
    }

    /** A function for the table that holds the lock while `original` runs. */
    wrap(original: WasmFn): WasmFn {
        return new WebAssembly.Instance(this.module, { env: {
            memory: this.memory, original, lock: this.address | 0, owner: this.owner,
        } }).exports.enter as WasmFn;
    }

    get held(): boolean { return Atomics.load(this.cell, 0) === this.owner; }

    /** Returns whether the caller has to release it. */
    acquire(): boolean {
        if (this.held) return false;
        for (let tries = 1, other; (other = Atomics.compareExchange(this.cell, 0, 0, this.owner)) !== 0; tries++) {
            if (tries >= PATIENCE) Atomics.wait(this.cell, 0, other, 1);
        }
        return true;
    }

    /** Frees the lock if this processor has it, for guest code that left its stub half way. */
    release(): void { Atomics.compareExchange(this.cell, 0, this.owner, 0); }
}

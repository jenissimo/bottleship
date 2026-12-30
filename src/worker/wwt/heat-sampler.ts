/** What the sampler reads of a CPU, as byte addresses in the shared memory. */
export interface HeatCpu {
    /** Words, and the value that each has while the CPU runs translated code. */
    readonly runs: readonly (readonly [address: number, value: number])[];
    readonly esp: number;
    /** The target of the last jump or call through the function table. */
    readonly eip: number;
}

export interface CodeRange { readonly start: number; readonly end: number }

export interface HeatSource {
    readonly memory: SharedArrayBuffer;
    readonly cpus: readonly HeatCpu[];
    readonly guestLimit: number;
    /** The code of the images, in the order of its addresses. */
    readonly code: readonly CodeRange[];
    /** A word that is 0 while the program does nothing worth a look. */
    readonly wanted: number;
    /** How many looks at a running CPU to take. */
    readonly looks: number;
    /** The mean time between two bursts. */
    readonly pauseMs: number;
}

/** What the looks found, as rows of addresses and how many looks saw them. */
export interface Heat {
    readonly looks: number;
    /** Functions that ran: where they start, or an address in them behind a call. */
    readonly running: Uint32Array<ArrayBuffer>;
    /** Addresses that the call of the running function returns to. */
    readonly callers: Uint32Array<ArrayBuffer>;
    /** Addresses that calls on the stack return to. */
    readonly stacked: Uint32Array<ArrayBuffer>;
    /** Addresses where the guest went on through the function table, among them those after a stop, and where it goes on if the host stops it in a call. */
    readonly resumed: Uint32Array<ArrayBuffer>;
    /** Return addresses of indirect calls, with the function called. */
    readonly calls: Uint32Array<ArrayBuffer>;
}

const LOWEST_CODE = 0x10000;
const MAX_JUMPS = 4;
/** `ret n` takes the arguments off too, so the last return address can lie this many words below `esp`. */
const BELOW = 16;
/** Words of the stack that are searched for callers. */
const ABOVE = 1024;
const MAX_KNOWN = 1 << 17;

/** Longer than a frame: single looks would come in step with the frames and see the same moment of each. */
const BURST_MS = 25;
const LOOK_MS = 0.06;

type Counts = Map<number, number>;
const add = (counts: Counts, key: number) => { counts.set(key, (counts.get(key) ?? 0) + 1); };
const rows = (counts: Counts) => Uint32Array.from([...counts].flat());

/**
 * Tells from outside which functions a CPU spends its time in, without any help from the code that it
 * runs. Translated code keeps registers to itself, but writes `esp` to the CPU state at every call and
 * return, and return addresses to the guest's stack. A function that has taken stack space and called
 * nothing yet can show an old return address there: that blurs the counts a little.
 */
export class HeatSampler {
    private readonly bytes: Uint8Array;
    private readonly words: Uint32Array;
    private readonly known = new Map<number, boolean>();
    private readonly running: Counts = new Map();
    private readonly callers: Counts = new Map();
    private readonly stacked: Counts = new Map();
    private readonly resumed: Counts = new Map();
    private readonly calls = new Map<number, Counts>();
    /** The look that saw an address on the stack last: a recursion counts once. */
    private readonly seenAt: Counts = new Map();
    private readonly lowest: number;
    private readonly highest: number;
    looks = 0;

    constructor(private readonly source: HeatSource) {
        this.bytes = new Uint8Array(source.memory);
        this.words = new Uint32Array(source.memory);
        this.lowest = source.code[0]?.start ?? 0;
        this.highest = source.code[source.code.length - 1]?.end ?? 0;
    }

    look({ runs, esp: espAt, eip: eipAt }: HeatCpu): void {
        const { words, source } = this;
        const guest = runs.every(([address, value]) => Atomics.load(words, address >>> 2) === value);
        const esp = words[espAt >>> 2]!, eip = words[eipAt >>> 2]!, top = esp >>> 2;
        if (esp & 3 || esp < LOWEST_CODE || esp >= source.guestLimit) return;
        const ret = words[top]!;
        if (!guest) {
            if (this.followsCall(ret)) add(this.resumed, ret);
            return;
        }
        this.looks++;
        if (this.isCode(eip)) add(this.resumed, eip);
        if (this.followsCall(ret)) {
            add(this.running, this.calleeOf(ret, eip) || ret);
            add(this.callers, ret);
        } else for (let i = 1; i <= BELOW; i++) {
            const last = words[top - i]!;
            if (!this.followsCall(last)) continue;
            add(this.running, last);
            break;
        }
        const end = Math.min(top + ABOVE, source.guestLimit >>> 2);
        for (let at = top; at < end; at++) {
            const caller = words[at]!;
            if (caller < this.lowest || caller >= this.highest || !this.followsCall(caller) || this.seenAt.get(caller) === this.looks) continue;
            this.seenAt.set(caller, this.looks);
            add(this.stacked, caller);
        }
    }

    take(): Heat {
        const calls: number[] = [];
        for (const [ret, targets] of this.calls) for (const [target, votes] of targets) calls.push(ret, target, votes);
        return { looks: this.looks, running: rows(this.running), callers: rows(this.callers), stacked: rows(this.stacked), resumed: rows(this.resumed),
            calls: Uint32Array.from(calls) };
    }

    private word(at: number): number {
        const b = this.bytes;
        return (b[at]! | b[at + 1]! << 8 | b[at + 2]! << 16 | b[at + 3]! << 24) >>> 0;
    }

    private isCode(address: number): boolean {
        if (address < this.lowest || address >= this.highest) return false;
        const { code } = this.source;
        let low = 0, high = code.length;
        while (low < high) {
            const middle = (low + high) >>> 1;
            if (code[middle]!.end <= address) low = middle + 1; else high = middle;
        }
        return code[low]!.start <= address;
    }

    /** Whether a call in the code of an image ends at the address. */
    private followsCall(address: number): boolean {
        const known = this.known.get(address);
        if (known !== undefined) return known;
        const b = this.bytes;
        const follows = this.isCode(address) && this.isCode(address - 7) && (isIndirectCall(b, address) ||
            (b[address - 5] === 0xe8 && this.isCode((address + this.word(address - 4)) >>> 0)));
        if (this.known.size >= MAX_KNOWN) this.known.clear();
        this.known.set(address, follows);
        return follows;
    }

    /** The function that the call before `ret` went to, or 0. An indirect call has left it in the CPU state. */
    private calleeOf(ret: number, eip: number): number {
        const direct = this.bytes[ret - 5] === 0xe8 && !isIndirectCall(this.bytes, ret);
        const callee = this.behindJumps(direct ? (ret + this.word(ret - 4)) >>> 0 : eip);
        if (!this.isCode(callee) || this.followsCall(callee)) return 0;
        if (!direct) {
            let targets = this.calls.get(ret);
            if (!targets) this.calls.set(ret, targets = new Map());
            add(targets, callee);
        }
        return callee;
    }

    private behindJumps(target: number): number {
        const { bytes: b, source } = this;
        for (let i = 0; i < MAX_JUMPS && this.isCode(target); i++) {
            if (b[target] === 0xe9) target = (target + 5 + this.word(target + 1)) >>> 0;
            else if (b[target] === 0xff && b[target + 1] === 0x25) {
                const slot = this.word(target + 2);
                if (slot < LOWEST_CODE || slot >= source.guestLimit - 4) break;
                target = this.word(slot);
            } else break;
        }
        return target;
    }
}

/** Whether `call r/m32` ends at `end`. */
export function isIndirectCall(b: Uint8Array, end: number): boolean {
    const calls = (length: number, matches: (mod: number, rm: number) => boolean) => {
        const modrm = b[end - length + 1]!;
        return b[end - length] === 0xff && (modrm >>> 3 & 7) === 2 && matches(modrm >>> 6, modrm & 7);
    };
    return calls(2, (mod, rm) => mod === 3 || (mod === 0 && rm !== 4 && rm !== 5))
        || calls(3, (mod, rm) => (mod === 1 && rm !== 4) || (mod === 0 && rm === 4 && (b[end - 1]! & 7) !== 5))
        || calls(4, (mod, rm) => mod === 1 && rm === 4)
        || calls(6, (mod, rm) => (mod === 0 && rm === 5) || (mod === 2 && rm !== 4))
        || calls(7, (mod, rm) => rm === 4 && (mod === 2 || (mod === 0 && (b[end - 5]! & 7) === 5)));
}

/** Takes the looks in bursts, on a worker with nothing else to do but keep the guest's clock. */
export class HeatRecording {
    private readonly sampler: HeatSampler;
    private readonly wanted: Uint32Array;
    private next = 0;

    constructor(private readonly source: HeatSource, private readonly clock: () => void) {
        this.sampler = new HeatSampler(source);
        this.wanted = new Uint32Array(source.memory, source.wanted, 1);
    }

    /** Returns what it found once it has enough. */
    poll(): Heat | undefined {
        const { source, sampler } = this;
        let now = performance.now();
        if (now < this.next || !Atomics.load(this.wanted, 0)) return;
        for (let next = now, end = now + BURST_MS; now < end; now = performance.now()) {
            if (now < next) continue;
            next = now + LOOK_MS * (1 + 2 * Math.random());
            this.clock();
            for (const cpu of source.cpus) sampler.look(cpu);
        }
        this.next = now + source.pauseMs * (0.5 + Math.random());
        return sampler.looks >= source.looks ? sampler.take() : undefined;
    }
}

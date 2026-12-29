/** Where a CPU state keeps what the sampler reads, as addresses in the shared memory. */
export interface HeatSource {
    readonly memory: SharedArrayBuffer;
    /** Not 0 while the CPU runs translated code. */
    readonly running: number;
    readonly esp: number;
    /** The target of the last jump or call through the function table. */
    readonly eip: number;
    readonly guestLimit: number;
}

const LOWEST_CODE = 0x10000;
const MAX_JUMPS = 4;

/**
 * Tells from outside which function a CPU is in, without any help from the code that it runs.
 * Translated code keeps registers to itself, but writes `esp` to the CPU state at every call and
 * return, and return addresses to the guest's stack. So the word at `esp` is where the call that
 * runs now goes back to, or the one below is where the last one came back to.
 */
export class HeatSampler {
    private readonly bytes: Uint8Array;
    private readonly words: Uint32Array;
    /** By address: how often a function was seen that had just been called. */
    readonly called = new Map<number, number>();
    /** By address behind a call: how often the function around it was seen after that call. */
    readonly returned = new Map<number, number>();
    /** Return address and function of the calls in `called`. */
    readonly edges = new Map<string, number>();
    idle = 0;
    unknown = 0;

    constructor(private readonly source: HeatSource) {
        this.bytes = new Uint8Array(source.memory);
        this.words = new Uint32Array(source.memory);
    }

    sample(): void {
        const { words, source } = this;
        if (!Atomics.load(words, source.running >>> 2)) { this.idle++; return; }
        const esp = words[source.esp >>> 2]!, target = words[source.eip >>> 2]!;
        if (esp < LOWEST_CODE || esp >= source.guestLimit - 4) { this.unknown++; return; }
        const above = this.word(esp), below = this.word(esp - 4);
        const callee = this.calleeOf(above, target);
        if (callee) {
            this.called.set(callee, (this.called.get(callee) ?? 0) + 1);
            const edge = above + "/" + callee;
            this.edges.set(edge, (this.edges.get(edge) ?? 0) + 1);
        } else if (this.calleeOf(below, 1)) this.returned.set(below, (this.returned.get(below) ?? 0) + 1);
        else this.unknown++;
    }

    private word(at: number): number {
        const b = this.bytes;
        return (b[at]! | b[at + 1]! << 8 | b[at + 2]! << 16 | b[at + 3]! << 24) >>> 0;
    }

    /** The function that the call before `ret` went to: `indirect` where the code does not say. 0 if there is no call. */
    private calleeOf(ret: number, indirect: number): number {
        const { bytes: b, source } = this;
        if (ret < LOWEST_CODE || ret >= source.guestLimit) return 0;
        if (b[ret - 5] === 0xe8) return this.behindJumps((ret + this.word(ret - 4)) >>> 0);
        return isIndirectCall(b, ret) ? this.behindJumps(indirect) : 0;
    }

    private behindJumps(target: number): number {
        const { bytes: b, source } = this;
        for (let i = 0; i < MAX_JUMPS && target >= LOWEST_CODE && target < source.guestLimit - 6; i++) {
            if (b[target] === 0xe9) target = (target + 5 + this.word(target + 1)) >>> 0;
            else if (b[target] === 0xff && b[target + 1] === 0x25) {
                const cell = this.word(target + 2);
                if (cell < LOWEST_CODE || cell >= source.guestLimit - 4) break;
                target = this.word(cell);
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
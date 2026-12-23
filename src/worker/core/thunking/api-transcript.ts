/**
 * WinAPI transcript for engine-differential tracing: every JS-dispatched thunk in call
 * order with its thread, return address, first four arguments, result, and the dword each
 * argument points at once the call returns (which is where out-parameters land). Two CPU
 * engines running the same input must produce the same transcript for the calls whose
 * results do not depend on time, so the first difference names the call after which the
 * guest saw something different. Off unless armed; one branch on the hot path.
 */

const WORDS = 14;
const RET = 7;
const SET = 8;
const DEREF = 9; // 4 words: [arg0]..[arg3] after the return
const DEREF_VALID = 13; // bit i: argument i pointed into guest memory

export interface ApiTranscriptEntry {
    i: number;
    thread: number;
    name: string;
    caller: number;
    args: Array<number | null>;
    ret: number | null;
    after: Array<number | null>;
}

export class ApiTranscript {
    private data: Uint32Array | null = null;
    private count = 0;
    private dropped = 0;
    private last = -1;

    get armed(): boolean { return this.data !== null; }

    arm(capacity: number): void {
        this.data = new Uint32Array(Math.max(1, capacity | 0) * WORDS);
        this.count = 0;
        this.dropped = 0;
        this.last = -1;
    }

    /** The `__apiTranscript` debug flag (a capacity, or true) arms it before the first call. */
    armFromFlag(): void {
        const flag = (globalThis as { __apiTranscript?: unknown }).__apiTranscript;
        if (typeof flag === "number" && flag > 0) this.arm(flag);
        else if (flag === true) this.arm(1 << 20);
    }

    disarm(): void {
        this.data = null;
        this.last = -1;
    }

    record(id: number, thread: number, caller: number, view: DataView | null, esp: number, memLength: number): void {
        const data = this.data;
        if (!data) return;
        if (this.count * WORDS >= data.length) {
            this.dropped++;
            this.last = -1;
            return;
        }
        const at = this.count * WORDS;
        data[at] = id;
        data[at + 1] = thread;
        data[at + 2] = caller >>> 0;
        for (let i = 0; i < 4; i++) {
            const slot = esp + 4 + i * 4;
            data[at + 3 + i] = view && slot + 4 <= memLength ? view.getUint32(slot, true) : 0;
        }
        data[at + SET] = 0;
        data[at + DEREF_VALID] = 0;
        this.last = this.count++;
    }

    /** The newest call's result, and what its arguments point at now. */
    recordReturn(value: number, view: DataView | null, memLength: number): void {
        const data = this.data;
        if (!data || this.last < 0) return;
        const at = this.last * WORDS;
        data[at + RET] = value >>> 0;
        data[at + SET] = 1;
        let valid = 0;
        for (let i = 0; i < 4; i++) {
            const pointer = data[at + 3 + i];
            if (view && pointer >= 0x10000 && pointer + 4 <= memLength) {
                data[at + DEREF + i] = view.getUint32(pointer, true);
                valid |= 1 << i;
            } else {
                data[at + DEREF + i] = 0;
            }
        }
        data[at + DEREF_VALID] = valid;
        this.last = -1;
    }

    status(): { armed: boolean; count: number; dropped: number; capacity: number } {
        return { armed: this.armed, count: this.count, dropped: this.dropped, capacity: (this.data?.length ?? 0) / WORDS };
    }

    /** `arity` gives each id's argument count (negative when unknown); words past it are the
     *  caller's stack, not arguments, and read as null. */
    entries(names: ReadonlyArray<string | null>, arity: ArrayLike<number>, from = 0, count = this.count): ApiTranscriptEntry[] {
        const data = this.data;
        if (!data) return [];
        const out: ApiTranscriptEntry[] = [];
        const end = Math.min(this.count, from + count);
        for (let i = Math.max(0, from); i < end; i++) {
            const at = i * WORDS;
            const set = data[at + SET] !== 0;
            const argc = arity[data[at]] < 0 ? 4 : Math.min(4, arity[data[at]]);
            out.push({
                i,
                thread: data[at + 1],
                name: names[data[at]] ?? `id_0x${data[at].toString(16)}`,
                caller: data[at + 2],
                args: Array.from(data.subarray(at + 3, at + 7), (v, k) => (k < argc ? v : null)),
                ret: set ? data[at + RET] : null,
                after: Array.from(data.subarray(at + DEREF, at + DEREF + 4),
                    (v, k) => (set && k < argc && (data[at + DEREF_VALID] >> k) & 1 ? v : null)),
            });
        }
        return out;
    }
}

// @transient(a diagnostic recording the harness arms and reads; it feeds nothing back to the guest)
export const apiTranscript = new ApiTranscript();

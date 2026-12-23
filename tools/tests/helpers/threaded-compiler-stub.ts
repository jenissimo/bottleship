/**
 * A compiler with the interface of the threaded build (crates/wwt-wasm/src/threads.rs) that never
 * finishes a translation: the translating thread waits until a helping thread reports its failure,
 * and each helping thread traps at once. With `silent` the report does not arrive, as when the
 * thread that trapped still holds a lock. With `trap` the translating thread traps by itself.
 * `maxPages` is the largest memory the compiler accepts.
 */
export function threadedCompilerStub({ silent = false, trap = false, maxPages = 65536 } = {}): Uint8Array<ArrayBuffer> {
    const leb = (n: number) => {
        const out: number[] = [];
        do {
            const byte = n & 0x7f;
            n >>>= 7;
            out.push(n ? byte | 0x80 : byte);
        } while (n);
        return out;
    };
    const str = (s: string) => [...leb(s.length), ...new TextEncoder().encode(s)];
    const list = (items: number[][]) => [...leb(items.length), ...items.flat()];
    const section = (id: number, body: number[]) => [id, ...leb(body.length), ...body];
    const I32 = 0x7f, END = 0x0b, UNREACHABLE = 0x00, DROP = 0x1a, ALIGN4 = [2, 0];
    const ABI = 16, THREAD = 1024, HEAP = 1 << 16, FAILED = [0x41, 0xd0, 0x0f]; // i32.const 2000
    const types = [[[], [I32]], [[I32], [I32]], [[I32, I32], []], [Array(6).fill(I32), [I32]], [[I32, I32], [I32]], [[I32], []], [[], []]];
    const i32 = (n: number) => [0x41, ...leb(n), ...(n & 0x40 && n < 0x80 ? [0] : [])];
    const functions: [name: string, type: number, body: number[]][] = [
        ["wwt_abi", 0, i32(ABI)],
        ["wwt_alloc", 1, [0x41, 0x80, 0x80, 0x04]], // i32.const HEAP
        ["wwt_free", 2, []],
        ["wwt_kernel", 0, i32(ABI)],
        ["wwt_thread_new", 4, [0x41, 0x80, 0x08]], // i32.const THREAD
        ["__wasm_init_tls", 5, []],
        ["wwt_thread_run", 5, [UNREACHABLE]],
        ["wwt_thread_failed", 6, silent ? [] : [
            ...FAILED, 0x41, 1, 0xfe, 0x17, ...ALIGN4, // i32.atomic.store
            ...FAILED, 0x41, 1, 0xfe, 0x00, ...ALIGN4, DROP, // memory.atomic.notify
        ]],
        ["wwt_translate_pe", 3, trap ? [UNREACHABLE] : [...FAILED, 0x41, 0, 0x42, 0x7f, 0xfe, 0x01, ...ALIGN4, DROP, UNREACHABLE]], // memory.atomic.wait32, without a timeout
    ];
    const abi = Array.from(new TextEncoder().encode('{"version":11,"fault":{}}'));
    const thread = new Uint8Array(new Uint32Array([HEAP, 0]).buffer);
    const data = (at: number[], bytes: number[]) => [0, ...at, END, ...leb(bytes.length), ...bytes];
    return new Uint8Array([
        0, 0x61, 0x73, 0x6d, 1, 0, 0, 0,
        ...section(1, list(types.map(([params, results]) => [0x60, ...leb(params!.length), ...params!, ...leb(results!.length), ...results!]))),
        ...section(2, list([[...str("env"), ...str("memory"), 2, 3, ...leb(1), ...leb(maxPages)]])),
        ...section(3, list(functions.map(([, type]) => [type]))),
        ...section(6, list([[I32, 1, 0x41, 0, END], [I32, 0, 0x41, 16, END], [I32, 0, 0x41, 16, END]])),
        ...section(7, list([
            ...functions.map(([name], index) => [...str(name), 0, index]),
            ...["__stack_pointer", "__tls_size", "__tls_align"].map((name, index) => [...str(name), 3, index]),
        ])),
        ...section(10, list(functions.map(([, , body]) => [...leb(body.length + 2), 0, ...body, END]))),
        ...section(11, list([data(i32(ABI), [abi.length, 0, 0, 0, ...abi]), data([0x41, 0x80, 0x08], [...thread])])),
    ]);
}

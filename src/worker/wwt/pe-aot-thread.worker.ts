/**
 * One of the threads of a PE translation: another instance of the threaded compiler on its shared
 * memory (crates/wwt-wasm/src/threads.rs).
 */
import type { PeAotHelperRequest, PeAotThreadError, PeAotThreadStart } from "./pe-aot-thread-protocol";

interface ThreadExports {
    __stack_pointer: WebAssembly.Global;
    __wasm_init_tls(tls: number): void;
    /** Returns when the translation is done. */
    wwt_thread_run(stackTop: number): void;
    wwt_thread_failed(): void;
}

const scope = self as unknown as {
    onmessage: ((event: MessageEvent<PeAotHelperRequest>) => void) | null;
    postMessage(message: PeAotThreadError): void;
};

function help({ module, memory, stackTop, tls }: PeAotThreadStart, allowed: Int32Array): void {
    let wasm: ThreadExports | undefined;
    try {
        const imports = { env: { memory }, bottleship: {
            pe_progress: () => {},
            pe_thread_limit: () => Atomics.load(allowed, 0),
        } };
        const exports = new WebAssembly.Instance(module, imports).exports as unknown as ThreadExports;
        exports.__stack_pointer.value = stackTop;
        exports.__wasm_init_tls(tls);
        wasm = exports;
        wasm.wwt_thread_run(stackTop);
    } catch (error) {
        // One that could not start took no work.
        if (!wasm) return;
        scope.postMessage({ error: String(error) });
        // The trap left the stack pointer in the middle of the abandoned frames.
        wasm.__stack_pointer.value = stackTop;
        wasm.wwt_thread_failed();
    }
}

scope.onmessage = ({ data: { port, allowed } }) => {
    port.onmessage = ({ data }: MessageEvent<PeAotThreadStart>) => help(data, allowed);
};

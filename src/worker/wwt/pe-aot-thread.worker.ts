/**
 * One of the threads of a PE translation: another instance of the threaded compiler on its shared
 * memory (crates/wwt-wasm/src/threads.rs).
 */
import { HELPER_FAILED, HELPERS_ALLOWED, type PeAotHelperStart, type PeAotThreadMessage } from "./pe-aot-thread-protocol";

interface ThreadExports {
    __stack_pointer: WebAssembly.Global;
    __wasm_init_tls(tls: number): void;
    /** Returns when the translation is done. */
    wwt_thread_run(stackTop: number): void;
    wwt_thread_failed(): void;
}

const scope = self as unknown as {
    onmessage: ((event: MessageEvent<"wake" | PeAotHelperStart>) => void) | null;
    postMessage(message: PeAotThreadMessage): void;
};

scope.onmessage = ({ data }) => {
    if (data === "wake") {
        scope.postMessage("ready");
        return;
    }
    const { module, memory, stackTop, tls, control } = data;
    let wasm: ThreadExports | undefined;
    try {
        const imports = { env: { memory }, bottleship: {
            pe_progress: () => {},
            pe_thread_limit: () => Atomics.load(control, HELPERS_ALLOWED),
        } };
        const exports = new WebAssembly.Instance(module, imports).exports as unknown as ThreadExports;
        exports.__stack_pointer.value = stackTop;
        exports.__wasm_init_tls(tls);
        wasm = exports;
        wasm.wwt_thread_run(stackTop);
    } catch (error) {
        scope.postMessage({ error: String(error) });
        if (!wasm) return;
        // The translating thread may wait for a lock this one still holds, and then cannot report anything.
        Atomics.store(control, HELPER_FAILED, 1);
        Atomics.notify(control, HELPER_FAILED);
        // The trap left the stack pointer in the middle of the abandoned frames.
        wasm.__stack_pointer.value = stackTop;
        wasm.wwt_thread_failed();
    }
};

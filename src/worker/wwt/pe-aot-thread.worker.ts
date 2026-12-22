/**
 * One of the threads of a PE translation: another instance of the threaded compiler on its shared
 * memory (crates/wwt-wasm/src/threads.rs). It works until the translation's worker is terminated.
 */
export interface PeAotThreadStart {
    module: WebAssembly.Module;
    memory: WebAssembly.Memory;
    stackTop: number;
    tls: number;
}

/** "ready" answers "wake". An error is why the thread stopped. */
export type PeAotThreadMessage = "ready" | { error: string };

interface ThreadExports {
    __stack_pointer: WebAssembly.Global;
    __wasm_init_tls(tls: number): void;
    wwt_thread_run(stackTop: number): never;
    wwt_thread_failed(): void;
}

const scope = self as unknown as {
    onmessage: ((event: MessageEvent<"wake" | PeAotThreadStart>) => void) | null;
    postMessage(message: PeAotThreadMessage): void;
};

scope.onmessage = ({ data }) => {
    if (data === "wake") {
        scope.postMessage("ready");
        return;
    }
    const { module, memory, stackTop, tls } = data;
    let wasm: ThreadExports | undefined;
    try {
        const imports = { env: { memory }, bottleship: { pe_progress: () => {} } };
        const exports = new WebAssembly.Instance(module, imports).exports as unknown as ThreadExports;
        exports.__stack_pointer.value = stackTop;
        exports.__wasm_init_tls(tls);
        wasm = exports;
        wasm.wwt_thread_run(stackTop);
    } catch (error) {
        scope.postMessage({ error: String(error) });
        if (!wasm) return;
        // The trap left the stack pointer in the middle of the abandoned frames.
        wasm.__stack_pointer.value = stackTop;
        wasm.wwt_thread_failed();
    }
};

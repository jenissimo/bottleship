// Cells that the workers of a translation share with the one that asked for it.
/** How many threads may help, now. */
export const HELPERS_ALLOWED = 0;
/** Not zero once a helping thread has trapped: the translation cannot finish. */
export const HELPER_FAILED = 1;
export const CONTROL_CELLS = 2;

/** An instance of the threaded compiler and its own part of the shared memory. */
export interface PeAotThreadStart {
    module: WebAssembly.Module;
    memory: WebAssembly.Memory;
    stackTop: number;
    tls: number;
}

export interface PeAotHelperStart extends PeAotThreadStart {
    control: Int32Array<SharedArrayBuffer>;
}

/** "ready" answers "wake". An error is why the thread stopped. */
export type PeAotThreadMessage = "ready" | { error: string };

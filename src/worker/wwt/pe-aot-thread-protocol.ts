/** What makes a helping thread start, over the port to the translation's worker. */
export interface PeAotHelperRequest {
    port: MessagePort;
    /** One cell: how many threads may help, now. */
    allowed: Int32Array<SharedArrayBuffer>;
}

/** An instance of the threaded compiler and its own part of the shared memory. */
export interface PeAotThreadStart {
    module: WebAssembly.Module;
    memory: WebAssembly.Memory;
    stackTop: number;
    tls: number;
}

/** Why a helping thread stopped. The translation cannot finish without it. */
export interface PeAotThreadError {
    error: string;
}

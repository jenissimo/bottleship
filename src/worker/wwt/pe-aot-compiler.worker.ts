import type { PeAotCompileMessage, PeAotWorkerRequest } from "./pe-aot-compiler";
import { WwtCompiler, WwtPeRefused, type PeProgressSink } from "./translator";
import { createPeAotWorkReporter } from "./pe-aot-progress";

const scope = self as unknown as {
    onmessage: ((event: MessageEvent<PeAotWorkerRequest>) => void) | null;
    postMessage(message: PeAotCompileMessage, transfer?: Transferable[]): void;
};

function createCompiler({ module, threads, cacheId }: PeAotWorkerRequest, progress: PeProgressSink): WwtCompiler {
    if (threads) {
        try {
            const compiler = WwtCompiler.fromAbi11Module(threads.module, cacheId, progress);
            // The translation does not wait for them.
            for (const port of threads.ports) port.postMessage(compiler.newThread());
            return compiler;
        } catch {
            // Some hosts cannot reserve the address space of a shared heap this large.
        }
    }
    return WwtCompiler.fromAbi11Module(module, cacheId, progress);
}

scope.onmessage = ({ data: request }: MessageEvent<PeAotWorkerRequest>) => {
    const startedAt = performance.timeOrigin + performance.now();
    try {
        const { file, profile, guestLimit, codeWrites, inlineProfile, usualTargets } = request;
        const progress = createPeAotWorkReporter(work => scope.postMessage({ type: "compiling", startedAt, work }));
        const compiler = createCompiler(request, progress.update);
        compiler.atomics = !!request.atomics;
        compiler.recordCalls = !!request.recordCalls;
        scope.postMessage({ type: "compiling", startedAt });
        const wasm = compiler.translatePe(file, profile, guestLimit, false, false, codeWrites, inlineProfile, usualTargets);
        // A browser takes seconds to end a worker that is blocked, and the shared heap lives as long.
        if (compiler.threaded) compiler.endThreads();
        progress.flush();
        scope.postMessage({ type: "done", wasm }, [wasm.buffer]);
    } catch (error) {
        scope.postMessage({ type: "error", error: String(error), refused: error instanceof WwtPeRefused });
    }
};

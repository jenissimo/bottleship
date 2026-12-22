import type { PeAotCompileMessage, PeAotWorkerRequest } from "./pe-aot-compiler";
import { WwtCompiler } from "./translator";
import { createPeAotWorkReporter } from "./pe-aot-progress";
import { PeAotThreads } from "./pe-aot-threads";

const scope = self as unknown as {
    onmessage: ((event: MessageEvent<PeAotWorkerRequest>) => void) | null;
    postMessage(message: PeAotCompileMessage, transfer?: Transferable[]): void;
};

function translate(request: PeAotWorkerRequest, startedAt: number, helpers?: PeAotThreads): void {
    const { module, threads, cacheId, file, profile, guestLimit, codeWrites, inlineProfile } = request;
    const progress = createPeAotWorkReporter(work => scope.postMessage({ type: "compiling", startedAt, work }));
    let compiler: WwtCompiler | undefined;
    if (helpers) {
        try {
            compiler = WwtCompiler.fromAbi11Module(threads!.module, cacheId, progress.update);
            helpers.join(compiler, threads!.control);
        } catch {
            // Some hosts cannot reserve the address space of a shared heap this large.
            compiler = undefined;
        }
    }
    compiler ??= WwtCompiler.fromAbi11Module(module, cacheId, progress.update);
    scope.postMessage({ type: "compiling", startedAt });
    const wasm = compiler.translatePe(file, profile, guestLimit, false, false, codeWrites, inlineProfile);
    // A browser takes seconds to end a worker that is blocked, and the shared heap lives as long.
    if (compiler.threaded) compiler.endThreads();
    progress.flush();
    scope.postMessage({ type: "done", wasm }, [wasm.buffer]);
}

const fail = (error: unknown) => scope.postMessage({ type: "error", error: String(error) });

scope.onmessage = (event: MessageEvent<PeAotWorkerRequest>) => {
    const request = event.data;
    const startedAt = performance.timeOrigin + performance.now();
    if (request.threads) {
        void PeAotThreads.start(request.threads.count - 1).then(async helpers => {
            try {
                translate(request, startedAt, helpers);
            } catch (error) {
                fail(helpers ? await helpers.explain(error) : error);
            }
        });
        return;
    }
    try {
        translate(request, startedAt);
    } catch (error) {
        fail(error);
    }
};

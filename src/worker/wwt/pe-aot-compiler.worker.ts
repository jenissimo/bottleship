import type { PeAotCompileRequest, PeAotCompileMessage } from "./pe-aot-compiler";
import { WwtCompiler } from "./translator";
import { createPeAotWorkReporter } from "./pe-aot-progress";

const scope = self as unknown as {
    onmessage: ((event: MessageEvent<PeAotCompileRequest>) => void) | null;
    postMessage(message: PeAotCompileMessage, transfer?: Transferable[]): void;
};

scope.onmessage = (event: MessageEvent<PeAotCompileRequest>) => {
    try {
        const { module, cacheId, file, profile, guestLimit, codeWrites } = event.data;
        const startedAt = performance.timeOrigin + performance.now();
        const progress = createPeAotWorkReporter(work => scope.postMessage({ type: "compiling", startedAt, work }));
        const compiler = WwtCompiler.fromAbi11Module(module, cacheId, progress.update);
        scope.postMessage({ type: "compiling", startedAt });
        const wasm = compiler.translatePe(file, profile, guestLimit, false, false, codeWrites, event.data.inlineProfile);
        progress.flush();
        scope.postMessage({ type: "done", wasm }, [wasm.buffer]);
    } catch (error) {
        scope.postMessage({ type: "error", error: String(error) });
    }
};

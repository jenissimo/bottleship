import type { PeAotWorkerRequest } from "../../../src/worker/wwt/pe-aot-compiler";

type Handler = (event: MessageEvent<PeAotWorkerRequest>) => void;

const scope = self as unknown as { onmessage: Handler | null };
const before = scope.onmessage;
await import("../../../src/worker/wwt/pe-aot-compiler.worker");

/** What the PE translation worker does with a request, for tests that run it on their own thread. */
export const compileWorkerHandler = scope.onmessage!;
scope.onmessage = before;

/** The tests of two processors once more, with random waits and moves (processor-chaos.ts). */
import { afterAll } from "bun:test";

const flags = globalThis as { __processorChaos?: boolean };
flags.__processorChaos = true;
afterAll(() => { delete flags.__processorChaos; });
await import("./wwt-second-processor.test.ts?chaos");
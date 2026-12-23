import { setDefaultTimeout } from "bun:test";

/**
 * Budget for a test that spawns a child process (`bun tools/...`, node, a native helper).
 * bun's 5 s default is sized for in-process work; a child pays process start and module load,
 * which on a loaded machine alone can take seconds, so that default fails healthy runs.
 */
export const PROCESS_TEST_TIMEOUT_MS = 30_000;

/** Applies PROCESS_TEST_TIMEOUT_MS to every test in the calling file without its own timeout. */
export function useProcessTestTimeout(): void {
    setDefaultTimeout(PROCESS_TEST_TIMEOUT_MS);
}

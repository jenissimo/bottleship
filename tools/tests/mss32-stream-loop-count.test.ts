import { describe, expect, test } from "bun:test";
import { createStreamExports } from "../../src/worker/modules/mss32/stream";
import type { MSSContext } from "../../src/worker/modules/mss32/context";

describe("_AIL_stream_loop_count@4", () => {
    const stream = { loopCount: 5, remainingPasses: undefined as number | undefined };
    const ctx = { streams: new Map([[0x100, stream]]) } as unknown as MSSContext;
    const read = (handle: number) =>
        createStreamExports(ctx)["_AIL_stream_loop_count@4"]!({} as never, new Uint8Array(0), [handle]);

    test("answers the set count, then the loops left", () => {
        expect(read(0x100)).toBe(5);
        stream.remainingPasses = 2;
        expect(read(0x100)).toBe(2);
    });

    test("answers 0 for an unknown stream", () => {
        expect(read(0x200)).toBe(0);
    });
});

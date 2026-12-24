/**
 * Split worker mode ships the queue by transferring its buffer, so every batch needs another one.
 * A fresh buffer pays its page faults on the guest thread: the render worker hands each batch's
 * buffer back on `retired`, and a later queue starts in it. The walk reads [0, end) only, so a
 * recycled buffer's stale contents are never seen.
 */

import { describe, expect, test } from "bun:test";
import { takeSplitQueueBuffer } from "../../src/worker/render/split/render-client";

const SMALLEST = 128 * 1024;

describe("split queue buffer", () => {
    test("no returned buffer: a new one, with headroom and whole dwords", () => {
        const counters = { recycledBatches: 0 };
        expect(takeSplitQueueBuffer([], 600, true, counters).byteLength).toBe(SMALLEST);
        const big = takeSplitQueueBuffer([], SMALLEST + 1, true, counters).byteLength;
        expect(big).toBeGreaterThan(SMALLEST * 1.25);
        expect(big % 4).toBe(0);
        expect(counters.recycledBatches).toBe(0);
    });

    test("a returned buffer large enough is taken out of the pool", () => {
        const counters = { recycledBatches: 0 };
        const returned = new ArrayBuffer(4096);
        const pool = [returned];
        expect(takeSplitQueueBuffer(pool, 4096, true, counters)).toBe(returned);
        expect(pool).toHaveLength(0);
        expect(counters.recycledBatches).toBe(1);
    });

    test("a returned buffer too small waits for a smaller request", () => {
        const counters = { recycledBatches: 0 };
        const small = new ArrayBuffer(100);
        const pool = [small];
        expect(takeSplitQueueBuffer(pool, 400, true, counters)).not.toBe(small);
        expect(pool).toEqual([small]);
        expect(takeSplitQueueBuffer(pool, 80, true, counters)).toBe(small);
        expect(counters.recycledBatches).toBe(1);
    });

    test("the closest fit is taken, and a full pool without one gives up its smallest buffer", () => {
        const counters = { recycledBatches: 0 };
        const pool = [4000, 700, 900, 200, 210, 220, 230, 240].map((n) => new ArrayBuffer(n));
        expect(takeSplitQueueBuffer(pool, 600, true, counters).byteLength).toBe(700);
        pool.push(new ArrayBuffer(250));
        takeSplitQueueBuffer(pool, 5000, true, counters);
        expect(pool.map((b) => b.byteLength)).toEqual([4000, 900, 210, 220, 230, 240, 250]);
    });

    test("recycling off: a new buffer every time, and the pool is released", () => {
        const counters = { recycledBatches: 0 };
        const returned = new ArrayBuffer(SMALLEST);
        const pool = [returned];
        expect(takeSplitQueueBuffer(pool, 200, false, counters)).not.toBe(returned);
        expect(pool).toHaveLength(0);
        expect(counters.recycledBatches).toBe(0);
    });

    test("the queue's own buffer travels, both ways", () => {
        const read = (file: string) => require("node:fs").readFileSync(`src/worker/render/split/${file}`, "utf8") as string;
        expect(read("render-client.ts")).toMatch(/type: "queue"[\s\S]{0,200}\}, \[bytes\]\);/);
        expect(read("render-worker.ts")).toMatch(/type: "retired"[\s\S]{0,200}bytes: msg\.bytes,\s*\}, \[msg\.bytes\]\)/);
    });
});

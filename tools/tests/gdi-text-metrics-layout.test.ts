import { expect, test } from "bun:test";
import { createPaintingExports } from "../../src/worker/modules/gdi32/painting";

test("GetTextMetricsW uses four WCHARs and keeps the five flags byte-sized", () => {
    const api = createPaintingExports();
    const mem = new Uint8Array(512).fill(0xcc).subarray(16);
    const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
    const a = 64, w = 160;
    expect(api.GetTextMetricsA!(null as never, mem, [1, a])).toBe(1);
    expect(api.GetTextMetricsW!(null as never, mem, [1, w])).toBe(1);
    expect(mem.slice(w, w + 44)).toEqual(mem.slice(a, a + 44));
    expect(Array.from(mem.slice(a + 44, a + 53))).toEqual([32, 255, 32, 32, 0, 0, 0, 34, 0]);
    const chars = [44, 46, 48, 50].map(offset => view.getUint16(w + offset, true));
    expect(chars).toEqual([32, 255, 32, 32]);
    expect(mem.slice(w + 52, w + 57)).toEqual(mem.slice(a + 48, a + 53));
    expect(mem[a + 56]).toBe(0xcc);
    expect(mem[w + 60]).toBe(0xcc);
});

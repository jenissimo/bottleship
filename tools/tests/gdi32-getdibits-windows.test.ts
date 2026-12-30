/** GetDIBits against what Windows 11 answered for bitmaps of 5 x 3 pixels whose bytes count up by 37 from 11. */
import { beforeEach, describe, expect, test } from "bun:test";
import { createPaintingExports } from "../../src/worker/modules/gdi32/painting";
import { SystemResourceProvider } from "../../src/worker/core/resources/system-resource-provider";
import { Mem } from "../../src/worker/core/memory/mem-accessor";

const W = 5, H = 3, BITS = 0x1000, OUT = 0x4000, INFO = 0x8000, UNTOUCHED = 0xee;
const SIXTEEN = "0,800000,8000,808000,80,800080,8080,c0c0c0,808080,ff0000,ff00,ffff00,ff,ff00ff,ffff,ffffff";
/** Without a table of its own a DIB of four bits gets this one, with the two greys the other way round. */
const DEFAULT_SIXTEEN = "0,800000,8000,808000,80,800080,8080,808080,c0c0c0,ff0000,ff00,ffff00,ff,ff00ff,ffff,ffffff";
const given = (n: number) => n * 37 + 11 & 255;

let mem: Uint8Array, view: DataView;
beforeEach(() => {
    mem = new Uint8Array(0x10000);
    view = new DataView(mem.buffer);
    Mem.bind(() => mem);
});

/** d = of the device, s = a section from the last row on, t = one from the first row on. */
function make(kind: string): number {
    const bpp = Number(kind.slice(1)), provider = SystemResourceProvider.getInstance();
    if (kind[0] === "d") {
        const pixels = new Uint8Array(W * H * 4);
        for (let i = 0; i < pixels.length; i += 4) pixels.set([given(i + 2), given(i + 1), given(i), given(i + 3)], i);
        return provider.registerUserObject({ type: "BITMAP", width: W, height: H, pixels, bmBpp: bpp });
    }
    const dibStride = Math.ceil(W * bpp / 32) * 4;
    for (let i = 0; i < dibStride * H; ++i) mem[BITS + i] = given(i);
    const table = bpp === 1 ? [0x203040, 0x40ff80] : bpp === 4 ? SIXTEEN.split(",").map(color => parseInt(color, 16)) : undefined;
    return provider.registerUserObject({
        type: "BITMAP", width: W, height: H, bitsPtr: BITS, dibStride, dibBpp: bpp, dibTopDown: kind[0] === "t",
        dibPalette: table && Uint32Array.from(table, color => (color | 0xff000000) >>> 0),
    });
}

/** The result, the header, the colors and the bytes that were written, as the native program printed them. */
function get(line: string): string {
    const [kind, bpp, width, height, start, lines, bits, compression] = line.split(" ").map((word, i) => i ? Number(word) : word) as [string, ...number[]];
    const bitmap = make(kind);
    mem.fill(UNTOUCHED, OUT, OUT + 1024).fill(UNTOUCHED, INFO, INFO + 40 + 1028);
    [40, width!, height!, 1 | bpp! << 16, compression!].forEach((value, i) => view.setInt32(INFO + 4 * i, value, true));
    const result = createPaintingExports()["GetDIBits"]!({} as never, mem, [0, bitmap, start!, lines!, bits ? OUT : 0, INFO, 0]);
    const long = (at: number) => view.getInt32(INFO + at, true), depth = view.getUint16(INFO + 14, true);
    const header = [long(0), long(4), long(8), view.getUint16(INFO + 12, true), depth, long(16), long(20), long(32), long(36)];
    const colors: string[] = [];
    for (let at = INFO + 40; view.getUint32(at, true) !== 0xeeeeeeee; at += 4) colors.push(view.getUint32(at, true).toString(16));
    let end = OUT + 1024;
    while (end > OUT && mem[end - 1] === UNTOUCHED) --end;
    return `${result} [${header.join(" ")}] ${colors.length > 16 ? colors.length : colors.join(",")} ${Buffer.from(mem.subarray(OUT, end)).toString("hex")}`;
}

const TOP = "0b30557a9fc4e90e33587da2c7ec11365b80a5ca", MIDDLE = "ef14395e83a8cdf2173c6186abd0f51a3f6489ae", BOTTOM = "d3f81d42678cb1d6fb20456a8fb4d9fe23486d92";
const TOP24 = "0b30559fc4e933587dc7ec115b80a500", MIDDLE24 = "ef143983a8cd173c61abd0f53f648900", BOTTOM24 = "d3f81d678cb1fb20458fb4d923486d00", NONE24 = "00".repeat(16);

describe("GetDIBits answers as Windows does", () => {
    // Bitmap, bits per pixel, width, height, first line, lines, with a place for the bits, compression.
    test.each([
        ["d32 0 5 3 0 3 0 0", "1 [40 5 3 1 32 3 60 0 0]  "],
        ["d32 0 0 0 0 0 0 0", "1 [40 5 3 1 32 3 60 0 0]  "],
        ["s1 0 5 3 0 3 0 0", "1 [40 5 3 1 1 0 12 2 2]  "],
        ["s4 0 5 3 0 3 0 0", "1 [40 5 3 1 4 0 12 16 16]  "],
        ["s16 0 5 3 0 3 0 0", "1 [40 5 3 1 16 3 36 0 0]  "],
        ["s24 0 5 3 0 3 0 0", "1 [40 5 3 1 24 0 48 0 0]  "],
        ["t32 0 5 3 0 3 0 0", "1 [40 5 3 1 32 3 60 0 0]  "],
    ])("a question for the format: %s", (call, answer) => expect(get(call)).toBe(answer));

    test.each([
        ["d32 1 5 3 0 3 0 0", "1 [40 5 3 1 1 0 12 0 0] 0,ffffff "],
        ["d32 1 5 3 0 3 1 0", "3 [40 5 3 1 1 0 12 0 0] 0,ffffff d00000005000000058000000"],
        ["d32 1 5 -3 0 3 1 0", "3 [40 5 -3 1 1 0 12 0 0] 0,ffffff 5800000050000000d0000000"],
        ["d32 4 5 3 0 3 1 0", `3 [40 5 3 1 4 0 12 0 0] ${DEFAULT_SIXTEEN} e7c83000c8183000183e7000`],
        ["d32 8 5 3 0 3 0 0", "1 [40 5 3 1 8 0 24 0 0] 256 "],
        ["d32 16 5 3 0 3 1 0", "3 [40 5 3 1 16 0 36 0 0]  fa0f2c5a9f20d16e243500005d1cb066e230557b87450000c1281377663db80b0b520000"],
        ["d32 24 5 3 0 3 1 0", `3 [40 5 3 1 24 0 48 0 0]  ${BOTTOM24}${MIDDLE24}${TOP24}`],
        ["d32 32 5 -3 0 3 1 0", `3 [40 5 -3 1 32 0 60 0 0]  ${TOP}${MIDDLE}${BOTTOM}`],
        ["s1 1 5 3 0 3 1 0", "3 [40 5 3 1 1 0 12 0 0] 203040,40ff80 080000009800000030000000"],
        ["s1 4 5 3 0 3 1 0", `3 [40 5 3 1 4 0 12 0 0] ${DEFAULT_SIXTEEN} 000060006006600000660000`],
        ["s4 4 5 3 0 3 1 0", `3 [40 5 3 1 4 0 12 0 0] ${SIXTEEN} 0b3050009fc4e00033587000`],
        ["s16 16 5 3 0 3 1 0", "3 [40 5 3 1 16 0 36 0 0]  0b30557a9fc4e90e33580000c7ec11365b80a5caef14000083a8cdf2173c6186abd00000"],
        ["s24 32 5 3 0 3 1 0", "3 [40 5 3 1 32 0 60 0 0]  0b3055007a9fc400e90e3300587da200c7ec11005b80a500caef1400395e8300a8cdf200173c6100abd0f5001a3f640089aed300f81d4200678cb100"],
        ["t32 32 5 3 0 3 1 0", `3 [40 5 3 1 32 0 60 0 0]  ${BOTTOM}${MIDDLE}${TOP}`],
    ])("another depth: %s", (call, answer) => expect(get(call)).toBe(answer));

    test.each([
        ["d32 24 5 3 1 1 1 0", `1 [40 5 3 1 24 0 48 0 0]  ${MIDDLE24}`],
        ["d32 24 5 3 1 9 1 0", `2 [40 5 3 1 24 0 48 0 0]  ${MIDDLE24}${TOP24}`],
        ["d32 24 5 3 0 1 1 0", `1 [40 5 3 1 24 0 48 0 0]  ${BOTTOM24}`],
        ["d32 24 5 3 3 1 1 0", "1 [40 5 3 1 24 0 48 0 0]  "],
        ["d32 24 5 3 0 0 1 0", "1 [40 5 3 1 24 0 48 0 0]  "],
        ["d32 24 5 -3 1 9 1 0", `2 [40 5 -3 1 24 0 48 0 0]  ${TOP24}${MIDDLE24}`],
        ["d32 24 5 -3 0 1 1 0", `1 [40 5 -3 1 24 0 48 0 0]  ${BOTTOM24}`],
    ])("a part of the lines: %s", (call, answer) => expect(get(call)).toBe(answer));

    test.each([
        ["d32 24 3 3 0 3 1 0", "3 [40 3 3 1 24 0 36 0 0]  d3f81d678cb1fb2045000000ef143983a8cd173c610000000b30559fc4e933587d000000"],
        ["d32 32 8 3 0 3 1 0", `3 [40 8 3 1 32 0 96 0 0]  ${[BOTTOM, MIDDLE, TOP].map(row => row + "00".repeat(12)).join("")}`],
        ["d32 24 5 2 0 2 1 0", `2 [40 5 2 1 24 0 32 0 0]  ${MIDDLE24}${TOP24}`],
        ["d32 24 5 5 0 5 1 0", `3 [40 5 5 1 24 0 80 0 0]  ${NONE24}${NONE24}${BOTTOM24}${MIDDLE24}${TOP24}`],
        ["d32 24 5 -5 0 3 1 0", `1 [40 5 -5 1 24 0 80 0 0]  ${BOTTOM24}${NONE24}${NONE24}`],
    ])("another size: %s", (call, answer) => expect(get(call)).toBe(answer));

    test("masks are written where BI_BITFIELDS asks for them, and other formats refused", () => {
        expect(get("d32 32 5 3 0 3 1 3")).toBe(`3 [40 5 3 1 32 3 60 0 0] ff0000,ff00,ff ${BOTTOM}${MIDDLE}${TOP}`);
        expect(get("d32 24 5 3 0 3 1 3")).toStartWith("0 ");
        expect(get("d32 8 5 3 0 3 1 1")).toStartWith("0 ");
    });
});

/**
 * Copies of pictures against what the GDI of Windows 11 made of the same calls. fixtures/gdi-copies.txt has one in each
 * line: D for SetDIBitsToDevice, S for StretchDIBits, B for BitBlt and T for StretchBlt with their numbers, O with an
 * origin in both DCs and X with twice the width in the one drawn on. After "=" comes the result, and then the rows of
 * 10 by 10 pixels with two digits for each, ".." for what nothing was drawn on. The picture is 4 by 6: its pixels have
 * the row, from one on, and the column.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { guestRigs, type GuestRig } from "./helpers/both-abis";
import { useRasterCanvas } from "./helpers/raster-canvas";

useRasterCanvas();

const SIZE = 10, SRCCOPY = 0xcc0020, MM_ANISOTROPIC = 8, HALFTONE = 4;
const words = (...values: number[]) => new Uint8Array(new Int32Array(values).buffer);
const header = (width: number, height: number, bpp = 32, ...rest: number[]) => words(40, width, height, 1 | bpp << 16, 0, 0, 0, 0, 0, 0, ...rest);
const recordings = readFileSync(new URL("./fixtures/gdi-copies.txt", import.meta.url), "utf8").trim().split(/\r?\n/);

function section(rig: GuestRig, width: number, height: number) {
    const out = rig.data(8), dc = rig.call("CreateCompatibleDC", 0), bitmap = rig.call("CreateDIBSection", 0, rig.data(header(width, -height)), 0, out, 0, 0);
    rig.call("SelectObject", dc, bitmap);
    return { dc, bits: rig.memory.pointer(out) };
}

function setup(rig: GuestRig) {
    const to = section(rig, SIZE, SIZE), from = section(rig, 4, 6), picture = words(...Array.from({ length: 24 }, (_, i) => (Math.floor(i / 4) + 1) * 16 + i % 4));
    rig.memory.bytes(from.bits, picture.length).set(picture);
    const rows = () => Array.from({ length: SIZE }, (_, y) => Array.from({ length: SIZE }, (_, x) => {
        const color = rig.memory.u32(to.bits + 4 * (y * SIZE + x)) & 0xffffff;
        return color ? color.toString(16).padStart(2, "0") : "..";
    }).join("").replace(/\.+$/, "")).join("/");
    return { to: to.dc, from: from.dc, bits: rig.data(picture), rows, clear: () => { rig.memory.bytes(to.bits, 4 * SIZE * SIZE).fill(0); } };
}

describe.each(guestRigs())("Copies on %s", (abi, create) => {
    // TODO: AMD64 has no functions for units and origins yet.
    test.each(["D", "S", "B", "T", ...(abi === "i386" ? ["O", "X"] : [])])("are those of Windows, %s", kind => {
        const rig = create(), { to, from, bits, rows, clear } = setup(rig), infos = new Map([6, -6].map(height => [height, rig.data(header(4, height))]));
        const call = (name: string, numbers: number[]): number => {
            const [x, y, width, height, ...rest] = numbers as [number, number, number, number];
            switch (name) {
                case "D": case "SetDIBitsToDevice": return rig.call("SetDIBitsToDevice", to, x, y, width, height, ...rest.slice(0, 4), bits, infos.get(rest[4]!)!, 0);
                case "S": case "StretchDIBits": return rig.call("StretchDIBits", to, x, y, width, height, ...rest.slice(0, 4), bits, infos.get(rest[4]!)!, 0, SRCCOPY);
                case "SetPixel":
                    rig.call("SetPixel", to, x, y, 0x110000);
                    return rig.call("GetPixel", to, x, y) === 0x110000 ? 1 : 0;
                default: return rig.call(name === "T" ? "StretchBlt" : "BitBlt", to, x, y, width, height, from, ...rest, SRCCOPY);
            }
        };
        if (kind === "O") {
            rig.call("SetViewportOrgEx", to, 2, 1, 0);
            rig.call("SetViewportOrgEx", from, 1, 2, 0);
        }
        if (kind === "X") {
            rig.call("SetViewportOrgEx", to, 2, 1, 0);
            rig.call("SetMapMode", to, MM_ANISOTROPIC);
            rig.call("SetWindowExtEx", to, 1, 1, 0);
            rig.call("SetViewportExtEx", to, 2, 1, 0);
        }
        const lines = recordings.filter(line => line.startsWith(kind)), mine = lines.map(line => {
            const [before] = line.split("=") as [string], [, ...parts] = before.split(" "), numbers = parts.map(Number);
            clear();
            let result: number;
            if (kind === "D") result = call(kind, [1, 1, ...numbers.slice(1), numbers[0]!]);
            else if (kind === "S") result = call(kind, [numbers[1]! < 0 ? 5 : 1, numbers[2]! < 0 ? 7 : 1, ...numbers.slice(1), numbers[0]!]);
            else if (kind === "B" || kind === "T") result = call(kind, numbers);
            else result = call(parts[0]!, parts[0] === "BitBlt" ? numbers.slice(1) : parts[0] === "SetDIBitsToDevice" ? [1, 1, 4, 6, 0, 0, 0, 6, -6] : [1, 1, 4, 6, 0, 0, 4, 6, -6]);
            return `${before}=${result} ${rows()}`;
        });
        expect(lines.length).toBeGreaterThan(3);
        expect(mine).toEqual(lines);
    });

    test("read every depth, the rows from the bottom up", () => {
        const rig = create(), { to, rows, clear } = setup(rig), table = [0x11, 0x22, 0x33, 0x44];
        const show = (bpp: number, bits: number[], ...colors: number[]) => {
            clear();
            expect(rig.call("SetDIBitsToDevice", to, 0, 0, 2, 2, 0, 0, 0, 2, rig.data(bits), rig.data(header(2, 2, bpp, ...colors)), 0)).toBe(2);
            return rows().slice(0, 9);
        };
        expect(show(1, [0b01000000, 0, 0, 0, 0b10000000, 0, 0, 0], ...table)).toBe("2211/1122");
        expect(show(4, [0x32, 0, 0, 0, 0x10, 0, 0, 0], ...table)).toBe("2211/4433");
        expect(show(8, [3, 2, 0, 0, 1, 0, 0, 0], ...table)).toBe("2211/4433");
        // Five bits for each: 8 becomes 0x42 and 16 becomes 0x84.
        expect(show(16, [8, 0, 16, 0, 16, 0, 8, 0])).toBe("8442/4284");
        expect(show(24, [0x44, 0, 0, 0x33, 0, 0, 0, 0, 0x22, 0, 0, 0x11, 0, 0, 0, 0])).toBe("2211/4433");
        expect(show(32, [0x44, 0, 0, 0, 0x33, 0, 0, 0, 0x22, 0, 0, 0, 0x11, 0, 0, 0])).toBe("2211/4433");
    });

    test("mix the picture with what is there", () => {
        const rig = create(), { memory } = rig, to = section(rig, 1, 1), from = section(rig, 1, 1), info = rig.data(header(1, 1)), bits = rig.data(words(0x33));
        rig.call("SelectObject", to.dc, rig.call("CreateSolidBrush", 0x0f0000));
        memory.setU32(from.bits, 0x33);
        const mixed = (blit: (rop: number) => number, rop: number) => {
            memory.setU32(to.bits, 0x55);
            expect(blit(rop)).toBe(1);
            return memory.u32(to.bits) & 0xff;
        };
        const stretch = (rop: number) => rig.call("StretchDIBits", to.dc, 0, 0, 1, 1, 0, 0, 1, 1, bits, info, 0, rop);
        const blt = (rop: number) => rig.call("BitBlt", to.dc, 0, 0, 1, 1, from.dc, 0, 0, rop);
        // SRCAND, SRCPAINT, SRCINVERT, SRCCOPY with CAPTUREBLT, PATCOPY, PATINVERT, DSTINVERT, BLACKNESS and WHITENESS.
        const rops: [number, number][] = [[0x8800c6, 0x11], [0xee0086, 0x77], [0x660046, 0x66], [0x40cc0020, 0x33], [0xf00021, 0x0f], [0x5a0049, 0x5a],
            [0x550009, 0xaa], [0x42, 0], [0xff0062, 0xff]];
        expect(rops.map(([rop]) => mixed(blt, rop))).toEqual(rops.map(([, result]) => result));
        // SRCERASE, NOTSRCCOPY, NOTSRCERASE and MERGEPAINT.
        const more: [number, number][] = [...rops, [0x440328, 0x22], [0x330008, 0xcc], [0x1100a6, 0x88], [0xbb0226, 0xdd]];
        expect(more.map(([rop]) => mixed(stretch, rop))).toEqual(more.map(([, result]) => result));
    });

    test("leave what they do not cover as the program has written it", () => {
        const rig = create(), { memory } = rig, to = section(rig, 3, 1), from = section(rig, 1, 1), row = () => [0, 1, 2].map(x => memory.u32(to.bits + 4 * x) & 0xff);
        memory.setU32(from.bits, 0x33);
        // A first copy, and now the DC knows the old pixels.
        rig.call("BitBlt", to.dc, 0, 0, 1, 1, from.dc, 0, 0, SRCCOPY);
        const write = (...values: number[]) => values.forEach((value, x) => memory.setU32(to.bits + 4 * x, value));
        write(1, 2, 3);
        expect(rig.call("BitBlt", to.dc, 0, 0, 3, 1, from.dc, -1, 0, SRCCOPY)).toBe(1);
        expect(row()).toEqual([1, 0x33, 3]);
        write(1, 2, 3);
        expect(rig.call("StretchBlt", to.dc, 0, 0, 2, 1, from.dc, 0, 0, 1, 1, SRCCOPY)).toBe(1);
        expect(row()).toEqual([0x33, 0x33, 3]);
        expect(rig.call("GetPixel", to.dc, 2, 0)).toBe(0x030000);
    });

    // TODO: AMD64 has no functions for regions yet.
    test.skipIf(abi === "AMD64").each([0, 3, HALFTONE])("leave what is outside of the clip region as the program has written it, in stretch mode %i", mode => {
        const rig = create(), { memory } = rig, to = section(rig, 5, 1), width = mode ? 1 : 3, region = rig.call("CreateRectRgn", 0, 0, 2, 1);
        const picture = rig.data(words(0x33, 0x33, 0x33)), info = rig.data(header(width, 1)), row = () => [0, 1, 2, 3, 4].map(x => memory.u32(to.bits + 4 * x) & 0xff);
        if (mode) rig.call("SetStretchBltMode", to.dc, mode);
        const draw = () => rig.call("StretchDIBits", to.dc, 1, 0, 3, 1, 0, 0, width, 1, picture, info, 0, SRCCOPY);
        expect(draw()).toBe(1);
        expect(row()).toEqual([0, 0x33, 0x33, 0x33, 0]);
        rig.call("CombineRgn", region, region, rig.call("CreateRectRgn", 3, 0, 5, 1), 2);
        rig.call("SelectClipRgn", to.dc, region);
        [1, 2, 3, 4, 5].forEach((value, x) => memory.setU32(to.bits + 4 * x, value));
        expect(draw()).toBe(1);
        expect(row()).toEqual([1, 0x33, 3, 0x33, 5]);
    });

    test("take the pixels in the middle of what each one stands for with COLORONCOLOR", () => {
        const rig = create(), { memory } = rig, to = section(rig, 16, 1);
        rig.call("SetStretchBltMode", to.dc, 3);
        const columns = (from: number, width: number) => {
            rig.call("StretchDIBits", to.dc, 0, 0, width, 1, 0, 0, from, 1, rig.data(words(...Array.from({ length: from }, (_, i) => i))), rig.data(header(from, 1)), 0, SRCCOPY);
            return Array.from({ length: width }, (_, x) => memory.u32(to.bits + 4 * x) & 0xff);
        };
        expect(columns(6, 4)).toEqual([0, 2, 3, 5]);
        expect(columns(6, 3)).toEqual([1, 3, 5]);
        expect(columns(16, 5)).toEqual([1, 4, 8, 11, 14]);
        expect(columns(5, 16)).toEqual([0, 0, 0, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 4, 4, 4]);
    });
});

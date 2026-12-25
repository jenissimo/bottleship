/** Guest ANSI text: the table decoder against the platform's, where a string ends, and what a scan of a long text reads. */
import { afterEach, describe, expect, test } from "bun:test";
import { decodeAnsi, readAnsi } from "../../src/worker/core/memory/ansi-text";
import { EmulatorConfig, getCodePageDecoder } from "../../src/worker/core/emulator-config-manager";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { scanfCore, scanfText } from "../../src/worker/modules/crt-scanf";
import { preserveMemBinding } from "./helpers/scoped-process-state";

preserveMemBinding();

const config = EmulatorConfig.getInstance(), page = config.ansiCodePage;
afterEach(() => { config.ansiCodePage = page; });

const mem = new Uint8Array(0x20000);
const put = (at: number, text: string) => { for (let i = 0; i < text.length; i++) mem[at + i] = text.charCodeAt(i); mem[at + text.length] = 0; return at; };

describe("decodeAnsi", () => {
    for (const codePage of [437, 850, 866, 874, 932, 936, 949, 950, 1250, 1251, 1252, 1253, 1254, 1255, 1256, 1257, 1258, 65001]) {
        test(`code page ${codePage} gives what its decoder gives, at every length around the switch`, () => {
            config.ansiCodePage = codePage;
            const all = Uint8Array.from({ length: 300 }, (_, i) => (i * 7 + 1) & 0xff);
            const ascii = all.map((b) => 0x20 + (b % 0x5f));
            for (const bytes of [all, ascii]) {
                for (const length of [0, 1, 7, 8, 9, 31, 127, 128, 129, 256, 300]) {
                    const part = bytes.subarray(0, length);
                    expect([length, decodeAnsi(part)]).toEqual([length, getCodePageDecoder(codePage).decode(part.slice())]);
                }
            }
        });
    }

    test("a change of the code page is seen by the next text", () => {
        const byte = Uint8Array.of(0xe9);
        config.ansiCodePage = 1252;
        expect(decodeAnsi(byte)).toBe("\u00e9");
        config.ansiCodePage = 1251;
        expect(decodeAnsi(byte)).toBe("\u0439");
    });

    test("text in a shared memory", () => {
        const shared = new Uint8Array(new SharedArrayBuffer(512)).fill(0x61);
        expect([decodeAnsi(shared.subarray(0, 5)), decodeAnsi(shared).length]).toEqual(["aaaaa", 512]);
    });
});

describe("Mem.cStringEnd and readAnsi", () => {
    test("end at the terminator, the limit, or the last byte of memory", () => {
        Mem.bind(() => mem);
        put(0x100, "hello");
        expect([Mem.cStringEnd(0x100, 100), Mem.cStringEnd(0x100, 3), Mem.cStringEnd(0x100, Infinity)]).toEqual([0x105, 0x103, 0x105]);
        expect([readAnsi(0x100, 100), readAnsi(0x100, 3), readAnsi(0x105, 9)]).toEqual(["hello", "hel", ""]);
        mem.fill(0x61, mem.length - 4);
        expect(readAnsi(mem.length - 4, 100)).toBe("aaaa");
        expect([readAnsi(mem.length, 10), readAnsi(mem.length + 5, 10), readAnsi(-4, 10)]).toEqual(["", "", ""]);
    });

    test("end at the first byte a range policy refuses", () => {
        put(0x200, "abcdef");
        Mem.bind(() => mem, (address, size) => address + size <= 0x203);
        expect([Mem.cStringEnd(0x200, 50), readAnsi(0x200, 50)]).toEqual([0x203, "abc"]);
    });
});

describe("a scan over a long text", () => {
    /** The scan as sscanf runs it, with the number of input bytes it looked at. */
    const scan = (at: number, format: string, ...targets: number[]) => {
        const before = Mem.cStringEnd, seen: number[] = [];
        Mem.cStringEnd = (address, limit) => { const end = before.call(Mem, address, limit); seen.push(end - address); return end; };
        try {
            const input = scanfText(at, 0x100000);
            return { ...scanfCore(input.text, format, targets, 0, false, input.more), seen: Math.max(...seen) };
        } finally { Mem.cStringEnd = before; }
    };
    const u32 = (at: number) => Mem.readUint32(at)!, OUT = 0x18000, OUT2 = 0x18010;

    test("reads a small part of it", () => {
        Mem.bind(() => mem);
        put(0x1000, "12 -7 " + "3.5,".repeat(10000));
        const { assigned, seen } = scan(0x1000, "%d %d", OUT, OUT2);
        expect([assigned, u32(OUT), u32(OUT2) | 0]).toEqual([2, 12, -7]);
        expect(seen).toBeLessThanOrEqual(64);
    });

    test("gives the same answer wherever a field crosses the end of what was read", () => {
        Mem.bind(() => mem);
        for (const [field, format] of [["12345", "%d"], ["0x1fZ", "%i"], ["-1.5e+3x", "%f"], ["1ex", "%f"], ["word", "%s"], ["abc]", "%[a-z]"], ["xyz", "%3c"], ["q=17", "q=%d"], ["%9", "%%%d"]] as const) {
            for (let before = 50; before < 70; before++) {
                put(0x1000, " ".repeat(before) + field + " tail");
                const lead = format === "%[a-z]" || format === "%3c" || format[0] === "q" ? " " + format : format;
                const whole = readAnsi(0x1000, 0x1000);
                mem.fill(0, OUT, OUT + 32);
                const want = scanfCore(whole, lead, [OUT], 0), bytes = mem.slice(OUT, OUT + 32);
                mem.fill(0, OUT, OUT + 32);
                const { seen, ...got } = scan(0x1000, lead, OUT);
                expect([field, before, got, mem.slice(OUT, OUT + 32)]).toEqual([field, before, want, bytes]);
            }
        }
    });

    test("one field longer than several windows", () => {
        Mem.bind(() => mem);
        put(0x1000, "a".repeat(5000));
        expect(scan(0x1000, "%s", 0x10000)).toMatchObject({ assigned: 1, consumed: 5000 });
        expect(readAnsi(0x10000, 9999)).toBe("a".repeat(5000));
    });

    test("the end of the text is the end of the input", () => {
        Mem.bind(() => mem);
        put(0x1000, " ".repeat(64));
        expect(scan(0x1000, "%d", OUT)).toMatchObject({ assigned: 0, eof: true });
        put(0x1000, " ".repeat(63) + "5");
        expect(scan(0x1000, "%d", OUT)).toMatchObject({ assigned: 1, consumed: 64 });
    });

    test("integers past 53 bits keep every bit, and a store keeps the low ones", () => {
        Mem.bind(() => mem);
        const view = new DataView(mem.buffer);
        for (const text of ["9007199254740993", "-9223372036854775807", "18446744073709551615", "562949953421311", "562949953421313"]) {
            put(0x1000, text);
            scan(0x1000, "%I64d", OUT);
            expect([text, view.getBigInt64(OUT, true)]).toEqual([text, BigInt.asIntN(64, BigInt(text))]);
            scan(0x1000, "%d", OUT2);
            expect([text, view.getInt32(OUT2, true)]).toEqual([text, Number(BigInt.asIntN(32, BigInt(text)))]);
        }
    });
});

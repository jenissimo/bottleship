/**
 * The double-byte ANSI pages 932, 936, 949 and 950. The expected values are what Windows 11
 * (build 26300) answers through its own API for every byte pair and every UTF-16 unit.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { doubleBytePage } from "../../src/worker/core/double-byte-page";
import { EmulatorConfig, encodeAnsiString, getCodePageDecoder } from "../../src/worker/core/emulator-config-manager";
import { hypercallDataManager } from "../../src/worker/core/cpu/hypercall-data";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { System } from "../../src/worker/core/system";
import { decodeCrtFileChar, encodeCrtFileChar } from "../../src/worker/modules/crt-file-codec";
import { exports as kernel, registerFastPathLocaleFunctions } from "../../src/worker/modules/kernel32/locale";
import { createSystemExports } from "../../src/worker/modules/user32/system";
import { crtForEachTest, OUT, VA } from "./helpers/booted-crt";
import { preserveMemBinding } from "./helpers/scoped-process-state";

/** `characters` round trip to the same unit; `units` and `codes` are the hashes of both tables of Windows. */
const PAGES = [
    { page: 932, leads: 60, pairs: 9604, characters: 9402, invalid: 0x30fb, units: "65061cb3daa44bb2", codes: "b5451ee05d05daaf" },
    { page: 936, leads: 126, pairs: 23940, characters: 24070, invalid: 0x3f, units: "551d4a10223cfbb9", codes: "6e4ef99116b985b9" },
    { page: 949, leads: 126, pairs: 17236, characters: 17366, invalid: 0x3f, units: "04e9220854f606ad", codes: "debbe2d60760ae9e" },
    { page: 950, leads: 126, pairs: 19720, characters: 19840, invalid: 0x3f, units: "2172ed1a5d741a3f", codes: "5e6108bc9359b313" },
] as const;

const config = EmulatorConfig.getInstance();
const { ansiCodePage } = config;
afterEach(() => { config.ansiCodePage = ansiCodePage; });

describe.each(PAGES)("code page $page", ({ page: codePage, leads, pairs, characters, invalid, units, codes }) => {
    const page = doubleBytePage(codePage)!;
    const hash = (table: Uint16Array) => new Bun.CryptoHasher("sha256").update(new Uint8Array(table.buffer)).digest("hex").slice(0, 16);
    const leadBytes = Array.from({ length: 256 }, (_, byte) => byte).filter(byte => page.isLead(byte));

    test("has the tables of Windows", () => {
        expect({ units: hash(page.units), codes: hash(page.codes), leads: leadBytes.length }).toEqual({ units, codes, leads });
        expect(page.codes.reduce((count, code) => count + +(code !== 0), 1)).toBe(characters);
    });

    test("every pair of a lead byte and another byte comes back", () => {
        const decoder = getCodePageDecoder(codePage);
        let valid = 0, elsewhere = 0;
        for (const lead of leadBytes) for (let trail = 0; trail < 256; trail++) {
            const bytes = Uint8Array.of(lead, trail), text = decoder.decode(bytes), back = encodeAnsiString(text, codePage);
            const same = back[0] === lead && back[1] === trail && back.length === 2;
            if (page.isValid(bytes)) {
                valid++;
                expect([page.decode(bytes), text.length]).toEqual([text, 1]);
                if (!same) {
                    elsewhere++;
                    expect(page.decode(back)).toBe(text);
                }
            } else {
                // MultiByteToWideChar loses the byte after a lead byte with it, but a terminator stays.
                expect([lead, trail, page.decode(bytes), same]).toEqual([lead, trail, String.fromCharCode(invalid) + (trail ? "" : "\0"), true]);
            }
        }
        // The characters that have two codes: Windows writes only one of them.
        expect([valid, elsewhere]).toEqual([pairs, { 932: 398, 936: 0, 949: 0, 950: 10 }[codePage]]);
    });

    test("a text of all characters is the same after a round trip", () => {
        const text = Array.from(page.codes, (code, unit) => code || !unit ? String.fromCharCode(unit) : "").join("");
        expect(text.length).toBe(characters);
        expect(page.canEncode(text)).toBe(true);
        expect(page.decode(page.encode(text))).toBe(text);
    });

    test("text that the guest gets back has the bytes it had, whole characters or not", () => {
        // Every byte after every other one.
        const bytes = Uint8Array.from({ length: 1 << 17 }, (_, i) => i & 1 ? i >> 9 : i >> 1);
        const text = getCodePageDecoder(codePage).decode(bytes), back = encodeAnsiString(text, codePage);
        expect(back.length).toBe(bytes.length);
        // The other two pages have characters with two codes, see above.
        if (codePage === 936 || codePage === 949) expect(Buffer.compare(back, bytes)).toBe(0);
        // Half of a surrogate pair is no such byte.
        expect([...encodeAnsiString("\ud83d\udc80", codePage)]).toEqual([0x3f, 0x3f]);
        expect([...page.encode("\udc80")]).toEqual([0x3f]);
    });

    test("a character of a text file is one of the same page", () => {
        const [lead] = leadBytes, trail = 0xa1, unit = page.units[lead! << 8 | trail]!;
        expect(decodeCrtFileChar(Uint8Array.of(lead!, trail), codePage)).toBe(unit);
        expect([...encodeCrtFileChar(unit, codePage)!]).toEqual([lead!, trail]);
        expect(decodeCrtFileChar(Uint8Array.of(lead!, 0x20), codePage)).toBeNull();
        expect(encodeCrtFileChar(0x1234, codePage)).toBeNull();
    });
});

test("which code of a character with several of them is written", () => {
    const encode = (page: number, text: string) => Buffer.from(encodeAnsiString(text, page)).toString("hex");
    // The lowest one, but not the rows ED and EE.
    expect(encode(932, "①≒￢∵")).toBe("874081e081ca81e6");
    expect(encode(932, "纊髙")).toBe("fa5cfbfc");
    expect(encode(950, "═╞╡╪十卅")).toBe("f9f9f9e9f9ebf9eaa451a4ca");
    expect(encode(936, "€")).toBe("80");
});

describe("the conversions of kernel32", () => {
    preserveMemBinding();
    const IN = 0x100, OUT = 0x400, DEFAULT = 0x700, USED = 0x710, STACK = 0x800;
    const BUFFER = 122, FLAGS = 1004, TRANSLATION = 1113;
    const system = System.getInstance() as unknown as { scheduler: unknown };
    const { scheduler } = system;
    const fastPaths = new Map<string, (esp: number, view: DataView, mem: Uint8Array) => number | null>();
    let mem: Uint8Array, error: number;
    beforeEach(() => {
        system.scheduler = { setLastError: (code: number) => { error = code; } };
        registerFastPathLocaleFunctions({
            registerFastPath: (_dll: string, name: string, path: never) => { fastPaths.set(name, path); }, registerWriteBufferFunction: () => undefined,
        } as never);
    });
    afterEach(() => { system.scheduler = scheduler; });

    /** The answer of the thunk; the fast path must give the same one or hand the call on. */
    function convert(name: "MultiByteToWideChar" | "WideCharToMultiByte", input: ArrayLike<number>, ...args: number[]) {
        const run = (call: () => number | null) => {
            mem = new Uint8Array(0x1000).fill(0xcc);
            mem.set(input, IN);
            mem.set(DEFAULT_CHARACTER, DEFAULT);
            Mem.bind(() => mem);
            error = 0;
            const result = call();
            return { result, error, out: mem.slice(OUT, OUT + 0x40), used: mem[USED] };
        };
        const answer = run(() => kernel[name]!({ esp: STACK } as never, mem, args) as number);
        const fast = run(() => {
            const view = new DataView(mem.buffer);
            args.forEach((value, i) => view.setUint32(STACK + 4 + i * 4, value, true));
            return fastPaths.get(name)!(STACK, view, mem);
        });
        if (fast.result !== null) expect({ ...fast, out: String(fast.out) }).toEqual({ ...answer, out: String(answer.out) });
        return answer;
    }
    let DEFAULT_CHARACTER: number[] = [];

    const toWide = (page: number, bytes: number[], { flags = 0, room = 16, length = bytes.length } = {}) => {
        const { result, error, out } = convert("MultiByteToWideChar", bytes, page, flags, IN, length, OUT, room);
        const text = Buffer.from(out).toString("utf16le");
        return [error || text.slice(0, result!), result];
    };
    const REPLACED = "\u30fb";

    test.each([
        [932, [0x82, 0xa0, 0x41], "あA", true],
        [932, [0x41, 0x82], "A" + REPLACED, false],
        [932, [0x82, 0x00, 0x41], REPLACED + "\0A", false],
        [932, [0x82, 0x20, 0x41], REPLACED + "A", false],
        [932, [0xb1, 0x80], "\uff71\x80", true],
        [932, [0xa0], "\uf8f0", false],
        [936, [0x81, 0x20, 0x80], "?€", false],
        [936, [0xff], "\uf8f5", false],
        [949, [0xb0, 0xa1, 0xb0], "가?", false],
        [950, [0xa4, 0x40], "一", true],
        [950, [0xa3, 0xc0], "?", false],
    ] as const)("MultiByteToWideChar(%d, %p) is %p, valid: %p", (page, bytes, text, valid) => {
        expect(toWide(page, [...bytes])).toEqual([text, text.length]);
        expect(toWide(page, [...bytes], { flags: 8 })).toEqual(valid ? [text, text.length] : [TRANSLATION, 0]);
        expect(convert("MultiByteToWideChar", bytes, page, 0, IN, bytes.length, 0, 0).result).toBe(text.length);
    });

    test("MultiByteToWideChar reads a terminated string in the page of the call", () => {
        config.ansiCodePage = 1252;
        expect(toWide(932, [0x82, 0xa0, 0], { length: -1 })).toEqual(["あ\0", 2]);
        config.ansiCodePage = 932;
        expect(toWide(0, [0x82, 0xa0, 0], { length: -1 })).toEqual(["あ\0", 2]);
        expect(toWide(3, [0x82, 0xa0])).toEqual(["あ", 1]);
        expect(toWide(1252, [0x82, 0xa0, 0], { length: -1 })).toEqual(["‚\xa0\0", 3]);
    });

    test("MultiByteToWideChar fills a short buffer and fails", () => {
        const { result, error, out } = convert("MultiByteToWideChar", [0x82, 0xa0, 0x41], 932, 0, IN, 3, OUT, 1);
        expect([result, error, ...out.subarray(0, 4)]).toEqual([0, BUFFER, 0x42, 0x30, 0xcc, 0xcc]);
    });

    test("MultiByteToWideChar knows its flags, and the length of UTF-8", () => {
        for (const flags of [0x10, 3, 0x80]) expect(toWide(932, [0x41], { flags })).toEqual([FLAGS, 0]);
        const utf8 = [...new TextEncoder().encode("é\ufeff")];
        expect(convert("MultiByteToWideChar", utf8, 65001, 0, IN, utf8.length, 0, 0).result).toBe(2);
        expect(toWide(65001, [0xc3], { flags: 8 })).toEqual([TRANSLATION, 0]);
        expect(toWide(65001, [0xef, 0xbf, 0xbd], { flags: 8 })).toEqual(["\ufffd", 1]);
        expect(toWide(65001, [0xef, 0xbb, 0xbf, 0x41])).toEqual(["\ufeffA", 2]);
    });

    const toBytes = (page: number, text: string, { flags = 0, room = 16, character = null as number[] | null, used = true } = {}) => {
        DEFAULT_CHARACTER = character ?? [];
        const input = Buffer.from(text, "utf16le");
        const answer = convert("WideCharToMultiByte", input, page, flags, IN, text.length, OUT, room, character ? DEFAULT : 0, used ? USED : 0);
        return [answer.error || Buffer.from(answer.out.subarray(0, answer.result!)).toString("hex"), answer.result, used ? answer.used : undefined];
    };

    test("WideCharToMultiByte tells whether it used the default character", () => {
        expect(toBytes(932, "あA")).toEqual(["82a041", 3, 0]);
        expect(toBytes(932, "あ가")).toEqual(["82a03f", 3, 1]);
        expect(toBytes(932, "A😀")).toEqual(["413f3f", 3, 1]);
        expect(toBytes(932, "가", { character: [0x5f, 0] })).toEqual(["5f", 1, 1]);
        expect(toBytes(932, "가", { character: [0x81, 0xa1] })).toEqual(["81a1", 2, 1]);
        expect(toBytes(949, "가A", { character: [0x5f, 0] })).toEqual(["b0a141", 3, 0]);
        expect(toBytes(932, "가", { used: false })).toEqual(["3f", 1, undefined]);
    });

    test("WideCharToMultiByte does not cut a character", () => {
        const { result, error, out } = convert("WideCharToMultiByte", Buffer.from("Aあ", "utf16le"), 932, 0, IN, 2, OUT, 2, 0, 0);
        expect([result, error, ...out.subarray(0, 3)]).toEqual([0, BUFFER, 0x41, 0xcc, 0xcc]);
        expect(toBytes(932, "Aあ", { room: 3 })).toEqual(["4182a0", 3, 0]);
        expect(convert("WideCharToMultiByte", Buffer.from("Aあ", "utf16le"), 932, 0, IN, 2, 0, 0, 0, 0).result).toBe(3);
    });

    test("WideCharToMultiByte knows its flags", () => {
        for (const flags of [1, 0x80]) expect(toBytes(932, "A", { flags, used: false })).toEqual([FLAGS, 0, undefined]);
        expect(toBytes(932, "あ", { flags: 0x400 })).toEqual(["82a0", 2, 0]);
        expect(toBytes(65001, "A\ud800", { flags: 0x80, used: false })).toEqual([TRANSLATION, 0, undefined]);
        expect(toBytes(65001, "😀", { flags: 0x80, used: false })).toEqual(["f09f9880", 4, undefined]);
    });

    const pageInfo = (page: number) => {
        mem = new Uint8Array(0x100).fill(0xcc);
        Mem.bind(() => mem);
        return [kernel["GetCPInfo"]!({} as never, mem, [page, 0x10]), Buffer.from(mem.subarray(0x10, 0x23)).toString("hex")];
    };
    const isLead = (page: number, byte: number) => kernel["IsDBCSLeadByteEx"]!({} as never, mem, [page, byte]);

    test("the lead bytes", () => {
        expect(pageInfo(932)).toEqual([1, "02000000" + "3f00" + "819fe0fc0000000000000000" + "cc"]);
        for (const page of [936, 949, 950]) expect(pageInfo(page)).toEqual([1, "02000000" + "3f00" + "81fe00000000000000000000" + "cc"]);
        expect(pageInfo(1252)).toEqual([1, "01000000" + "3f00" + "00".repeat(12) + "cc"]);
        expect([0x80, 0x81, 0x9f, 0xa0, 0xdf, 0xe0, 0xfc, 0xfd].map(byte => isLead(932, byte))).toEqual([0, 1, 1, 0, 0, 1, 1, 0]);
        expect([1252, 65001, 12345].map(page => isLead(page, 0x82))).toEqual([0, 0, 0]);
        config.ansiCodePage = 949;
        expect([isLead(0, 0xfe), kernel["IsDBCSLeadByte"]!({} as never, mem, [0xfe]), kernel["IsDBCSLeadByte"]!({} as never, mem, [0x41])]).toEqual([1, 1, 0]);
        config.ansiCodePage = 1252;
        expect(kernel["IsDBCSLeadByte"]!({} as never, mem, [0xfe])).toBe(0);
        expect([932, 936, 949, 950, 1251, 437, 65001, 12345, 0].map(page => kernel["IsValidCodePage"]!({} as never, mem, [page]))).toEqual([1, 1, 1, 1, 1, 1, 1, 0, 0]);
    });
});

describe("CharNext and CharPrev", () => {
    preserveMemBinding();
    const AT = 0x100, user = createSystemExports();
    /** The answers for each position of `text`, up to its terminator, as offsets. */
    const walk = (name: string, text: readonly number[], args: (at: number) => number[]) => {
        const mem = new Uint8Array(0x200);
        mem.set(text, AT);
        Mem.bind(() => mem);
        return Array.from({ length: text.length + 1 }, (_, i) => user[name]!({} as never, mem, args(AT + i)) as number - AT);
    };

    test.each([
        [[0x82, 0xa0, 0x41], [2, 2, 3, 3], [0, 0, 0, 2]],
        [[0x41, 0x82], [1, 2, 2], [0, 0, 1]],
        [[0x82, 0x00, 0x41], [1, 1, 3, 3], [0, 0, 0, 2]],
        [[0x81, 0x82, 0x83, 0x41], [2, 3, 4, 4, 4], [0, 0, 0, 2, 2]],
        [[0x82, 0x82, 0x82], [2, 3, 3, 3], [0, 0, 0, 2]],
        [[0xb1, 0x82, 0xa0], [1, 3, 3, 3], [0, 0, 1, 1]],
    ])("%p", (text, next, previous) => {
        expect(walk("CharNextExA", text, at => [932, at, 0])).toEqual(next);
        expect(walk("CharPrevExA", text, at => [932, AT, at, 0])).toEqual(previous);
        config.ansiCodePage = 932;
        expect(walk("CharNextA", text, at => [at])).toEqual(next);
        expect(walk("CharPrevA", text, at => [AT, at])).toEqual(previous);
        // A single-byte page goes by bytes.
        config.ansiCodePage = 1252;
        expect(walk("CharPrevA", text, at => [AT, at])).toEqual(Array.from({ length: text.length + 1 }, (_, i) => Math.max(0, i - 1)));
    });
});

describe("narrow strings of the C runtime", () => {
    const { call, put, putWide, ...crt } = crtForEachTest();
    const ansi = (text: string) => put(String.fromCharCode(...encodeAnsiString(text, 932)));
    beforeEach(() => { config.ansiCodePage = 932; });

    test("are put together from halves of characters", () => {
        expect(call("sprintf", OUT, ansi("%s%c%c|%s"), ansi("表"), 0x82, 0xa0, put("\x82"))).toBe(6);
        expect(crt.text(OUT)).toBe("\x95\x5c\x82\xa0|\x82");
        call("strncpy", OUT, ansi("あ"), 1);
        Mem.writeUint8(OUT + 1, 0);
        call("strcat", OUT, put("\xa0"));
        expect(crt.text(OUT)).toBe("\x82\xa0");
    });

    test("are read by characters where a wide text takes them", () => {
        for (const name of ["_snwprintf", "_snwprintf_s"]) {
            const count = name === "_snwprintf" ? [16] : [16, 15];
            expect(call(name, OUT, ...count, putWide("%.2S|%hs"), ansi("表あい"), ansi("能"))).toBe(4);
            expect(crt.wide(OUT)).toBe("表あ|能");
        }
    });

    test("have widths, precisions and lengths in bytes", () => {
        for (const name of ["_snprintf", "_snprintf_s"]) {
            const count = name === "_snprintf" ? [32] : [32, 31];
            expect(call(name, OUT, ...count, put("%-5s|%.3s|%.3S|%lc"), ansi("あ"), ansi("あい"), putWide("あい"), 0x3042)).toBe(15);
            expect(crt.text(OUT)).toBe("\x82\xa0   |\x82\xa0\x82|\x82\xa0|\x82\xa0");
        }
        expect(call("_scprintf", ansi("表%s"), ansi("あ"))).toBe(4);
        expect(call("sprintf", OUT, put("%S%n"), putWide("あA"), VA)).toBe(3);
        expect(crt.words(VA, 1)).toEqual([3]);
        expect(call("sscanf", ansi("あいA 能"), put("%3s%n%S"), OUT, VA, VA + 16)).toBe(2);
        expect([crt.text(OUT), crt.words(VA, 1)]).toEqual(["\x82\xa0\x82", [3]]);
        expect(call("sscanf", ansi("能力 x"), put("%ls %c"), VA + 16, OUT)).toBe(2);
        expect([crt.wide(VA + 16), crt.text(OUT)[0]]).toEqual(["能力", "x"]);
    });
});

describe("_setmbcp", () => {
    const { call } = crtForEachTest();
    beforeEach(() => { config.ansiCodePage = 1252; config.crtCodePage = 0; });
    afterEach(() => { config.crtCodePage = 0; hypercallDataManager.refreshMultibyteHandlers(); });

    test("a double-byte page is one of the runtime only", () => {
        expect(call("_setmbcp", 932)).toBe(0);
        expect(call("_getmbcp")).toBe(932);
        // GetACP and the names of files keep the page of the system.
        expect([config.ansiCodePage, config.multibyteCodePage]).toEqual([1252, 932]);
        expect(call("_setmbcp", -3)).toBe(0);
        expect([call("_getmbcp"), config.multibyteCodePage]).toEqual([0, 1252]);
    });

    test("a single-byte page is that of the system too", () => {
        expect(call("_setmbcp", 932)).toBe(0);
        expect(call("_setmbcp", 1251)).toBe(0);
        expect([config.ansiCodePage, config.multibyteCodePage]).toEqual([1251, 1251]);
    });
});

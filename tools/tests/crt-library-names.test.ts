/** Functions of the runtime that programs of the library import: wide stdio, scanf, descriptors, process and start-up. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { ZipArchive } from "@bottleship/formats/zip";
import { APIRegistry } from "../../src/worker/core/api-registry";
import { EmulatorConfig } from "../../src/worker/core/emulator-config-manager";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { System } from "../../src/worker/core/system";
import { CRT_CHAR_STUB_EXPORTS } from "../../src/worker/modules/crt-char-stubs";
import { VirtualFileSystem } from "../../src/worker/runtime/filesystem/vfs";
import { installFakeOpfs } from "./fixtures/fake-opfs";
import { crtForEachTest, OUT, STACK } from "./helpers/booted-crt";

const ENOENT = 2, EBADF = 9, EINVAL = 22, EILSEQ = 42;
const O_RDWR_CREATE = 0x0102;
const guest = crtForEachTest();
const { call, put, putWide, text, wide, words, errno, vaList } = guest;

const config = EmulatorConfig.getInstance(), system = System.getInstance();
let vfs: VirtualFileSystem, oldVfs: VirtualFileSystem, oldNavigator: unknown, oldCodePage: number, count = 0;
beforeEach(async () => {
    oldNavigator = globalThis.navigator;
    oldCodePage = config.ansiCodePage;
    oldVfs = system.fileSystem;
    installFakeOpfs();
    vfs = new VirtualFileSystem();
    vfs.mountRom(null as unknown as ZipArchive, "rom", new Map());
    await vfs.initOverlay(`test:crt-library-names-${++count}`);
    system.fileSystem = vfs;
});
afterEach(async () => {
    await vfs.flushAll();
    system.fileSystem = oldVfs;
    config.ansiCodePage = oldCodePage;
    (globalThis as { navigator: unknown }).navigator = oldNavigator;
});

const PATH = "C:\\file.txt";
const seed = (bytes: number[]): void => { vfs.writeSync(vfs.openSync(PATH, 0xc0000000, 2)!, Uint8Array.from(bytes)); };
const contents = (): number[] => Array.from(vfs.readSync(vfs.openSync(PATH, 0x80000000, 3)!, 4096)!);
const open = (mode: string): number => call("fopen", put(PATH), put(mode));
const utf16 = (s: string): number[] => Array.from(new Uint8Array(Uint16Array.from(s, (c) => c.charCodeAt(0)).buffer));
const latin1 = (s: string): number[] => Array.from(s, (c) => c.charCodeAt(0));

describe("wide text to a stream", () => {
    test("fwprintf and fputws convert in a text stream and keep the units in a binary one", () => {
        const file = open("w");
        expect(call("fwprintf", file, putWide("%s=%d\n"), putWide("a\xe9"), 7)).toBe(5);
        expect(call("fputws", putWide("x\n"), file)).toBe(0);
        expect(contents()).toEqual(latin1("a\xe9=7\r\nx\r\n"));
        const binary = open("wb");
        expect([call("fwprintf", binary, putWide("\u20ac%c"), 0x41), contents()]).toEqual([2, utf16("\u20acA")]);
    });

    test("a character without a byte is an error of the stream, and nothing is written", () => {
        const file = open("w");
        expect([call("fputws", putWide("ab\u20ac"), file), errno(), call("ferror", file) !== 0, contents()]).toEqual([-1, EILSEQ, true, []]);
        expect([call("fwprintf", 0x1234, putWide("a")), errno(), call("fputws", 0, file), errno()]).toEqual([-1, EBADF, -1, EINVAL]);
        guest.crt.currentLocale = "English";
        config.ansiCodePage = 1252;
        expect([call("fputws", putWide("\u20ac"), file), contents()]).toEqual([0, [0x80]]);
    });

    test("the wide forms without a size", () => {
        expect([call("_swprintf", OUT, putWide("%d %s"), 5, putWide("ab")), wide(OUT)]).toEqual([4, "5 ab"]);
        for (const name of ["vswprintf", "_vswprintf"]) expect([call(name, OUT, putWide("<%d>"), vaList(12)), wide(OUT)]).toEqual([4, "<12>"]);
        expect(call("wprintf", putWide("%s!"), putWide("abc"))).toBe(4);
    });
});

describe("scanf", () => {
    test("swscanf stores wide text, and narrow text where the format asks for it", () => {
        const at = OUT + 0x40;
        expect(call("swscanf", putWide("12 one two"), putWide("%d %s %S"), OUT, OUT + 8, at)).toBe(3);
        expect([words(OUT, 1)[0], wide(OUT + 8), text(at)]).toEqual([12, "one", "two"]);
        expect([call("swscanf", putWide("\u0416x"), putWide("%c%hc"), OUT, at), Mem.readUint16(OUT), guest.mem[at]]).toEqual([2, 0x416, 0x78]);
        expect([call("swscanf", putWide(""), putWide("%d"), OUT), call("swscanf", 0, putWide("%d"), OUT), errno()]).toEqual([-1, -1, EINVAL]);
    });

    test("swscanf_s takes the size of every text", () => {
        expect([call("swscanf_s", putWide("abc 7"), putWide("%s %d"), OUT, 4, OUT + 0x20), wide(OUT), words(OUT + 0x20, 1)[0]]).toEqual([2, "abc", 7]);
        expect([call("swscanf_s", putWide("abc 7"), putWide("%s %d"), OUT, 3, OUT + 0x20), wide(OUT)]).toEqual([0, ""]);
    });

    test("in the UCRT %s of the wide function is wide only with the option for it", () => {
        const scan = (options: number) => call("__stdio_common_vswscanf", options, 0, putWide("ab"), -1, putWide("%s"), 0, vaList(OUT));
        expect([scan(2), wide(OUT)]).toEqual([1, "ab"]);
        expect([scan(0), text(OUT)]).toEqual([1, "ab"]);
    });

    test("scanf reads the standard input: at its end without one, or the file that freopen gave it", () => {
        expect(call("scanf", put("%d"), OUT)).toBe(-1);
        seed(latin1("41 abc"));
        call("freopen", put(PATH), put("r"), call("__p__iob"));
        expect([call("scanf", put("%d %s"), OUT, OUT + 8), words(OUT, 1)[0], text(OUT + 8)]).toEqual([2, 41, "abc"]);
    });

    test("fscanf keeps the bytes of the code page", () => {
        config.ansiCodePage = 1251;
        seed([0xc6, 0xe0, 0x20, 0xc6]);
        expect([call("fscanf", open("r"), put("%s %c"), OUT, OUT + 8), text(OUT), guest.mem[OUT + 8]]).toEqual([2, "\xc6\xe0", 0xc6]);
    });
});

describe("descriptors", () => {
    test("_dup and _dup2 share the file and its position", () => {
        seed(latin1("abcdef"));
        const file = call("_open", put(PATH), O_RDWR_CREATE), copy = call("_dup", file);
        expect(copy).not.toBe(file);
        expect([call("_read", file, OUT, 2), call("_read", copy, OUT, 2), latin1("cd")]).toEqual([2, 2, Array.from(guest.mem.slice(OUT, OUT + 2))]);
        expect([call("_dup2", file, 40), call("_tell", 40), call("_close", file), call("_close", copy), call("_read", 40, OUT, 9)]).toEqual([0, 4, 0, 0, 2]);
        expect([call("_dup", file), errno(), call("_dup2", file, 5), errno(), call("_dup2", 40, 4096), errno()]).toEqual([-1, EBADF, -1, EBADF, -1, EBADF]);
    });

    test("what is written to the standard output goes to the file that _dup2 put there", () => {
        const file = call("_open", put(PATH), O_RDWR_CREATE);
        expect([call("_dup2", file, 1), call("_write", 1, put("log"), 3), contents()]).toEqual([0, 3, latin1("log")]);
        expect([call("_close", 1), call("_write", 1, put("log"), 3), contents()]).toEqual([0, 3, latin1("log")]);
    });

    test("a savestate refuses two descriptors of one file", () => {
        seed([1]);
        call("_dup", call("_open", put(PATH), 0));
        expect(() => (guest.crt as unknown as { captureSavestate(): unknown }).captureSavestate()).toThrow("two descriptors share a file");
    });

    test("_rmtmp closes and removes the temporary files", async () => {
        expect(call("_rmtmp")).toBe(0);
        const files = [call("tmpfile"), call("tmpfile")];
        const removed = await (guest.crt.exports["_rmtmp"]!({ esp: STACK } as never, guest.mem, []) as unknown as Promise<{ value: number }>);
        expect([removed.value, files.map((file) => call("fclose", file)), call("_rmtmp")]).toEqual([2, [-1, -1], 0]);
    });
});

describe("files by a wide name", () => {
    test("extended drive names reach the same file through CRT access, stat and open", () => {
        seed([1, 2, 3]);
        const path = "\\\\?\\" + PATH;
        expect(call("_waccess", putWide(path), 4)).toBe(0);
        expect(call("_wstat64i32", putWide(path), OUT)).toBe(0);
        const fd = call("_wopen", putWide(path), 0, 0);
        expect(call("_filelength", fd)).toBe(3);
        expect(call("_close", fd)).toBe(0);
        expect([call("_waccess", putWide(path + ".missing"), 4), errno()]).toEqual([-1, ENOENT]);
        expect(call("_waccess", putWide("\\\\?\\UNC\\server\\file.txt"), 4)).toBe(-1);
    });

    test("_waccess, _wstat64i32 and _wopen", () => {
        seed([1, 2, 3]);
        expect([call("_waccess", putWide(PATH), 0), call("_waccess", putWide("C:\\none"), 0), errno()]).toEqual([0, -1, ENOENT]);
        expect([call("_wstat64i32", putWide(PATH), OUT), words(OUT + 20, 1)[0]]).toEqual([0, 3]);
        expect([call("_wstat64i32", putWide("C:\\none"), OUT), errno()]).toEqual([-1, ENOENT]);
        expect(call("_filelength", call("?_wopen@@YAHPB_WHH@Z", putWide(PATH), 0, 0))).toBe(3);
    });
});

describe("small functions", () => {
    test("_lrotl and _lrotr", () => {
        expect([call("_lrotl", 0x80000001 | 0, 4), call("_lrotr", 0x12345678, 8), call("_lrotl", 0x12345678, 0), call("_lrotl", 1, 33)].map((v) => v >>> 0))
            .toEqual([0x18, 0x78123456, 0x12345678, 2]);
    });

    test("_wsetlocale sets the locale and returns its name as wide text", () => {
        expect(wide(call("_wsetlocale", 0, 0))).toBe("C");
        expect([wide(call("_wsetlocale", 0, putWide("English"))), guest.crt.currentLocale, text(call("setlocale", 0, 0))]).toEqual(["English", "English", "English"]);
    });

    test("_get_errno and _set_invalid_parameter_handler", () => {
        call("_waccess", putWide("C:\\none"), 0);
        expect([call("_get_errno", OUT), words(OUT, 1)[0], call("_get_errno", 0)]).toEqual([0, ENOENT, EINVAL]);
        expect([call("_set_invalid_parameter_handler", 0x401000), call("_set_invalid_parameter_handler", 0), call("_set_invalid_parameter_handler", 0)])
            .toEqual([0, 0x401000, 0]);
    });

    test("_spawnl reports that the program is not there", () => {
        expect([call("_spawnl", 1, put("a.exe"), put("a.exe"), 0), errno(), call("_wsystem", 0), call("_wsystem", putWide("dir"))]).toEqual([-1, ENOENT, 0, -1]);
    });

    test("_setjmp has the stub of _setjmp3", () => {
        expect(CRT_CHAR_STUB_EXPORTS.get("_setjmp")).toBe(CRT_CHAR_STUB_EXPORTS.get("_setjmp3")!);
    });

    test("_fmode and _commode are variables", () => {
        const variables = new Map<string, number>(), crt = guest.crt as unknown as { process: Record<string, unknown>; fmodeAddr: number; commodeAddr: number };
        crt.process.thunkGenerator = { registerDataExport: (_dll: string, name: string, address: number) => { variables.set(name, address); } };
        const register = Object.getPrototypeOf(guest.crt).registerDataExports as () => void;
        try { register.call(guest.crt); } catch { /* the native code behind them needs a process */ }
        expect([variables.get("_fmode"), variables.get("_commode")]).toEqual([crt.fmodeAddr, crt.commodeAddr]);
        expect(call("__p__fmode")).toBe(crt.fmodeAddr);
    });
});

test("every handler of the runtime is declared, so that an import finds it", () => {
    const registry = new APIRegistry();
    // The slots of the exception classes are called through their tables, not by name.
    const undeclared = Object.keys(guest.crt.exports).filter((name) => !name.startsWith("exception.") && registry.getArgCount("msvcrt", name) === undefined);
    expect(undeclared).toEqual([]);
    for (const [name, slots] of Object.entries({ _copysign: 4, _CRT_RTC_INITW: 5, vswprintf_s: 4, _itow_s: 4, _wstat64i32: 2, _setjmp: 1, "??_U@YAPAXI@Z": 1 }))
        expect([name, registry.getArgCount("msvcrt", name)]).toEqual([name, slots]);
});

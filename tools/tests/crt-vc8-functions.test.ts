import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { EmulatorConfig } from "../../src/worker/core/emulator-config-manager";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { System } from "../../src/worker/core/system";
import type { ThunkImplementation, ThunkResult } from "../../src/worker/core/thunking/thunk-dispatcher";
import { msvcrtModule } from "../../src/worker/api/msvcrt.api";
import { besselJ } from "../../src/worker/modules/crt-bessel";
import { Msvcrt } from "../../src/worker/modules/msvcrt";
import type { ZipArchive, ZipEntry } from "@bottleship/formats/zip";
import { crtDispatchFixture } from "./helpers/crt-dispatch-fixture";
import { preserveMemBinding } from "./helpers/scoped-process-state";

preserveMemBinding();

const EINVAL = 22, ERANGE = 34, ENOENT = 2, EACCES = 13;
const OUT = 0x9000, VA = 0x9800;

type Internals = { exports: Record<string, ThunkImplementation>; errnoAddr: number; currentLocale: string; registerDataExports: unknown };
type Callback = { fn: number; args: number[]; done: (result: number) => number | null };

let mem: Uint8Array, crt: Internals, next: number;
let callbacks: Callback[], ended: number[], parked: number;
let oldScheduler: unknown, oldProcess: unknown;

const call = (name: string, ...args: number[]): number => {
    args.forEach((value, i) => Mem.writeUint32(0x8004 + i * 4, value >>> 0));
    const result = crt.exports[name]!({ esp: 0x8000 } as never, mem, args);
    return typeof result === "number" ? result : (result as ThunkResult).value as number;
};
const put = (text: string): number => {
    const at = next;
    next += text.length + 1;
    mem.set(new TextEncoder().encode(`${text}\0`), at);
    return at;
};
const putWide = (text: string): number => {
    const at = next = (next + 1) & ~1;
    next += text.length * 2 + 2;
    for (let i = 0; i <= text.length; i++) Mem.writeUint16(at + i * 2, text.charCodeAt(i) || 0);
    return at;
};
const text = (at: number): string => { let s = ""; for (let i = at; mem[i]; i++) s += String.fromCharCode(mem[i]!); return s; };
const wide = (at: number): string => { let s = ""; for (let i = at; Mem.readUint16(i); i += 2) s += String.fromCharCode(Mem.readUint16(i)!); return s; };
const errno = (): number => { const e = Mem.readUint32(crt.errnoAddr)!; Mem.writeUint32(crt.errnoAddr, 0); return e; };
const u32 = (at: number): number => Mem.readUint32(at)!;
const vaList = (...values: number[]): number => { values.forEach((v, i) => Mem.writeUint32(VA + i * 4, v >>> 0)); return VA; };

beforeEach(() => {
    const system = System.getInstance();
    oldScheduler = system.scheduler;
    oldProcess = system.process;
    system.process = null;
    system.scheduler = { getCurrentThread: () => ({ id: 1 }), getCurrentThreadId: () => 1, isMainThread: () => true, setLastError: () => undefined } as never;
    mem = new Uint8Array(0x40000);
    Mem.bind(() => mem);
    next = 0xa000;
    callbacks = []; ended = []; parked = 0;
    const cpu = { reg32: new Int32Array(8) };
    let heap = 0x20000;
    const module = new Msvcrt() as unknown as Internals & { initialize(p: unknown): void; beginProcessExit(code: number): void };
    module.registerDataExports = () => undefined;
    module.beginProcessExit = (code) => { ended.push(code); };
    module.initialize({
        environment: new Map([["TZ", "XST5"]]),
        memory: { alloc: (size: number) => { const p = heap; heap += (size + 3) & ~3; return p; }, allocHeapBlock(size: number) { return this.alloc(size); }, free: () => undefined, getSize: () => undefined },
        v86: { mem8: mem, cpu },
        getCurrentMemory: () => mem,
        dispatcher: {
            callbackManager: {
                saveSuspendedThunkContext: () => 1,
                invokeCallback: (fn: number, args: number[], _cleanup: number, done: Callback["done"]) => { callbacks.push({ fn, args, done }); },
            },
            parkTerminatedThreadAtSpinLoop: () => { parked++; },
        },
    });
    crt = module;
    mem.fill(0x55, OUT, OUT + 0x100);
    errno();
});
afterEach(() => {
    const system = System.getInstance();
    system.scheduler = oldScheduler as never;
    system.process = oldProcess as never;
    system.fileSystem.reset();
});

describe("printf with a bounded buffer", () => {
    test("_snprintf_s takes its format after the count", () => {
        expect(call("_snprintf_s", OUT, 16, 15, put("%d-%s"), 7, put("ab"))).toBe(4);
        expect(text(OUT)).toBe("7-ab");
        expect(call("_snprintf_s", OUT, 16, 2, put("%d"), 12345)).toBe(-1);
        expect([text(OUT), errno()]).toEqual(["12", 0]);
    });

    test("sprintf_s empties the buffer when the text does not fit", () => {
        expect(call("sprintf_s", OUT, 5, put("%d"), 1234)).toBe(4);
        expect(call("sprintf_s", OUT, 5, put("%d"), 12345)).toBe(-1);
        expect([mem[OUT], mem[OUT + 5], errno()]).toEqual([0, 0x55, ERANGE]);
    });

    test("__stdio_common_vsnprintf_s takes a 64-bit options word and a va_list after the locale", () => {
        expect(call("__stdio_common_vsnprintf_s", 0, 0, OUT, 8, 7, put("%d"), 0, vaList(42))).toBe(2);
        expect(text(OUT)).toBe("42");
        expect(call("__stdio_common_vsnprintf_s", 0, 0, OUT, 4, 0xffffffff, put("%d"), 0, vaList(12345))).toBe(-1);
        expect([text(OUT), errno()]).toEqual(["123", 0]);
    });

    test("_vsnprintf_s and _vsnwprintf_s read a va_list and truncate on request", () => {
        expect(call("_vsnprintf_s", OUT, 4, 0xffffffff, put("%d"), vaList(12345))).toBe(-1);
        expect([text(OUT), errno()]).toEqual(["123", 0]);
        expect(call("_vsnwprintf_s", OUT, 8, 7, putWide("%d"), vaList(-42))).toBe(3);
        expect(wide(OUT)).toBe("-42");
        expect(call("_vsnprintf_s", OUT, 4, 3, 0, VA)).toBe(-1);
        expect(errno()).toBe(EINVAL);
    });

    test("_vscprintf and _vscwprintf measure without writing", () => {
        expect(call("_vscprintf", put("%s %d"), vaList(put("number"), 1))).toBe(8);
        expect(call("_vscwprintf", putWide("%05d"), vaList(42))).toBe(5);
        expect(call("_scprintf", put("%d"), 1234)).toBe(4);
        expect(call("_scwprintf", putWide("%d"), 1234)).toBe(4);
        expect([call("_vscprintf", 0, VA), errno()]).toEqual([-1, EINVAL]);
    });

    test("_vswprintf_c_l counts the terminator and skips the locale", () => {
        const format = putWide("%d");
        expect(call("_vswprintf_c_l", OUT, 6, format, 0xdead, vaList(12345))).toBe(5);
        expect(wide(OUT)).toBe("12345");
        expect(call("_vswprintf_c_l", OUT, 5, format, 0, vaList(12345))).toBe(-1);
        expect(wide(OUT)).toBe("1234");
        expect(call("_vswprintf_c", OUT, 6, format, vaList(7))).toBe(1);
    });

    test("_snprintf and _snwprintf terminate only when there is room and measure without a buffer", () => {
        for (const [name, format, unit] of [["_snprintf", put("%d"), 1], ["_snwprintf", putWide("%d"), 2]] as const) {
            mem.fill(0x55, OUT, OUT + 32);
            expect(call(name, OUT, 5, format, 12345)).toBe(5);
            expect([mem[OUT + 4 * unit], mem[OUT + 5 * unit]]).toEqual([0x35, 0x55]);
            expect(call(name, OUT, 4, format, 12345)).toBe(-1);
            expect(call(name, OUT, 6, format, 12345)).toBe(5);
            expect(mem[OUT + 5 * unit]).toBe(0);
            expect(call(name, 0, 0, format, 12345)).toBe(5);
            expect(call(name, OUT, 0, format, 12345)).toBe(-1);
            expect([call(name, 0, 4, format, 12345), errno()]).toEqual([-1, EINVAL]);
        }
    });

    test("strncat_s appends what fits and truncates on request", () => {
        mem.set(new TextEncoder().encode("ab\0"), OUT);
        expect(call("strncat_s", OUT, 6, put("cdef"), 2)).toBe(0);
        expect(text(OUT)).toBe("abcd");
        expect(call("strncat_s", OUT, 6, put("xyz"), 0xffffffff)).toBe(80);
        expect(text(OUT)).toBe("abcdx");
    });
});

describe("integer conversions with a bounded buffer", () => {
    test("narrow forms: sign, radix and 64 bits", () => {
        expect(call("_itoa_s", -15, OUT, 4, 10)).toBe(0);
        expect(text(OUT)).toBe("-15");
        expect(call("_ltoa_s", -1, OUT, 16, 16)).toBe(0);
        expect(text(OUT)).toBe("ffffffff");
        expect(call("_ultoa_s", -1, OUT, 16, 10)).toBe(0);
        expect(text(OUT)).toBe("4294967295");
        expect(call("_i64toa_s", 0, 0x80000000, OUT, 32, 10)).toBe(0);
        expect(text(OUT)).toBe("-9223372036854775808");
        expect(call("_ui64toa_s", 0xffffffff, 0xffffffff, OUT, 32, 10)).toBe(0);
        expect(text(OUT)).toBe("18446744073709551615");
        expect(call("_ui64tow_s", 0, 1, OUT, 32, 16)).toBe(0);
        expect(wide(OUT)).toBe("100000000");
        expect(call("_ui64tow", 5, 0, OUT, 2)).toBe(OUT);
        expect(wide(OUT)).toBe("101");
    });

    test("errors empty the buffer", () => {
        expect([call("_itoa_s", -15, OUT, 3, 10), mem[OUT], errno()]).toEqual([ERANGE, 0, ERANGE]);
        expect([call("_itoa_s", 5, OUT, 8, 1), errno()]).toEqual([EINVAL, EINVAL]);
        expect([call("_itoa_s", 5, 0, 8, 10), errno()]).toEqual([EINVAL, EINVAL]);
        mem[OUT] = 0x55;
        expect([call("_itoa_s", 5, OUT, 0, 10), mem[OUT]]).toEqual([EINVAL, 0x55]);
    });
});

describe("narrow paths, case, date and time", () => {
    test("_makepath_s adds the separators", () => {
        expect(call("_makepath_s", OUT, 32, put("cde"), put("dir"), put("name"), put("ext"))).toBe(0);
        expect(text(OUT)).toBe("c:dir\\name.ext");
        expect([call("_makepath_s", OUT, 5, put("c"), put("dir"), put("n"), 0), mem[OUT], errno()]).toEqual([ERANGE, 0, ERANGE]);
        expect(call("_makepath_s", 0, 5, 0, 0, 0, 0)).toBe(EINVAL);
    });

    test("_splitpath_s fills every part or empties them all", () => {
        const path = put("c:\\a/b\\n.x.y"), [drive, dir, name, ext] = [OUT, OUT + 16, OUT + 48, OUT + 80];
        expect(call("_splitpath_s", path, drive!, 3, dir!, 16, name!, 16, ext!, 16)).toBe(0);
        expect([drive, dir, name, ext].map((at) => text(at!))).toEqual(["c:", "\\a/b\\", "n.x", ".y"]);
        expect(call("_splitpath_s", path, drive!, 3, dir!, 2, name!, 16, 0, 0)).toBe(ERANGE);
        expect([drive, dir, name].map((at) => mem[at!])).toEqual([0, 0, 0]);
        expect(call("_splitpath_s", path, drive!, 0, 0, 0, 0, 0, 0, 0)).toBe(EINVAL);
    });

    test("_strlwr_s and its relatives need a terminator inside the buffer", () => {
        const at = put("GoRrIsTeR");
        expect(call("_strlwr_s", at, 10)).toBe(0);
        expect(text(at)).toBe("gorrister");
        expect(call("_strupr_s", at, 10)).toBe(0);
        expect(text(at)).toBe("GORRISTER");
        expect([call("_strlwr_s", at, 9), errno()]).toEqual([EINVAL, EINVAL]);
        expect([mem[at], mem[at + 1]]).toEqual([0, 0x4f]);
        const w = putWide("Ab");
        expect([call("_wcsupr_s", w, 3), wide(w), call("_wcslwr_s", w, 3), wide(w)]).toEqual([0, "AB", 0, "ab"]);
        expect([call("_wcsupr", w), wide(w), call("_wcslwr", w), wide(w)]).toEqual([w, "AB", w, "ab"]);
        expect(call("_strlwr_s", 0, 4)).toBe(EINVAL);
    });

    test("_strdate_s and _strtime_s check for nine units", () => {
        for (const [name, pattern] of [["_strdate_s", /^\d\d\/\d\d\/\d\d$/], ["_strtime_s", /^\d\d:\d\d:\d\d$/]] as const) {
            expect([call(name, OUT, 9), text(OUT)]).toEqual([0, expect.stringMatching(pattern)]);
            expect([call(name, OUT, 8), mem[OUT], errno()]).toEqual([ERANGE, 0, ERANGE]);
            expect([call(name, 0, 9), call(name, OUT, 0), errno()]).toEqual([EINVAL, EINVAL, EINVAL]);
        }
        expect([call("_wstrdate_s", OUT, 9), wide(OUT)]).toEqual([0, expect.stringMatching(/^\d\d\/\d\d\/\d\d$/)]);
        expect([call("_wstrtime_s", OUT, 9), wide(OUT)]).toEqual([0, expect.stringMatching(/^\d\d:\d\d:\d\d$/)]);
    });

    test("_ftime64 has an eight byte time in front of the fields _ftime has", () => {
        const before = Math.floor(Date.now() / 1000);
        call("_ftime64", OUT);
        expect(u32(OUT)).toBeGreaterThanOrEqual(before);
        expect(u32(OUT + 4)).toBe(0);
        expect(Mem.readUint16(OUT + 8)!).toBeLessThan(1000);
        expect([Mem.readUint16(OUT + 10), Mem.readUint16(OUT + 12), Mem.readUint16(OUT + 14)]).toEqual([300, 0, 0x5555]);
        call("_ftime", OUT + 32);
        expect(u32(OUT + 32)).toBeGreaterThanOrEqual(before);
        expect([Mem.readUint16(OUT + 38), Mem.readUint16(OUT + 40), Mem.readUint16(OUT + 42)]).toEqual([300, 0, 0x5555]);
        expect([call("_ftime64_s", 0), errno()]).toEqual([EINVAL, EINVAL]);
    });
});

describe("streams", () => {
    test("fopen_s returns the error and always writes the stream", () => {
        expect(call("_flushall")).toBe(3);
        const entry = (name: string): [string, ZipEntry] =>
            [name, { name, compressedSize: 1, uncompressedSize: 1, compression: 0, localHeaderOffset: 0, isDirectory: false }];
        System.getInstance().fileSystem.mountRom(null as unknown as ZipArchive, "", new Map([entry("one.txt"), entry("folder/two.txt")]));
        expect(call("fopen_s", OUT, put("C:\\one.txt"), put("rb"))).toBe(0);
        const file = u32(OUT);
        expect(file).not.toBe(0);
        expect(call("_flushall")).toBe(4);
        expect(call("_wfopen_s", OUT, putWide("C:\\missing.txt"), putWide("r"))).toBe(ENOENT);
        expect([u32(OUT), errno()]).toEqual([0, ENOENT]);
        expect(call("fopen_s", OUT, put("C:\\folder"), put("r"))).toBe(EACCES);
        expect([call("fopen_s", OUT, put("C:\\one.txt"), put("q")), u32(OUT), errno()]).toEqual([EINVAL, 0, EINVAL]);
        expect(call("fopen_s", OUT, 0, put("r"))).toBe(EINVAL);
        expect(call("fopen_s", 0, put("C:\\one.txt"), put("r"))).toBe(EINVAL);
        expect(call("freopen_s", OUT, put("C:\\folder\\two.txt"), put("rb"), file)).toBe(0);
        expect(u32(OUT)).toBe(file);
        expect(call("freopen_s", OUT, put("C:\\missing.txt"), put("r"), file)).toBe(ENOENT);
        expect(u32(OUT)).toBe(0);
        expect(call("_flushall")).toBe(3);
    });

    test("_snscanf stops at the given length", () => {
        expect(call("_snscanf", put("12345"), 3, put("%d"), OUT)).toBe(1);
        expect(u32(OUT)).toBe(123);
        expect(call("_snscanf_s", put("hello world"), 11, put("%s"), OUT, 8)).toBe(1);
        expect(text(OUT)).toBe("hello");
        expect([call("_snscanf", 0, 3, put("%d"), OUT), errno()]).toEqual([-1, EINVAL]);
    });
});

describe("signals and pure virtual calls", () => {
    const HANDLER = 0x401000;

    test("raise calls the installed handler once", () => {
        expect(call("signal", 11, HANDLER)).toBe(0);
        expect(call("signal", 11, 2)).toBe(HANDLER);
        call("raise", 11);
        expect(callbacks.map(({ fn, args }) => ({ fn, args }))).toEqual([{ fn: HANDLER, args: [11] }]);
        expect(callbacks[0]!.done(5)).toBe(0);
        expect(ended).toEqual([]);
        call("raise", 11);
        expect([callbacks.length, ended]).toEqual([1, [3]]);
    });

    test("an ignored signal does nothing, an unknown one is an error", () => {
        expect(call("signal", 15, 1)).toBe(0);
        expect(call("raise", 15)).toBe(0);
        expect([call("raise", 9), errno()]).toEqual([-1, EINVAL]);
        expect([call("signal", 9, HANDLER) >>> 0, errno()]).toEqual([0xffffffff, EINVAL]);
        expect(ended).toEqual([]);
    });

    test("abort runs a SIGABRT handler, set under either number, and ends the process", () => {
        call("signal", 6, HANDLER);
        expect(call("signal", 22, 2)).toBe(HANDLER);
        call("abort");
        expect([callbacks[0]!.args, ended]).toEqual([[22], []]);
        expect(callbacks[0]!.done(0)).toBeNull();
        expect([ended, parked]).toEqual([[3], 1]);
    });

    test("a SIGFPE handler gets the error code of an explicit raise", () => {
        call("signal", 8, HANDLER);
        call("raise", 8);
        expect(callbacks[0]!.args).toEqual([8, 0x8c]);
    });

    test("_purecall ends the process, after the handler when there is one", () => {
        expect(call("_set_purecall_handler", HANDLER)).toBe(0);
        expect(call("_get_purecall_handler")).toBe(HANDLER);
        call("_purecall");
        expect([callbacks[0]!.fn, ended]).toEqual([HANDLER, []]);
        callbacks[0]!.done(0);
        expect(ended).toEqual([3]);
        expect(call("_set_purecall_handler", 0)).toBe(HANDLER);
        call("_purecall");
        expect(ended).toEqual([3, 3]);
    });
});

describe("small functions", () => {
    test("div returns the remainder in EDX and truncates towards zero", () => {
        const reg32 = (crt as unknown as { process: { v86: { cpu: { reg32: Int32Array } } } }).process.v86.cpu.reg32;
        expect([call("ldiv", -7, 2), reg32[2]]).toEqual([-3, -1]);
        expect([call("div", 7, -2), reg32[2]]).toEqual([-3, 1]);
    });

    test("a division by zero reaches the guest's exception handlers", () => {
        const f = crtDispatchFixture("ldiv");
        try {
            f.call([1, 0]);
            expect(f.d.sehDispatchStack).toHaveLength(1);
            const record = f.d.sehDispatchStack[0].scratchAddr;
            expect([f.dv.getUint32(record, true), f.dv.getUint32(record + 16, true)]).toEqual([0xc0000094, 0]);
        } finally {
            f.restore();
        }
    });

    test("mbtowc converts one byte by the locale", () => {
        const config = EmulatorConfig.getInstance(), before = config.ansiCodePage;
        config.ansiCodePage = 1251;
        try {
            mem.set([0xe0, 0], OUT + 8);
            expect([call("mbtowc", OUT, OUT + 8, 2), Mem.readUint16(OUT)]).toEqual([1, 0xe0]);
            crt.currentLocale = "Russian";
            expect([call("mbtowc", OUT, OUT + 8, 2), Mem.readUint16(OUT)]).toEqual([1, 0x430]);
            expect([call("mbtowc", OUT, OUT + 9, 2), Mem.readUint16(OUT)]).toEqual([0, 0]);
            expect([call("mbtowc", 0, 0, 0), call("mbtowc", OUT, OUT + 8, 0)]).toEqual([0, 0]);
        } finally {
            config.ansiCodePage = before;
        }
    });

    test("isgraph is every printing character except the space", () => {
        const graph = Array.from({ length: 128 }, (_, c) => c).filter((c) => call("isgraph", c));
        expect(graph).toEqual(Array.from({ length: 0x7e - 0x20 }, (_, i) => 0x21 + i));
        expect([call("iswgraph", 0x41), call("iswgraph", 0x20)]).toEqual([0x101, 0]); // _UPPER | _ALPHA
    });

    test("the small-block heap threshold rounds up to 16 and has a limit", () => {
        expect([call("_set_sbh_threshold", 1), call("_get_sbh_threshold")]).toEqual([1, 16]);
        expect([call("_set_sbh_threshold", 1000), call("_get_sbh_threshold")]).toEqual([1, 1008]);
        expect([call("_set_sbh_threshold", 2000), call("_get_sbh_threshold")]).toEqual([0, 1008]);
    });

    test("Bessel functions match reference values in every range", () => {
        for (const [x, j0, j1] of [
            [0.5, 0.9384698072408129, 0.2422684576748739], [3.9, -0.4018260148876399, -0.027244039620779925],
            [4.1, -0.3886696798358537, -0.1032732577473387], [12.25, 0.1009306105105151, -0.200357198755855],
            [24.9, 0.08324596835301568, -0.13485569953140875], [25.1, 0.1082756714999493, -0.11463478413442273],
            [100, 0.019985850304223122, -0.07714535201411216],
        ] as const) {
            expect(Math.abs(besselJ(0, x) - j0)).toBeLessThan(1e-15);
            expect(Math.abs(besselJ(1, x) - j1)).toBeLessThan(1e-15);
        }
        expect([besselJ(0, 0), besselJ(1, 0), besselJ(1, -0.5), besselJ(0, Infinity)]).toEqual([1, 0, -besselJ(1, 0.5), 0]);
        expect(besselJ(1, 1e-9)).toBeCloseTo(5e-10, 24);
        expect(besselJ(0, NaN)).toBeNaN();
    });
});

test("every function has a handler and the stack size of its C prototype", () => {
    const slots: Record<string, number> = {
        __stdio_common_vsnprintf_s: 8, _vsnprintf_s: 5, _vscprintf: 2, _vscwprintf: 2, _vswprintf_c_l: 5, _itoa_s: 4, _i64toa_s: 5, _makepath_s: 6, _splitpath_s: 9,
        _strlwr_s: 2, _strdate_s: 2, _strtime_s: 2, _ftime64: 1, _flushall: 0, fopen_s: 3, freopen_s: 4, isgraph: 1, ldiv: 2, mbtowc: 3,
        raise: 1, _set_purecall_handler: 1, _set_sbh_threshold: 1, _j1: 2, _malloc_crt: 1,
    };
    for (const [name, count] of Object.entries(slots)) {
        const api = msvcrtModule.functions.find((f) => f.name === name)!;
        const size = api.params.reduce((sum, p) => sum + (p.type === "f64" ? 2 : 1), 0);
        expect({ name, size, convention: api.callingConvention, handler: typeof crt.exports[name] })
            .toEqual({ name, size: count, convention: "cdecl", handler: "function" });
    }
});
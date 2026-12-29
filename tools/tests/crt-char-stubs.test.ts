/**
 * The per-character CRT calls answered in guest code (crt-char-stubs.ts), EXECUTED as translated
 * x86. Every answer is compared with an expectation written out here and with the handler the
 * stub stands in for, so that the two cannot drift apart or be wrong together.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { msvcrtModule } from "../../src/worker/api/msvcrt.api";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { System } from "../../src/worker/core/system";
import { CRT_CHAR_STUB_EXPORTS, writeCrtCharStubs, type CrtCharStubs } from "../../src/worker/modules/crt-char-stubs";
import { Msvcrt } from "../../src/worker/modules/msvcrt";
import { WwtCpu } from "../../src/worker/wwt/cpu";
import { installWwtHypercall } from "../../src/worker/wwt/hypercall";
import { BottleShipMachine } from "../../src/worker/wwt/machine";
import { WwtCompiler } from "../../src/worker/wwt/translator";
import { preserveMemBinding } from "./helpers/scoped-process-state";
import { runGuest } from "./helpers/run-guest";

preserveMemBinding();

const asset = (path: string) => Bun.file(new URL(`../../public/${path}`, import.meta.url)).arrayBuffer();
const RAM = 4 << 20, STACK = 0x40000, DONE = 0x21000, STUBS = 0x20000, TEXT = 0x50000, SET = 0x70000;
const SAVED = [0x0b0b0b0b, 0x0e0e0e0e, 0x51515151, 0x71717171];

let machine: BottleShipMachine, cpu: WwtCpu, mem: Uint8Array, stubs: CrtCharStubs, traps = 0, answer = -1;
let crt: Msvcrt & { exports: Record<string, (ctx: unknown, mem: Uint8Array, args: number[]) => number> };
const system = System.getInstance() as unknown as { process: unknown };
const savedProcess = system.process;

beforeAll(async () => {
    machine = new BottleShipMachine(await WwtCompiler.fromBytes(await asset("wwt-provider/wwt_abi11.wasm"), "fast"), RAM);
    await machine.init();
    const state = machine.nativeAlloc(4096, 4096);
    const hypercall = await installWwtHypercall(machine, RAM, state, {
        hypercall: await asset("wwt-hypercall.wasm"), d3d9Arena: await asset("wwt-d3d9-arena.wasm"),
    });
    cpu = new WwtCpu(machine, RAM, hypercall, state);
    mem = cpu.mem8 as Uint8Array;
    Mem.bind(() => mem);
    system.process = null;
    crt = new Msvcrt() as never;
    (crt as unknown as { registerDataExports: unknown }).registerDataExports = () => undefined;
    let heap = 0x100000;
    crt.initialize({
        environment: new Map(), v86: { mem8: mem, cpu: {} }, getCurrentMemory: () => mem,
        memory: { alloc: (size: number) => { const at = heap; heap += (size + 15) & ~15; return at; }, free: () => undefined },
    } as never);
    stubs = writeCrtCharStubs({ alloc: () => STUBS }, () => mem, crt.getCharStubAddresses());
    mem.set([0xba, 0x34, 0x12, 0, 0, 0xef], DONE);          // mov edx,0x1234 ; out dx,eax
    cpu.io.register_write(0xb077, null, undefined, undefined, () => { traps++; });
    cpu.io.register_write(0x1234, null, undefined, undefined, (v: number) => { answer = v >>> 0; cpu.requestYield(); });
    cpu.enterProtectedMode({ eip: DONE, esp: STACK, gdtBase: 0, idtBase: 0 });
});
afterAll(() => { machine.dispose(); system.process = savedProcess; });

/** A cdecl call of the export's stub. Returns EAX; the stack and the callee-saved registers must come back. */
function stub(name: string, ...args: number[]): number {
    const view = new DataView(mem.buffer, mem.byteOffset), esp = STACK - 4 - args.length * 4;
    view.setUint32(esp, DONE, true);
    args.forEach((value, i) => view.setUint32(esp + 4 + i * 4, value >>> 0, true));
    answer = -1;
    cpu.reg32.set([0xdead, 0x0c0c0c0c, 0x0d0d0d0d, SAVED[0]!, esp, SAVED[1]!, SAVED[2]!, SAVED[3]!]);
    cpu.instruction_pointer[0] = stubs[CRT_CHAR_STUB_EXPORTS.get(name)!];
    runGuest(cpu, () => answer >= 0);
    expect(cpu.reg32[4]! >>> 0).toBe(esp + 4);
    expect([3, 5, 6, 7].map((r) => cpu.reg32[r]! >>> 0)).toEqual(SAVED);
    return answer;
}
const handler = (name: string, ...args: number[]) => crt.exports[name]!(null, mem, args) >>> 0;
const put = (at: number, bytes: string) => { for (let i = 0; i < bytes.length; i++) mem[at + i] = bytes.charCodeAt(i); mem[at + bytes.length] = 0; return at; };

const range = (from: string, to: string) => (c: number) => c >= from.charCodeAt(0) && c <= to.charCodeAt(0);
const upper = range("A", "Z"), lower = range("a", "z"), digit = range("0", "9"), printing = range(" ", "~");
const alpha = (c: number) => upper(c) || lower(c);
/** The classes of the "C" locale, written from the standard rather than from the table. */
const CLASSES: Record<string, (c: number) => boolean> = {
    isupper: upper, islower: lower, isdigit: digit, isalpha: alpha,
    isalnum: (c) => alpha(c) || digit(c),
    isxdigit: (c) => digit(c) || range("a", "f")(c) || range("A", "F")(c),
    isspace: (c) => c === 32 || (c >= 9 && c <= 13),
    iscntrl: (c) => c < 32 || c === 127,
    isprint: printing,
    isgraph: (c) => printing(c) && c !== 32,
    ispunct: (c) => printing(c) && c !== 32 && !alpha(c) && !digit(c),
};

describe("CRT character stubs", () => {
    for (const [name, member] of Object.entries(CLASSES)) {
        test(`${name} classifies every byte and EOF, and returns the bits of the CRT's table`, () => {
            const table = crt.getCharStubAddresses().ctypeTable;
            for (let c = -1; c < 256; c++) {
                const got = stub(name, c);
                expect([c, got !== 0]).toEqual([c, c >= 0 && member(c)]);
                expect([c, got]).toEqual([c, handler(name, c)]);
                if (c >= 0) expect(got & ~Mem.readUint16(table + c * 2)!).toBe(0);
            }
        });
    }

    test("_errno and __doserrno name the two cells of the CRT", () => {
        const { errno, dosErrno } = crt.getCharStubAddresses();
        expect(errno).not.toBe(dosErrno);
        expect([stub("_errno"), stub("__doserrno")]).toEqual([errno, dosErrno]);
        expect([handler("_errno"), handler("__doserrno")]).toEqual([errno, dosErrno]);
    });

    test("abs and labs", () => {
        for (const [value, want] of [[0, 0], [7, 7], [-7, 7], [0x7fffffff, 0x7fffffff], [-0x7fffffff, 0x7fffffff], [-0x80000000, 0x80000000]] as const) {
            for (const name of ["abs", "labs"]) expect([name, value, stub(name, value)]).toEqual([name, value, want]);
            expect(handler("abs", value)).toBe(want);
        }
    });

    test("_setjmp3 fills the buffer that the handler does, and longjmp makes it return again", () => {
        const view = new DataView(mem.buffer, mem.byteOffset);
        const TEB = 0x60000, FRAME = STACK + 0x40, INNER = STACK - 0x200, own = 0x61000, theirs = 0x61100;
        const esp = STACK - 12;
        cpu.segment_offsets[4] = TEB;
        view.setUint32(TEB, FRAME, true);
        expect(stub("_setjmp3", own, 0)).toBe(0);
        cpu.reg32.set([0, 0, 0, SAVED[0]!, esp, SAVED[1]!, SAVED[2]!, SAVED[3]!]);
        const calling = crt as unknown as { process: { v86: unknown } }, { v86 } = calling.process;
        calling.process.v86 = { cpu };
        try {
            expect(handler("_setjmp3", theirs, 0)).toBe(0);
            expect(mem.slice(own, own + 64)).toEqual(mem.slice(theirs, theirs + 64));
            expect(view.getUint32(own + 24, true)).toBe(FRAME);
            expect(stub("_setjmp3", 0, 0)).toBe(0xffffffff);

            for (const [value, seen] of [[5, 5], [0, 1]] as const) {
                view.setUint32(TEB, INNER, true);
                cpu.reg32.fill(0x77777777);
                expect(crt.exports.longjmp!(null, mem, [own, value]) as unknown).toEqual({ value: seen, skipStackCheck: true });
                expect(cpu.instruction_pointer[0]! >>> 0).toBe(DONE);
                expect(cpu.reg32[4]! >>> 0).toBe(esp + 4);
                expect([3, 5, 6, 7].map((r) => cpu.reg32[r]! >>> 0)).toEqual(SAVED);
                expect(view.getUint32(TEB, true)).toBe(FRAME);
            }
        } finally {
            calling.process.v86 = v86;
        }
    });

    const spans: Array<[text: string, set: string, spn: number, cspn: number]> = [
        ["", "", 0, 0], ["", "abc", 0, 0], ["abc", "", 0, 3],
        ["  \t12,5", " \t", 3, 0], ["12.50,7", "0123456789.", 5, 0], ["name=value", "=", 0, 4],
        ["aaaa", "a", 4, 0], ["xyz", "abc", 0, 3], ["\x01\x1f\x20\x3f\x40\x7f", "\x7f\x40\x3f\x20\x1f\x01", 6, 0],
        ["\x80\xc0\xff!", "\xff\x80\xc0", 3, 0], ["abc\xff", "\xff", 0, 3],
    ];
    test("strspn, strcspn and strpbrk over sets in every part of the bit map", () => {
        for (const [text, set, spn, cspn] of spans) {
            put(TEXT, text); put(SET, set);
            const at = cspn < text.length ? TEXT + cspn : 0, id = JSON.stringify([text, set]);
            expect([id, stub("strspn", TEXT, SET), stub("strcspn", TEXT, SET), stub("strpbrk", TEXT, SET)]).toEqual([id, spn, cspn, at]);
            expect([id, handler("strspn", TEXT, SET), handler("strcspn", TEXT, SET), handler("strpbrk", TEXT, SET)]).toEqual([id, spn, cspn, at]);
        }
    });

    test("random texts agree with the handlers", () => {
        let seed = 12345;
        const next = (n: number) => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 8) % n; };
        for (let i = 0; i < 300; i++) {
            const letters = 2 + next(6), bytes = (n: number) => Array.from({ length: n }, () => String.fromCharCode(1 + (next(letters) * 37) % 255)).join("");
            put(TEXT, bytes(next(40))); put(SET, bytes(next(5)));
            for (const name of ["strspn", "strcspn", "strpbrk"]) expect([i, name, stub(name, TEXT, SET)]).toEqual([i, name, handler(name, TEXT, SET)]);
        }
    });

    test("a null pointer gives 0, as the handlers do", () => {
        put(TEXT, "a");
        for (const name of ["strspn", "strcspn", "strpbrk"]) {
            for (const args of [[0, TEXT], [TEXT, 0], [0, 0]]) expect([name, stub(name, ...args), handler(name, ...args)]).toEqual([name, 0, 0]);
        }
    });

    test("every name is an export the loader can bind", () => {
        const exported = new Set(msvcrtModule.functions.map((f) => f.name));
        for (const name of CRT_CHAR_STUB_EXPORTS.keys()) expect([name, exported.has(name)]).toEqual([name, true]);
    });

    test("no call left guest code", () => { expect(traps).toBe(0); });

    test("the emission stays inside its region", () => {
        const small = new Uint8Array(0x1000).fill(0xa5);
        expect(() => writeCrtCharStubs({ alloc: () => 0x100 }, () => small, { ctypeTable: 0x800, errno: 0x900, dosErrno: 0x904 }, 128)).toThrow(/emit past/);
        expect(small.subarray(0x180).every((b) => b === 0xa5)).toBe(true);
    });
});

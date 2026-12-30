/** Code that an AMD64 program has made or changed itself. */
import { describe, expect, spyOn, test } from "bun:test";
import { WwtCompiler } from "../../src/worker/wwt/translator";
import type { Win64Handler } from "../../src/worker/wwt/win64/abi";
import { Win64Handles } from "../../src/worker/wwt/win64/handles";
import { hasMemory64, Win64Machine } from "../../src/worker/wwt/win64/machine";
import { WRITE } from "../../src/worker/wwt/win64/memory";
import { installWin64Memory } from "../../src/worker/wwt/win64/pages";
import { Win64Threads } from "../../src/worker/wwt/win64/threads";
import { DIR, OPT, RELOC, TABLE, TEXT, fixture } from "./fixtures/amd64-pe";

const compiler = await WwtCompiler.fromBytes(await Bun.file("public/wwt-provider/wwt_abi11.wasm").arrayBuffer(), "fast");
const BASE = 0x400000, CODE = BASE + 0x1000, OTHER = BASE + 0x4000, PAGE = 0x1000;
const COMMIT = 0x1000, RESERVE = 0x2000, RELEASE = 0x8000, READWRITE = 4, EXECUTE_READ = 0x20, EXECUTE_READWRITE = 0x40;

const int32 = (value: number) => [...new Uint8Array(new Int32Array([value]).buffer)];
/** mov eax, value ; ret */
const answer = (value: number) => [0xb8, ...int32(value), 0xc3];
/** Calls the function in rcx, puts edx where its value is and calls it again. */
const PATCHER = [
    0x53, 0x56, 0x48, 0x83, 0xec, 0x28, 0x48, 0x89, 0xcb, 0x89, 0xd6, // push rbx ; push rsi ; sub rsp,40 ; mov rbx,rcx ; mov esi,edx
    0xff, 0xd3, 0x89, 0x73, 0x01, 0xff, 0xd3, // call rbx ; mov [rbx+1],esi ; call rbx
    0x48, 0x83, 0xc4, 0x28, 0x5e, 0x5b, 0xc3,
];

describe.each(hasMemory64() ? [false, true] : [false])("AMD64 code of the program itself, memory64 %s", memory64 => {
    /** `main` is at 0x10 of the first code page, `others` where they say, and a function that gives 1 is alone in the other page. */
    function program(main: number[], others: Record<number, number[]> = {}, { writable = false, onCall = (() => 0) as Win64Handler } = {}) {
        const machine = new Win64Machine(compiler, { guestMiB: 8, nativeMiB: 8, memory64 }), { memory, imports } = machine;
        const threads = new Win64Threads(machine, new Win64Handles(), () => {});
        installWin64Memory(machine, threads.guest);
        imports.define("d3d11.dll", 0xf00d, () => 0);
        imports.define("d3d11.dll", "D3D11CreateDevice", onCall);
        const image = fixture();
        image.u64(OPT + 24, BigInt(BASE));
        image.u64(OPT + 72, 0x100000n);
        image.u64(DIR + 40, 0n);
        image.u32(TABLE + 8, 0x200);
        image.u32(TABLE + 80 + 8, 0x200);
        image.u32(TABLE + 80 + 36, 0x60000020);
        image.file.set(answer(1), RELOC);
        if (writable) for (const section of [0, 2]) image.u32(TABLE + 40 * section + 36, 0xe0000020);
        image.file.set(main, TEXT + 0x10);
        for (const [at, bytes] of Object.entries(others)) image.file.set(bytes, TEXT + Number(at));
        machine.load(image.file);
        const call = (name: string, ...args: number[]): number => {
            const { call } = machine, rsp = call.rsp;
            call.enter(machine.stop, rsp - 0x400n, args.map(arg => BigInt.asUintN(64, BigInt(arg))));
            expect(imports.dispatch(call, imports.resolve("kernel32.dll", name)!)).toBe(machine.stop);
            call.setReg(4, rsp);
            return Number(call.reg(0));
        };
        const old = Number(memory.allocate(4));
        return {
            machine, memory, call,
            alloc: (size: number, protection = EXECUTE_READWRITE, address = 0) => call("VirtualAlloc", address, size, RESERVE | COMMIT, protection),
            protect(address: number, protection: number): number {
                expect(call("VirtualProtect", address, 1, protection, old)).toBe(1);
                return memory.u32(old);
            },
            /** As a function of ours writes it. */
            put: (address: number, ...bytes: number[]) => memory.bytes(address, bytes.length, WRITE).set(bytes),
            run: (address: number, ...args: number[]) => Number(machine.invoke(args.map(BigInt), BigInt(address))),
        };
    }

    test("code in memory from VirtualAlloc runs as it is now", () => {
        const { machine, alloc, call, put, run } = program(PATCHER, { 0x60: [0xff, 0xe1] }), code = alloc(PAGE);
        put(code, ...answer(1));
        put(code + 0x100, ...answer(2));
        expect([run(code), run(code + 0x100), run(code), machine.stats.misses]).toEqual([1, 2, 1, 2]);
        put(code, ...answer(3));
        expect([run(code), run(code + 0x100)]).toEqual([3, 2]);
        // The program changes it, once from outside and once between two calls.
        expect([run(CODE + 0x10, code, 4), run(code), run(CODE + 0x10, code, 5), run(code)]).toEqual([4, 4, 5, 5]);

        expect(call("VirtualFree", code, 0, RELEASE)).toBe(1);
        expect(() => run(code)).toThrow(/access violation/i);
        // jmp rcx
        expect(() => run(CODE + 0x60, code)).toThrow(/access violation/i);
        expect(alloc(PAGE, EXECUTE_READWRITE, code)).toBe(code);
        put(code, ...answer(6));
        expect(run(code)).toBe(6);
    });

    test("only executable pages run, and unchanged code is translated once", () => {
        const { alloc, protect, put, run } = program(PATCHER), code = alloc(PAGE, READWRITE), translate = spyOn(compiler, "translateX64");
        try {
            put(code, ...answer(1));
            expect(() => run(CODE + 0x10, code, 0)).toThrow(/access violation/i);
            for (let i = 0; i < 3; ++i) {
                expect([protect(code, EXECUTE_READ), run(code)]).toEqual([READWRITE, 1]);
                expect(protect(code, READWRITE)).toBe(EXECUTE_READ);
                expect(() => run(code)).toThrow(/access violation/i);
            }
            expect(translate).toHaveBeenCalledTimes(1);
            put(code, ...answer(2));
            protect(code, EXECUTE_READ);
            expect(run(code)).toBe(2);
        } finally {
            translate.mockRestore();
        }
    });

    test("an instruction may end in the next page, and either part may change", () => {
        const { alloc, put, run } = program(PATCHER), code = alloc(2 * PAGE), end = code + PAGE;
        // mov eax,1 ; add eax,imm32 with three bytes in the next page ; ret
        put(end - 8, 0xb8, ...int32(1), 0x05, ...int32(0x01000002), 0xc3);
        put(end - 0x200, ...new Array(0x200 - 8).fill(0x90));
        put(code, 0xe9, ...int32(PAGE - 8 - 5)); // jmp to it
        for (const from of [end - 8, end - 0x200, code]) {
            put(end + 1, 1);
            put(end - 7, 1);
            expect([from, run(from)]).toEqual([from, 0x01000003]);
            put(end + 1, 2);
            expect([from, run(from)]).toEqual([from, 0x02000003]);
            put(end - 7, 5);
            expect([from, run(from)]).toEqual([from, 0x02000007]);
        }
    });

    test("an instruction after a call may end in the next page", () => {
        const { alloc, put, run } = program(PATCHER), code = alloc(2 * PAGE), end = code + PAGE;
        put(code + 0x100, ...answer(1));
        // sub rsp,40 ; call that ; add eax,imm32 with two bytes in the next page ; add rsp,40 ; ret
        put(end - 0x20, ...new Array(0x20).fill(0x90));
        put(end - 0x20, 0x48, 0x83, 0xec, 0x28);
        put(end - 8, 0xe8, ...int32(0x103 - PAGE), 0x05, ...int32(0x01000002), 0x48, 0x83, 0xc4, 0x28, 0xc3);
        expect([run(end - 0x20), run(end - 0x20)]).toEqual([0x01000003, 0x01000003]);
        put(end + 1, 2);
        expect(run(end - 0x20)).toBe(0x02000003);
    });

    test("a function calls into another page of new code", () => {
        const { alloc, put, run } = program(PATCHER), code = alloc(2 * PAGE);
        // sub rsp,40 ; call the next page ; add rsp,40 ; inc eax ; ret
        put(code, 0x48, 0x83, 0xec, 0x28, 0xe8, ...int32(PAGE - 9), 0x48, 0x83, 0xc4, 0x28, 0xff, 0xc0, 0xc3);
        put(code + PAGE, ...answer(10));
        expect(run(code)).toBe(11);
        put(code + PAGE, ...answer(20));
        expect(run(code)).toBe(21);
    });

    /** sub rsp,40 ; call the other page ; call the import ; call the other page ; add rsp,40 ; ret */
    const TWICE = [0x48, 0x83, 0xec, 0x28, 0xe8, ...int32(0x4000 - 0x1019), 0xff, 0x15, ...int32(0x3060 - 0x101f), 0xe8, ...int32(0x4000 - 0x1024), 0x48, 0x83, 0xc4, 0x28, 0xc3];

    test("a function of the image can be patched", () => {
        const { machine, call, protect, put, run } = program(TWICE);
        expect([run(CODE + 0x10), machine.stats.misses]).toEqual([1, 0]);
        expect(() => put(OTHER, ...answer(2))).toThrow(/access violation/i);
        expect(protect(OTHER, EXECUTE_READWRITE)).toBe(EXECUTE_READ);
        put(OTHER, ...answer(2));
        expect(protect(OTHER, EXECUTE_READ)).toBe(EXECUTE_READWRITE);
        expect(call("FlushInstructionCache", -1, OTHER, 0x100)).toBe(1);
        expect([run(CODE + 0x10), run(OTHER)]).toEqual([2, 2]);
    });

    test("a function that is patched while the image runs has its new code at the next call", () => {
        const { machine } = program(TWICE, {}, { onCall: () => {
            machine.memory.commit(OTHER, PAGE, EXECUTE_READWRITE);
            machine.memory.bytes(OTHER, 6, WRITE).set(answer(7));
            return 0;
        } });
        expect(machine.runSlice()).toEqual({ kind: "preempt" });
        expect(machine.runSlice()).toEqual({ kind: "exit", exitCode: 7 });
    });

    test("an image with writable code may change itself", () => {
        // sub rsp,40 ; call the other page ; lea rcx,[it] ; mov edx,9 ; call the patcher ; call the other page ; add rsp,40 ; ret
        const main = [0x48, 0x83, 0xec, 0x28, 0xe8, ...int32(0x4000 - 0x1019), 0x48, 0x8d, 0x0d, ...int32(0x4000 - 0x1020), 0xba, ...int32(9),
            0xe8, ...int32(0x1080 - 0x102a), 0xe8, ...int32(0x4000 - 0x102f), 0x48, 0x83, 0xc4, 0x28, 0xc3];
        const { memory, run } = program(main, { 0x80: PATCHER }, { writable: true });
        expect([run(OTHER), run(CODE + 0x10), run(OTHER), memory.protectionAt(OTHER)]).toEqual([1, 9, 9, EXECUTE_READWRITE]);
    });
});

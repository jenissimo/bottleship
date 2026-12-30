import { describe, expect, test } from "bun:test";
import { BottleShipMachine } from "../../src/worker/wwt/machine";
import { HotCode } from "../../src/worker/wwt/hot-code";
import { resolveWwtMode } from "../../src/worker/wwt/mode";
import { WwtCompiler, WwtTranslationStackOverflow } from "../../src/worker/wwt/translator";
import { WwtWallClock } from "../../src/worker/wwt/wall-clock";
import { WwtCpu } from "../../src/worker/wwt/cpu";
import { installWwtHypercall } from "../../src/worker/wwt/hypercall";
import { PictureBellRope } from "../../src/worker/render/split/picture-bell";
import { GUEST_CPU_SIGNATURE, guestProcessorCount } from "../../src/worker/core/guest-cpu-identity";
import { runGuest } from "./helpers/run-guest";

const GUEST_LIMIT = 4 << 20;
const PARK = 0x20000;
const STACK = 0x18000;

async function fastMachine() {
    const file = Bun.file(new URL("../../public/wwt-provider/wwt_abi11.wasm", import.meta.url));
    const compiler = await WwtCompiler.fromBytes(await file.arrayBuffer(), "fast");
    expect(compiler.abi.version).toBe(11);
    const machine = new BottleShipMachine(compiler, GUEST_LIMIT, 0x40000, 0);
    await machine.init();
    return { compiler, machine };
}

describe("WWT execution mode", () => {
    test("uses fast unless a manifest or explicit compatibility option asks for protected", () => {
        expect(resolveWwtMode(undefined, undefined)).toBe("fast");
        expect(resolveWwtMode(undefined, "protected")).toBe("protected");
        expect(resolveWwtMode(undefined, "unknown")).toBe("fast");
        expect(resolveWwtMode("fast", "protected", "paged", "page-local")).toBe("fast");
        expect(resolveWwtMode("protected", "fast")).toBe("protected");
        expect(resolveWwtMode(undefined, "fast", "paged")).toBe("protected");
        expect(resolveWwtMode(undefined, undefined, undefined, "page-local")).toBe("protected");
        expect(resolveWwtMode(undefined, undefined)).toBe("fast");
    });

    test("uses unsigned wall deadlines and rotates the epoch before wrap", () => {
        const memory = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });
        const clock = new WwtWallClock(memory, 4);
        const words = new Uint32Array(memory.buffer);
        Atomics.store(words, 1, 100);
        expect(clock.arm(15.625)).toBe(116);
        Atomics.store(words, 1, 0xfffeffff);
        expect(clock.arm(20)).toBe(0xffff0013);
        Atomics.store(words, 1, 0xffff0000);
        expect(clock.arm(20)).toBeUndefined();
        clock.dispose();
    });
});

describe("fast ABI11 in the BottleShip runtime", () => {
    test("copies full-width integers through FILD, FXCH and FISTP", async () => {
        const { compiler, machine } = await fastMachine();
        try {
            const cpu = machine.newCpu();
            const { GPR, PREEMPT_AT, FPU_TOP, FPU_TAG } = machine.abi.cpu;
            const bytes = new Uint8Array(machine.memory.buffer);
            const view = new DataView(bytes.buffer);
            const source = STACK + 0x100;
            const target = STACK + 0x200;
            const code = Uint8Array.of(
                0xdf, 0x2e,                         // fild qword [esi]
                0xdf, 0x6e, 0x08,                   // fild qword [esi+8]
                0xd9, 0xc9,                         // fxch st(1)
                0x26, 0xdf, 0x3f,                   // fistp qword es:[edi]
                0x26, 0xdf, 0x7f, 0x08,             // fistp qword es:[edi+8]
                0xc3,
            );
            bytes.set(code, PARK);
            view.setBigInt64(source, 0x7fff_ffff_ffff_ffffn, true);
            view.setBigInt64(source + 8, -0x1234_5678_9abc_defn, true);
            view.setUint32(cpu + GPR + 4 * 4, STACK, true);
            view.setUint32(cpu + GPR + 6 * 4, source, true);
            view.setUint32(cpu + GPR + 7 * 4, target, true);
            view.setUint32(STACK, machine.stopAddress, true);
            view.setUint32(cpu + PREEMPT_AT, 1000, true);
            machine.loadModuleSync(compiler.translate(code, PARK, [], GUEST_LIMIT, false, 1), "x87-copy");
            expect(machine.run(cpu, PARK)).toBe(machine.stopAddress);
            expect(view.getBigInt64(target, true)).toBe(view.getBigInt64(source, true));
            expect(view.getBigInt64(target + 8, true)).toBe(view.getBigInt64(source + 8, true));
            expect(view.getUint32(cpu + FPU_TOP, true)).toBe(0);
            expect(view.getUint8(cpu + FPU_TAG)).toBe(0);
        } finally { machine.dispose(); }
    });

    for (const stackSelector of [0x10, 0x2b]) {
        test(`flat DS/ES selector 0x10 follows the active stack selector 0x${stackSelector.toString(16)}`, async () => {
            const { compiler, machine } = await fastMachine();
            try {
                const cpu = machine.newCpu();
                const { GPR, PREEMPT_AT, SEG_SEL } = machine.abi.cpu;
                const bytes = new Uint8Array(machine.memory.buffer);
                const view = new DataView(bytes.buffer);
                // mov ds,[ebp+0x14]; mov es,[ebp+0xc]; mov eax,42; ret
                const code = Uint8Array.of(0x66, 0x8e, 0x5d, 0x14, 0x66, 0x8e, 0x45, 0x0c, 0xb8, 42, 0, 0, 0, 0xc3);
                bytes.set(code, PARK);
                machine.loadModuleSync(compiler.translate(code, PARK, [], GUEST_LIMIT, false, 1), "segment-load");
                view.setUint32(cpu + GPR + 4 * 4, STACK, true);
                view.setUint32(cpu + GPR + 5 * 4, STACK, true);
                view.setUint32(STACK, machine.stopAddress, true);
                view.setUint16(STACK + 0x0c, 0x10, true);
                view.setUint16(STACK + 0x14, 0x10, true);
                view.setUint16(cpu + SEG_SEL + 2 * 2, stackSelector, true);
                view.setUint16(cpu + SEG_SEL, 0x2b, true);
                view.setUint16(cpu + SEG_SEL + 3 * 2, 0x2b, true);
                view.setUint32(cpu + PREEMPT_AT, 1000, true);
                const faults: { code: number; eip: number }[] = [];
                machine.onFault = (_cpu, code, eip) => {
                    faults.push({ code, eip });
                    return machine.stopAddress;
                };
                expect(machine.run(cpu, PARK)).toBe(machine.stopAddress);
                if (stackSelector === 0x10) {
                    expect(faults).toEqual([]);
                    expect(view.getUint16(cpu + SEG_SEL + 3 * 2, true)).toBe(0x10);
                    expect(view.getUint16(cpu + SEG_SEL, true)).toBe(0x10);
                    expect(view.getUint32(cpu + GPR, true)).toBe(42);
                } else {
                    expect(faults).toEqual([{ code: machine.abi.fault.GENERAL_PROTECTION, eip: PARK }]);
                    expect(view.getUint16(cpu + SEG_SEL + 3 * 2, true)).toBe(0x2b);
                    expect(view.getUint16(cpu + SEG_SEL, true)).toBe(0x2b);
                }
            } finally { machine.dispose(); }
        });
    }

    for (const opt of [0, 1]) {
        test(`an OSR loop at opt ${opt} yields with the live state and resumes at its header`, async () => {
            const { compiler, machine } = await fastMachine();
            try {
                const cpu = machine.newCpu();
                const { GPR, PREEMPT_AT, RESUME } = machine.abi.cpu;
                const bytes = new Uint8Array(machine.memory.buffer);
                const words = new Uint32Array(bytes.buffer);
                // mov ecx,112; dec ecx; jnz back to dec; ret. The finite count
                // lets a compiler missing its deadline poll fail without hanging.
                const code = Uint8Array.of(0xb9, 112, 0, 0, 0, 0x49, 0x75, 0xfd, 0xc3);
                bytes.set(code, PARK);
                machine.codeEnd = () => PARK + code.length;
                machine.loadModuleSync(compiler.translate(code, PARK, [], GUEST_LIMIT, false, opt), "countdown");
                words[(cpu + GPR + 16) >>> 2] = STACK;
                words[STACK >>> 2] = machine.stopAddress;
                words[machine.tickAddr >>> 2] = 100;
                words[(cpu + PREEMPT_AT) >>> 2] = 99;
                let resume = 0;
                machine.onPreempt = (_cpu, pc) => { resume = pc; return true; };
                expect(machine.run(cpu, PARK)).toBe(machine.yieldAddress);
                expect(resume).toBe(PARK + 5);
                expect(words[(cpu + GPR + 4) >>> 2]).toBe(111);
                expect(words[(cpu + GPR + 16) >>> 2]).toBe(STACK);
                expect(words[(cpu + RESUME) >>> 2]).toBe(0);
                words[(cpu + PREEMPT_AT) >>> 2] = 101;
                expect(machine.run(cpu, resume)).toBe(machine.stopAddress);
                expect(words[(cpu + GPR + 4) >>> 2]).toBe(0);
                expect(words[(cpu + GPR + 16) >>> 2]).toBe(STACK + 4);
            } finally { machine.dispose(); }
        });

        test(`an entry loop at opt ${opt} still yields when OSR relocates its header`, async () => {
            const { compiler, machine } = await fastMachine();
            try {
                const cpu = machine.newCpu();
                const { GPR, PREEMPT_AT, RESUME } = machine.abi.cpu;
                const bytes = new Uint8Array(machine.memory.buffer);
                const words = new Uint32Array(bytes.buffer);
                // Two successive countdowns. OSR applies to the second loop
                // and moves the original entry, which is itself a loop header.
                const code = Uint8Array.of(0x48, 0x75, 0xfd, 0x49, 0x75, 0xfd, 0xc3);
                bytes.set(code, PARK);
                machine.codeEnd = () => PARK + code.length;
                machine.loadModuleSync(compiler.translate(code, PARK, [], GUEST_LIMIT, false, opt), "entry-loop");
                words[(cpu + GPR) >>> 2] = 112;
                words[(cpu + GPR + 4) >>> 2] = 83;
                words[(cpu + GPR + 16) >>> 2] = STACK;
                words[STACK >>> 2] = machine.stopAddress;
                words[machine.tickAddr >>> 2] = 100;
                words[(cpu + PREEMPT_AT) >>> 2] = 99;
                let resume = 0;
                machine.onPreempt = (_cpu, pc) => { resume = pc; return true; };
                expect(machine.run(cpu, PARK)).toBe(machine.yieldAddress);
                expect(resume).toBe(PARK);
                // A short loop looks at the deadline every 64 rounds.
                expect(words[(cpu + GPR) >>> 2]).toBeGreaterThan(0);
                expect(words[(cpu + GPR) >>> 2]).toBeLessThan(112);
                expect(words[(cpu + GPR + 4) >>> 2]).toBe(83);
                expect(words[(cpu + RESUME) >>> 2]).toBe(0);
                words[(cpu + PREEMPT_AT) >>> 2] = 101;
                expect(machine.run(cpu, resume)).toBe(machine.stopAddress);
                expect(words[(cpu + GPR) >>> 2]).toBe(0);
                expect(words[(cpu + GPR + 4) >>> 2]).toBe(0);
                expect(words[(cpu + GPR + 16) >>> 2]).toBe(STACK + 4);
            } finally { machine.dispose(); }
        });

        test(`a backward jump to another demand module at opt ${opt} polls the scheduler`, async () => {
            const { compiler, machine } = await fastMachine();
            try {
                const cpu = machine.newCpu();
                const { GPR, PREEMPT_AT } = machine.abi.cpu;
                const words = new Uint32Array(machine.memory.buffer);
                const bytes = new Uint8Array(words.buffer);
                const later = PARK + 0x20;
                const target = Uint8Array.of(0xc3);
                const source = Uint8Array.of(0x40, 0xeb, 0xdd); // inc eax; jmp PARK
                bytes.set(target, PARK);
                bytes.set(source, later);
                machine.loadModuleSync(compiler.translate(target, PARK, [], GUEST_LIMIT, false, opt), "target");
                machine.loadModuleSync(compiler.translate(source, later, [], GUEST_LIMIT, false, opt), "source");
                words[(cpu + GPR) >>> 2] = 10;
                words[(cpu + GPR + 16) >>> 2] = STACK;
                words[STACK >>> 2] = machine.stopAddress;
                words[machine.tickAddr >>> 2] = 100;
                words[(cpu + PREEMPT_AT) >>> 2] = 99;
                let resume = 0;
                machine.onPreempt = (_cpu, pc) => { resume = pc; return true; };
                expect(machine.run(cpu, later)).toBe(machine.yieldAddress);
                expect(resume).toBe(PARK);
                expect(words[(cpu + GPR) >>> 2]).toBe(11);
                expect(words[(cpu + GPR + 16) >>> 2]).toBe(STACK);
                words[(cpu + PREEMPT_AT) >>> 2] = 101;
                expect(machine.run(cpu, resume)).toBe(machine.stopAddress);
                expect(words[(cpu + GPR + 16) >>> 2]).toBe(STACK + 4);
            } finally { machine.dispose(); }
        });
    }

    test("yields at the scheduler's park without an ownership check and redispatches changed code", async () => {
        const { compiler, machine } = await fastMachine();
        try {
            const cpu = machine.newCpu();
            const { GPR, PREEMPT_AT } = machine.abi.cpu;
            const bytes = new Uint8Array(machine.memory.buffer);
            const state = new DataView(bytes.buffer);
            const write = (address: number, value: number) => state.setUint32(address, value, true);
            const instruction = Uint8Array.of(0xeb, 0xfe);
            bytes.set(instruction, PARK);
            machine.loadModuleSync(compiler.translate(instruction, PARK, [], GUEST_LIMIT), "park");
            const observed: Array<[number, number]> = [];
            const release = machine.setParkExit(PARK,
                (slot, pc) => observed.push([pc, state.getUint32(slot + GPR, true)]));
            write(cpu + GPR, 0x12345678);
            write(cpu + PREEMPT_AT, 0xffffffff);
            expect(machine.run(cpu, PARK)).toBe(machine.yieldAddress);
            expect(observed).toEqual([[PARK, 0x12345678]]);
            write(cpu + GPR, 7);
            expect(machine.run(cpu, PARK)).toBe(machine.yieldAddress);
            expect(observed).toEqual([[PARK, 0x12345678], [PARK, 7]]);
            const finished = Uint8Array.of(0xb8, 0x2a, 0, 0, 0, 0xc3); // mov eax,42; ret
            machine.codeEnd = () => PARK + finished.length;
            bytes.set(finished, PARK);
            write(cpu + GPR + 16, STACK);
            write(STACK, machine.stopAddress);
            expect(machine.run(cpu, PARK)).toBe(machine.stopAddress);
            expect(state.getUint32(cpu + GPR, true)).toBe(42);
            expect(observed).toHaveLength(2);
            release();
        } finally {
            machine.dispose();
        }
    });

    test("an oversized demand CFG retries with bounded input and preserves installed entries", async () => {
        const { compiler, machine } = await fastMachine();
        machine.canWriteCode = () => false;
        try {
            const cpu = machine.newCpu();
            const { GPR, PREEMPT_AT } = machine.abi.cpu;
            const bytes = new Uint8Array(machine.memory.buffer);
            const state = new DataView(bytes.buffer);
            const near = PARK + 12;
            const far = PARK + 0x1040;
            const known = [near, far];
            for (const pc of known) {
                bytes[pc] = 0xc3; // ret
                machine.loadModuleSync(compiler.translate(bytes.subarray(pc, pc + 1), pc, [], GUEST_LIMIT), "known");
            }
            const slots = known.map(pc => machine.lookup(pc));
            const attempts: Array<{ length: number; knownEntries: number[] }> = [];
            const translate = compiler.translate.bind(compiler);
            compiler.translate = (source, address, knownEntries, ...args) => {
                attempts.push({ length: source.length, knownEntries });
                if (source.length > 15) throw new WwtTranslationStackOverflow("Maximum call stack size exceeded");
                return translate(source, address, knownEntries, ...args);
            };
            machine.codeEnd = () => PARK + 0x2000;
            bytes.set([0xb8, 42, 0, 0, 0, 0xc3], PARK); // mov eax,42; ret
            state.setUint32(cpu + GPR + 16, STACK, true);
            state.setUint32(cpu + PREEMPT_AT, 0xffffffff, true);
            state.setUint32(STACK, machine.stopAddress, true);

            expect(machine.run(cpu, PARK)).toBe(machine.stopAddress);
            expect(state.getUint32(cpu + GPR, true)).toBe(42);
            expect(attempts).toEqual([
                { length: 0x2000, knownEntries: known },
                { length: 0x1000, knownEntries: [near] },
                { length: 15, knownEntries: [near] },
            ]);
            expect(known.map(pc => machine.lookup(pc))).toEqual(slots);
        } finally {
            machine.dispose();
        }
    });

    test("only installed demand entries contribute to CODE_WRITABLE", async () => {
        const { compiler, machine } = await fastMachine();
        try {
            const writable = PARK + 0x1000;
            const cpu = machine.newCpu();
            const otherCpu = machine.newCpu();
            const { CODE_WRITABLE, GPR, PREEMPT_AT } = machine.abi.cpu;
            const bytes = new Uint8Array(machine.memory.buffer);
            const state = new DataView(bytes.buffer);
            const codeBit = (address: number) => bytes[machine.storeMap + (address >>> 12)] & 1;
            const codeWritable = (slot: number) => state.getUint32(slot + CODE_WRITABLE, true);
            machine.canWriteCode = address => address === writable;
            machine.codeEnd = () => writable + 1;
            bytes[PARK] = bytes[writable] = 0xc3; // ret
            let sourceLength = 0;
            const translate = compiler.translate.bind(compiler);
            compiler.translate = (source, address, ...args) => {
                if (address === PARK) sourceLength = source.length;
                return translate(source, address, ...args);
            };
            const run = (address: number) => {
                state.setUint32(cpu + GPR + 16, STACK, true);
                state.setUint32(cpu + PREEMPT_AT, 0xffffffff, true);
                state.setUint32(STACK, machine.stopAddress, true);
                expect(machine.run(cpu, address)).toBe(machine.stopAddress);
            };

            run(PARK);
            expect(sourceLength).toBe(0x1001);
            expect(machine.lookup(PARK)).toBeGreaterThan(1);
            expect(machine.lookup(writable)).toBe(0);
            expect(codeBit(PARK)).toBe(1);
            expect(codeBit(writable)).toBe(0);
            expect(codeWritable(cpu)).toBe(0);
            expect(codeWritable(otherCpu)).toBe(0);

            run(writable);
            expect(machine.lookup(writable)).toBeGreaterThan(1);
            expect(codeBit(writable)).toBe(1);
            expect(codeWritable(cpu)).toBe(1);
            expect(codeWritable(otherCpu)).toBe(1);
        } finally {
            machine.dispose();
        }
    });

    test("checks a guest out-of-range access at its originating x86 PC", async () => {
        const { compiler, machine } = await fastMachine();
        try {
            const pc = PARK;
            const cpu = machine.newCpu();
            const bytes = Uint8Array.of(0xa1, 0, 0xf0, 0xff, 0xff, 0xc3); // mov eax,[0xfffff000]; ret
            new DataView(machine.memory.buffer).setUint32(cpu + machine.abi.cpu.PREEMPT_AT, 0xffffffff, true);
            machine.loadModuleSync(compiler.translate(bytes, pc, [], GUEST_LIMIT), "bounds");
            const faults: number[][] = [];
            machine.onFault = (_slot, code, eip, address) => {
                faults.push([code, eip, address]);
                return machine.stopAddress;
            };
            expect(machine.run(cpu, pc)).toBe(machine.stopAddress);
            expect(faults).toEqual([[machine.abi.fault.ACCESS_VIOLATION, pc, 0xfffff000]]);
            expect(() => machine.enableMmio()).toThrow("protected WWT");
        } finally {
            machine.dispose();
        }
    });

    async function fastCpu() {
        const { machine } = await fastMachine();
        const cpuStateBase = machine.nativeAlloc(4096, 4096);
        const asset = (file: string) => Bun.file(new URL("../../public/" + file, import.meta.url)).arrayBuffer();
        const hypercall = await installWwtHypercall(machine, GUEST_LIMIT, cpuStateBase,
            { hypercall: await asset("wwt-hypercall.wasm"), d3d9Arena: await asset("wwt-d3d9-arena.wasm") });
        const core = new WwtCpu(machine, GUEST_LIMIT, hypercall, cpuStateBase);
        core.setCodePermissionReader(() => false);
        return { machine, hypercall, core };
    }

    test("every slice tells the search for hot functions how many frames there were", async () => {
        const { machine, core } = await fastCpu();
        try {
            const presents: number[] = [];
            machine.hotCode = Object.assign(Object.create(HotCode.prototype), { poll: (_now: number, count: number) => { presents.push(count); }, end() {} });
            core.readPresents = () => 7;
            core.mem8.set([0xf4], PARK);
            core.reg32[4] = STACK;
            core.instruction_pointer[0] = PARK;
            runGuest(core, () => core.in_hlt[0] !== 0);
            expect(presents.length).toBeGreaterThan(0);
            expect(new Set(presents)).toEqual(new Set([7]));
        } finally {
            machine.dispose();
        }
    });

    test("a finished picture ends one slice, after the host function that runs meanwhile", async () => {
        const { machine, core } = await fastCpu();
        try {
            const rope = new PictureBellRope(core.pictureBell!.line), rounds = 100_000, returned = 0x31000;
            const pictures = () => core.getTranslationStats().yieldCauses.pictures;
            let rings = [1, 2];
            core.io.register_write(0x99, null, undefined, undefined, () => { for (const picture of rings) rope.ring(picture); });
            core.mem8.set([
                0xba, 0x99, 0, 0, 0, 0xef,          // mov edx, 0x99; out dx, eax
                0xff, 0x05, 0, 0x10, 0x03, 0,       // inc dword [returned]
                0xbe, 0xa0, 0x86, 1, 0,             // mov esi, rounds
                0x43, 0x4e, 0x75, 0xfc,             // L: inc ebx; dec esi; jnz L
                0xf4,
            ], PARK);
            const start = () => {
                core.in_hlt[0] = core.reg32[3] = 0;
                core.reg32[4] = STACK;
                core.instruction_pointer[0] = PARK;
            };
            // The guest's clock stands still here, so nothing else ends a slice.
            start();
            core.main_loop();
            expect(core.mem8[returned]).toBe(1);
            expect(core.in_hlt[0]).toBe(0);
            expect(core.reg32[3]).toBeLessThan(rounds);
            expect(pictures()).toBe(1);
            core.main_loop();
            expect(core.in_hlt[0]).toBe(1);
            expect(core.reg32[3]).toBe(rounds);
            expect(pictures()).toBe(1);

            // The message was read between two slices, and the picture rings only then.
            core.pictureBell!.hear(3);
            rope.ring(3);
            rings = [];
            start();
            core.main_loop();
            expect(core.in_hlt[0]).toBe(1);
            expect(pictures()).toBe(1);
        } finally {
            machine.dispose();
        }
    });

    test("cpuid names the processor that the Win32 API reports", async () => {
        const { machine, core } = await fastCpu();
        try {
            // cpuid; mov esi, eax; mov edi, ebx; mov eax, 4; xor ecx, ecx; cpuid; hlt
            core.mem8.set([0x0f, 0xa2, 0x89, 0xc6, 0x89, 0xdf, 0xb8, 4, 0, 0, 0, 0x31, 0xc9, 0x0f, 0xa2, 0xf4], PARK);
            core.reg32[0] = 1;
            core.reg32[4] = STACK;
            core.instruction_pointer[0] = PARK;
            runGuest(core, () => core.in_hlt[0] !== 0);
            expect(core.reg32[6]).toBe(GUEST_CPU_SIGNATURE);
            expect((core.reg32[7] >>> 16) & 0xff).toBe(guestProcessorCount());
            expect((core.reg32[0] >>> 26) + 1).toBe(guestProcessorCount());
        } finally {
            machine.dispose();
        }
    });

    test("a native handler answers a stub's OUT without the host, with the same result and counters", async () => {
        const run = async (direct: boolean) => {
            const { machine, hypercall, core } = await fastCpu();
            try {
                const id = 12, strlen = 58, calls = 5, stub = 0x80000, text = 0x31000;
                const page = hypercall.pageAddress;
                const view = new DataView(machine.memory.buffer);
                view.setUint32(page + 8, 1, true);
                view.setUint8(page + 0x100 + id, strlen);
                machine.natives.hle_out32 = direct ? hypercall.directInteger!.dispatch : () => 0;
                machine.natives.hle_out32_config = hypercall.directInteger!.configAddress;
                core.mem8.set(new TextEncoder().encode("seven!!\0"), text);
                core.mem8.set([0xb8, id, 0, 0, 0, 0xba, 0x77, 0xb0, 0, 0, 0xef, 0xc2, 4, 0], stub);
                core.mem8.set([
                    0xbe, calls, 0, 0, 0,               // mov esi, calls
                    0x31, 0xdb,                         // xor ebx, ebx
                    0x68, 0, 0x10, 0x03, 0,             // L: push text
                    0xe8, 0, 0, 0, 0,                   // call stub
                    0x01, 0xc3,                         // add ebx, eax
                    0x4e,                               // dec esi
                    0x75, 0xf1,                         // jnz L
                    0xf4,
                ], PARK);
                view.setInt32(PARK + 13, stub - (PARK + 17), true);
                core.io.register_write(0xb077, null, undefined, undefined, () => { throw new Error("declined"); });
                core.reg32[4] = STACK;
                core.instruction_pointer[0] = PARK;
                runGuest(core, () => core.in_hlt[0] !== 0);
                return {
                    sum: core.reg32[3], esp: core.reg32[4], byHost: core.getTranslationStats().contract.integerThunks,
                    served: view.getUint32(page + 0x2000 + strlen * 4, true), all: view.getUint32(page + 0xc, true),
                };
            } finally {
                machine.dispose();
            }
        };
        const expected = { sum: 35, esp: STACK, served: 5, all: 5 };
        expect(await run(false)).toEqual({ ...expected, byHost: 5 });
        expect(await run(true)).toEqual({ ...expected, byHost: 0 });
    });

    test("a CRT math stub works on the x87 registers of the translated code without the host", async () => {
        const { machine, hypercall, core } = await fastCpu();
        try {
            const view = new DataView(machine.memory.buffer), page = hypercall.pageAddress, data = 0x31000;
            const stubs = [0x80000, 0x80010], pow = 29, sin = 30;
            view.setUint32(page + 8, 1, true);
            view.setUint8(page + 0x100 + 12, pow);
            view.setUint8(page + 0x100 + 13, sin);
            machine.natives.hle_out32 = hypercall.directInteger!.dispatch;
            machine.natives.hle_out32_config = hypercall.directInteger!.configAddress;
            stubs.forEach((stub, i) => core.mem8.set([0xb8, 12 + i, 0, 0, 0, 0xba, 0x77, 0xb0, 0, 0, 0xef, 0xc3], stub));
            view.setFloat64(data, 1.7, true);
            view.setFloat64(data + 8, 2.3, true);
            core.mem8.set([
                0xdd, 0x05, 0, 0x10, 0x03, 0,       // fld qword [data]
                0xdd, 0x05, 8, 0x10, 0x03, 0,       // fld qword [data + 8]
                0xe8, 0, 0, 0, 0,                   // call pow
                0xdc, 0x05, 0, 0x10, 0x03, 0,       // fadd qword [data]
                0x83, 0xec, 8,                      // sub esp, 8
                0xdd, 0x1c, 0x24,                   // fstp qword [esp]
                0xe8, 0, 0, 0, 0,                   // call sin
                0x83, 0xc4, 8,                      // add esp, 8
                0xdd, 0x1d, 16, 0x10, 0x03, 0,      // fstp qword [data + 16]
                0xf4,
            ], PARK);
            view.setInt32(PARK + 13, stubs[0]! - (PARK + 17), true);
            view.setInt32(PARK + 30, stubs[1]! - (PARK + 34), true);
            core.io.register_write(0xb077, null, undefined, undefined, () => { throw new Error("declined"); });
            core.reg32[4] = STACK;
            core.instruction_pointer[0] = PARK;
            runGuest(core, () => core.in_hlt[0] !== 0);
            expect(view.getFloat64(data + 16, true)).toBe(Math.sin(Math.pow(1.7, 2.3) + 1.7));
            expect(core.reg32[4]).toBe(STACK);
            expect([pow, sin].map(handler => view.getUint32(page + 0x2000 + handler * 4, true))).toEqual([1, 1]);
        } finally {
            machine.dispose();
        }
    });
    // call [IAT] -> export body `jmp rel32` -> distant stub `mov eax,id; mov edx,0xb077; out dx,eax; ret 4`.
    // With `timer`, every HLE call advances the WWT clock 1 ms and the timer wheel shortens
    // each slice to `sliceMs`; `budget` is what serving the due timers in place answers.
    async function runHleCalls(flags: { __wwtNoInlineReturn?: boolean; __wwtNoJumpAlias?: boolean; __wwtNoInbandTimers?: boolean },
        timer?: { sliceMs: number; budget: number; capMs?: number }) {
        const { machine, core } = await fastCpu();
        const g = globalThis as typeof flags;
        Object.assign(g, flags);
        try {
            const view = new DataView(machine.memory.buffer);
            const pc = PARK, stub = 0x80000, exported = 0x300000, iat = 0x31000;
            core.mem8.set([0xb8, 1, 0, 0, 0, 0xba, 0x77, 0xb0, 0, 0, 0xef, 0xc2, 4, 0], stub);
            core.mem8[exported] = 0xe9;
            view.setInt32(exported + 1, stub - (exported + 5), true);
            view.setUint32(iat, exported, true);
            const iterations = timer ? 10 : 3;
            const tick = new Uint32Array(machine.memory.buffer, machine.tickAddr, 1);
            Atomics.store(tick, 0, 1000);
            let polls = 0;
            if (timer) {
                core.setTimerSliceMs(timer.sliceMs);
                core.onTimerDeadline = () => { polls++; return timer.budget; };
            }
            core.mem8.set([
                0xb9, iterations, 0, 0, 0,          // mov ecx, iterations
                0x31, 0xdb,                         // xor ebx, ebx
                0x51,                               // L: push ecx
                0x6a, 21,                           // push 21
                0xff, 0x15, 0, 0x10, 0x03, 0,       // call [iat]
                0x59,                               // pop ecx
                0x01, 0xc3,                         // add ebx, eax
                0x49,                               // dec ecx
                0x75, 0xf1,                         // jnz L
                0x89, 0xd8,                         // mov eax, ebx
                0xba, 0x34, 0x12, 0, 0,             // mov edx, 0x1234
                0xef,                               // out dx, eax
                0xf4,
            ], pc);
            const doubled: number[] = [];
            core.io.register_write(0xb077, null, undefined, undefined, () => {
                const arg = view.getUint32((core.reg32[4] >>> 0) + 4, true);
                doubled.push(arg);
                core.reg32[0] = arg * 2;
                if (timer?.capMs) core.capRunningSlice(timer.capMs);
                if (timer) Atomics.add(tick, 0, 1);
            });
            const reported: number[] = [];
            core.io.register_write(0x1234, null, undefined, undefined, value => {
                reported.push(value);
                core.requestYield();
            });
            core.instruction_pointer[0] = pc;
            core.reg32[4] = STACK;
            let slices = 0;
            while (!reported.length && slices < 64) {
                core.main_loop();
                slices++;
            }
            return { core, machine, doubled, reported, slices, polls, esp: core.reg32[4] >>> 0,
                stubTail: machine.lookup(stub + 11), continuation: machine.lookup(pc + 16) };
        } finally {
            delete g.__wwtNoInlineReturn;
            delete g.__wwtNoJumpAlias;
            delete g.__wwtNoInbandTimers;
            machine.dispose();
        }
    }

    test("an HLE stub reached through a JMP export returns into its translated caller", async () => {
        const inline = await runHleCalls({});
        expect(inline.doubled).toEqual([21, 21, 21]);
        expect(inline.reported).toEqual([126]);
        expect(inline.esp).toBe(STACK);
        const stats = inline.core.getTranslationStats();
        expect(stats.contract).toMatchObject({ thunks: 4, inlineReturns: 3, unwinds: 1 });
        expect(stats.jumpAliases).toBe(1);
        // The caller continued inside its own translation: neither the stub's RET nor the
        // instruction after the CALL was ever an entry of its own.
        expect(inline.stubTail).toBe(0);
        expect(inline.continuation).toBe(0);

        const unwound = await runHleCalls({ __wwtNoInlineReturn: true, __wwtNoJumpAlias: true });
        expect(unwound.reported).toEqual([126]);
        expect(unwound.esp).toBe(STACK);
        expect(unwound.core.getTranslationStats().contract).toMatchObject({ thunks: 4, inlineReturns: 0, unwinds: 4 });
        expect(unwound.continuation).not.toBe(0);
    });

    test("in-band timer polling preserves the host slice limit and yields for boundary work", async () => {
        const extended = await runHleCalls({}, { sliceMs: 2, budget: 2 });
        expect(extended.reported).toEqual([420]);
        expect(extended.slices).toBe(3);
        expect(extended.polls).toBe(4);
        expect(extended.core.getTranslationStats().contract)
            .toMatchObject({ thunkYields: 3, preemptYields: 0, timerExtensions: extended.polls });

        const uncapped = await runHleCalls({}, { sliceMs: 5, budget: 0 });
        expect(uncapped.reported).toEqual([420]);
        expect(uncapped.slices).toBe(3);
        expect(uncapped.polls).toBe(0);

        const unwound = await runHleCalls({ __wwtNoInbandTimers: true }, { sliceMs: 2, budget: 2 });
        expect(unwound.reported).toEqual([420]);
        expect(unwound.slices).toBeGreaterThan(3);
        expect(unwound.polls).toBe(0);

        const woken = await runHleCalls({}, { sliceMs: 2, budget: -1 });
        expect(woken.reported).toEqual([420]);
        expect(woken.slices).toBeGreaterThan(3);
        expect(woken.polls).toBeGreaterThan(0);
        expect(woken.core.getTranslationStats().contract.timerExtensions).toBe(0);
    });

    test("the scheduler can bring the running slice's deadline forward", async () => {
        const plain = await runHleCalls({}, { sliceMs: 5, budget: -1 });
        expect(plain.slices).toBe(3);
        const capped = await runHleCalls({}, { sliceMs: 5, budget: -1, capMs: 1 });
        expect(capped.reported).toEqual([420]);
        expect(capped.slices).toBeGreaterThan(plain.slices);
        // Nothing left to do at the earlier deadline: the slice goes on to its normal end.
        const served = await runHleCalls({}, { sliceMs: 5, budget: 0, capMs: 1 });
        expect(served.reported).toEqual([420]);
        expect(served.slices).toBe(3);
        expect(served.polls).toBeGreaterThan(0);
    });
});

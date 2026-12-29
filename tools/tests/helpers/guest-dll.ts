/**
 * A DLL of the tests, loaded by the real loader into a real Process over the WWT CPU, with the
 * C libraries that the emulator gives it. Its calls into them go through the stubs, the
 * dispatcher and the callback manager as those of a game do.
 */
import { APIRegistry } from "../../../src/worker/core/api-registry";
import { createBootloader } from "../../../src/worker/core/bootloader";
import { MEM_HLE_IMAGE_BASE, MEM_HLE_IMAGE_SIZE } from "../../../src/worker/core/cpu/emulator-config";
import { preemptionManager } from "../../../src/worker/core/cpu/preemption-manager";
import { writeGuestCode } from "../../../src/worker/core/memory/guest-code";
import { Process } from "../../../src/worker/core/process";
import { ThreadState } from "../../../src/worker/core/scheduler/types";
import { System } from "../../../src/worker/core/system";
import { ThunkGenerator } from "../../../src/worker/core/thunking/thunk-generator";
import { Kernel32 } from "../../../src/worker/modules/kernel32";
import { Msvcp140 } from "../../../src/worker/modules/msvcp140";
import { Msvcrt } from "../../../src/worker/modules/msvcrt";
import { VirtualFileSystem } from "../../../src/worker/runtime/filesystem/vfs";
import { WwtCpu } from "../../../src/worker/wwt/cpu";
import { WwtEmulator } from "../../../src/worker/wwt/emulator";
import { installWwtHypercall } from "../../../src/worker/wwt/hypercall";
import { BottleShipMachine } from "../../../src/worker/wwt/machine";
import { WwtCompiler } from "../../../src/worker/wwt/translator";
import { installFakeOpfs } from "../fixtures/fake-opfs";
import { progress, untilProgress } from "./progress-wait";

const asset = (path: string) => Bun.file(new URL(`../../../public/${path}`, import.meta.url)).arrayBuffer();
/** Up to the images of our modules. Pages that nothing touches take no memory. */
const RAM = MEM_HLE_IMAGE_BASE + MEM_HLE_IMAGE_SIZE;
const DONE_PORT = 0x1234, STACK_BYTES = 0x40000, TEB_BYTES = 0x1000;
const SAVED = [0x0b0b0b0b, 0x0e0e0e0e, 0x51515151, 0x71717171];
let sequence = 0;

export interface GuestDll {
    readonly cpu: WwtCpu;
    readonly process: Process;
    readonly vfs: VirtualFileSystem;
    readonly msvcrt: Msvcrt;
    readonly msvcp140: Msvcp140;
    memory(): Uint8Array;
    view(): DataView;
    allocate(bytes: number): number;
    /** Calls a cdecl function of the DLL and checks the stack and the registers that must survive. */
    call(name: string, ...args: number[]): number;
    /** The same for a function that waits for the emulator, for example for a file. */
    callAsync(name: string, ...args: number[]): Promise<number>;
    dispose(): Promise<void>;
}

export async function loadGuestDll(image: Uint8Array): Promise<GuestDll> {
    const machine = new BottleShipMachine(await WwtCompiler.fromBytes(await asset("wwt-provider/wwt_abi11.wasm"), "fast"), RAM);
    await machine.init();
    const state = machine.nativeAlloc(4096, 4096);
    const hypercall = await installWwtHypercall(machine, RAM, state, {
        hypercall: await asset("wwt-hypercall.wasm"), d3d9Arena: await asset("wwt-d3d9-arena.wasm"),
    });
    const cpu = new WwtCpu(machine, RAM, hypercall, state);
    let fault: unknown = null;
    const emulator = new WwtEmulator(cpu, error => { fault = error; });
    // The end of the process stops the emulator, which has to leave main_loop() for that in call(), too.
    const stop = emulator.stop.bind(emulator);
    emulator.stop = () => { cpu.requestYield(); return stop(); };

    const system = System.getInstance() as unknown as Record<string, unknown> & { fileSystem: VirtualFileSystem; initialize(process: Process): void };
    const saved = { process: system.process, fileSystem: system.fileSystem, executablePath: system.executablePath, isExiting: system.isExiting }, savedNavigator = globalThis.navigator;
    installFakeOpfs();
    const vfs = new VirtualFileSystem();
    await vfs.initOverlay(`test:guest-dll-${++sequence}`);
    vfs.writeSync(vfs.openSync("C:\\test.dll", 0xc0000000, 2)!, image);
    system.fileSystem = vfs;
    system.executablePath = "C:\\test.exe";

    const generator = new ThunkGenerator();
    const process = new Process(() => emulator.mem8, emulator, generator, APIRegistry.getInstance());
    system.initialize(process);
    process.loader.setVfs(vfs);
    const kernel32 = new Kernel32(), msvcrt = new Msvcrt(), msvcp140 = new Msvcp140();
    msvcp140.setMsvcrt(msvcrt);
    for (const module of [kernel32, msvcrt, msvcp140]) {
        process.registerModule(module.name, module);
        module.initialize(process);
        process.dispatcher.registerModule(module.name, module.exports as never);
    }

    const memory = (): Uint8Array => process.getCurrentMemory();
    const view = (): DataView => { const mem = memory(); return new DataView(mem.buffer, mem.byteOffset, mem.byteLength); };
    const stack = process.memory.alloc(STACK_BYTES), teb = process.memory.alloc(TEB_BYTES), done = generator.allocateRawCodeArea(8);
    memory().set([0xba, DONE_PORT & 0xff, DONE_PORT >> 8, 0, 0, 0xef, 0xf4], done);     // mov edx,DONE_PORT ; out dx,eax ; hlt
    const top = stack + STACK_BYTES - 0x100;
    [0xffffffff, stack + STACK_BYTES, stack].forEach((word, i) => view().setUint32(teb + i * 4, word, true));
    view().setUint32(teb + 0x18, teb, true);

    let answer: number | null = null;
    cpu.io.register_write(DONE_PORT, null, undefined, undefined, (value: number) => { answer = value >>> 0; cpu.requestYield(); });
    // The interrupt table that turns the faults of the guest into calls of the dispatcher.
    const boot = createBootloader(done, top);
    writeGuestCode(memory(), boot.code, boot.loadAddress);
    cpu.enterProtectedMode({ eip: done, esp: top, gdtBase: boot.gdtAddress, idtBase: boot.idtAddress });
    cpu.segment_offsets[4] = teb;

    const dispose = async (): Promise<void> => {
        // A callback that wakes a thread starts the clock of the emulator.
        emulator.dispose();
        await vfs.flushAll();
        Object.assign(system, saved);
        (globalThis as { navigator: unknown }).navigator = savedNavigator;
    };
    const module = await process.loader.loadDll("test.dll", false).catch(async (error: unknown) => { await dispose(); throw error; });
    if (!module) {
        await dispose();
        throw new Error("the DLL of the test did not load");
    }

    /** Sets the CPU to the function; the returned check gives its result once it has returned. */
    const enter = (name: string, args: number[]): (() => number | null) => {
        const entry = module.exports.get(name) ?? module.exports.get(name.toLowerCase());
        if (!entry) throw new Error(`the DLL of the test has no export ${name}`);
        const esp = top - 4 - args.length * 4;
        [done, ...args].forEach((word, i) => view().setUint32(esp + i * 4, word >>> 0, true));
        answer = null;
        cpu.in_hlt[0] = 0;
        cpu.reg32.set([0, 0, 0, SAVED[0]!, esp, SAVED[1]!, SAVED[2]!, SAVED[3]!]);
        cpu.instruction_pointer[0] = entry;
        return () => {
            if (fault) throw fault;
            if (system.isExiting) throw new Error(`${name} ended the process`);
            if (answer === null) return null;
            const registers = [3, 5, 6, 7].map(r => cpu.reg32[r]! >>> 0);
            if (cpu.reg32[4]! >>> 0 !== esp + 4 || registers.some((value, i) => value !== SAVED[i])) {
                throw new Error(`${name} left ESP ${(cpu.reg32[4]! >>> 0) - esp - 4} bytes off, registers ${registers.map(value => value.toString(16))}`);
            }
            return answer;
        };
    };

    return {
        cpu, process, vfs, msvcrt, msvcp140, memory, view,
        allocate: bytes => process.memory.alloc(bytes),
        call(name, ...args) {
            const result = enter(name, args);
            for (let turns = 0; ; turns++) {
                cpu.main_loop();
                const value = result();
                if (value !== null) return value;
                if (turns > 1_000_000) throw new Error(`${name} does not return; EIP 0x${(cpu.instruction_pointer[0]! >>> 0).toString(16)}`);
            }
        },
        async callAsync(name, ...args) {
            // The loop and the ticks of the worker.
            const { scheduler } = System.getInstance();
            if (!preemptionManager.isInitialized()) preemptionManager.initialize(cpu);
            scheduler.initializeMainThreadTeb();
            emulator.tick_hooks_before = () => preemptionManager.prepareForExecution(cpu, scheduler.getCurrentThread()?.state === ThreadState.WAITING);
            emulator.tick_hooks_after = () => scheduler.preemptAtTickBoundary(cpu as never);
            scheduler.preemptAtTickBoundary(cpu as never);
            const result = enter(name, args);
            let value: number | null = null;
            emulator.run();
            await untilProgress(() => (value = result()) !== null, `${name} returns`, progress("ticks", () => emulator.tick_counter));
            await emulator.stop();
            return value!;
        },
        dispose,
    };
}
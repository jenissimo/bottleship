/**
 * One small guest per ABI for WinAPI behaviour that exists once (src/worker/winapi). The first
 * thread calls straight from the test. Peers are guest threads that make one call each, which may park.
 */
import { afterAll } from "bun:test";
import { Mem } from "../../../src/worker/core/memory/mem-accessor";
import { SystemResourceProvider } from "../../../src/worker/core/resources/system-resource-provider";
import { Scheduler } from "../../../src/worker/core/scheduler/scheduler";
import { ThreadState, type Thread, type V86Cpu } from "../../../src/worker/core/scheduler/types";
import { System } from "../../../src/worker/core/system";
import type { ThunkImplementation } from "../../../src/worker/core/thunking/thunk-dispatcher";
import { exports as files32, resetFileIoState } from "../../../src/worker/modules/kernel32/file-io";
import { exports as heap32 } from "../../../src/worker/modules/kernel32/memory";
import { exports as process32 } from "../../../src/worker/modules/kernel32/process/process";
import { exports as sync } from "../../../src/worker/modules/kernel32/sync";
import { exports as time32 } from "../../../src/worker/modules/kernel32/time/time";
import { resetDpiAwareness } from "../../../src/worker/modules/user32/dpi-awareness";
import { resetUser32Classes } from "../../../src/worker/modules/user32/class";
import { createMessageExports } from "../../../src/worker/modules/user32/message";
import { resetUser32SharedState } from "../../../src/worker/modules/user32/shared-state";
import { createWindowExports } from "../../../src/worker/modules/user32/window";
import { installUser32WindowObservers } from "../../../src/worker/modules/user32/window-observers";
import type { VirtualFileSystem } from "../../../src/worker/runtime/filesystem/vfs";
import { InputManager } from "../../../src/worker/runtime/input/input-manager";
import { WindowManager } from "../../../src/worker/runtime/windowing/window-manager";
import type { GuestKernel, GuestMemory } from "../../../src/worker/winapi/guest";
import { exports32, memory32 } from "../../../src/worker/winapi/guest32";
import { CLIPBOARD_EXPORTS } from "../../../src/worker/winapi/user32/clipboard";
import { DPI_AWARENESS_EXPORTS, METRIC_EXPORTS } from "../../../src/worker/winapi/user32/metrics";
import { USER_ATOM_EXPORTS, resetUserAtoms } from "../../../src/worker/winapi/user32/user-atoms";
import { userGuest32 } from "../../../src/worker/winapi/user32/user-guest32";
import { WwtCompiler } from "../../../src/worker/wwt/translator";
import { installWin64Desktop } from "../../../src/worker/wwt/win64/desktop";
import { installWin64Files } from "../../../src/worker/wwt/win64/files";
import { WRITE } from "../../../src/worker/wwt/win64/memory";
import { Win64Handles } from "../../../src/worker/wwt/win64/handles";
import { installWin64Kernel } from "../../../src/worker/wwt/win64/kernel";
import { Win64Machine } from "../../../src/worker/wwt/win64/machine";
import { Win64Threads } from "../../../src/worker/wwt/win64/threads";
import { DIR, OPT, TEXT, fixture } from "../fixtures/amd64-pe";
import { preserveMemBinding } from "./scoped-process-state";

export interface Peer {
    readonly id: number;
    /** What the call returned, undefined while it is parked. */
    result(): Promise<number | undefined>;
}

export interface Heard { readonly hwnd: number; readonly message: number; readonly wParam: number; readonly lParam: number }
/** A window procedure. Without an answer DefWindowProc gives it. */
export type Procedure = (heard: Heard) => number | void;

export interface WindowOptions {
    /** Without one the window is a control of the system. */
    readonly procedure?: Procedure;
    /** With a procedure of a class that RegisterClassW has made, so all of its text is UTF-16. */
    readonly wide?: boolean;
    readonly style?: number; readonly exStyle?: number; readonly parent?: number; readonly id?: number;
    readonly x?: number; readonly y?: number; readonly width?: number; readonly height?: number;
}

export interface GuestRig {
    readonly memory: GuestMemory;
    readonly kernel: GuestKernel;
    readonly me: number;
    readonly windows: WindowManager;
    /** A kernel32 or user32 call of the first thread. Negative arguments are sign-extended. */
    call(name: string, ...args: number[]): number;
    /** `call` for a function that returns a pointer: `call` tells only the lower half. */
    pointer(name: string, ...args: number[]): number;
    lastError(): number;
    /** Zeroed memory, or a copy of `bytes`. */
    data(bytes: number | ArrayLike<number>): number;
    /** A window made by CreateWindowEx: 10 by 10 at the origin without a frame, unless told otherwise. It must be closed. */
    window(options?: WindowOptions): number;
    closeWindow(hwnd: number): void;
    peer(name: string, ...args: number[]): Promise<Peer>;
    /** A call of a thread of its own that may wait for the storage: what it returned, and the last error of that thread. */
    finish(name: string, ...args: number[]): Promise<{ result: number; error: number }>;
    /** The end of a peer, or what comes of it when the peer has ended by itself. */
    endThread(id: number): void;
    dispose(): void;
}

const HANDLERS32: Record<string, ThunkImplementation> = {
    ...heap32, ...sync, ...time32, ...files32, DuplicateHandle: process32.DuplicateHandle!, ...exports32(CLIPBOARD_EXPORTS, userGuest32),
    ...exports32({ ...METRIC_EXPORTS, ...DPI_AWARENESS_EXPORTS, ...USER_ATOM_EXPORTS }),
};

function desktop(threadId: () => number) {
    const windowManager = new WindowManager();
    return { windowManager, inputManager: new InputManager(windowManager, threadId) };
}

const WS_POPUP = 0x80000000;

/** Extra bytes of every window with a procedure. */
export const EXTRA_BYTES = 18;

/** The procedures of the windows of one guest, all behind one guest address. */
class Procedures {
    private readonly ofWindow = new Map<number, Pick<WindowOptions, "procedure" | "wide">>();
    private creating: Pick<WindowOptions, "procedure" | "wide"> = {};
    private readonly registered = new Set<string>();

    constructor(private readonly address: number, private readonly pointerSize: 4 | 8) {}

    answer(rig: GuestRig, heard: Heard): number {
        const { procedure, wide } = this.ofWindow.get(heard.hwnd) ?? this.creating, answer = procedure?.(heard);
        return typeof answer === "number" ? answer : rig.call(wide ? "DefWindowProcW" : "DefWindowProcA", heard.hwnd, heard.message, heard.wParam, heard.lParam);
    }

    /** `Static` needs no procedure and no registration on either ABI. */
    create(rig: GuestRig, { procedure, wide = false, style = WS_POPUP, exStyle = 0, parent = 0, id = 0, x = 0, y = 0, width = 10, height = 10 }: WindowOptions = {}): number {
        const kind = wide ? "W" : "A", className = !procedure ? "Static" : wide ? "ListeningW" : "Listening";
        const name = rig.data([...className, "\0"].flatMap(char => wide ? [char.charCodeAt(0), 0] : char.charCodeAt(0)));
        if (procedure && !this.registered.has(className)) {
            const { memory } = rig, windowClass = rig.data(72);
            memory.setPointer(windowClass + this.pointerSize, this.address);
            memory.setU32(windowClass + (this.pointerSize === 4 ? 12 : 20), EXTRA_BYTES);
            memory.setPointer(windowClass + (this.pointerSize === 4 ? 36 : 64), name);
            rig.call("RegisterClass" + kind, windowClass);
            this.registered.add(className);
        }
        this.creating = { procedure, wide };
        const hwnd = rig.call("CreateWindowEx" + kind, exStyle, name, 0, style, x, y, width, height, parent, id, 0, 0);
        this.creating = {};
        if (hwnd === 0) throw new Error("CreateWindowEx");
        if (procedure) this.ofWindow.set(hwnd, { procedure, wide });
        return hwnd;
    }
}

/** Where the i386 stubs are that callbacks return to. */
const STUBS = 0xf0000000;

function i386(files?: VirtualFileSystem): GuestRig {
    const mem = new Uint8Array(0x30000), system = System.getInstance() as any;
    if (files) system.fileSystem = files;
    const view = new DataView(mem.buffer);
    Mem.bind(() => mem);
    const sched = system.scheduler = new Scheduler();
    const threads = (sched as any).threads as Map<number, Thread>;
    const cpu = {
        reg32: new Int32Array(8), instruction_pointer: new Int32Array(1), flags: new Int32Array(1),
        sreg: new Int16Array(8), segment_offsets: new Int32Array(8), instruction_counter: new Int32Array(1), is_jumping: false,
    } as unknown as V86Cpu;
    const blocks = new Map<number, number>();
    let heapTop = 0x10000;
    const alloc = (bytes: number) => {
        const at = heapTop;
        heapTop += (bytes + 15) & ~15;
        // Nobody has cleared it.
        mem.fill(0xcd, at, heapTop);
        blocks.set(at, bytes);
        return at;
    };
    const memory = {
        alloc, allocHeapBlock: alloc, getSize: (at: number) => blocks.get(at), free: (at: number) => blocks.delete(at),
    };
    // The procedures that run inside the current call, the innermost one last.
    const sent: { heard: Heard; complete(answer: number): number | null }[] = [];
    let depth = 0;
    const callbackManager = {
        getStubPoolRange: () => ({ base: STUBS, end: STUBS + 0x1000 }),
        saveSuspendedThunkContext: () => 1,
        invokeCallback(
            _procedure: number, [hwnd, message, wParam, lParam]: number[], _bytes: number, complete: typeof sent[number]["complete"],
            _async?: boolean, _label?: string, _frame?: number, options?: { directThunkReturn?: { complete: typeof complete } },
        ) {
            sent.push({ heard: { hwnd: hwnd!, message: message!, wParam: wParam!, lParam: lParam! }, complete: options?.directThunkReturn?.complete ?? complete });
            return { callbackId: 1 };
        },
    };
    system.process = { getCurrentMemory: () => mem, memory, addressSpace: { validateRange: (at: number, size: number) => at + size <= mem.length, getRegion: () => null }, v86: { cpu, mem8: mem }, dispatcher: { callbackManager }, getModule: () => undefined, environment: new Map() };
    const { windowManager: windows } = Object.assign(system, desktop(() => (sched as any).currentThreadId));
    installUser32WindowObservers(windows);
    sched.onThreadTerminated = tid => windows.threadEnded(tid);
    const handlers = { ...HANDLERS32, ...createMessageExports(), ...createWindowExports() };
    const procedures = new Procedures(0x00405000, 4);
    const espOf = (id: number) => 0x1000 + id * 0x100 - depth * 0x10;
    const add = (id: number, state: ThreadState) => {
        threads.set(id, {
            id, handle: SystemResourceProvider.getInstance().registerKernelObject({ kind: "thread", threadId: id }), state, context: null,
            stackBase: 0x00200000, stackSize: 0x00100000, stackTop: 0x00300000,
            startAddress: 0x00401000, parameter: 0, waitInfo: null, exitCode: null,
            tlsValues: new Map(), lastError: 0, suspendCount: 0, priority: 0,
            lastSwitchTime: 0, lastSwitchInsn: 0, tebAddress: 0, kernelPinCount: 0,
            apcQueue: [], quitPosted: false, quitExitCode: 0, asyncParkGeneration: 0,
        } satisfies Partial<Thread> as Thread);
        view.setUint32(espOf(id), 0x00401000, true);
    };
    const as = (rig: GuestRig, id: number, name: string, args: number[]): number | Promise<number> | undefined => {
        (sched as any).currentThreadId = id;
        if (depth > 0) view.setUint32(espOf(id), STUBS + 0x10, true);
        const context = { eax: 0, ecx: 0, edx: 0, ebx: 0, esp: espOf(id), ebp: 0, esi: 0, edi: 0, eip: 0, eflags: 0x202 };
        const result = handlers[name]!(context, mem, args.map(arg => arg >>> 0));
        if (typeof result === "number") return result >>> 0;
        if (result instanceof Promise) return result.then(value => (value as number) >>> 0);
        const thunk = result as { blockedNoSwitch?: boolean; suspendedForCallback?: boolean; value: number };
        if (!thunk.suspendedForCallback) return thunk.blockedNoSwitch ? undefined : thunk.value >>> 0;
        let value: number | null = null;
        while (value === null) {
            const { heard, complete } = sent.pop()!;
            ++depth;
            const answer = procedures.answer(rig, heard);
            --depth;
            value = complete(answer);
        }
        return value >>> 0;
    };
    // Above 64 KiB, because a lower address in place of a name is an atom.
    let next = 0x20000, peers = 1;
    add(1, ThreadState.RUNNING);
    (sched as any).currentThreadId = 1;
    return {
        memory: memory32, kernel: sched, me: 1, windows,
        call(name, ...args) {
            const result = as(this, 1, name, args);
            if (typeof result !== "number") throw new Error(`${name} parked the first thread`);
            return result;
        },
        pointer(name, ...args) { return this.call(name, ...args); },
        lastError: () => threads.get(1)!.lastError,
        data(bytes) {
            const at = next, length = typeof bytes === "number" ? bytes : bytes.length;
            next += (length + 15) & ~15;
            if (typeof bytes !== "number") mem.set(bytes, at);
            return at;
        },
        async peer(name, ...args) {
            const id = ++peers;
            add(id, ThreadState.RUNNING);
            threads.get(1)!.state = ThreadState.READY;
            const value = as(this, id, name, args), thread = threads.get(id)!;
            if (value !== undefined) thread.state = ThreadState.READY;
            threads.get(1)!.state = ThreadState.RUNNING;
            (sched as any).currentThreadId = 1;
            return { id, result: async () => value ?? (thread.state === ThreadState.READY ? thread.context!.eax >>> 0 : undefined) };
        },
        async finish(name, ...args) {
            const { id, result } = await this.peer(name, ...args);
            return { result: (await result())!, error: threads.get(id)!.lastError };
        },
        window(options) { return procedures.create(this, options); },
        closeWindow(hwnd) { this.call("DestroyWindow", hwnd); },
        endThread(id) { (sched as any).terminateThread(id, 0); },
        dispose() {},
    };
}

const compiler = await WwtCompiler.fromBytes(await Bun.file("public/wwt-provider/wwt_abi11.wasm").arrayBuffer(), "fast");
const BASE = 0x400000n, PEER = 0x40, JUMP = 0x50, PROCEDURE = BASE + 0x1060n, RETURN = BASE + 0x1010n;

function amd64(files?: VirtualFileSystem): GuestRig {
    const machine = new Win64Machine(compiler, { memory64: false, guestMiB: 16, nativeMiB: 8 });
    const handles = new Win64Handles();
    const heap = installWin64Kernel(machine, {} as System, handles);
    const threads = new Win64Threads(machine, handles, () => {});
    // The pointer belongs to the emulator, whatever ABI the program has.
    const screen = Object.assign(System.getInstance() as any, desktop(() => machine.activeContext.tid)), windows: WindowManager = screen.windowManager;
    const user = installWin64Desktop(machine, screen, threads.guest, heap);
    threads.onExit = user.endThread;
    const disk = files && installWin64Files(machine, { fileSystem: files }, handles, threads.guest);
    const { imports, memory } = machine;
    const words = (value: bigint) => new Uint8Array(new BigUint64Array([value]).buffer);
    const word = (value: number) => BigInt.asUintN(64, BigInt(value));

    const find = (name: string) => (imports.resolve("kernel32.dll", name) ?? imports.resolve("user32.dll", name))!;

    // The first thread gives its turn away for ever. A peer finds its call in `jobs`.
    const turn = imports.thunk(() => machine.suspend({ kind: "sleep", milliseconds: 0 }));
    const jobs: { name: string; args: number[]; result?: number; error?: number }[] = [];
    const run = imports.thunk(c => {
        const job = jobs[c.u32(0)]!;
        c.setReg(0, find(job.name));
        return {
            address: BASE + 0x1000n + BigInt(JUMP), args: job.args.map(word),
            complete: value => {
                job.result = Number(BigInt.asUintN(32, value));
                job.error = memory.u32(c.teb + 0x68n);
                return 0;
            },
        };
    });
    const image = fixture();
    image.u64(OPT + 24, BASE);
    image.u64(OPT + 72, 0x100000n);
    image.u64(DIR + 40, 0n);
    image.file.set([0x48, 0x83, 0xec, 0x28, 0x48, 0xb8, ...words(turn), 0xff, 0xd0, 0xeb, 0xfc], TEXT + 0x10);
    image.file.set([0x48, 0xb8, ...words(run), 0xff, 0xe0], TEXT + PEER);
    image.file.set([0xff, 0xe0], TEXT + JUMP);
    imports.define("d3d11.dll", 0xf00d, () => 1);
    imports.define("d3d11.dll", "D3D11CreateDevice", () => 0);
    machine.load(image.file);

    const main = machine.activeContext, call = main.call;
    /** Everybody who can run does, and the first thread is the current one again. */
    const settle = async () => {
        for (let round = 0; round < 3; ++round) {
            do threads.run(); while (machine.activeContext !== main);
            await Promise.resolve();
            await Promise.resolve();
        }
    };
    const procedures = new Procedures(Number(PROCEDURE), 8);
    const invoke = (rig: GuestRig, name: string, args: bigint[]) => {
        const saved = Array.from({ length: 16 }, (_, i) => call.reg(i));
        call.enter(RETURN, call.rsp - 0x400n, args);
        try {
            let next = imports.dispatch(call, find(name));
            while (next !== RETURN) {
                if (next !== PROCEDURE) {
                    next = imports.dispatch(call, next);
                    continue;
                }
                const back = memory.u64(call.rsp);
                const answer = procedures.answer(rig, { hwnd: call.u32(0), message: call.u32(1), wParam: call.ptr(2), lParam: call.ptr(3) });
                call.setReg(0, word(answer));
                call.setReg(4, call.rsp + 8n);
                next = imports.dispatch(call, back);
            }
            return call.reg(0);
        } finally {
            saved.forEach((value, i) => call.setReg(i, value));
        }
    };
    threads.run();
    return {
        memory, kernel: threads, me: main.tid, windows,
        call(name, ...args) { return Number(BigInt.asUintN(32, invoke(this, name, args.map(word)))); },
        pointer(name, ...args) { return Number(invoke(this, name, args.map(word))); },
        lastError: () => memory.u32(call.teb + 0x68n),
        data(bytes) {
            const at = memory.allocate(typeof bytes === "number" ? bytes : bytes.length);
            if (typeof bytes !== "number") memory.bytes(at, bytes.length, WRITE).set(bytes);
            return Number(at);
        },
        async peer(name, ...args) {
            const id = this.data(4), job: typeof jobs[number] = { name, args };
            jobs.push(job);
            if (!invoke(this, "CreateThread", [0n, 0n, BASE + 0x1000n + BigInt(PEER), BigInt(jobs.length - 1), 0n, BigInt(id)])) throw new Error("CreateThread");
            await settle();
            return { id: memory.u32(id), result: async () => { await settle(); return job.result; } };
        },
        async finish(name, ...args) {
            const index = jobs.length, { result } = await this.peer(name, ...args), job = jobs[index]!;
            // The storage answers in turns of its own.
            while (await result() === undefined) await new Promise(resolve => setTimeout(resolve, 0));
            return { result: job.result!, error: job.error! };
        },
        window(options) { return procedures.create(this, options); },
        closeWindow(hwnd) { this.call("DestroyWindow", hwnd); },
        endThread: user.endThread,
        dispose() {
            user.dispose();
            disk?.dispose();
            threads.dispose();
        },
    };
}

/** Call inside describe(): the i386 guest replaces singletons of the emulator. A guest given a file system can use the file functions. */
export function guestRigs(): readonly (readonly [string, (files?: VirtualFileSystem) => GuestRig])[] {
    preserveMemBinding();
    const system = System.getInstance() as any, { scheduler, process, fileSystem, windowManager, inputManager, hostViewSelector, hostViewRect } = system;
    const live: GuestRig[] = [];
    afterAll(() => {
        for (const rig of live) rig.dispose();
        Object.assign(system, { scheduler, process, fileSystem, windowManager, inputManager, hostViewSelector, hostViewRect });
    });
    return ([["i386", i386], ["AMD64", amd64]] as const).map(([name, create]) => [name, files => {
        // One worker runs one program, so these are the state of the module.
        resetUser32SharedState();
        resetUserAtoms();
        resetUser32Classes();
        resetDpiAwareness();
        resetFileIoState();
        const rig = create(files);
        live.push(rig);
        return rig;
    }]);
}

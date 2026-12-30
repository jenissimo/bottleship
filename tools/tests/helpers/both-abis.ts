/**
 * One small guest per ABI for WinAPI behaviour that exists once (src/worker/winapi). The first
 * thread calls straight from the test, so it cannot park. Every other thread runs a script, which can.
 */
import { afterAll, afterEach } from "bun:test";
import { AddressSpace, type RegionKind, type RegionPerms } from "../../../src/worker/core/memory/address-space";
import { Mem } from "../../../src/worker/core/memory/mem-accessor";
import { MemoryManager, Process } from "../../../src/worker/core/process";
import { SystemResourceProvider } from "../../../src/worker/core/resources/system-resource-provider";
import { Scheduler } from "../../../src/worker/core/scheduler/scheduler";
import { ThreadState, type KernelThreadObject, type Thread, type V86Cpu } from "../../../src/worker/core/scheduler/types";
import { System } from "../../../src/worker/core/system";
import type { ThunkImplementation, ThunkResult } from "../../../src/worker/core/thunking/thunk-dispatcher";
import { exports as errors32 } from "../../../src/worker/modules/kernel32/error";
import { exports as files32, resetFileIoState } from "../../../src/worker/modules/kernel32/file-io";
import { exports as heap32 } from "../../../src/worker/modules/kernel32/memory";
import { exports as sync } from "../../../src/worker/modules/kernel32/sync";
import { exports as time32 } from "../../../src/worker/modules/kernel32/time/time";
import { Comdlg32 } from "../../../src/worker/modules/comdlg32";
import { Crypt32 } from "../../../src/worker/modules/crypt32";
import { GDIContext } from "../../../src/worker/modules/gdi32/context";
import { createPaintingExports } from "../../../src/worker/modules/gdi32/painting";
import { resetDpiAwareness } from "../../../src/worker/modules/user32/dpi-awareness";
import { resetUser32Classes } from "../../../src/worker/modules/user32/class";
import { createMessageExports } from "../../../src/worker/modules/user32/message";
import { resetUser32SharedState } from "../../../src/worker/modules/user32/shared-state";
import { createWindowExports } from "../../../src/worker/modules/user32/window";
import { installUser32WindowObservers } from "../../../src/worker/modules/user32/window-observers";
import { WsaSocketTable } from "../../../src/worker/modules/wsa-network";
import { getWsaProcessState } from "../../../src/worker/modules/wsa-stub-shared";
import { LanNetwork } from "../../../src/worker/net/lan-network";
import type { VirtualFileSystem } from "../../../src/worker/runtime/filesystem/vfs";
import { InputManager } from "../../../src/worker/runtime/input/input-manager";
import { TimeService } from "../../../src/worker/runtime/time";
import { WindowManager } from "../../../src/worker/runtime/windowing/window-manager";
import { cryptGuest32 } from "../../../src/worker/winapi/crypt32/crypt-guest32";
import type { GuestKernel, GuestMemory } from "../../../src/worker/winapi/guest";
import { gdiGuest32 } from "../../../src/worker/winapi/gdi32/gdi-guest32";
import { exports32, memory32 } from "../../../src/worker/winapi/guest32";
import type { FileHandles } from "../../../src/worker/winapi/kernel32/file-guest";
import { fileGuest32 } from "../../../src/worker/winapi/kernel32/file-guest32";
import { CLIPBOARD_EXPORTS } from "../../../src/worker/winapi/user32/clipboard";
import { DPI_AWARENESS_EXPORTS, METRIC_EXPORTS } from "../../../src/worker/winapi/user32/metrics";
import { CHARACTER_EXPORTS } from "../../../src/worker/winapi/user32/characters";
import { RECTANGLE_EXPORTS } from "../../../src/worker/winapi/user32/rectangles";
import { USER_ATOM_EXPORTS, resetUserAtoms } from "../../../src/worker/winapi/user32/user-atoms";
import { iconGuest32 } from "../../../src/worker/winapi/user32/icon-guest32";
import { ICON_EXPORTS, LOAD_EXPORTS } from "../../../src/worker/winapi/user32/icons";
import { userGuest32 } from "../../../src/worker/winapi/user32/user-guest32";
import { CONVERSION_EXPORTS } from "../../../src/worker/winapi/ws2_32/conversions";
import { NAME_EXPORTS } from "../../../src/worker/winapi/ws2_32/names";
import { NameGuest32 } from "../../../src/worker/winapi/ws2_32/names-guest32";
import { EXTENSION_EXPORTS } from "../../../src/worker/winapi/ws2_32/extensions";
import { IOCTL_EXPORTS } from "../../../src/worker/winapi/ws2_32/ioctl";
import { OVERLAPPED_SOCKET_EXPORTS } from "../../../src/worker/winapi/ws2_32/overlapped";
import { RequestGuest32 } from "../../../src/worker/winapi/ws2_32/requests-guest32";
import { SOCKET_EXPORTS } from "../../../src/worker/winapi/ws2_32/sockets";
import { WwtCompiler } from "../../../src/worker/wwt/translator";
import type { Win64Handler, Win64Result } from "../../../src/worker/wwt/win64/abi";
import { installWin64Crypt32 } from "../../../src/worker/wwt/win64/crypt32";
import { installWin64Desktop } from "../../../src/worker/wwt/win64/desktop";
import { installWin64Files } from "../../../src/worker/wwt/win64/files";
import { WRITE } from "../../../src/worker/wwt/win64/memory";
import { Win64Handles } from "../../../src/worker/wwt/win64/handles";
import { installWin64Kernel } from "../../../src/worker/wwt/win64/kernel";
import { Win64Machine } from "../../../src/worker/wwt/win64/machine";
import { installWin64Memory } from "../../../src/worker/wwt/win64/pages";
import { Win64Threads } from "../../../src/worker/wwt/win64/threads";
import { installWin64Winsock } from "../../../src/worker/wwt/win64/winsock";
import { DIR, OPT, TEXT, fixture } from "../fixtures/amd64-pe";
import { preserveMemBinding } from "./scoped-process-state";

export interface Peer {
    readonly id: number;
    /** What the call returned, undefined while it is parked. */
    result(): Promise<number | undefined>;
}

/** The name of a function and its arguments. */
export type Call = readonly [name: string, ...args: number[]];
/** Code of the program that can wait: it yields its calls and gets what they return. */
export type Script = Generator<Call, number | void, number>;

export interface Heard { readonly hwnd: number; readonly message: number; readonly wParam: number; readonly lParam: number }
/** A window procedure. Without an answer DefWindowProc gives it. */
export type Procedure = (heard: Heard) => number | void | Script;

export interface WindowOptions {
    /** Without one the window is a control of the system. */
    readonly procedure?: Procedure;
    /** With a procedure of a class that RegisterClassW has made, so all of its text is UTF-16. */
    readonly wide?: boolean;
    readonly classStyle?: number;
    readonly style?: number; readonly exStyle?: number; readonly parent?: number; readonly id?: number;
    readonly x?: number; readonly y?: number; readonly width?: number; readonly height?: number;
}

export interface GuestRig {
    readonly memory: GuestMemory;
    readonly kernel: GuestKernel;
    readonly me: number;
    readonly windows: WindowManager;
    readonly sockets: WsaSocketTable;
    readonly handles: FileHandles;
    /** How many blocks of its heap the program and Windows have in use. */
    readonly blocks: number;
    /** A kernel32, user32, gdi32, ws2_32, crypt32 or comdlg32 call of the first thread, or of the one whose code runs. Negative arguments are sign-extended. */
    call(name: string, ...args: number[]): number;
    /** `call` for a function that returns a pointer: `call` tells only the lower half. */
    pointer(name: string, ...args: number[]): number;
    /** `call` for a function that the program knows only by its address. */
    enter(address: number, ...args: number[]): number;
    lastError(): number;
    /** Zeroed memory, or a copy of `bytes`. */
    data(bytes: number | ArrayLike<number>): number;
    /** A window made by CreateWindowEx: 10 by 10 at the origin without a frame, unless told otherwise. It must be closed. */
    window(options?: WindowOptions): number;
    closeWindow(hwnd: number): void;
    /** Other code of the program that takes four arguments, and gets them as `Heard`. */
    code(procedure: Procedure): number;
    /** A guest thread that runs `script` from the next `settle` on. */
    thread(script: Script): Peer;
    /** Every other thread goes on until it has to wait or has finished. */
    settle(): Promise<void>;
    /** A thread that makes this one call. */
    peer(name: string, ...args: number[]): Promise<Peer>;
    /** A call of a thread of its own that may wait for the storage: what it returned, and the last error of that thread. */
    finish(name: string, ...args: number[]): Promise<{ result: number; error: number }>;
    /** The end of a peer, or what comes of it when the peer has ended by itself. */
    endThread(id: number): void;
    dispose(): void;
}

const HANDLERS32: Record<string, ThunkImplementation> = {
    ...errors32, ...heap32, ...sync, ...time32, ...files32, ...exports32(CLIPBOARD_EXPORTS, userGuest32),
    ...exports32({ ...ICON_EXPORTS, ...LOAD_EXPORTS }, iconGuest32),
    ...exports32({ ...METRIC_EXPORTS, ...DPI_AWARENESS_EXPORTS, ...USER_ATOM_EXPORTS, ...CHARACTER_EXPORTS }), ...new Crypt32().exports,
    ...createPaintingExports(), ...exports32(RECTANGLE_EXPORTS, gdiGuest32),
};

function desktop(threadId: () => number) {
    const windowManager = new WindowManager();
    return { windowManager, inputManager: new InputManager(windowManager, threadId) };
}

const WS_POPUP = 0x80000000;

/** So often a promise can be handed on before what waits for it sees it. */
const IDLE_ROUNDS = 8;

function* once(call: Call): Script {
    return yield call;
}

/** Extra bytes of every window with a procedure. */
export const EXTRA_BYTES = 18;

/** The procedures of the windows of one guest, all behind one guest address. */
class Procedures {
    private readonly ofWindow = new Map<number, Pick<WindowOptions, "procedure" | "wide">>();
    private creating: Pick<WindowOptions, "procedure" | "wide"> = {};
    private readonly registered = new Set<string>();

    constructor(private readonly address: number, private readonly pointerSize: 4 | 8) {}

    answer(heard: Heard): number | Script {
        const { procedure, wide } = this.ofWindow.get(heard.hwnd) ?? this.creating, answer = procedure?.(heard);
        return typeof answer === "number" ? answer : this.orDefault(answer, heard, !!wide);
    }

    private *orDefault(answer: Script | void, { hwnd, message, wParam, lParam }: Heard, wide: boolean): Script {
        return (answer && (yield* answer)) ?? (yield [wide ? "DefWindowProcW" : "DefWindowProcA", hwnd, message, wParam, lParam]);
    }

    /** `Static` needs no procedure and no registration on either ABI. */
    create(rig: GuestRig, { procedure, wide = false, classStyle = 0, style = WS_POPUP, exStyle = 0, parent = 0, id = 0, x = 0, y = 0, width = 10, height = 10 }: WindowOptions = {}): number {
        const kind = wide ? "W" : "A", className = !procedure ? "Static" : (wide ? "ListeningW" : "Listening") + (classStyle || "");
        const name = rig.data([...className, "\0"].flatMap(char => wide ? [char.charCodeAt(0), 0] : char.charCodeAt(0)));
        if (procedure && !this.registered.has(className)) {
            const { memory } = rig, windowClass = rig.data(72);
            memory.setU32(windowClass, classStyle);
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

/** From here on VirtualAlloc has its memory on i386. */
const PAGES = 0x100000;

/** Where the i386 stubs are that callbacks return to, those of our functions, and code of the program. */
const STUBS = 0x70000000, FUNCTIONS = 0x71000000, PROCEDURE32 = 0x00405000;

/** A call of the program from inside a function of ours. */
interface Entered {
    readonly address: number;
    readonly args: number[];
    readonly complete: (answer: number) => number | null;
    /** Where the function goes on when it has its value. */
    readonly after?: number;
}
/** An i386 thread, or one call of the first. */
interface Runner {
    /** What it is inside of, the innermost one last: a script, or a function that has called the program. */
    readonly inside: ({ readonly script: Script } | { readonly call: Call; entered: Entered })[];
    /** What the last call has returned. */
    value: number;
    wait?: { readonly over: () => boolean; readonly resume: () => boolean };
    finished: boolean;
}

function i386(files?: VirtualFileSystem): GuestRig {
    const mem = new Uint8Array(0x600000), system = System.getInstance() as any;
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
    const addressSpace = new AddressSpace(() => mem);
    addressSpace.registerRegion({ base: PAGES, size: mem.length - PAGES, kind: "HEAP", perms: "rw", owner: "Layout" });
    const pages = new MemoryManager(addressSpace), validate = addressSpace.validateRange.bind(addressSpace);
    pages.refreshLayoutBuckets();
    const memory = {
        alloc: (bytes: number, ...rest: [RegionKind?, RegionPerms?, number?]) => rest[2] ? pages.alloc(bytes, ...rest) : alloc(bytes),
        allocHeapBlock: alloc, getSize: (at: number) => blocks.get(at) ?? pages.getSize(at),
        free: (at: number) => { if (!blocks.delete(at)) pages.free(at); },
        allocAt: pages.allocAt.bind(pages), liveBlockOverlapping: pages.liveBlockOverlapping.bind(pages),
        getBucketFrontier: pages.getBucketFrontier.bind(pages),
    };
    let entered: Entered | undefined;
    const callbackManager = {
        getStubPoolRange: () => ({ base: STUBS, end: STUBS + 0x1000 }),
        saveSuspendedThunkContext: () => 1,
        invokeCallback(
            address: number, args: number[], _bytes: number, complete: Entered["complete"],
            _cdecl?: boolean, _label?: string, _frame?: number, options?: { directThunkReturn?: { returnAddr: number; complete: Entered["complete"] } },
        ) {
            const direct = options?.directThunkReturn;
            entered = { address, args, complete: direct?.complete ?? complete, after: direct?.returnAddr };
            return { callbackId: 1 };
        },
    };
    const names: string[] = [];
    const addressOf = (name: string): number => FUNCTIONS + 16 * (names.includes(name) ? names.indexOf(name) : names.push(name) - 1);
    const nameOf = (address = 0): string | undefined => names[(address - FUNCTIONS) / 16];
    let stub = 0;
    const thunkGenerator = { getExportAddress: (name: string) => addressOf(name.slice(name.indexOf(":") + 1)) };
    const dispatcher = { callbackManager, getCurrentThunkStubAddress: () => stub, thunkGenerator, register: () => {} };
    system.process = {
        getCurrentMemory: () => mem, getMemory: () => mem, memory, v86: { cpu, mem8: mem }, dispatcher, thunkGenerator, getModule: () => undefined, environment: new Map(),
        addressSpace: Object.assign(addressSpace, {
            // Below, no region tells what the rig has put there.
            validateRange: (at: number, size: number, perms: RegionPerms) => at + size <= PAGES || validate(at, size, perms),
        }),
        resetGeneration: 0, enqueueCompletion: Process.prototype.enqueueCompletion,
    };
    const { windowManager: windows } = Object.assign(system, desktop(() => (sched as any).currentThreadId));
    installUser32WindowObservers(windows);
    sched.onThreadTerminated = tid => windows.threadEnded(tid);
    const winsock = getWsaProcessState(system.process);
    const dialogs = new Comdlg32();
    dialogs.initialize(system.process);
    const handlers: Record<string, ThunkImplementation> = {
        ...HANDLERS32, ...dialogs.exports, ...createMessageExports(), ...createWindowExports(),
        ...exports32({ ...SOCKET_EXPORTS, ...CONVERSION_EXPORTS, ...NAME_EXPORTS }, new NameGuest32(winsock, system.process)),
        ...exports32({ ...OVERLAPPED_SOCKET_EXPORTS, ...IOCTL_EXPORTS, ...EXTENSION_EXPORTS },
            new RequestGuest32(winsock.table, winsock.setError, winsock.counter, system.process, () => handlers)),
    };
    const procedures = new Procedures(PROCEDURE32, 4), codes: Procedure[] = [];
    // How many procedures run on the stack of each thread.
    const depths = new Map<number, number>(), depthOf = (id: number) => depths.get(id) ?? 0;
    const espOf = (id: number) => 0x1000 + id * 0x100 - depthOf(id) * 0x10;
    const add = (id: number, state: ThreadState) => {
        const kernelObject: KernelThreadObject = { kind: "thread", threadId: id };
        threads.set(id, {
            id, handle: SystemResourceProvider.getInstance().registerKernelObject(kernelObject), kernelObject, state, context: null,
            stackBase: 0x00200000, stackSize: 0x00100000, stackTop: 0x00300000,
            startAddress: 0x00401000, parameter: 0, waitInfo: null, exitCode: null,
            tlsValues: new Map(), lastError: 0, suspendCount: 0, priority: 0,
            lastSwitchTime: 0, lastSwitchInsn: 0, tebAddress: 0, kernelPinCount: 0,
            apcQueue: [], quitPosted: false, quitExitCode: 0, asyncParkGeneration: 0,
        } satisfies Partial<Thread> as Thread);
        view.setUint32(espOf(id), 0x00401000, true);
    };
    /** These give false when the thread has to wait. */
    const make = (id: number, runner: Runner, call: Call): boolean => {
        const [name, ...args] = call, esp = espOf(id);
        view.setUint32(esp, depthOf(id) > 0 ? STUBS + 0x10 : 0x00401000, true);
        stub = addressOf(name);
        const context = { eax: 0, ecx: 0, edx: 0, ebx: 0, esp, ebp: 0, esi: 0, edi: 0, eip: 0, eflags: 0x202 };
        return receive(id, runner, call, handlers[name]!(context, mem, args.map(arg => arg >>> 0)));
    };
    const receive = (id: number, runner: Runner, call: Call, result: unknown): boolean => {
        if (result instanceof Promise) {
            let late: unknown;
            void result.then(value => { late = value; });
            runner.wait = { over: () => late !== undefined, resume: () => receive(id, runner, call, late) };
            return false;
        }
        const thunk = (typeof result === "number" ? { value: result } : result) as Partial<ThunkResult>;
        if (thunk.reissue) return make(id, runner, call);
        for (const write of thunk.deferredWrites ?? []) {
            if ("bytes" in write) mem.set(write.bytes, write.address);
            else for (let i = 0; i < write.size; ++i) mem[write.address + i] = write.value >>> 8 * i;
        }
        if (thunk.blockedNoSwitch) {
            const thread = threads.get(id)!;
            runner.wait = {
                over: () => thread.state === ThreadState.READY,
                resume: () => {
                    runner.value = thread.context!.eax >>> 0;
                    return true;
                },
            };
            return false;
        }
        if (thunk.suspendedForCallback || thunk.startCallbackChain?.({ esp: espOf(id), returnAddr: 0x00401000, mem } as never)) {
            runner.inside.push({ call, entered: entered! });
            depths.set(id, depthOf(id) + 1);
            return run(id, runner, entered!);
        }
        runner.value = thunk.value! >>> 0;
        return true;
    };
    const run = (id: number, runner: Runner, { address, args }: Entered): boolean => {
        const name = nameOf(address);
        if (name) return make(id, runner, [name, ...args]);
        const [hwnd, message, wParam, lParam] = args as [number, number, number, number], heard = { hwnd, message, wParam, lParam };
        const answer = address === PROCEDURE32 ? procedures.answer(heard) : codes[address - PROCEDURE32 - 1]!(heard) ?? 0;
        if (typeof answer === "number") runner.value = answer >>> 0;
        else runner.inside.push({ script: answer });
        return true;
    };
    const step = (id: number, runner: Runner): boolean => {
        const top = runner.inside.at(-1)!;
        if ("script" in top) {
            const { done, value } = top.script.next(runner.value);
            if (!done) return make(id, runner, value as Call);
            runner.inside.pop();
            runner.value = ((value as number | void) ?? 0) >>> 0;
            return true;
        }
        const { complete, after } = top.entered, value = complete(runner.value);
        if (value === null) return run(id, runner, top.entered = entered!);
        runner.inside.pop();
        depths.set(id, depthOf(id) - 1);
        if (nameOf(after)) return make(id, runner, top.call);
        runner.value = value >>> 0;
        return true;
    };
    const advance = (id: number, runner: Runner): void => {
        const { wait } = runner, thread = threads.get(id)!, before: number = (sched as any).currentThreadId, outer = threads.get(before)!;
        runner.wait = undefined;
        outer.state = ThreadState.READY;
        thread.state = ThreadState.RUNNING;
        (sched as any).currentThreadId = id;
        try {
            let runs = wait?.resume() ?? true;
            while (runs && runner.inside.length > 0) runs = step(id, runner);
            runner.finished = runs;
        } finally {
            if (thread.state === ThreadState.RUNNING) thread.state = ThreadState.READY;
            outer.state = ThreadState.RUNNING;
            (sched as any).currentThreadId = before;
        }
    };
    const runners = new Map<number, Runner>();
    const runnerOf = (script: Script): Runner => ({ inside: [{ script }], value: 0, finished: false });
    // Above 64 KiB, because a lower address in place of a name is an atom.
    let next = 0x20000, peers = 1;
    add(1, ThreadState.RUNNING);
    (sched as any).currentThreadId = 1;
    return {
        memory: memory32, kernel: sched, me: 1, windows, sockets: winsock.table, handles: fileGuest32.handles,
        get blocks() { return blocks.size; },
        call(name, ...args) {
            const runner = runnerOf(once([name, ...args]));
            advance((sched as any).currentThreadId, runner);
            if (!runner.finished) throw new Error(`${name} parked a thread that cannot wait here`);
            return runner.value;
        },
        pointer(name, ...args) { return this.call(name, ...args); },
        enter(address, ...args) { return this.call(nameOf(address)!, ...args); },
        lastError: () => threads.get(1)!.lastError,
        data(bytes) {
            const at = next, length = typeof bytes === "number" ? bytes : bytes.length;
            next += (length + 15) & ~15;
            if (typeof bytes !== "number") mem.set(bytes, at);
            return at;
        },
        code(procedure) { return PROCEDURE32 + codes.push(procedure); },
        thread(script) {
            const id = ++peers, runner = runnerOf(script);
            add(id, ThreadState.READY);
            runners.set(id, runner);
            return { id, result: async () => { await this.settle(); return runner.finished ? runner.value : undefined; } };
        },
        async settle() {
            for (let idle = 0; idle < IDLE_ROUNDS; ++idle) {
                sched.pollTimeouts();
                for (const [id, runner] of runners) {
                    if (runner.finished || threads.get(id)?.state !== ThreadState.READY || runner.wait?.over() === false) continue;
                    advance(id, runner);
                    idle = 0;
                }
                await Promise.resolve();
            }
        },
        async peer(name, ...args) {
            const peer = this.thread(once([name, ...args]));
            await this.settle();
            return peer;
        },
        async finish(name, ...args) {
            const { id, result } = await this.peer(name, ...args);
            // The storage answers in turns of its own.
            while (await result() === undefined) await new Promise(resolve => setTimeout(resolve, 0));
            return { result: (await result())!, error: threads.get(id)!.lastError };
        },
        window(options) { return procedures.create(this, options); },
        closeWindow(hwnd) { this.call("DestroyWindow", hwnd); },
        endThread(id) { (sched as any).terminateThread(id, 0); },
        dispose() {
            for (const [id, { finished }] of runners) if (!finished) this.endThread(id);
            winsock.reset();
        },
    };
}

const compiler = await WwtCompiler.fromBytes(await Bun.file("public/wwt-provider/wwt_abi11.wasm").arrayBuffer(), "fast");
const BASE = 0x400000n, THREAD = 0x40, PROCEDURE = 0x60, RETURN = BASE + 0x1010n;

function amd64(files?: VirtualFileSystem): GuestRig {
    const machine = new Win64Machine(compiler, { memory64: false, guestMiB: 16, nativeMiB: 8 });
    const handles = new Win64Handles();
    const heap = installWin64Kernel(machine, {} as System, handles);
    const threads = new Win64Threads(machine, handles, () => {});
    // The pointer belongs to the emulator, whatever ABI the program has.
    const screen = Object.assign(System.getInstance() as any, desktop(() => machine.activeContext.tid)), windows: WindowManager = screen.windowManager;
    if (files) screen.fileSystem = files;
    const user = installWin64Desktop(machine, screen, threads.guest, heap);
    threads.onExit = user.endThread;
    const sections = installWin64Memory(machine, threads.guest);
    const disk = files && installWin64Files(machine, { fileSystem: files }, handles, threads.guest, sections);
    const sockets = handles.sockets = new WsaSocketTable(new LanNetwork());
    const network = installWin64Winsock(machine, { fileSystem: files! }, threads.guest, handles, heap);
    installWin64Crypt32(machine, System.getInstance(), threads.guest, heap);
    const { imports, memory } = machine;
    const words = (value: bigint) => new Uint8Array(new BigUint64Array([value]).buffer);
    /** Handles whose upper half is not zero. They go back as they came, although a test knows only the lower half. */
    const extended = new Set<number>();
    const word = (value: number) => BigInt.asUintN(64, BigInt(extended.has(value) ? value | 0 : value));

    const libraries = ["kernel32", "user32", "gdi32", "ws2_32", "mswsock", "crypt32", "comdlg32"].map(name => name + ".dll");
    const find = (name: string): bigint => {
        for (const library of libraries) {
            const address = imports.resolve(library, name);
            if (address !== undefined) return address;
        }
        throw new Error(name);
    };

    // The first thread gives its turn away for ever. Another one finds its script in `jobs`.
    const turn = imports.thunk(() => machine.suspend({ kind: "sleep", milliseconds: 0 }));
    const drive = (script: Script, finish: (value: number) => Win64Result, result = 0): Win64Result => {
        const { done, value } = script.next(result);
        if (done) return finish((value as number | void) ?? 0);
        const [name, ...args] = value as Call;
        return { address: find(name), args: args.map(word), complete: value => drive(script, finish, Number(BigInt.asUintN(32, value))) };
    };
    const jobs: { script: Script; result?: number; error?: number }[] = [];
    const run = imports.thunk(c => {
        const job = jobs[c.u32(0)]!;
        return drive(job.script, value => {
            job.result = value;
            job.error = memory.u32(c.teb + 0x68n);
            return 0;
        });
    });
    const procedures = new Procedures(Number(BASE) + 0x1000 + PROCEDURE, 8);
    const hearing = (answer: (heard: Heard) => number | Script): Win64Handler => c => {
        const said = answer({ hwnd: c.u32(0), message: c.u32(1), wParam: c.ptr(2), lParam: c.ptr(3) });
        return typeof said === "number" ? word(said) : drive(said, word);
    };
    const procedure = imports.thunk(hearing(heard => procedures.answer(heard)));
    const image = fixture();
    image.u64(OPT + 24, BASE);
    image.u64(OPT + 72, 0x100000n);
    image.u64(DIR + 40, 0n);
    image.file.set([0x48, 0x83, 0xec, 0x28, 0x48, 0xb8, ...words(turn), 0xff, 0xd0, 0xeb, 0xfc], TEXT + 0x10);
    image.file.set([0x48, 0xb8, ...words(run), 0xff, 0xe0], TEXT + THREAD);
    image.file.set([0x48, 0xb8, ...words(procedure), 0xff, 0xe0], TEXT + PROCEDURE);
    imports.define("d3d11.dll", 0xf00d, () => 1);
    imports.define("d3d11.dll", "D3D11CreateDevice", () => 0);
    machine.load(image.file);

    const main = machine.activeContext;
    /** Runs functions of ours, and what they call, without the guest code of the current thread. */
    const invoke = (name: string | bigint, args: bigint[]) => {
        const { call } = machine.activeContext, saved = Array.from({ length: 16 }, (_, i) => call.reg(i));
        call.enter(RETURN, call.rsp - 0x400n, args);
        try {
            let next = typeof name === "bigint" ? name : find(name);
            while (next !== RETURN) next = imports.dispatch(call, next === BASE + 0x1000n + BigInt(PROCEDURE) ? procedure : next);
            return call.reg(0);
        } finally {
            saved.forEach((value, i) => call.setReg(i, value));
        }
    };
    threads.run();
    return {
        memory, kernel: threads, me: main.tid, windows, sockets, handles,
        get blocks() { return heap.snapshot().blocks; },
        call(name, ...args) {
            const result = invoke(name, args.map(word)), low = Number(BigInt.asUintN(32, result));
            if (result !== BigInt(low) && BigInt.asIntN(64, result) === BigInt(low | 0)) extended.add(low);
            return low;
        },
        pointer(name, ...args) { return Number(invoke(name, args.map(word))); },
        enter(address, ...args) { return Number(BigInt.asUintN(32, invoke(BigInt(address), args.map(word)))); },
        lastError: () => memory.u32(machine.call.teb + 0x68n),
        data(bytes) {
            const at = memory.allocate((typeof bytes === "number" ? bytes : bytes.length) || 1);
            if (typeof bytes !== "number") memory.bytes(at, bytes.length, WRITE).set(bytes);
            return Number(at);
        },
        code(procedure) {
            return Number(imports.thunk(hearing(heard => {
                const answer = procedure(heard);
                return typeof answer === "object" ? answer : answer ?? 0;
            })));
        },
        thread(script) {
            const id = this.data(4), job: typeof jobs[number] = { script };
            if (!invoke("CreateThread", [0n, 0n, BASE + 0x1000n + BigInt(THREAD), BigInt(jobs.push(job) - 1), 0n, BigInt(id)])) throw new Error("CreateThread");
            return { id: memory.u32(id), result: async () => { await this.settle(); return job.result; } };
        },
        async settle() {
            for (let idle = 0; idle < IDLE_ROUNDS; ++idle) {
                const { switches } = threads.stats;
                // The first thread has its turn after everybody else who can run.
                do threads.run(); while (machine.activeContext !== main);
                if (threads.stats.switches > switches) idle = 0;
                await Promise.resolve();
            }
        },
        async peer(name, ...args) {
            const peer = this.thread(once([name, ...args]));
            await this.settle();
            return peer;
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
            network.dispose();
            disk?.dispose();
            threads.dispose();
        },
    };
}

/** Where VirtualQuery answers. A new place for each question would change the answers. */
const answers = new WeakMap<GuestRig, number>();

/** What VirtualQuery tells of an address: base, allocation, its protection, size, state, protection and type. */
export function queryMemory(rig: GuestRig, address: number): number[] {
    const { memory } = rig, wide = memory.pointerSize === 8, size = wide ? 48 : 28, info = answers.get(rig) ?? rig.data(size);
    answers.set(rig, info);
    if (rig.call("VirtualQuery", address, info, size) !== size) throw new Error(`VirtualQuery: ${rig.lastError()}`);
    const number = (at: number) => wide ? memory.pointer(info + at) : memory.u32(info + at);
    return wide ? [number(0), number(8), memory.u32(info + 16), number(24), ...[32, 36, 40].map(at => memory.u32(info + at))]
        : Array.from({ length: 7 }, (_, i) => number(4 * i));
}

/** Call inside describe(): the i386 guest replaces singletons of the emulator. A guest lives until its test is over. One given a file system can use the file functions. */
export function guestRigs(): readonly (readonly [string, (files?: VirtualFileSystem) => GuestRig])[] {
    preserveMemBinding();
    const system = System.getInstance() as any, { scheduler, process, fileSystem, windowManager, inputManager, gdiContext, hostViewSelector, hostViewRect } = system;
    const live: GuestRig[] = [];
    let gdi: GDIContext | undefined;
    afterEach(() => { for (const rig of live.splice(0)) rig.dispose(); });
    afterAll(() => {
        gdi?.reset();
        Object.assign(system, { scheduler, process, fileSystem, windowManager, inputManager, gdiContext, hostViewSelector, hostViewRect });
    });
    return ([["i386", i386], ["AMD64", amd64]] as const).map(([name, create]) => [name, files => {
        // Timeouts need a clock that runs, whatever the file before this one left, unless the test has set it.
        const clock = TimeService.getInstance();
        clock.useWallTime();
        if (clock.getMode() === "realtime") clock.resetForGameSwitch();
        // One worker runs one program, so these are the state of the module.
        resetUser32SharedState();
        resetUserAtoms();
        resetUser32Classes();
        resetDpiAwareness();
        resetFileIoState();
        cryptGuest32.forget();
        // The units of a DC are kept by its number, and the next GDI begins to count again.
        gdi?.reset();
        system.gdiContext = gdi = new GDIContext();
        const rig = create(files);
        live.push(rig);
        return rig;
    }]);
}

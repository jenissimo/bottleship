/**
 * Two guest threads on two processors: one on the main CPU, one in the worker of
 * wwt/processors/guest-processor-client.ts, under the real scheduler. The guest code is x86 that
 * counts in shared memory with `lock`, under a critical section, under an SRW lock and through host
 * calls, and takes and returns heap blocks. So a lost update, a lost wake-up, a block with two owners
 * or a register that another thread's call left behind changes a total.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { BottleShipMachine } from "../../src/worker/wwt/machine";
import { WwtCompiler } from "../../src/worker/wwt/translator";
import { WwtCpu } from "../../src/worker/wwt/cpu";
import { installWwtHypercall } from "../../src/worker/wwt/hypercall";
import { writeHeapSlabStubs } from "../../src/worker/modules/kernel32/heap-slab-stubs";
import { resetAllSrwLocks } from "../../src/worker/modules/kernel32/srw-lock";
import { contendedEnter, writeSyncStubs, type SyncInlineStubs } from "../../src/worker/modules/kernel32/sync-stubs";
import { exports as sync, registerFastPathSyncFunctions } from "../../src/worker/modules/kernel32/sync";
import { exports as processes } from "../../src/worker/modules/kernel32/process/process";
import { exports as times } from "../../src/worker/modules/kernel32/time/time";
import type { FastPathImplementation } from "../../src/worker/core/thunking/thunk-dispatcher";
import { TEB_OFFSETS } from "../../src/worker/core/teb-manager";
import { setGuestProcessorCount } from "../../src/worker/core/guest-cpu-identity";
import { hypercallDataManager } from "../../src/worker/core/cpu/hypercall-data";
import { KERNEL_EVENT_HANDLE_BASE } from "../../src/worker/core/cpu/hypercall-event-mirror";
import { TimeService } from "../../src/worker/runtime/time";
import { readRetiredInsns } from "../../src/worker/core/cpu/cpu-views";
import { fpuPush } from "../../src/worker/core/fpu-helper";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { ChaoticChoice, processorChaos } from "../../src/worker/core/scheduler/processor-chaos";
import { Scheduler } from "../../src/worker/core/scheduler/scheduler";
import { SystemResourceProvider } from "../../src/worker/core/resources/system-resource-provider";
import { ThreadState, ThunkBoundaryKind, type Thread } from "../../src/worker/core/scheduler/types";
import { System } from "../../src/worker/core/system";
import { progress, untilProgress } from "./helpers/progress-wait";

const asset = (path: string) => Bun.file(new URL(`../../public/${path}`, import.meta.url)).arrayBuffer();
const compiler = await WwtCompiler.fromBytes(await asset("wwt-provider/wwt_abi11.wasm"), "fast");
/** Without the shared value (cpu.TSC_LAST) each thread has a time stamp counter of its own. */
const oneTsc = compiler.abi.cpu.TSC_LAST !== undefined;
const RAM = 64 << 20;
/** Guest code starts at 1 MiB for the scheduler. */
const CODE = 0x200000, STUBS = 0x210000, SPIN = 0x220000, DATA = 0x300000, TEBS = 0x310000, STACKS = 0x400000;
const LOCKED = DATA, GUARDED = DATA + 4, CALLED = DATA + 8, SHARED = DATA + 12, CS = DATA + 0x40, SRW = DATA + 0x80, RESULTS = DATA + 0x100, EVENTS = DATA + 0x180;
/** The heap slab: its control block (hypercall-data.ts), the bin of each size, the arena. */
const SLAB = DATA + 0x200, BINS = DATA + 0x2000, ARENA = 0x1000000, ARENA_END = 0x1800000;
/** Two larger blocks that were given back (recent-blocks.ts), so each thread always gets one. */
const RECENT = SLAB + 0x100, LARGE = 0x1900000, LARGE_SIZE = 8192;
/** The mutex mirror (hypercall-data.ts). */
const MUTEXES = 0x1a00000;
const ALLOCATED = SLAB + 0x10, FREED = SLAB + 0x14;
const TRAPS = {
    enter: 101, tryEnter: 102, leave: 103, acquireExclusive: 104, tryAcquireExclusive: 105, releaseExclusive: 106,
    acquireShared: 107, tryAcquireShared: 108, releaseShared: 109,
};
const HANDLERS: Record<number, string> = {
    101: "EnterCriticalSection", 102: "TryEnterCriticalSection", 103: "LeaveCriticalSection",
    104: "AcquireSRWLockExclusive", 106: "ReleaseSRWLockExclusive",
    204: "SetEvent", 205: "ReleaseMutex", 206: "WaitForSingleObject", 207: "Sleep", 211: "SwitchToThread",
};
const HOST = { ...sync, ...times, ...processes };
/** What the dispatcher asks before the handlers above. */
const fastPaths: Record<string, FastPathImplementation> = {};
registerFastPathSyncFunctions({ registerFastPath: (_dll: string, name: string, impl: FastPathImplementation) => { fastPaths[name] = impl; } } as never);
const HOST_CALL = 200, FINISHED = 201, HEAP_ALLOC = 202, HEAP_FREE = 203, SET_EVENT = 204, RELEASE_MUTEX = 205, WAIT = 206, SLEEP = 207, HOST_FLOAT = 208, TICK_COUNT = 209, PERF_COUNTER = 210, SWITCH_TO_THREAD = 211;
/** Those that hypercall.rs has a handler for. */
const NATIVE = [[HEAP_ALLOC, 70], [HEAP_FREE, 71], [SET_EVENT, 72], [RELEASE_MUTEX, 80], [WAIT, 81], [SLEEP, 63], [TICK_COUNT, 1], [PERF_COUNTER, 3], [SWITCH_TO_THREAD, 120]] as const;
/** Calls of the C runtime with a known answer. HOST_FLOAT is one that only the host answers. */
const TEXTS = DATA + 0x800, OPERANDS = DATA + 0x900, ANSWERS = DATA + 0xa00;
interface CrtCall { handler: number; text?: string; args?: number[]; doubles?: number[]; st?: number[]; answer: number; kind?: "eax" | "edx:eax" }
const CRT_CALLS: CrtCall[] = [
    { handler: 95, text: "1.5", answer: 1.5 },                          // atof
    { handler: 95, text: " -0.1e2", answer: -10 },
    { handler: 96, text: "2.25x", args: [0], answer: 2.25 },            // strtod
    { handler: 0, args: [77], answer: 77 },
    { handler: 45, doubles: [-2.5], answer: -3 },                       // floor
    { handler: 33, doubles: [2.25], answer: 1.5 },                      // sqrt
    { handler: 29, st: [2, 10], answer: 1024 },                         // _CIpow
    { handler: 17, st: [-1234567890123.75], answer: -1234567890123, kind: "edx:eax" }, // _ftol
    { handler: 76, text: "1234", answer: 1234, kind: "eax" },           // atoi
    { handler: 97, text: "777", args: [0, 10], answer: 777, kind: "eax" }, // strtol
];
const crtTrap = (handler: number) => handler ? 300 + handler : HOST_FLOAT;
const MAIN = 1, SECOND = 2, THIRD = 3;

let machine: BottleShipMachine, cpu: WwtCpu, mem: Uint8Array, view: DataView, stubs: SyncInlineStubs, heap: ReturnType<typeof writeHeapSlabStubs>;
let scheduler: any;
const finished = new Set<number>();
/** The guest's clocks take a step back of this counter for 2^32 instructions. */
let retired = 0, retiredSteppedBack = false;
/** What HOST_CALL does besides. */
let onHostCall: ((argument: number) => void) | undefined;
const rethrow = (error: unknown): void => { throw error; };
let onFailure = rethrow;
const system = System.getInstance() as any;
const savedProcess = system.process, savedScheduler = system.scheduler, savedHypercallData = { ...hypercallDataManager };

/** A tiny assembler: labels, and numbers as bytes. */
function assemble(at: number, parts: Array<number[] | string | { to: string; op: number[] } | { call: number }>): void {
    const labels = new Map<string, number>(), fixups: Array<[number, string]> = [];
    let pc = at;
    for (const part of parts) {
        if (typeof part === "string") labels.set(part, pc);
        else if (Array.isArray(part)) { mem.set(part, pc); pc += part.length; }
        else if ("call" in part) {
            mem[pc] = 0xe8;
            view.setInt32(pc + 1, part.call - (pc + 5), true);
            pc += 5;
        } else {
            mem.set(part.op, pc);
            pc += part.op.length + 4;
            fixups.push([pc - 4, part.to]);
        }
    }
    for (const [site, label] of fixups) view.setInt32(site, labels.get(label)! - (site + 4), true);
    cpu.invalidateCode(at, pc);
}
const u32 = (v: number) => [v & 255, (v >>> 8) & 255, (v >>> 16) & 255, (v >>> 24) & 255];
const trap = (id: number, pop: number) => [0xb8, ...u32(id), 0xba, ...u32(0xb077), 0xef, 0xc2, pop, 0];

const HOST_STUB = STUBS + 0x1000, FINISHED_STUB = STUBS + 0x1020, ALLOC_STUB = STUBS + 0x1040, FREE_STUB = STUBS + 0x1060,
    SET_STUB = STUBS + 0x1080, RELEASE_STUB = STUBS + 0x10a0, WAIT_STUB = STUBS + 0x10c0, SLEEP_STUB = STUBS + 0x10e0, CRT_STUBS = STUBS + 0x1100,
    TICK_STUB = STUBS + 0x1300, PERF_STUB = STUBS + 0x1320, SWITCH_STUB = STUBS + 0x1340;

/**
 * ebx = rounds. Each round counts once with `lock`, once inside the critical section, once inside the
 * SRW lock while it owns a heap block of up to 4 KB (small ones come from the inline stub, large ones
 * from the native handler), does floating point work whose sum depends on every round, and makes a host call every 16th round.
 */
function writeProgram(rounds: number): void {
    assemble(CODE, [
        [0xbb, ...u32(rounds)],                                  // mov ebx, rounds
        [0xd9, 0xee],                                            // fldz
        [0x31, 0xf6],                                            // xor esi, esi
        "round",
        [0xf0, 0xff, 0x05, ...u32(LOCKED)],                      // lock inc [LOCKED]
        [0x68, ...u32(CS)], { call: stubs.enterStub },
        [0xff, 0x05, ...u32(GUARDED)],                           // inc [GUARDED]
        [0x68, ...u32(CS)], { call: stubs.leaveStub },
        [0x89, 0xd8, 0x25, 0xff, 0x0f, 0, 0, 0x40],              // mov eax, ebx ; and eax, 0xfff ; inc eax
        [0x50, 0x6a, 0, 0x6a, 0], { call: heap.heapAllocStub },  // push eax ; push 0 ; push 0 ; call
        [0x85, 0xc0], { op: [0x0f, 0x84], to: "bad" },           // test eax, eax ; jz bad
        [0x89, 0xc7, 0x89, 0x27],                                // mov edi, eax ; mov [edi], esp
        [0x68, ...u32(SRW)], { call: stubs.acquireExclusiveStub },
        [0xff, 0x05, ...u32(SHARED)],                            // inc [SHARED]
        [0x68, ...u32(SRW)], { call: stubs.releaseExclusiveStub },
        [0x39, 0x27], { op: [0x0f, 0x85], to: "bad" },           // cmp [edi], esp ; jne bad
        [0x57, 0x6a, 0, 0x6a, 0], { call: heap.heapFreeStub },   // push edi ; push 0 ; push 0 ; call
        [0x68, ...u32(LARGE_SIZE), 0x6a, 0, 0x6a, 0], { call: heap.heapAllocStub },
        [0x85, 0xc0], { op: [0x0f, 0x84], to: "bad" },           // test eax, eax ; jz bad
        [0x89, 0xc7, 0x31, 0xc0, 0x87, 0x07],                    // mov edi, eax ; xor eax, eax ; xchg [edi], eax
        [0x85, 0xc0], { op: [0x0f, 0x85], to: "bad" },           // test eax, eax ; jnz bad
        [0x89, 0x27, 0x89, 0xa7, ...u32(LARGE_SIZE - 4)],        // mov [edi], esp ; mov [edi+LARGE_SIZE-4], esp
        [0x39, 0x27], { op: [0x0f, 0x85], to: "bad" },           // cmp [edi], esp ; jne bad
        [0x57, 0x6a, 0, 0x6a, 0], { call: heap.heapFreeStub },
        [0xd9, 0xe8, 0xde, 0xc1],                                // fld1 ; faddp
        [0x46],                                                  // inc esi
        [0xf7, 0xc3, 15, 0, 0, 0], { op: [0x0f, 0x85], to: "next" }, // test ebx, 15 ; jnz next
        [0x53], { call: HOST_STUB },                             // push ebx ; call
        [0x39, 0xd8], { op: [0x0f, 0x85], to: "bad" },           // cmp eax, ebx ; jne bad
        "next",
        [0x4b], { op: [0x0f, 0x85], to: "round" },               // dec ebx ; jnz round
        [0x83, 0xec, 4, 0xdb, 0x1c, 0x24],                       // sub esp, 4 ; fistp dword [esp]
        [0x56], { call: FINISHED_STUB },                         // push esi ; call
        [0xeb, 0xfe],
        "bad", [0x68, 0xff, 0xff, 0xff, 0xff], { call: FINISHED_STUB }, [0xeb, 0xfe],
    ]);
}

/**
 * ebx = rounds. A thread waits for its own event, counts, sets the other thread's and counts once more
 * inside the mutex. So each event has to arrive for the next round, and the mutex is wanted by both.
 */
function writeTurns(rounds: number, mutex: number, events: Array<[thread: number, own: number, other: number]>): void {
    for (const [thread, own, other] of events) {
        view.setUint32(EVENTS + thread * 8, own, true);
        view.setUint32(EVENTS + thread * 8 + 4, other, true);
    }
    assemble(CODE, [
        [0x64, 0xa1, ...u32(TEB_OFFSETS.clientIdThread)],        // mov eax, fs:[thread id]
        [0x8b, 0x34, 0xc5, ...u32(EVENTS)],                      // mov esi, [eax*8+EVENTS]
        [0x8b, 0x3c, 0xc5, ...u32(EVENTS + 4)],                  // mov edi, [eax*8+EVENTS+4]
        [0xbb, ...u32(rounds)],                                  // mov ebx, rounds
        "round",
        [0x6a, 0xff, 0x56], { call: WAIT_STUB },                 // push -1 ; push esi ; call
        [0x85, 0xc0], { op: [0x0f, 0x85], to: "bad" },           // test eax, eax ; jnz bad
        [0xff, 0x05, ...u32(LOCKED)],                            // inc [LOCKED]
        [0x57], { call: SET_STUB },                              // push edi ; call
        [0x85, 0xc0], { op: [0x0f, 0x84], to: "bad" },           // test eax, eax ; jz bad
        [0x6a, 0xff, 0x68, ...u32(mutex)], { call: WAIT_STUB },
        [0x85, 0xc0], { op: [0x0f, 0x85], to: "bad" },
        [0xff, 0x05, ...u32(GUARDED)],                           // inc [GUARDED]
        [0x68, ...u32(mutex)], { call: RELEASE_STUB },
        [0x85, 0xc0], { op: [0x0f, 0x84], to: "bad" },
        [0x4b], { op: [0x0f, 0x85], to: "round" },               // dec ebx ; jnz round
        [0x6a, 0, 0x6a, 1], { call: FINISHED_STUB }, [0xeb, 0xfe],
        "bad", [0x50, 0x6a, 0xff], { call: FINISHED_STUB }, [0xeb, 0xfe],
    ]);
}

/**
 * ebx = rounds. Each round makes every call of CRT_CALLS and counts the wrong answers in SHARED. The x87 stack
 * holds the number of calls below the operands and results, so a push or a pop too many shows in it.
 */
function writeCrtCalls(rounds: number): void {
    let text = TEXTS;
    const calls = CRT_CALLS.map(({ handler, text: string, args = [], doubles = [], st = [], answer, kind }, i) => {
        const operands = OPERANDS + 16 * i, expected = ANSWERS + 8 * i;
        const words = [...args, ...new Uint32Array(new Float64Array(doubles).buffer)];
        if (string !== undefined) {
            mem.set(new TextEncoder().encode(`${string}\0`), text);
            words.unshift(text);
            text += string.length + 1;
        }
        st.forEach((value, n) => view.setFloat64(operands + 8 * n, value, true));
        if (kind) view.setBigInt64(expected, BigInt(answer), true); else view.setFloat64(expected, answer, true);
        return [
            ...st.map((_, n) => [0xdd, 0x05, ...u32(operands + 8 * n)]),   // fld qword [operand]
            ...words.toReversed().map(word => [0x68, ...u32(word)]),       // push ...
            { call: CRT_STUBS + 32 * i }, [0x83, 0xc4, 4 * words.length],  // call ; add esp, ...
            kind === "edx:eax" ? [] : kind === "eax" ? [0x31, 0xd2]        // xor edx, edx
                : [0x83, 0xec, 8, 0xdd, 0x1c, 0x24, 0x58, 0x5a],           // sub esp, 8 ; fstp qword [esp] ; pop eax ; pop edx
            [0x3b, 0x05, ...u32(expected)], { op: [0x0f, 0x85], to: `wrong ${i}` }, // cmp eax, [expected] ; jne wrong
            [0x3b, 0x15, ...u32(expected + 4)], { op: [0x0f, 0x84], to: `right ${i}` }, // cmp edx, [expected+4] ; je right
            `wrong ${i}`, [0xf0, 0xff, 0x05, ...u32(SHARED)],              // lock inc [SHARED]
            `right ${i}`, [0xd9, 0xe8, 0xde, 0xc1],                        // fld1 ; faddp
        ];
    });
    assemble(CODE, [
        [0xbb, ...u32(rounds), 0xd9, 0xee],                      // mov ebx, rounds ; fldz
        "round", ...calls.flat(),
        [0xf0, 0xff, 0x05, ...u32(LOCKED)],                      // lock inc [LOCKED]
        [0x4b], { op: [0x0f, 0x85], to: "round" },               // dec ebx ; jnz round
        [0x83, 0xec, 4, 0xdb, 0x1c, 0x24, 0x6a, 1], { call: FINISHED_STUB }, [0xeb, 0xfe], // sub esp, 4 ; fistp dword [esp] ; push 1 ; call
    ]);
}

/** SECOND makes two calls, each with its result added up, and ends with the sum. The others wait for `event` once. */
function writeCalls(event: number, calls: Array<{ stub: number; args: number[] }>): void {
    assemble(CODE, [
        [0x64, 0xa1, ...u32(TEB_OFFSETS.clientIdThread)],        // mov eax, fs:[thread id]
        [0x83, 0xf8, SECOND], { op: [0x0f, 0x84], to: "second" }, // cmp eax, SECOND ; je second
        [0x6a, 0xff, 0x68, ...u32(event)], { call: WAIT_STUB },  // push -1 ; push event ; call
        [0x50, 0x6a, 1], { call: FINISHED_STUB }, [0xeb, 0xfe],  // push eax ; push 1 ; call
        "second", [0x31, 0xdb],                                  // xor ebx, ebx
        ...calls.flatMap(({ stub, args }) => [
            ...args.toReversed().map(arg => [0x68, ...u32(arg)]), { call: stub }, [0x01, 0xc3], // push ... ; call ; add ebx, eax
        ]),
        [0x53, 0x6a, 2], { call: FINISHED_STUB }, [0xeb, 0xfe],
    ]);
}

function addThread(id: number): Thread {
    const stackTop = STACKS + id * 0x10000, teb = TEBS + id * 0x1000;
    view.setUint32(teb + TEB_OFFSETS.clientIdThread, id, true);
    const t: Thread = {
        id, handle: SystemResourceProvider.getInstance().registerKernelObject({ kind: "thread", threadId: id }),
        state: ThreadState.RUNNING, context: null, stackBase: stackTop - 0x10000, stackSize: 0x10000, stackTop,
        startAddress: CODE, parameter: 0, waitInfo: null, exitCode: null, tlsValues: new Map(), lastError: 0,
        suspendCount: 0, priority: 0, lastSwitchTime: 0, lastSwitchInsn: 0, tebAddress: teb, kernelPinCount: 0,
        apcQueue: [], quitPosted: false, quitExitCode: 0, asyncParkGeneration: 0,
    };
    scheduler.threads.set(id, t);
    cpu.reg32.fill(0);
    cpu.reg32[4] = stackTop - 0x100;
    cpu.instruction_pointer[0] = CODE;
    cpu.flags[0] = 0x202;
    cpu.segment_offsets[4] = teb;
    cpu.fpu_stack_ptr[0] = 0;
    cpu.fpu_stack_empty[0] = 0xff;
    return t;
}

beforeAll(async () => {
    machine = new BottleShipMachine(compiler, RAM);
    await machine.init();
    await machine.wallClock!.init();
    setGuestProcessorCount(2);
    const state = machine.nativeAlloc(4096, 4096);
    const hypercall = await installWwtHypercall(machine, RAM, state, {
        hypercall: await asset("wwt-hypercall.wasm"), d3d9Arena: await asset("wwt-d3d9-arena.wasm"),
    }, 2);
    machine.natives.hle_out32 = hypercall.directInteger!.dispatch;
    machine.natives.hle_out32_config = hypercall.directInteger!.configAddress;
    cpu = new WwtCpu(machine, RAM, hypercall, state);
    cpu.addProcessor(machine);
    mem = cpu.mem8 as Uint8Array;
    view = new DataView(mem.buffer, mem.byteOffset);
    Mem.bind(() => mem);
    let bump = STUBS;
    stubs = writeSyncStubs({ alloc: (n: number) => { const a = bump; bump += (n + 15) & ~15; return a; } }, () => mem, TRAPS, 0);
    mem.set(trap(HOST_CALL, 4), HOST_STUB);
    mem.set(trap(FINISHED, 8), FINISHED_STUB);
    mem.set(trap(HEAP_ALLOC, 12), ALLOC_STUB);
    mem.set(trap(HEAP_FREE, 12), FREE_STUB);
    mem.set(trap(SET_EVENT, 4), SET_STUB);
    mem.set(trap(RELEASE_MUTEX, 4), RELEASE_STUB);
    mem.set(trap(WAIT, 8), WAIT_STUB);
    mem.set(trap(SLEEP, 4), SLEEP_STUB);
    mem.set(trap(TICK_COUNT, 0), TICK_STUB);
    mem.set(trap(PERF_COUNTER, 4), PERF_STUB);
    mem.set(trap(SWITCH_TO_THREAD, 0), SWITCH_STUB);
    CRT_CALLS.forEach(({ handler }, i) => mem.set(trap(crtTrap(handler), 0), CRT_STUBS + 32 * i));
    heap = writeHeapSlabStubs({ alloc: (n: number) => { const a = bump; bump += (n + 15) & ~15; return a; } }, () => mem,
        SLAB, BINS, ALLOC_STUB, FREE_STUB);
    for (let i = 0; i < 256; i++) mem[BINS + i] = Math.max(0, 32 - Math.clz32(i));
    hypercallDataManager.initialize(cpu, hypercall.pageAddress);
    for (const [call, handler] of NATIVE) hypercallDataManager.setDispatchEntry(call, handler);
    for (const { handler } of CRT_CALLS) if (handler) hypercallDataManager.setDispatchEntry(crtTrap(handler), handler);
    hypercallDataManager.enable();
    // The slab control block (hypercall-data.ts).
    new DataView(machine.memory.buffer, hypercall.pageAddress).setUint32(0x1444, SLAB, true);
    mem.set([0xeb, 0xfe], SPIN);
    cpu.wm.exports.set_wwt_park_exit!(SPIN);
    cpu.enterProtectedMode({ eip: CODE, esp: STACKS, gdtBase: 0, idtBase: 0 });
    cpu.io.register_write(0xb077, null, undefined, undefined, (id: number) => hostCall(id >>> 0));
});
afterAll(() => {
    cpu.dispose();
    setGuestProcessorCount(1);
    Object.assign(hypercallDataManager, savedHypercallData);
});

function watchRetired(): void {
    const now = readRetiredInsns(cpu as never);
    if (((now - retired) | 0) < 0) retiredSteppedBack = true;
    retired = now;
}

/** The parts of ThunkDispatcher that these calls need: a blocked thread parks at the spin loop, a runnable one gets its turn. */
function hostCall(id: number): void {
    const esp = cpu.reg32[4]! >>> 0, argument = view.getUint32(esp + 4, true), me = scheduler.getCurrentThreadId();
    watchRetired();
    if (id === HOST_CALL) {
        view.setUint32(CALLED, view.getUint32(CALLED, true) + 1, true);
        cpu.reg32[0] = argument;
        onHostCall?.(argument);
        scheduler.onThunkBoundary(cpu, ThunkBoundaryKind.THUNK_STUB, 4);
        return;
    }
    if (id === HOST_FLOAT) {
        fpuPush(system.process.v86, argument);
        scheduler.onThunkBoundary(cpu, ThunkBoundaryKind.THUNK_STUB, 0);
        return;
    }
    if (id === FINISHED) {
        view.setUint32(RESULTS + me * 8, argument, true);
        view.setUint32(RESULTS + me * 8 + 4, view.getUint32(esp + 8, true), true);
        finished.add(me);
        scheduler.terminateThread(me, 0);
        scheduler.requestSwitch();
    } else {
        const name = HANDLERS[id];
        if (!name) throw new Error(`The native handler left call ${id} to the host`);
        const fast = fastPaths[name]?.(esp, view, mem, new Uint32Array(mem.buffer, mem.byteOffset, mem.length >>> 2), cpu) ?? null;
        if (fast !== null) {
            cpu.reg32[0] = fast;
            scheduler.onThunkBoundary(cpu, ThunkBoundaryKind.THUNK_STUB, 4);
            return;
        }
        const ctx = { eax: id, esp, ecx: cpu.reg32[1], edx: cpu.reg32[2], ebx: cpu.reg32[3], ebp: cpu.reg32[5], esi: cpu.reg32[6], edi: cpu.reg32[7], eflags: 0x202 };
        const answer = HOST[name]!(ctx as never, mem, [argument, view.getUint32(esp + 8, true)] as never) as number | { value: number; blockedNoSwitch?: boolean };
        const result = typeof answer === "number" ? { value: answer } : answer;
        cpu.reg32[0] = result.value;
        if (!result.blockedNoSwitch) {
            scheduler.onThunkBoundary(cpu, ThunkBoundaryKind.THUNK_STUB, id === WAIT ? 8 : id === SWITCH_TO_THREAD ? 0 : 4);
            return;
        }
    }
    view.setUint32(esp, SPIN, true);
    cpu.instruction_pointer[0] = SPIN;
    scheduler.onThunkBoundary(cpu, ThunkBoundaryKind.SPIN_LOOP, 0);
    if (scheduler.getCurrentThread()?.state !== ThreadState.RUNNING) cpu.requestYield();
}

beforeEach(() => {
    finished.clear();
    // Only the first handles have a place in the event table, and other test files have used some up.
    (SystemResourceProvider.getInstance() as any).nextKernelHandle = KERNEL_EVENT_HANDLE_BASE;
    retired = readRetiredInsns(cpu as never);
    retiredSteppedBack = false;
    mem.fill(0, DATA, DATA + 0x1000);
    view.setInt32(CS + 4, -1, true);
    [ARENA, ARENA_END, ARENA].forEach((v, i) => view.setUint32(SLAB + 4 * i, v, true));
    view.setUint32(SLAB + 0x70, RECENT, true);
    [LARGE, LARGE_SIZE | 1, LARGE + LARGE_SIZE, LARGE_SIZE | 1].forEach((v, i) => view.setUint32(RECENT + 4 * i, v, true));
    resetAllSrwLocks();
    system.process = { getCurrentMemory: () => mem, getModule: () => undefined, v86: { cpu }, memory: { alloc: () => MUTEXES } };
    scheduler = system.scheduler = new Scheduler();
    scheduler.process = system.process;
    scheduler.spinLoopBase = SPIN;
    scheduler.spinLoopEnd = SPIN + 0x1000;
    // The event loop of the test is the host's.
    scheduler.yieldToHost = () => {};
    onFailure = rethrow;
    scheduler.attachSecondProcessor(cpu.second, (error: unknown) => onFailure(error));
    scheduler.registerNonPreemptibleRange(stubs.regionBase, stubs.atomicEnd, true);
    scheduler.registerNonPreemptibleRange(heap.regionBase, heap.regionEnd, true);
    scheduler.setContendedEnter(contendedEnter(stubs));
    // The loads are the policy's test. Here the thread is given.
    scheduler.assignSecondProcessor = () => {};
    scheduler.assignThreads([SECOND]);
    cpu.attendSecondProcessor = () => scheduler.attendSecondProcessor();
    cpu.processorNumber = second => scheduler.processorNumberOn(second);
});
afterEach(() => {
    scheduler.recallAwayThread();
    cpu.attendSecondProcessor = cpu.processorNumber = onHostCall = undefined;
    system.process = savedProcess;
    system.scheduler = savedScheduler;
});

function start(ids: number[]): void {
    for (const id of ids) {
        const t = addThread(id);
        scheduler.currentThreadId = id;
        if (id !== ids[ids.length - 1]) {
            t.context = scheduler.saveCurrentThreadContext(cpu);
            t.state = ThreadState.READY;
            scheduler.enqueueReady(id);
        }
    }
}

/** What the worker's tick does. */
async function runUntil(done: () => boolean, what: string): Promise<void> {
    await untilProgress(() => {
        scheduler.preemptAtTickBoundary(cpu);
        if (scheduler.getCurrentThread()?.state === ThreadState.RUNNING) {
            cpu.in_hlt[0] = 0;
            cpu.main_loop();
        } else {
            scheduler.serveWhileIdle(cpu);
        }
        watchRetired();
        return done();
    }, what, progress("rounds", () => view.getUint32(LOCKED, true)), { pollMs: 0 });
}
const runUntilFinished = (count: number) => runUntil(() => finished.size === count, `${count} threads finish`);
const totals = () => {
    const [locked, called, ...others] = [LOCKED, CALLED, GUARDED, SHARED, ALLOCATED, FREED].map(at => view.getUint32(at, true));
    expect(others).toEqual([locked, locked, locked, locked]);
    expect([4, 12].map(at => view.getUint32(RECENT + at, true))).toEqual([LARGE_SIZE | 1, LARGE_SIZE | 1]);
    return [locked, called];
};
const result = (id: number) => [view.getUint32(RESULTS + id * 8, true), view.getUint32(RESULTS + id * 8 + 4, true)];

const workerStarts = () => untilProgress(() => cpu.second!.prepare(), "the worker starts", progress("nothing", () => 0));

test("the worker starts when it is needed, with the code that was translated before", async () => {
    const second = cpu.second as any;
    writeProgram(1000);
    start([SECOND]);
    await runUntilFinished(1);
    expect([second.worker, second.code.length > 0, second.code.some((code: any) => code.wasm)]).toEqual([undefined, true, false]);

    const { assignSecondProcessor } = Scheduler.prototype as any;
    const choose = () => { assignSecondProcessor.call(scheduler, second, performance.now()); return scheduler.secondProcessorThreads; };
    scheduler.assignThreads([]);
    scheduler.secondChoice = { windowMs: 0, choose: () => [SECOND] };
    expect(choose()).toEqual([]);
    await workerStarts();
    expect(choose()).toEqual([SECOND]);

    expect(second.code.every((code: any) => code.sent || code.home)).toBe(true);
    const started = spyStarts();
    finished.clear();
    start([SECOND]);
    await runUntilFinished(1);
    expect(started()).toBeGreaterThan(0);
    expect(totals()).toEqual([2000, 2 * Math.floor(1000 / 16)]);
});

describe("two processors", () => {
    beforeAll(workerStarts);

    test("one thread on the second processor computes and calls as on the main CPU", async () => {
        writeProgram(5000);
        const started = spyStarts();
        start([SECOND]);
        await runUntilFinished(1);
        expect(started()).toBeGreaterThan(0);
        expect(totals()).toEqual([5000, Math.floor(5000 / 16)]);
        expect(result(SECOND)).toEqual([5000, 5000]);
        expect(retiredSteppedBack).toBe(false);
    });

    /** Leaves the processor number of CPUID in ebx, and ZF for zero. */
    const cpuNumber = [0xb8, 1, 0, 0, 0, 0x0f, 0xa2, 0xc1, 0xeb, 24]; // mov eax, 1 ; cpuid ; shr ebx, 24

    test("CPUID follows a thread to the second processor, and back to the one that another thread binds it to", async () => {
        assemble(CODE, [
            "home", cpuNumber, { op: [0x0f, 0x84], to: "home" },   // jz home
            [0xf0, 0xff, 0x05, ...u32(LOCKED)],                    // lock inc [LOCKED]
            "away", cpuNumber, { op: [0x0f, 0x85], to: "away" },   // jnz away
            [0x6a, 0, 0x6a, 1], { call: FINISHED_STUB }, [0xeb, 0xfe],
        ]);
        start([SECOND]);
        await runUntil(() => view.getUint32(LOCKED, true) === 1, "it is on the second processor");
        expect(scheduler.setThreadAffinity(SECOND, 1)).toBe(3);
        await runUntilFinished(1);
    });

    test("a thread that binds itself to each processor in turn counts two", async () => {
        const mov = (bits: number) => [0xc1, 0xe6, 4, 0x09, 0xde, 0x68, ...u32(bits)]; // shl esi, 4 ; or esi, ebx ; push mask
        assemble(CODE, [
            [0x31, 0xf6, 0x31, 0xdb],                              // xor esi, esi ; xor ebx, ebx
            ...[1, 2, 3].flatMap(mask => [mov(mask), { call: HOST_STUB }, cpuNumber]),
            [0xc1, 0xe6, 4, 0x09, 0xde, 0x6a, 0, 0x56], { call: FINISHED_STUB }, [0xeb, 0xfe],
        ]);
        onHostCall = mask => scheduler.setThreadAffinity(scheduler.getCurrentThreadId(), mask);
        start([MAIN]);
        await runUntilFinished(1);
        expect(result(MAIN)[0]).toBe(0x010);
    });

    test("two threads lose no update and no wake-up", async () => {
        const rounds = processorChaos() ? 20_000 : 200_000;
        writeProgram(rounds);
        const started = spyStarts();
        start([MAIN, SECOND]);
        await runUntilFinished(2);
        expect(started()).toBeGreaterThan(0);
        expect(totals()).toEqual([2 * rounds, 2 * Math.floor(rounds / 16)]);
        expect([result(MAIN), result(SECOND)]).toEqual([[rounds, rounds], [rounds, rounds]]);
        expect(view.getUint32(CS + 12, true)).toBe(0);
        expect(retiredSteppedBack).toBe(false);
    }, 60_000);

    test("a critical section that is held for long has one owner", async () => {
        const rounds = 1000, guards = { count: 0 };
        // Longer than the stub looks at a taken section, so EnterCriticalSection goes to the host.
        assemble(CODE, [
            [0xbb, ...u32(rounds)],                                 // mov ebx, rounds
            "round",
            [0x68, ...u32(CS)], { call: stubs.enterStub },
            [0x8b, 0x35, ...u32(GUARDED)],                          // mov esi, [GUARDED]
            [0x69, 0xcb, ...u32(0x9e3779b1), 0xc1, 0xe9, 14, 0x41], // imul ecx, ebx, ... ; shr ecx, 14 ; inc ecx
            "hold", [0x49], { op: [0x0f, 0x85], to: "hold" },       // dec ecx ; jnz hold
            [0x46, 0x89, 0x35, ...u32(GUARDED)],                    // inc esi ; mov [GUARDED], esi
            [0x68, ...u32(CS)], { call: stubs.leaveStub },
            [0xf0, 0xff, 0x05, ...u32(LOCKED)],                     // lock inc [LOCKED]
            [0x4b], { op: [0x0f, 0x85], to: "round" },              // dec ebx ; jnz round
            [0x6a, 0, 0x6a, 1], { call: FINISHED_STUB }, [0xeb, 0xfe],
        ]);
        scheduler.reportFatalGuard = () => { guards.count++; };
        start([MAIN, SECOND]);
        await runUntilFinished(2);
        expect([view.getUint32(GUARDED, true), guards.count]).toEqual([2 * rounds, 0]);
    }, 60_000);

    test("two threads that take turns through events and a mutex miss no signal", async () => {
        const event = (signaled: boolean) => scheduler.createEvent(false, signaled), [first, second] = [event(true), event(false)];
        const mutex = scheduler.createMutex(false);
        writeTurns(1000, mutex, [[MAIN, first, second], [SECOND, second, first]]);
        const started = spyStarts(), served = spyServed();
        start([MAIN, SECOND]);
        await runUntilFinished(2);
        expect(started()).toBeGreaterThan(0);
        expect([LOCKED, GUARDED].map(at => view.getUint32(at, true))).toEqual([2000, 2000]);
        expect([result(MAIN), result(SECOND)]).toEqual([[1, 0], [1, 0]]);
        // It makes four calls a round. How many it answers by itself depends on how the host runs both workers.
        expect(served()).toBeLessThan(4 * 1000);
    }, 60_000);

    test("a thread that sleeps on its processor for an event can be called back, and gets the signal at home", async () => {
        const [first, second] = [true, false].map(signaled => scheduler.createEvent(false, signaled));
        writeTurns(1000, scheduler.createMutex(false), [[MAIN, first, second], [SECOND, second, first]]);
        start([MAIN, SECOND]);
        // The other thread stands still while this looks, so the wait lasts, unless it is for the mutex.
        const pause = new Int32Array(new SharedArrayBuffer(4));
        await runUntil(() => {
            if (view.getUint32(LOCKED, true) <= 100) return false;
            for (let i = 0; i < 20 && !cpu.second!.waitsFor(second); i++) Atomics.wait(pause, 0, 0, 1);
            return cpu.second!.waitsFor(second);
        }, "it waits");
        expect(scheduler.setProcessAffinity(1)).toBe(true);
        expect([scheduler.away, cpu.second!.busy, cpu.second!.waitsFor(second)]).toEqual([null, false, false]);
        await runUntilFinished(2);
        expect([LOCKED, GUARDED].map(at => view.getUint32(at, true))).toEqual([2000, 2000]);
        expect([result(MAIN), result(SECOND)]).toEqual([[1, 0], [1, 0]]);
    }, 60_000);

    test("threads that share the second processor take turns there, and one that waits leaves it", async () => {
        const [first, second, third] = [true, false, false].map(signaled => scheduler.createEvent(false, signaled));
        writeTurns(1000, scheduler.createMutex(false), [[MAIN, first, second], [SECOND, second, third], [THIRD, third, first]]);
        scheduler.assignThreads([SECOND, THIRD]);
        const there = spyThreads();
        start([MAIN, SECOND, THIRD]);
        await runUntilFinished(3);
        expect(there()).toEqual(new Set([SECOND, THIRD]));
        expect([LOCKED, GUARDED].map(at => view.getUint32(at, true))).toEqual([3000, 3000]);
        expect([MAIN, SECOND, THIRD].map(result)).toEqual([[1, 0], [1, 0], [1, 0]]);
    }, 60_000);

    const yields = [["SwitchToThread", { call: SWITCH_STUB }], ["Sleep(0)", [0x6a, 0], { call: SLEEP_STUB }]] as Array<[string, ...Part[]]>;
    test.each(yields)("a thread that waits there with %s leaves the main CPU its time", async (_name, ...yieldNow) => {
        assemble(CODE, [
            threadId, [0x83, 0xf8, SECOND], { op: JE, to: "wait" },
            [0xb9, ...u32(50_000_000)], "work", [0x49], { op: JNE, to: "work" }, // mov ecx, ... ; dec ecx ; jnz work
            countRound, [0x6a, 0, 0x6a, 1], { call: FINISHED_STUB }, [0xeb, 0xfe],
            "wait", ...yieldNow,
            [0x83, 0x3d, ...u32(LOCKED), 0], { op: JE, to: "wait" },  // cmp [LOCKED], 0 ; je wait
            [0x6a, 0, 0x6a, 1], { call: FINISHED_STUB }, [0xeb, 0xfe],
        ]);
        const served = spyServed();
        start([MAIN, SECOND]);
        await runUntilFinished(2);
        // The end of the thread, and code that it did not have yet.
        expect(served()).toBeLessThan(12);
    });

    test.each(yields)("%s there gives the processor to another thread that waits for it", async (_name, ...yieldNow) => {
        const event = scheduler.createEvent(false, false);
        assemble(CODE, [
            threadId, [0x83, 0xf8, THIRD], { op: JE, to: "third" }, [0x83, 0xf8, SECOND], { op: JE, to: "second" },
            "main", [0x83, 0x3d, ...u32(LOCKED), 0], { op: JE, to: "main" }, { op: [0xe9], to: "end" }, // cmp [LOCKED], 0 ; je main ; jmp end
            "second", ...yieldNow, [0x83, 0x3d, ...u32(LOCKED), 0], { op: JE, to: "second" }, { op: [0xe9], to: "end" },
            "third", [0x6a, 0xff, 0x68, ...u32(event)], { call: WAIT_STUB }, countRound, // push -1 ; push event ; call
            "end", [0x6a, 0, 0x6a, 1], { call: FINISHED_STUB }, [0xeb, 0xfe],
        ]);
        scheduler.assignThreads([SECOND, THIRD]);
        start([MAIN, SECOND, THIRD]);
        // THREAD_PRIORITY_TIME_CRITICAL, so the main CPU does not take the thread that wakes up.
        scheduler.threads.get(MAIN).priority = 15;
        await runUntil(() => scheduler.threads.get(THIRD).state === ThreadState.WAITING && scheduler.away?.id === SECOND && cpu.second!.busy, "one waits, the other yields");
        const there = spyThreads();
        scheduler.setEvent(event);
        await runUntilFinished(3);
        expect(there()).toContain(THIRD);
    });

    test("two threads that both may run there compute as before, whoever has it", async () => {
        writeProgram(50_000);
        scheduler.assignThreads([SECOND, THIRD]);
        const there = spyThreads();
        start([SECOND, THIRD]);
        await runUntilFinished(2);
        expect(there().size).toBeGreaterThan(0);
        expect(totals()).toEqual([100_000, 2 * Math.floor(50_000 / 16)]);
        expect([SECOND, THIRD].map(result)).toEqual([[50_000, 50_000], [50_000, 50_000]]);
        expect(retiredSteppedBack).toBe(false);
    }, 60_000);

    test("two threads that change places at random moments compute as before", async () => {
        // Long enough for some fifty choices.
        const rounds = 400_000;
        writeProgram(rounds);
        delete scheduler.assignSecondProcessor;
        scheduler.secondChoice = new ChaoticChoice();
        const there = spyThreads();
        start([SECOND, THIRD]);
        await runUntilFinished(2);
        expect(there()).toEqual(new Set([SECOND, THIRD]));
        expect(totals()).toEqual([2 * rounds, 2 * Math.floor(rounds / 16)]);
        expect([SECOND, THIRD].map(result)).toEqual([[rounds, rounds], [rounds, rounds]]);
        expect(retiredSteppedBack).toBe(false);
    }, 60_000);

    for (const place of ["the main CPU", "the second processor", "either, as chance has it,"]) {
        test(`C runtime calls answer in the registers of a thread on ${place}`, async () => {
            const chance = place.startsWith("either"), threads = chance ? [SECOND, THIRD] : [SECOND];
            const rounds = (chance ? 100_000 : 1000) / (processorChaos() ? 5 : 1);
            writeCrtCalls(rounds);
            if (chance) {
                delete scheduler.assignSecondProcessor;
                scheduler.secondChoice = new ChaoticChoice();
            } else if (place === "the main CPU") {
                scheduler.assignThreads([]);
            }
            const there = spyThreads();
            start(threads);
            await runUntilFinished(threads.length);
            if (chance) expect(there().size).toBeGreaterThan(0);
            else expect(there()).toEqual(new Set(place === "the main CPU" ? [] : [SECOND]));
            expect(view.getUint32(SHARED, true)).toBe(0);
            expect(threads.map(result)).toEqual(threads.map(() => [1, rounds * CRT_CALLS.length]));
        }, 60_000);
    }

    test("a thread that comes to where another one was called back goes on with its own registers", async () => {
        const rounds = 10_000_000;
        assemble(CODE, [
            { op: [0xe9], to: "start" },
            "count", [0x46, 0xc3],                                  // inc esi ; ret
            // Leaves for a function of an earlier translation, which lies before it: a thread can be stopped there.
            "add", [0x01, 0xef], { op: [0xe9], to: "count" },       // add edi, ebp ; jmp count
            "start",
            threadId, [0x89, 0xc5, 0x31, 0xf6, 0x31, 0xff],         // mov ebp, eax ; xor esi, esi ; xor edi, edi
            [0xbb, ...u32(rounds)],                                 // mov ebx, rounds
            { op: [0xe8], to: "count" },
            "round", { op: [0xe8], to: "add" },
            countRound, [0x4b], { op: JNE, to: "round" },           // dec ebx ; jnz round
            [0x57, 0x56], { call: FINISHED_STUB }, [0xeb, 0xfe],    // push edi ; push esi ; call
        ]);
        const there = spyThreads();
        start([SECOND, THIRD]);
        let turn = 0;
        await runUntil(() => { scheduler.assignThreads([++turn & 1 ? SECOND : THIRD]); return finished.size === 2; }, "both finish");
        expect(there()).toEqual(new Set([SECOND, THIRD]));
        expect([SECOND, THIRD].map(result)).toEqual([[rounds + 1, SECOND * rounds], [rounds + 1, THIRD * rounds]]);
        expect(view.getUint32(LOCKED, true)).toBe(2 * rounds);
    }, 60_000);

    test("a thread asleep on its own processor comes back when others are to share it", async () => {
        const event = scheduler.createEvent(false, false);
        writeCalls(event, [{ stub: WAIT_STUB, args: [event, 60_000] }]);
        // It sleeps there for a few milliseconds and waits at home for the rest: a look that comes later tries again.
        for (let asleep = false; !asleep;) {
            finished.clear();
            start([SECOND]);
            await runUntil(() => (asleep = cpu.second!.waitsFor(event)) || scheduler.threads.get(SECOND).state === ThreadState.WAITING, "it waits");
            if (asleep) break;
            scheduler.setEvent(event);
            await runUntilFinished(1);
        }
        scheduler.assignThreads([SECOND, THIRD]);
        expect([scheduler.away, cpu.second!.busy]).toEqual([null, false]);
        scheduler.setEvent(event);
        await runUntilFinished(1);
        expect(result(SECOND)).toEqual([2, 0]);
    });

    test("a signal that nobody has taken when its thread is called back still releases the waiting thread", async () => {
        const event = scheduler.createEvent(false, false);
        writeCalls(event, [{ stub: SET_STUB, args: [event] }]);
        start([MAIN]);
        await runUntil(() => scheduler.threads.get(MAIN).state === ThreadState.WAITING, "it waits");
        start([SECOND]);
        await untilProgress(() => {
            // Its calls are for code that it does not have yet.
            if (!cpu.second!.busy || (cpu.second!.calling && !cpu.second!.signalled)) scheduler.attendSecondProcessor(cpu);
            return cpu.second!.signalled || scheduler.threads.get(MAIN).state !== ThreadState.WAITING;
        }, "it signals", progress("state", () => cpu.second!.calling), { pollMs: 0 });
        expect(scheduler.setProcessAffinity(1)).toBe(true);
        await runUntilFinished(2);
        expect([MAIN, SECOND].map(result)).toEqual([[1, 0], [2, 1]]);
    });

    test("two signals in a row release two waiting threads", async () => {
        const event = scheduler.createEvent(false, false), set = { stub: SET_STUB, args: [event] };
        writeCalls(event, [set, set]);
        start([MAIN, THIRD]);
        await runUntil(() => [MAIN, THIRD].every(id => scheduler.threads.get(id).state === ThreadState.WAITING), "both wait");
        const started = spyStarts();
        start([SECOND]);
        await runUntilFinished(3);
        expect(started()).toBeGreaterThan(0);
        expect([MAIN, SECOND, THIRD].map(result)).toEqual([[1, 0], [2, 2], [1, 0]]);
    });

    const setClock = () => { const time = TimeService.getInstance(); time.restoreClock({ nowMs: time.nowMs() + 1000 }); };
    test.each([["", () => {}], [", also while the main CPU has not read a clock that was set", setClock]] as const)("time runs for a thread that waits or sleeps on its processor%s", async (_case, prepare) => {
        prepare();
        const WAIT_TIMEOUT = 0x102, event = scheduler.createEvent(false, false);
        writeCalls(event, [{ stub: WAIT_STUB, args: [event, 3] }, { stub: SLEEP_STUB, args: [3] }]);
        const served = spyServed(), before = performance.now();
        start([SECOND]);
        await runUntilFinished(1);
        expect(performance.now() - before).toBeGreaterThanOrEqual(6);
        expect(result(SECOND)).toEqual([2, WAIT_TIMEOUT]);
        // The end of the thread, and code that it did not have yet.
        expect(served()).toBeLessThan(12);
    });

    test("its clock is right from the start, also when the answer that starts the thread takes long", async () => {
        const TIME = DATA + 0xb00, time = TimeService.getInstance(), second = cpu.second as any;
        assemble(CODE, [
            [0x68, ...u32(TIME)], { call: PERF_STUB },             // push TIME ; call
            [0x6a, 0, 0x6a, 0], { call: FINISHED_STUB }, [0xeb, 0xfe],
        ]);
        // Afterwards it has the code and asks for nothing. With the clock set anew, earlier answers no longer count.
        start([SECOND]);
        await runUntilFinished(1);
        finished.clear();
        setClock();
        // The time in an answer is 100 ms old when it arrives.
        const setRunning = second.setRunning;
        second.setRunning = () => {
            const nowMs = spyOn(time, "nowMs").mockReturnValue(time.nowMs() - 100);
            try { setRunning.call(second); } finally { nowMs.mockRestore(); }
        };
        const before = time.nowMs();
        try {
            start([SECOND]);
            await runUntilFinished(1);
        } finally { delete second.setRunning; }
        const shown = Number(view.getBigUint64(TIME, true)) / 1000;
        expect(shown).toBeGreaterThan(before - 50);
        expect(shown).toBeLessThanOrEqual(time.nowMs());
    });

    test("threads that get bound to one processor take turns from then on", async () => {
        writeProgram(200_000);
        const started = spyStarts();
        start([MAIN, SECOND]);
        await runUntil(() => scheduler.away !== null && cpu.second!.busy, "the second processor has its thread");
        expect(scheduler.setProcessAffinity(1)).toBe(true);
        expect([scheduler.away, cpu.second!.busy, finished.size]).toEqual([null, false, 0]);
        const before = started();
        await runUntilFinished(2);
        expect(started()).toBe(before);
        expect(totals()).toEqual([400_000, 2 * Math.floor(200_000 / 16)]);
        expect([result(MAIN), result(SECOND)]).toEqual([[200_000, 200_000], [200_000, 200_000]]);
    }, 60_000);

    test("threads bound to different processors still run at once", async () => {
        writeProgram(20_000);
        const started = spyStarts();
        start([MAIN, SECOND]);
        expect([scheduler.setThreadAffinity(MAIN, 1), scheduler.setThreadAffinity(SECOND, 2)]).toEqual([3, 3]);
        await runUntilFinished(2);
        expect(started()).toBeGreaterThan(0);
        expect([result(MAIN), result(SECOND)]).toEqual([[20_000, 20_000], [20_000, 20_000]]);
    }, 60_000);

    test("an exception there that nobody handles is reported with its thread, and the others go on", async () => {
        const rounds = 1_000_000, SITE = 0x240000, REPORTED = DATA + 0xb00, failures: unknown[] = [];
        mem.set([0x8b, 0x06], SITE);                               // mov eax, [esi]
        assemble(CODE, [
            threadId, [0x83, 0xf8, SECOND], { op: JE, to: "second" },
            "wait", [0xf3, 0x90, 0x83, 0x3d, ...u32(REPORTED), 0], { op: JE, to: "wait" }, // pause ; cmp [REPORTED], 0 ; je wait
            [0xbb, ...u32(rounds)],                                // mov ebx, rounds
            "round", countRound, [0x4b], { op: JNE, to: "round" }, // dec ebx ; jnz round
            [0x6a, 0, 0x6a, 1], { call: FINISHED_STUB }, [0xeb, 0xfe],
            "second", cpuNumber, { op: JE, to: "second" },         // until it is there
            [0xbe, 0x18, 0, 0, 0],                               // mov esi, 0x18
            [0x68, ...u32(SITE), 0xc3],                            // push SITE ; ret
        ]);
        onFailure = error => {
            failures.push([(error as Error).message, scheduler.getCurrentThreadId(), cpu.instruction_pointer[0], cpu.reg32[6], cpu.segment_offsets[4]]);
            scheduler.terminateThread(SECOND, 0xc0000005);
            view.setUint32(REPORTED, 1, true);
        };
        start([MAIN, SECOND]);
        await runUntilFinished(1);
        expect(failures).toEqual([[`Unhandled WWT exception 0xc0000005 at 0x${SITE.toString(16)}`, SECOND, SITE, 0x18, TEBS + SECOND * 0x1000]]);
        expect([finished.has(MAIN), view.getUint32(LOCKED, true)]).toEqual([true, rounds]);

        // The processor is free for another thread.
        finished.clear();
        view.setUint32(LOCKED, 0, true);
        writeProgram(5000);
        scheduler.assignThreads([THIRD]);
        const there = spyThreads();
        start([THIRD]);
        await runUntilFinished(1);
        expect(there()).toEqual(new Set([THIRD]));
        expect(result(THIRD)).toEqual([5000, 5000]);
    }, 60_000);
});

type Part = Parameters<typeof assemble>[1][number];
const JB = [0x0f, 0x82], JAE = [0x0f, 0x83], JE = [0x0f, 0x84], JNE = [0x0f, 0x85];
const threadId = [0x64, 0xa1, ...u32(TEB_OFFSETS.clientIdThread)];  // mov eax, fs:[thread id]
const countRound = [0xf0, 0xff, 0x05, ...u32(LOCKED)];              // lock inc [LOCKED]

/** Each leaves the clock in edx:eax and keeps the other registers. */
const CLOCKS: Array<[name: string, read: Part[]]> = [
    ["RDTSC", [[0x0f, 0x31]]],
    // sub esp, 8 ; push esp ; call ; pop eax ; pop edx
    ["QueryPerformanceCounter", [[0x83, 0xec, 8, 0x54], { call: PERF_STUB }, [0x58, 0x5a]]],
    ["GetTickCount", [{ call: TICK_STUB }, [0x31, 0xd2]]],         // call ; xor edx, edx
];
describe.each(CLOCKS)("%s never goes back", (name, read) => {
    const clockTest = test.skipIf(name === "RDTSC" && !oneTsc);
    const LAST = DATA + 0xb00, TURN = DATA + 0xb08, WORST = DATA + 0xb0c;
    /** Counts in esi when edx:eax is before [LAST], notes the largest step back, and stores it there. */
    const compare: Part[] = [
        [0x3b, 0x15, ...u32(LAST + 4)], { op: [0x0f, 0x87], to: "good" }, { op: [0x0f, 0x82], to: "bad" }, // cmp edx, [LAST+4] ; ja ; jb
        [0x3b, 0x05, ...u32(LAST)], { op: [0x0f, 0x83], to: "good" }, // cmp eax, [LAST] ; jae good
        "bad", [0x46, 0x8b, 0x3d, ...u32(LAST), 0x29, 0xc7],       // inc esi ; mov edi, [LAST] ; sub edi, eax
        [0x3b, 0x3d, ...u32(WORST)], { op: [0x0f, 0x86], to: "good" }, [0x89, 0x3d, ...u32(WORST)], // cmp edi, [WORST] ; jbe ; mov [WORST], edi
        "good", [0xa3, ...u32(LAST), 0x89, 0x15, ...u32(LAST + 4)], // mov [LAST], eax ; mov [LAST+4], edx
    ];
    const stepsBack = (...ids: number[]) => ({ steps: ids.reduce((sum, id) => sum + result(id)[0], 0), largest: view.getUint32(WORST, true) });
    beforeAll(workerStarts);

    clockTest("for a thread that changes the processor", async () => {
        assemble(CODE, [
            [0xbb, ...u32(400), 0x31, 0xf6],                       // mov ebx, 400 ; xor esi, esi
            "round",
            [0xb9, ...u32(2000)],                                  // mov ecx, 2000
            "read", ...read, ...compare, [0x49], { op: [0x0f, 0x85], to: "read" }, // dec ecx ; jnz read
            [0x89, 0xd8, 0x83, 0xe0, 1, 0x50], { call: HOST_STUB }, // mov eax, ebx ; and eax, 1 ; push eax ; call
            [0x4b], { op: [0x0f, 0x85], to: "round" },             // dec ebx ; jnz round
            [0x6a, 0, 0x56], { call: FINISHED_STUB }, [0xeb, 0xfe],
        ]);
        onHostCall = away => { scheduler.assignThreads(away ? [SECOND] : []); cpu.requestYield(); };
        const started = spyStarts();
        start([SECOND]);
        await runUntilFinished(1);
        expect(started()).toBeGreaterThan(100);
        expect(stepsBack(SECOND)).toEqual({ steps: 0, largest: 0 });
    }, 60_000);

    clockTest.each([[1, 1], [50, 1], [1, 50]])("for two threads that read it in turns, %i and %i times", async (first, second) => {
        const rounds = processorChaos() ? 500 : 20_000;
        assemble(CODE, [
            [0xbb, ...u32(rounds), 0x31, 0xf6],                    // mov ebx, rounds ; xor esi, esi
            [0x64, 0x8b, 0x2d, ...u32(TEB_OFFSETS.clientIdThread)], // mov ebp, fs:[thread]
            "round",
            "wait", [0xf3, 0x90, 0x39, 0x2d, ...u32(TURN)], { op: [0x0f, 0x85], to: "wait" }, // pause ; cmp [TURN], ebp ; jne wait
            [0xb9, ...u32(first), 0x83, 0xfd, MAIN], { op: [0x0f, 0x84], to: "read" }, // mov ecx, first ; cmp ebp, MAIN ; je read
            [0xb9, ...u32(second)],                                // mov ecx, second
            "read", ...read, [0x49], { op: [0x0f, 0x85], to: "read" }, // dec ecx ; jnz read
            ...compare,
            [0xb8, ...u32(MAIN + SECOND), 0x29, 0xe8, 0x87, 0x05, ...u32(TURN)], // mov eax, 3 ; sub eax, ebp ; xchg [TURN], eax
            [0x4b], { op: [0x0f, 0x85], to: "round" },             // dec ebx ; jnz round
            [0x6a, 0, 0x56], { call: FINISHED_STUB }, [0xeb, 0xfe],
        ]);
        view.setUint32(TURN, MAIN, true);
        const started = spyStarts();
        start([MAIN, SECOND]);
        await runUntilFinished(2);
        expect(started()).toBeGreaterThan(0);
        expect(stepsBack(MAIN, SECOND)).toEqual({ steps: 0, largest: 0 });
    }, 60_000);
});

test.skipIf(!oneTsc).each([["the first processor", [MAIN]], ["the second", [SECOND]], ["both", [MAIN, SECOND]]] as const)(
    "a loop that reads the time stamp counter for 100 ms takes that long on %s", async (_name, ids) => {
        await workerStarts();
        const STARTED = DATA + 0xb00, CYCLES = 300_000_000;
        assemble(CODE, [
            [0xf0, 0xff, 0x05, ...u32(STARTED)],                   // lock inc [STARTED]
            "wait", [0xf3, 0x90, 0x83, 0x3d, ...u32(STARTED), ids.length], { op: JNE, to: "wait" }, // pause ; cmp [STARTED], threads ; jne
            [0x83, 0xec, 16, 0x54], { call: PERF_STUB },           // sub esp, 16 ; push esp ; call
            [0x0f, 0x31, 0x89, 0xc6, 0x89, 0xd7],                  // rdtsc ; mov esi, eax ; mov edi, edx
            [0x81, 0xc6, ...u32(CYCLES), 0x83, 0xd7, 0],           // add esi, CYCLES ; adc edi, 0
            "read", [0x0f, 0x31, 0x39, 0xfa], { op: JB, to: "read" }, // rdtsc ; cmp edx, edi ; jb read
            { op: JNE, to: "done" }, [0x39, 0xf0], { op: JB, to: "read" }, // jne done ; cmp eax, esi ; jb read
            "done", [0x8d, 0x44, 0x24, 8, 0x50], { call: PERF_STUB }, // lea eax, [esp+8] ; push eax ; call
            [0x8b, 0x44, 0x24, 8, 0x2b, 0x04, 0x24, 0x83, 0xc4, 16], // mov eax, [esp+8] ; sub eax, [esp] ; add esp, 16
            [0x6a, 0, 0x50], { call: FINISHED_STUB }, [0xeb, 0xfe],
        ]);
        // A busy machine makes single rounds longer, or shorter when the tick is late at the start.
        // A counter with another speed is wrong in all of them.
        const rounds: number[][] = [];
        while (rounds.length < 20 && !rounds.at(-1)?.every(ms => ms > 98 && ms < 105)) {
            view.setUint32(STARTED, 0, true);
            finished.clear();
            start([...ids]);
            await runUntilFinished(ids.length);
            rounds.push(ids.map(id => result(id)[0] / 1000));
        }
        for (const ms of rounds.at(-1)!) {
            expect(ms).toBeGreaterThan(98);
            expect(ms).toBeLessThan(105);
        }
    }, 60_000);

test("both processors follow a clock that was set back, also while a thread reads it on the second one", async () => {
    await workerStarts();
    const time = TimeService.getInstance(), GO_ON = DATA + 0xb00, READS = DATA + 0xb04, TIME = DATA + 0xb08;
    assemble(CODE, [
        "read", [0x68, ...u32(TIME)], { call: PERF_STUB },         // push TIME ; call
        [0xf0, 0xff, 0x05, ...u32(READS)],                         // lock inc [READS]
        [0x83, 0x3d, ...u32(GO_ON), 0], { op: [0x0f, 0x84], to: "read" }, // cmp [GO_ON], 0 ; je read
        [0x6a, 0, 0x6a, 0], { call: FINISHED_STUB }, [0xeb, 0xfe],
    ]);
    const shown = () => (view.getUint32(TIME, true) + view.getUint32(TIME + 4, true) * 2 ** 32) / 1000;
    const reads = () => view.getUint32(READS, true);
    const readAgain = async () => { const before = reads(); await runUntil(() => reads() > before + 100, "it reads the clock"); };
    const setClock = (nowMs: number) => {
        time.restoreClock({ nowMs });
        hypercallDataManager.resetInsnBaseline();
        hypercallDataManager.refreshTimeAfterThunk(cpu);
    };
    // The rest of the suite has a clock that never goes back.
    const before = time.nowMs();
    setClock(before + 3_600_000);
    try {
        for (const ids of [[MAIN], [SECOND]]) {
            view.setUint32(GO_ON, 0, true);
            finished.clear();
            start(ids);
            await readAgain();
            expect(Math.abs(shown() - time.nowMs())).toBeLessThan(1000);
            setClock(time.nowMs() - 60_000);
            await readAgain();
            expect(Math.abs(shown() - time.nowMs())).toBeLessThan(1000);
            view.setUint32(GO_ON, 1, true);
            await runUntilFinished(1);
        }
    } finally { setClock(Math.max(before, performance.now())); }
});

describe("memory that two processors share", () => {
    const X = DATA + 0x400, WORD = DATA + 0x480, TURN = DATA + 0x4c0, FLAGS = DATA + 0x500;
    const word = (at: number) => view.getUint32(at, true);
    const finish: Part[] = [[0x6a, 0, 0x6a, 1], { call: FINISHED_STUB }, [0xeb, 0xfe]];
    /** Both threads run `body` that many times. `ebx` counts down. */
    async function both(rounds: number, body: Part[], before: Part[] = [], after = finish): Promise<void> {
        assemble(CODE, [...before, [0xbb, ...u32(rounds)], "round", ...body, countRound, [0x4b], { op: JNE, to: "round" }, ...after]);
        start([MAIN, SECOND]);
        await runUntilFinished(2);
        expect(word(LOCKED)).toBe(2 * rounds);
    }

    test("a spin lock made of lock bts has one owner", async () => {
        const rounds = 500_000;
        await both(rounds, [
            [0xf0, 0x0f, 0xba, 0x2d, ...u32(WORD), 0], { op: JB, to: "round" }, // lock bts dword [WORD], 0 ; jc round
            [0xff, 0x05, ...u32(GUARDED)],                          // inc [GUARDED]
            [0xc7, 0x05, ...u32(WORD), 0, 0, 0, 0],                 // mov dword [WORD], 0
        ]);
        expect(word(GUARDED)).toBe(2 * rounds);
    });

    for (const [name, at, add] of [
        ["stc ; lock adc 0", X, [0xf9, 0xf0, 0x83, 0x15, ...u32(X), 0]],
        ["lock inc of a dword that is not aligned", X + 2, [0xf0, 0xff, 0x05, ...u32(X + 2)]],
        ["lock inc of a dword across two cache lines", X + 62, [0xf0, 0xff, 0x05, ...u32(X + 62)]],
        ["lock inc of a word across two cache lines", X + 63, [0x66, 0xf0, 0xff, 0x05, ...u32(X + 63)]],
    ] as Array<[string, number, number[]]>) test(`no addition is lost with ${name}`, async () => {
        const rounds = 1_000_000;
        await both(rounds, [add]);
        expect(name.includes("a word") ? view.getUint16(at, true) : word(at)).toBe(name.includes("a word") ? (2 * rounds) & 0xffff : 2 * rounds);
    });

    test("no change is lost with lock not and lock neg", async () => {
        const at = [0, 1, 2, 3, 4, 5, 6, 7].map(i => X + 4 * i);
        for (const a of at) view.setUint32(a + 32, 1, true);
        // An even number of times for each of the dwords.
        await both(800_000, [
            [0x89, 0xd8, 0x83, 0xe0, 7],                            // mov eax, ebx ; and eax, 7
            [0xf0, 0xf7, 0x14, 0x85, ...u32(X)],                    // lock not dword [eax*4+X]
            [0xf0, 0xf7, 0x1c, 0x85, ...u32(X + 32)],               // lock neg dword [eax*4+X+32]
        ]);
        expect(at.map(a => [word(a), word(a + 32)])).toEqual(at.map(() => [0, 1]));
    });

    test("lock neg and lock not leave the other half of the dword alone", async () => {
        view.setUint32(X, 0x00010001, true);
        // Each thread changes its own word of the dword: neg twice, not twice.
        await both(500_000, [
            [0x66, 0xf0, 0xf7, 0x1e, 0x66, 0xf0, 0xf7, 0x16],       // lock neg word [esi] ; lock not word [esi]
            [0x66, 0xf0, 0xf7, 0x16, 0x66, 0xf0, 0xf7, 0x1e],
        ], [threadId, [0x8d, 0x34, 0x45, ...u32(X - 2)]]);          // lea esi, [eax*2+X-2]
        expect(word(X)).toBe(0x00010001);
    });

    test("each thread owns a bit of one dword", async () => {
        await both(500_000, [
            [0xf0, 0x0f, 0xab, 0x35, ...u32(X)], { op: JAE, to: "was clear" }, [0x47], "was clear", // lock bts [X], esi ; jnc ; inc edi
            [0xf0, 0x0f, 0xb3, 0x35, ...u32(X)], { op: JB, to: "was set" }, [0x47], "was set",      // lock btr [X], esi ; jc ; inc edi
        ], [threadId, [0x89, 0xc6, 0x31, 0xff]],                    // mov esi, eax ; xor edi, edi
        [[0x6a, 0, 0x57], { call: FINISHED_STUB }, [0xeb, 0xfe]]);
        expect([result(MAIN)[0], result(SECOND)[0]]).toEqual([0, 0]);
    });

    test("mfence keeps a load behind the stores before it", async () => {
        const rounds = 500_000;
        // Peterson's lock.
        await both(rounds, [
            [0xc7, 0x06, 1, 0, 0, 0],                               // mov dword [esi], 1
            [0x89, 0x2d, ...u32(TURN)],                             // mov [TURN], ebp
            [0x0f, 0xae, 0xf0],                                     // mfence
            "wait",
            [0x83, 0x3f, 0], { op: JE, to: "go" },                  // cmp dword [edi], 0 ; je go
            [0x39, 0x2d, ...u32(TURN)], { op: JE, to: "wait" },     // cmp [TURN], ebp ; je wait
            "go",
            [0xff, 0x05, ...u32(GUARDED)],
            [0xc7, 0x06, 0, 0, 0, 0],                               // mov dword [esi], 0
        ], [
            threadId,
            [0x8d, 0x34, 0x85, ...u32(FLAGS)],                      // lea esi, [eax*4+FLAGS]
            [0xbd, 3, 0, 0, 0, 0x29, 0xc5],                         // mov ebp, 3 ; sub ebp, eax
            [0x8d, 0x3c, 0xad, ...u32(FLAGS)],                      // lea edi, [ebp*4+FLAGS]
        ]);
        expect(word(GUARDED)).toBe(2 * rounds);
    });

    /** One thread rewrites a function 200 times, and the other calls it each time. */
    async function changeCode(writer: number, cpuid: boolean): Promise<void> {
        const FUNCTION = 0x230000, rounds = 200;
        const [changed, used] = [scheduler.createEvent(false, false), scheduler.createEvent(false, false)];
        mem.set([0xb8, 0, 0, 0, 0, 0xc3], FUNCTION);                // mov eax, 0 ; ret
        // As in a game: its own code cannot be written, the pages of the generated code can.
        cpu.setCodePermissionReader(address => address >= FUNCTION && address < FUNCTION + 0x1000);
        assemble(CODE, [
            threadId, [0x31, 0xdb, 0x31, 0xed, 0x83, 0xf8, writer], { op: JE, to: "writer" }, // xor ebx, ebx ; xor ebp, ebp ; cmp
            "use",
            [0x43],                                                 // inc ebx
            [0x6a, 0xff, 0x68, ...u32(changed)], { call: WAIT_STUB },
            cpuid ? [0x53, 0x31, 0xc0, 0x0f, 0xa2, 0x5b] : [],      // push ebx ; xor eax, eax ; cpuid ; pop ebx
            { call: FUNCTION },
            [0x39, 0xd8], { op: JE, to: "fresh" },                  // cmp eax, ebx ; je fresh
            [0x45],                                                 // inc ebp: the old code ran
            "fresh", countRound,
            [0x68, ...u32(used)], { call: SET_STUB },
            [0x81, 0xfb, ...u32(rounds)], { op: JNE, to: "use" },   // cmp ebx, rounds
            [0x6a, 0, 0x55], { call: FINISHED_STUB }, [0xeb, 0xfe],
            "writer",
            [0x43, 0x89, 0x1d, ...u32(FUNCTION + 1)],               // inc ebx ; mov [FUNCTION+1], ebx
            [0x68, ...u32(changed)], { call: SET_STUB },
            [0x6a, 0xff, 0x68, ...u32(used)], { call: WAIT_STUB },
            [0x81, 0xfb, ...u32(rounds)], { op: JNE, to: "writer" },
            ...finish,
        ]);
        start([MAIN, SECOND]);
        try { await runUntilFinished(2); } finally { cpu.setCodePermissionReader(() => false); }
        expect(result(MAIN + SECOND - writer)[0]).toBe(0);
    }

    // CPUID after the signal is what Intel's manual asks for.
    for (const [name, writer, cpuid] of [
        ["the second processor", SECOND, true], ["the main CPU", MAIN, true], ["the second processor, without CPUID", SECOND, false],
    ] as Array<[string, number, boolean]>) test(`code that ${name} has changed runs as it is now`, () => changeCode(writer, cpuid));

    test("the second processor lets go of translations that are gone", async () => {
        const second = cpu.second as any, flags = globalThis as { __wwtNoRelink?: boolean }, known = second.code.length;
        const passed = spy("passReleases");
        flags.__wwtNoRelink = true;
        try { await changeCode(MAIN, true); } finally { delete flags.__wwtNoRelink; }
        expect(passed()).toBeGreaterThan(0);
        // It had each of the 200.
        expect(second.code.length).toBeLessThan(known + 20);
        expect(second.released.length).toBeLessThan(20);
    });
});

test("a process that starts anew may have other code where the last one had its main-only stubs", () => {
    scheduler.registerNonPreemptibleRange(CODE, CODE + 16);
    expect([cpu.second!.canRun(CODE), cpu.second!.canRun(SPIN)]).toEqual([false, false]);
    scheduler.reset();
    expect([cpu.second!.canRun(CODE), cpu.second!.canRun(SPIN)]).toEqual([true, false]);
});

test("a process on a new CPU has nothing to do with the second processor of the CPU before", async () => {
    await workerStarts();
    writeProgram(1000);
    scheduler.initialize({ ...system.process, memory: { alloc: () => 0x1b00000 } });
    scheduler.spinLoopBase = SPIN;
    scheduler.spinLoopEnd = SPIN + 0x1000;
    scheduler.assignThreads([SECOND]);
    const started = spyStarts();
    start([SECOND]);
    await runUntilFinished(1);
    expect(started()).toBe(0);
    expect(result(SECOND)).toEqual([1000, 1000]);
});

function spy(method: string): () => number {
    const second = cpu.second as any, original = second[method];
    let calls = 0;
    second[method] = (...args: unknown[]) => { calls++; return original.apply(second, args); };
    return () => { second[method] = original; return calls; };
}
const spyStarts = () => spy("start"), spyServed = () => spy("serve");
/** Which threads the second processor ran. */
function spyThreads(): () => Set<number> {
    const second = cpu.second!, start = second.start.bind(second), ran = new Set<number>();
    second.start = (eip, threadId) => { ran.add(threadId); start(eip, threadId); };
    return () => { second.start = start; return ran; };
}

/**
 * WWT traces: what a frame is depends on where it sits in the call tree. `wasm-function[5]` is
 * guest code on v86 and the dispatcher on WWT; the same `drainWriteBuffer` leaf is batched work
 * whichever engine called it.
 */
import { describe, expect, test } from "bun:test";
import { analyzeThread, computeBoundary, measureThreadCpu, reportThreadBudget } from "../analyze-trace";
import { buildFrameModel, extractModules, guestLabel, type OptBucket, type RawNode } from "../analyze-trace-engine";

const KERNEL = "wasm://wasm/3bec9422";
const GUEST_A = "wasm://wasm/000a54fe";
const GUEST_B = "wasm://wasm/0007c336";
const TRANSLATOR = "wasm://wasm/00c0de00";
const WORKER = "http://localhost:4173/assets/emulator.worker-abc.js";

type Spec = [id: number, fn: string, url: string, parent: number | undefined, selfUs: number, bucket: OptBucket];

const WWT_TREE: Spec[] = [
    [1, "(root)", "", undefined, 0, "idle"],
    [2, "tick", WORKER, 1, 5, "JS HLE + glue"],
    [3, "run", WORKER, 2, 5, "JS HLE + glue"],
    [4, "wasm-function[5]", KERNEL, 3, 70, "dispatch (WWT kernel loop)"],
    [5, "x86_5cf304", GUEST_A, 4, 200, "GAME CODE (translated x86)"],
    [6, "x86_5c97cb", GUEST_B, 5, 100, "GAME CODE (translated x86)"],
    [7, "x86_5cf304", GUEST_A, 6, 50, "GAME CODE (translated x86)"],          // recursion
    [8, "WinMain@401000", GUEST_B, 4, 40, "GAME CODE (translated x86)"],        // symbol-named entry
    [9, "helper_EvalCond", GUEST_B, 6, 10, "helpers (flags, trampolines)"],
    [10, "wasm-function[20]", KERNEL, 6, 30, "our HLE (wasm hypercalls)"],
    [11, "x86_21040aac", GUEST_A, 4, 25, "our guest-side stubs (x86)"],
    [12, "wasm-to-js", KERNEL, 6, 0, "HLE crossing (guest <-> JS)"],
    [13, "fault", WORKER, 12, 8, "HLE crossing (guest <-> JS)"],
    [14, "publishGuestState", WORKER, 13, 7, "HLE crossing (guest <-> JS)"],
    [15, "handlePortWrite", WORKER, 13, 20, "JS HLE + glue"],
    [16, "drainWriteBuffer", WORKER, 15, 60, "JS HLE + glue"],
    [17, "setRenderState", WORKER, 16, 90, "JS HLE + glue"],
    [18, "translateAt", WORKER, 3, 4, "translator (on demand)"],
    [19, "wwt_translate", TRANSLATOR, 18, 6, "translator (on demand)"],
    [20, "dlmalloc", TRANSLATOR, 19, 3, "translator (on demand)"],
    [21, "(garbage collector)", "", 1, 9, "garbage collector"],
    [22, "(idle)", "", 1, 258, "idle"],
];

function thread(tree: ReadonlyArray<readonly [number, string, string, number | undefined, number, ...unknown[]]>, key = "1:10") {
    const nodes = tree.map(([id, functionName, url, parent]) => ({
        id, callFrame: { functionName, url, lineNumber: 0, columnNumber: 0 }, ...(parent === undefined ? {} : { parent }),
    }));
    const hot = tree.filter(([, , , , us]) => us > 0);
    return analyzeThread(key, "DedicatedWorker thread [emulator]", {
        nodes: new Map(nodes.map(n => [n.id, n as RawNode])),
        samples: hot.map(([id]) => id), timeDeltas: hot.map(([, , , , us]) => us),
        startTime: 0, startTs: 1000,
    } as never);
}

describe("analyze-trace on WWT", () => {
    test("every frame lands in the bucket its position gives it", () => {
        const { model } = thread(WWT_TREE);
        expect(model.engine).toBe("wwt");
        const wrong = WWT_TREE.filter(([id, , , , , bucket]) => model.bucket(id) !== bucket)
            .map(([id, fn, , , , bucket]) => `${fn}: ${model.bucket(id)}, expected ${bucket}`);
        expect(wrong).toEqual([]);
    });

    test("the crossing is separated from the work behind it", () => {
        const c = computeBoundary(thread(WWT_TREE));
        expect(c.crossingUs).toBe(15);          // fault 8 + publishGuestState 7
        expect(c.drainUs).toBe(150);            // drainWriteBuffer 60 + setRenderState 90
        expect(c.handlerUs).toBe(20);
        expect(c.hypercallUs).toBe(30);
        expect(c.stubUs).toBe(25);
        expect(c.outsideUs).toBe(10);           // tick + run
    });

    test("a function is one row, and recursion does not double its total", () => {
        const { functions } = thread(WWT_TREE);
        const rows = functions.filter(fn => fn.guest === 0x5cf304);
        expect(rows).toHaveLength(1);
        expect(rows[0]!.selfUs).toBe(250);
        // The outer call's whole subtree, with the nested x86_5cf304 already inside it.
        expect(rows[0]!.totalUs).toBe(200 + 100 + 50 + 10 + 30 + 8 + 7 + 20 + 60 + 90);
        // wasm-function[N] is numbered per module: same name, different module, different row.
        expect(functions.find(fn => fn.frame.functionName === "WinMain@401000")!.guest).toBe(0x401000);
    });

    test("module names come from the bottleship.modules mark, through its JSON encoding", () => {
        const rows = [["speed.exe", 0x400000, 0x300000], ["empty.dll", 0x10000000, 0]];
        const mods = extractModules([{ name: "bottleship.modules", args: { data: { detail: JSON.stringify(rows) } } }]);
        expect(guestLabel(0x5cf304, mods)).toBe("speed.exe+0x1cf304");
        expect(guestLabel(0x10000000, mods)).toBe("");
        expect(guestLabel(0x21040aac, mods)).toBe("THUNK_CODE+0x40aac");
        expect(extractModules([{ name: "bottleship.modules", args: { data: { detail: "not json" } } }])).toEqual([]);
    });
});

describe("analyze-trace on v86 keeps its own rules", () => {
    test("an anonymous wasm function is guest code there, and the trap is a wasm helper", () => {
        const { model } = thread([
            [1, "(root)", "", undefined, 0],
            [2, "main_loop", "http://localhost/v86.wasm", 1, 5],
            [3, "g005cf304@t852", "wasm://wasm/000e3f9a", 2, 100],
            [4, "wasm-function[5]", "wasm://wasm/000e3f9b", 2, 100],
            [5, "io_port_write32", "http://localhost/v86.wasm", 3, 10],
            [6, "g21142c00@t9", "wasm://wasm/000e3f9c", 2, 10],
        ]);
        expect(model.engine).toBe("v86");
        expect([2, 3, 4, 5, 6].map(id => model.bucket(id))).toEqual([
            "dispatch (main_loop)", "GAME CODE (jit blocks)", "GAME CODE (jit blocks)",
            "OUT trap (our HLE boundary)", "our guest-side stubs (x86)",
        ]);
        expect(model.guestAddress(3)).toBe(0x5cf304);
    });

    test("a thread without guest code has no engine", () => {
        const nodes = new Map<number, RawNode>([[1, { id: 1, callFrame: { functionName: "submitFrame", url: WORKER, lineNumber: 0, columnNumber: 0 } }]]);
        expect(buildFrameModel(nodes, new Map()).engine).toBeNull();
    });
});

describe("sampled idle is checked against the thread's CPU clock", () => {
    const task = (ts: number, dur: number, tdur: number | undefined, tid = 10) =>
        ({ ph: "X", name: "ThreadControllerImpl::RunTask", pid: 1, tid, ts, dur, ...(tdur === undefined ? {} : { tdur }) });

    test("CPU time with no sample behind it is reported as work, and nested tasks count once", () => {
        const a = thread(WWT_TREE);              // window 1000..2000, 258 idle, 742 sampled
        const cpu = measureThreadCpu([
            task(900, 200, 200),                 // half inside the window
            task(1100, 850, 830),
            task(1200, 100, 100),                // nested in the one above
            task(1000, 1000, 1000, 11),          // another thread
        ] as never, a)!;
        expect(cpu.cpuUs).toBe(930);
        expect(cpu.unplacedUs).toBe(930 - 742);
        a.cpu = cpu;
        // 10 ms per frame: 9.3 ms busy is over a 125 FPS budget although only 7.42 was sampled.
        const table = reportThreadBudget([a], 10, 125)!;
        expect(table).toMatch(/\(guest\)\s+9\.30\s+7\.42\s+116%\s+OVER: needs -1\.3 ms/);
    });

    test("no thread clock in the trace means no claim", () => {
        expect(measureThreadCpu([task(1000, 1000, undefined)] as never, thread(WWT_TREE))).toBeNull();
        expect(measureThreadCpu([], thread(WWT_TREE))).toBeNull();
    });
});

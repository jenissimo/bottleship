/**
 * Code the guest can write leaves its translation when it writes code. Any other code only marks
 * the page it wrote to, and the writable code has the marked pages checked before it runs.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { WwtCpu } from "../../src/worker/wwt/cpu";
import { packMappedPe, readOnlyCodePrefix } from "../../src/worker/wwt/pe-aot";
import { installWwtHypercall } from "../../src/worker/wwt/hypercall";
import { BottleShipMachine } from "../../src/worker/wwt/machine";
import { WwtCompiler } from "../../src/worker/wwt/translator";
import { installFakeOpfs } from "./fixtures/fake-opfs";
import { runGuest } from "./helpers/run-guest";

const LIMIT = 4 << 20;
const PAGE = 0x1000;
const CALLER = 0x20000;
const VALUES = 0x30000;
const CODE = 0x40000;
const STACK = 0x18000;
const RET = 0xc3;

const asset = (path: string) => Bun.file(new URL(`../../public/${path}`, import.meta.url)).arrayBuffer();
const compiler = await WwtCompiler.fromBytes(process.env.BS_WWT_TEST_COMPILER
    ? await Bun.file(process.env.BS_WWT_TEST_COMPILER).arrayBuffer() : await asset("wwt-provider/wwt_abi11.wasm"), "fast");

const dword = (value: number) => [value & 255, (value >>> 8) & 255, (value >>> 16) & 255, value >>> 24];
const movEax = (value: number) => [0xb8, ...dword(value)];
const movEcx = (value: number) => [0xb9, ...dword(value)];
const store = (address: number, value: number) => [0xc7, 0x05, ...dword(address), ...dword(value)];

class Guest {
    readonly bytes: Uint8Array;
    readonly view: DataView;
    private readonly cpu: number;

    private constructor(readonly machine: BottleShipMachine, writable: (page: number) => boolean) {
        this.bytes = new Uint8Array(machine.memory.buffer);
        this.view = new DataView(machine.memory.buffer);
        this.cpu = machine.newCpu();
        machine.canWriteCode = writable;
        machine.onFault = (_cpu, code, pc) => { throw new Error(`fault ${code.toString(16)} at ${pc.toString(16)}`); };
    }

    static async create(regionOpt = 0, writable: (page: number) => boolean = page => page >= VALUES) {
        const machine = new BottleShipMachine(compiler, LIMIT, 0x40000, regionOpt);
        await machine.init();
        return new Guest(machine, writable);
    }

    /** Puts code at an address. A CALL is written as its target. */
    put(address: number, ...code: (number[] | { call: number })[]): void {
        for (const piece of code) {
            const bytes = Array.isArray(piece) ? piece : [0xe8, ...dword(piece.call - address - 5)];
            this.bytes.set(bytes, address);
            address += bytes.length;
        }
    }

    run(address: number): number {
        const { GPR, PREEMPT_AT } = this.machine.abi.cpu;
        this.view.setUint32(STACK, this.machine.stopAddress, true);
        this.view.setUint32(this.cpu + GPR + 16, STACK, true);
        this.view.setUint32(this.cpu + PREEMPT_AT, 0x70000000, true);
        expect(this.machine.run(this.cpu, address)).toBe(this.machine.stopAddress);
        expect(this.view.getUint32(this.cpu + GPR + 16, true)).toBe(STACK + 4);
        return this.view.getUint32(this.cpu + GPR, true);
    }
}

const IMMEDIATE = CODE + 1;
/** Loads ECX from memory, so that the compiler cannot tell where it points. */
const pointers: number[] = [];
const ecxTo = (address: number) => [0x8b, 0x0d, ...dword(VALUES + 12 + 4 * pointers.push(address))];

/** Ways to turn `mov eax,1` at CODE into `mov eax,5`. */
const writes: Record<string, number[]> = {
    "an absolute address": store(IMMEDIATE, 5),
    "a register": [...movEcx(IMMEDIATE), 0xc7, 0x01, ...dword(5)],
    "one byte": [0xc6, 0x05, ...dword(IMMEDIATE), 5],
    // push ebp; mov ebp,CODE+17; mov dword [ebp-16],5; pop ebp
    "EBP": [0x55, 0xbd, ...dword(IMMEDIATE + 16), 0xc7, 0x45, 0xf0, ...dword(5), 0x5d],
    // mov esi,esp; mov esp,CODE+5; push 5; mov esp,esi
    "a push": [0x89, 0xe6, 0xbc, ...dword(IMMEDIATE + 4), 0x6a, 5, 0x89, 0xf4],
    // The same from CODE+8, and on into the page before.
    "a run of pushes": [0x89, 0xe6, 0xbc, ...dword(CODE + 8), 0x68, 0, RET, 0x90, 0x90, 0x68, 0xb8, 5, 0, 0, 0x6a, 0, 0x89, 0xf4],
    "a store from the page before": store(CODE - 1, 0x0005b800),
    // mov dword [ecx],7; mov byte [ecx+9],5
    "a later field of a structure": [...ecxTo(CODE - 8), 0xc7, 0x01, ...dword(7), 0xc6, 0x41, 9, 5],
    // mov dword [ecx],7; mov byte [ecx-0xfff],5
    "an earlier field of a structure": [...ecxTo(CODE + PAGE), 0xc7, 0x01, ...dword(7), 0xc6, 0x81, ...dword(-0xfff), 5],
    // mov dword [ecx],7; the same with the next pointer
    "another pointer in the same register": [...ecxTo(VALUES + 0x100), 0xc7, 0x01, ...dword(7), ...ecxTo(IMMEDIATE), 0xc7, 0x01, ...dword(5)],
    // mov dword [ecx],7; add ecx,0x800; mov dword [ecx],5
    "a pointer that moves": [...ecxTo(IMMEDIATE - 0x800), 0xc7, 0x01, ...dword(7), 0x81, 0xc1, ...dword(0x800), 0xc7, 0x01, ...dword(5)],
    // mov ecx,2; mov byte [CODE+1+ecx-2],5
    "an index": [...movEcx(2), 0xc6, 0x81, ...dword(IMMEDIATE - 2), 5],
    // mov ecx,1; test ecx,ecx; jz over the store
    "a conditional store": [...movEcx(1), 0x85, 0xc9, 0x74, 10, ...store(IMMEDIATE, 5)],
    // mov ecx,CODE+1; mov eax,5; xchg [ecx],eax
    "XCHG": [...movEcx(IMMEDIATE), ...movEax(5), 0x87, 0x01],
    // mov ecx,CODE+1; mov eax,4; lock add [ecx],eax
    "a locked ADD": [...movEcx(IMMEDIATE), ...movEax(4), 0xf0, 0x01, 0x01],
    // mov edx,CODE+1; mov ecx,5; mov eax,1; lock cmpxchg [edx],ecx
    "CMPXCHG": [0xba, ...dword(IMMEDIATE), ...movEcx(5), ...movEax(1), 0xf0, 0x0f, 0xb1, 0x0a],
    // fld dword [VALUES]; fstp dword [CODE+1]
    "FSTP": [0xd9, 0x05, ...dword(VALUES), 0xd9, 0x1d, ...dword(IMMEDIATE)],
    // movq mm0,[VALUES+8]; movq [CODE],mm0; emms
    "MOVQ": [0x0f, 0x6f, 0x05, ...dword(VALUES + 8), 0x0f, 0x7f, 0x05, ...dword(CODE), 0x0f, 0x77],
    // cld; mov edi,CODE+1; mov eax,5; mov ecx,1; rep stosd
    "REP STOSD": [0xfc, 0xbf, ...dword(IMMEDIATE), ...movEax(5), ...movEcx(1), 0xf3, 0xab],
    // cld; mov esi,VALUES; mov edi,CODE+1; mov ecx,4; rep movsb
    "REP MOVSB": [0xfc, 0xbe, ...dword(VALUES), 0xbf, ...dword(IMMEDIATE), ...movEcx(4), 0xf3, 0xa4],
};

for (const regionOpt of [0, 1]) {
    test.each(Object.keys(writes))(`writable code runs as rewritten by read-only code through %s (opt ${regionOpt})`, async name => {
        const guest = await Guest.create(regionOpt);
        try {
            guest.view.setUint32(VALUES, 5, true);
            guest.put(VALUES + 8, [...movEax(5), RET, 0x90, 0x90], ...pointers.map(dword));
            guest.put(CODE, [...movEax(1), RET]);
            guest.put(CALLER, { call: CODE }, writes[name], { call: CODE }, [RET]);
            guest.run(CODE); // Turns tracking on, and links the code that is about to change.
            expect(guest.run(CALLER)).toBe(5);
            expect([...guest.bytes.subarray(CODE, CODE + 6)]).toEqual([...movEax(5), RET]);
            // The caller itself stays linked: only what it wrote to is translated again.
            const slot = guest.machine.lookup(CALLER);
            guest.put(CODE, movEax(1));
            guest.machine.invalidateTranslationPages(CODE >>> 12, (CODE >>> 12) + 1);
            expect(guest.run(CALLER)).toBe(5);
            expect(guest.machine.lookup(CALLER)).toBe(slot);
        } finally { guest.machine.dispose(); }
    });
}

test("a long REP STOSD marks every code page it reaches", async () => {
    const guest = await Guest.create();
    try {
        const last = CODE + 3 * PAGE;
        guest.put(CODE, [...movEax(1), RET]);
        guest.put(last, [...movEax(1), RET]);
        // cld; mov edi,CODE+0x800; mov eax,0xc3c3c3c3; mov ecx,0xa02; rep stosd
        guest.put(CALLER, { call: last }, [0xfc, 0xbf, ...dword(CODE + 0x800), ...movEax(0xc3c3c3c3), ...movEcx(0xa02), 0xf3, 0xab],
            movEax(9), { call: last }, [RET]);
        guest.run(CODE);
        expect(guest.run(CALLER)).toBe(9);
        expect(guest.run(CODE)).toBe(1);
    } finally { guest.machine.dispose(); }
});

test("writable code goes on as rewritten by the read-only code it called", async () => {
    const guest = await Guest.create();
    try {
        guest.put(CODE, { call: CALLER }, [...movEax(1), RET]);
        guest.put(CALLER, store(CODE + 6, 1), [RET]);
        expect(guest.run(CODE)).toBe(1);
        guest.put(CALLER, store(CODE + 6, 5), [RET]);
        guest.machine.invalidateTranslationPages(CALLER >>> 12, (CALLER >>> 12) + 1);
        expect(guest.run(CODE)).toBe(5);
    } finally { guest.machine.dispose(); }
});

test("code that starts on a read-only page and goes on to a writable one runs as rewritten", async () => {
    const guest = await Guest.create(0, page => page === CODE);
    try {
        const entry = CODE - 2, value = CODE + 0x100;
        guest.put(entry, [...movEax(1), RET]);
        guest.put(value, [RET]);
        // call value; call entry; mov byte [the immediate's second byte],5; call entry; ret
        guest.put(CALLER, { call: value }, { call: entry }, [0xc6, 0x05, ...dword(CODE), 5], { call: entry }, [RET]);
        expect(guest.run(CALLER)).toBe(0x501);
    } finally { guest.machine.dispose(); }
});

test("data beside code costs a check when that code runs, and no translation", async () => {
    const guest = await Guest.create();
    try {
        guest.put(CODE, [...movEax(1), RET]);
        // Three writes on the code's page, then one that ends just before it.
        guest.put(CALLER, store(CODE + 0x100, 7), store(CODE + 0x900, 7), store(CODE + 0x200, 7), [RET]);
        guest.put(CALLER + PAGE, store(CODE - 4, 7), [RET]);
        guest.run(CODE);
        guest.run(CALLER);
        guest.run(CALLER + PAGE);
        const slot = guest.machine.lookup(CODE);
        const { compiled, smcPageChecks } = guest.machine.translationStats;
        for (let i = 0; i < 10; i++) guest.run(CALLER + PAGE);
        expect(guest.run(CODE)).toBe(1);
        const checks = guest.machine.translationStats.smcPageChecks;
        for (let i = 0; i < 10; i++) guest.run(CALLER);
        expect(guest.run(CODE)).toBe(1);
        expect([guest.machine.lookup(CODE), guest.machine.translationStats.compiled]).toEqual([slot, compiled]);
        expect(checks).toBe(smcPageChecks);
        expect(guest.machine.translationStats.smcPageChecks - checks).toBeLessThanOrEqual(11);
    } finally { guest.machine.dispose(); }
});

// ---- PE images ---------------------------------------------------------------------------------

const BASE = 0x90000, ENTRY = BASE + PAGE, DATA = BASE + 2 * PAGE, SIZE = 3 * PAGE;
const HEAP = 0xb0000;
const PORT = 0x1234;

/** One read-only code section and one data section. */
function image(code: number[]): Uint8Array {
    const file = new Uint8Array(0x600), view = new DataView(file.buffer);
    const word = (at: number, value: number) => view.setUint16(at, value, true);
    const long = (at: number, value: number) => view.setUint32(at, value, true);
    const optional = 0x58;
    word(0, 0x5a4d); long(0x3c, 0x40); long(0x40, 0x4550); word(0x44, 0x14c); word(0x46, 2); word(0x54, 224); word(0x56, 0x010e);
    word(optional, 0x10b); long(optional + 0x10, PAGE); long(optional + 0x14, PAGE); long(optional + 0x1c, BASE);
    long(optional + 0x20, PAGE); long(optional + 0x24, 0x200); long(optional + 0x38, SIZE); long(optional + 0x3c, 0x200);
    word(optional + 0x44, 3); long(optional + 0x5c, 16);
    [[PAGE, 0x200, 0x60000020], [2 * PAGE, 0x400, 0xc0000040]].forEach(([rva, raw, flags], i) => {
        const at = 0x138 + 40 * i;
        long(at + 8, 0x200); long(at + 12, rva); long(at + 16, 0x200); long(at + 20, raw); long(at + 36, flags);
    });
    file.set(code, 0x200);
    return file;
}

// push edx; inc dword [DATA]; call HEAP; pop edx; out dx,eax; nop; ret
const program = image([0x52, 0xff, 0x05, ...dword(DATA), 0xe8, ...dword(HEAP - (ENTRY + 12)), 0x5a, 0xef, 0x90, RET]);

async function launch(onPhase?: (phase: string) => void) {
    const machine = new BottleShipMachine(compiler, LIMIT);
    await machine.init();
    const state = machine.nativeAlloc(PAGE, PAGE);
    const hooks = await installWwtHypercall(machine, LIMIT, state, {
        hypercall: await asset("wwt-hypercall.wasm"), d3d9Arena: await asset("wwt-d3d9-arena.wasm"),
    });
    const core = new WwtCpu(machine, LIMIT, hooks, state, () => ({ phase }) => onPhase?.(phase));
    const output: number[] = [];
    core.setCodePermissionReader(address => address >= HEAP);
    core.io.register_write(PORT, null, undefined, undefined, value => { output.push(value); core.requestYield(); });
    core.mem8.set(program.subarray(0x200, 0x400), ENTRY);
    core.mem8.set([...movEax(19), RET], HEAP);
    core.registerCodeRange(ENTRY, ENTRY + 0x200, false);
    return {
        machine, core,
        load: () => core.registerPeImage("program.exe", BASE, SIZE, program),
        call() {
            output.length = 0;
            core.enterProtectedMode({ eip: ENTRY, esp: STACK, gdtBase: 0, idtBase: 0 });
            core.reg32[2] = PORT;
            runGuest(core, () => output.length > 0);
            expect(core.reg32[4]).toBe(STACK);
            return output[0];
        },
        linked: () => core.getTranslationStats().linkedPeAot!.map(({ codeWrites }) => codeWrites),
    };
}

const globals = globalThis as { navigator?: unknown };
let navigator: PropertyDescriptor | undefined;
beforeEach(() => { navigator = Object.getOwnPropertyDescriptor(globals, "navigator"); });
afterEach(() => {
    if (navigator) Object.defineProperty(globals, "navigator", navigator);
    else delete globals.navigator;
});

test("an image returns after the program runs writable code, and the next launch starts with it", async () => {
    installFakeOpfs();
    const first = await launch();
    try {
        await first.load();
        expect(first.linked()).toEqual(["ignore"]);
        expect(first.call()).toBe(19);
        expect(first.linked()).toEqual([]);
        // The program goes on, and changes its data, while the image is built again.
        expect(first.call()).toBe(19);
        await first.machine.settlePeAotWrites();
        expect(first.linked()).toEqual(["record"]);
        const { compiled, relinked } = first.machine.translationStats;
        first.core.mem8.set(movEax(23), HEAP);
        first.core.invalidateCode(HEAP, HEAP + 5);
        expect(first.call()).toBe(23);
        expect(first.core.mem8[DATA]).toBe(3);
        expect(first.machine.translationStats.compiled + first.machine.translationStats.relinked - compiled - relinked).toBe(1);
        expect(first.linked()).toEqual(["record"]);
    } finally { first.machine.dispose(); }

    const second = await launch();
    try {
        const before = second.core.getTranslationStats().peAotCache;
        await second.load();
        expect(second.linked()).toEqual(["record"]);
        const after = second.core.getTranslationStats().peAotCache;
        expect([after.hits - before.hits, after.misses - before.misses]).toEqual([1, 0]);
        expect(second.call()).toBe(19);
        expect(second.linked()).toEqual(["record"]);
    } finally { second.machine.dispose(); }
});

test.each(["changed code", "a reset", "writable code"])("an image does not return after %s", async reason => {
    installFakeOpfs();
    const { machine, core, load, call, linked } = await launch();
    try {
        await load();
        expect(call()).toBe(19);
        expect(linked()).toEqual([]);
        if (reason === "changed code") {
            core.mem8[ENTRY + 14] = 0x91;
            core.invalidateCode(ENTRY + 14, ENTRY + 15);
        } else if (reason === "a reset") {
            core.reset();
        } else {
            core.setCodePermissionReader(() => true);
            core.updateCodePermissions(ENTRY, PAGE);
        }
        await machine.settlePeAotWrites();
        expect(linked()).toEqual([]);
    } finally { machine.dispose(); }
});

test("an image is linked again for the memory of a savestate", async () => {
    installFakeOpfs();
    const { machine, core, load, linked } = await launch();
    try {
        await load();
        const cache = () => { const { hits, misses } = core.getTranslationStats().peAotCache; return [hits, misses]; };
        for (const changed of [false, true]) {
            const [hits, misses] = cache();
            const registers = core.saveRegisters(null);
            if (changed) core.mem8[ENTRY + 14] = 0x91;
            core.restoreRegisters(registers);
            expect(linked()).toEqual([]);
            await core.relinkPeImages();
            await machine.settlePeAotWrites();
            expect(linked()).toEqual(["ignore"]);
            expect(cache()).toEqual(changed ? [hits, misses! + 1] : [hits! + 1, misses]);
        }
    } finally { machine.dispose(); }
});

test("a savestate brings an image that this session did not load", async () => {
    installFakeOpfs();
    const { machine, core, call, linked } = await launch();
    try {
        core.addRestoredPeImage("plugin.dll", BASE, SIZE, program, new Bun.CryptoHasher("sha256").update(program).digest("hex"));
        core.restoreRegisters(core.saveRegisters(null));
        expect(linked()).toEqual([]);
        await core.relinkPeImages();
        await machine.settlePeAotWrites();
        expect(linked()).toEqual(["ignore"]);
        expect(call()).toBe(19);
        await machine.settlePeAotWrites(); // The call made HEAP writable code, and the image is built again.
    } finally { machine.dispose(); }
});

test("an image whose build is overtaken by writable code is built again", async () => {
    installFakeOpfs();
    const results: number[] = [];
    const guest = await launch(phase => { if (phase === "finalizing" && !results.length) results.push(guest.call()); });
    try {
        await guest.load();
        expect(results).toEqual([19]);
        expect(guest.linked()).toEqual([]);
        await guest.machine.settlePeAotWrites();
        expect(guest.linked()).toEqual(["record"]);
        expect(guest.call()).toBe(19);
    } finally { guest.machine.dispose(); }
});

test("read-only code that a host call makes writable sees its own next write", async () => {
    installFakeOpfs();
    const { machine, core } = await launch();
    try {
        core.mem8[HEAP] = RET;
        // call HEAP; out dx,eax; mov byte [the immediate below],5; mov eax,1; out dx,eax; nop
        const at = CALLER + 5 + 1 + 7;
        core.mem8.set([0xe8, ...dword(HEAP - CALLER - 5), 0xef, 0xc6, 0x05, ...dword(at + 1), 5, ...movEax(1), 0xef, 0x90], CALLER);
        let writable = false;
        const output: number[] = [];
        core.setCodePermissionReader(address => address >= HEAP || (writable && address === CALLER));
        core.io.register_write(PORT, null, undefined, undefined, value => {
            output.push(value);
            if (output.length === 2) return core.requestYield();
            writable = true;
            core.updateCodePermissions(CALLER, PAGE);
        });
        core.enterProtectedMode({ eip: CALLER, esp: STACK, gdtBase: 0, idtBase: 0 });
        core.reg32[2] = PORT;
        runGuest(core, () => output.length >= 2);
        expect(output).toEqual([0, 5]);
    } finally { machine.dispose(); }
});

test("the first link and relink keep a flag reader beyond the first 64 KiB without a lookup table", async () => {
    installFakeOpfs();
    const { machine, core } = await launch();
    try {
        const file = new Uint8Array(0x10600);
        file.set(program);
        const view = new DataView(file.buffer);
        const write = (at: number, value: number) => view.setUint32(at, value, true);
        write(0x138 + 40 + 20, 0x10400);
        write(0xc0, 0x2000);
        write(0xc4, 40);
        write(0x1040c, 0x2060);
        write(0x10410, 0x2040);
        write(0x10440, 0x2070);
        file.set(new TextEncoder().encode("crt.dll"), 0x10460);
        file.set(new TextEncoder().encode("_chkesp"), 0x10472);
        core.mem8.set(file.subarray(0x10400), DATA);
        core.mem8.set(dword(HEAP), DATA + 0x40);
        const packed = packMappedPe(core.mem8.subarray(BASE, BASE + SIZE), file, BASE);
        const expected = readOnlyCodePrefix(packed, BASE, [{ start: ENTRY, end: ENTRY + 0x200 }])?.file ?? packed;
        expect(new TextDecoder().decode(expected.subarray(0, 0x400))).toContain("_chkesp");
        const seen: Uint8Array[] = [];
        machine.loadPeAot = async bytes => { seen.push(bytes.slice()); };
        await core.registerPeImage("checked.exe", BASE, SIZE, file);
        file.fill(0);
        core.restoreRegisters(core.saveRegisters(null));
        await core.relinkPeImages();
        expect(seen).toHaveLength(2);
        for (const bytes of seen) expect(bytes).toEqual(expected);
    } finally { machine.dispose(); }
});

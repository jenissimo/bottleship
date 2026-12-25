import { expect, test } from "bun:test";
import { IdleTranslations } from "../../src/worker/wwt/idle-translations";
import { BottleShipMachine } from "../../src/worker/wwt/machine";
import { locateTrap, WwtTrapMap } from "../../src/worker/wwt/traps";
import { WwtCompiler } from "../../src/worker/wwt/translator";

const GUEST_LIMIT = 4 << 20;
const PAGE = 0x1000;
const CODE = 0x100000;
const WRITER = CODE + 0x800;
const STACK = 0x18000;
const compiler = await WwtCompiler.fromBytes(
    await Bun.file(new URL("../../public/wwt-provider/wwt_abi11.wasm", import.meta.url)).arrayBuffer(), "fast");

const dword = (value: number) => [value & 255, (value >>> 8) & 255, (value >>> 16) & 255, value >>> 24];
const movEax = (value: number) => [0xb8, ...dword(value)];
const addEax = (value: number) => [0x05, ...dword(value)];
const storeEax = (address: number) => [0xa3, ...dword(address)];
const RET = 0xc3;

/** Runs `body` on a machine whose code pages from CODE up are writable unless `writable` says otherwise. */
async function withMachine(body: (guest: {
    machine: BottleShipMachine;
    put(address: number, code: number[]): void;
    /** Calls guest code with EAX set, and returns EAX. */
    call(address: number, eax?: number): number;
    compiled(): number;
}) => void, writable: (page: number) => boolean = () => true) {
    const machine = new BottleShipMachine(compiler, GUEST_LIMIT, 0x40000, 0);
    await machine.init();
    try {
        const cpu = machine.newCpu();
        const view = new DataView(machine.memory.buffer);
        const bytes = new Uint8Array(machine.memory.buffer);
        const { GPR, PREEMPT_AT } = machine.abi.cpu;
        machine.canWriteCode = address => address >= CODE && writable(address);
        machine.onFault = (_cpu, code, pc) => { throw new Error(`fault ${code.toString(16)} at ${pc.toString(16)}`); };
        body({
            machine,
            put: (address, code) => bytes.set(code, address),
            call(address, eax = 0) {
                view.setUint32(STACK, machine.stopAddress, true);
                view.setUint32(cpu + GPR, eax, true);
                view.setUint32(cpu + GPR + 16, STACK, true);
                view.setUint32(cpu + PREEMPT_AT, 0x70000000, true);
                expect(machine.run(cpu, address)).toBe(machine.stopAddress);
                return view.getUint32(cpu + GPR, true);
            },
            compiled: () => machine.translationStats.compiled,
        });
    } finally { machine.dispose(); }
}

test("code that cycles through patched immediates is compiled once for each of them", async () => {
    await withMachine(({ put, call, compiled, machine }) => {
        put(CODE, [...movEax(0), RET]);
        put(WRITER, [...storeEax(CODE + 1), RET]);
        const cycle = () => {
            for (let value = 1; value <= 130; value++) {
                call(WRITER, value);
                expect(call(CODE)).toBe(value);
            }
        };
        cycle();
        const first = compiled();
        cycle();
        cycle();
        expect(compiled()).toBe(first);
        expect(machine.translationStats.relinked).toBe(260);
    });
});

test("a store into one function leaves the others on its page linked", async () => {
    await withMachine(({ put, call, compiled, machine }) => {
        const neighbour = CODE + 0x100;
        put(CODE, [...movEax(1), RET]);
        put(neighbour, [...movEax(7), RET]);
        put(WRITER, [...storeEax(CODE + 1), RET]);
        call(CODE);
        call(neighbour);
        call(WRITER, 1);
        const slot = machine.lookup(neighbour), before = compiled();
        call(WRITER, 2);
        expect(machine.lookup(CODE)).toBe(0);
        expect(machine.lookup(neighbour)).toBe(slot);
        expect(call(neighbour)).toBe(7);
        expect(call(CODE)).toBe(2);
        // The new code, and the rest of the writer, resumed after its store.
        expect(compiled()).toBe(before + 2);
        // The survivor is still watched.
        put(WRITER, [...storeEax(neighbour + 1), RET]);
        machine.invalidateTranslationPages(CODE >>> 12, (CODE >>> 12) + 1);
        call(neighbour);
        call(WRITER, 9);
        expect(call(neighbour)).toBe(9);
    });
});

test("a translation returns only when all of its code does", async () => {
    await withMachine(({ put, call, compiled, machine }) => {
        // One function, patched in two places on two pages.
        const entry = CODE + PAGE - 5, second = CODE + PAGE, writer2 = WRITER + 0x40;
        put(entry, [...movEax(0), ...addEax(0), RET]);
        put(WRITER, [...storeEax(entry + 1), RET]);
        put(writer2, [...storeEax(second + 1), RET]);
        const seen = new Set<string>();
        for (const [a, b] of [[1, 10], [2, 10], [2, 20], [1, 20], [1, 10], [2, 20], [1, 20], [2, 10]]) {
            call(WRITER, a);
            call(writer2, b);
            const before = compiled();
            expect(call(entry)).toBe(a + b);
            if (seen.has(`${a}+${b}`)) expect(compiled()).toBe(before);
            seen.add(`${a}+${b}`);
        }
        expect(machine.translationStats.relinked).toBeGreaterThan(0);
    });
});

test("host writes relink the same code and never revive other code", async () => {
    await withMachine(({ put, call, compiled, machine }) => {
        const patch = (value: number) => {
            // The invalidation may come before the write, in the same turn.
            machine.invalidateTranslationPages(CODE >>> 12, (CODE >>> 12) + 1);
            put(CODE, [...movEax(value), RET]);
            return call(CODE);
        };
        expect([patch(1), patch(2)]).toEqual([1, 2]);
        const before = compiled();
        expect([patch(1), patch(2), patch(1)]).toEqual([1, 2, 1]);
        expect(compiled()).toBe(before);
        expect(patch(3)).toBe(3);
        expect(compiled()).toBe(before + 1);
    });
});

test("a store is noticed when it restores what the page held at an earlier check", async () => {
    await withMachine(({ put, call, machine }) => {
        const counter = WRITER + 0x40;
        put(CODE, [...movEax(1), RET]);
        put(WRITER, [...storeEax(CODE + 1), RET]);
        put(counter, [...storeEax(CODE + 0xff0), RET]);
        expect(call(CODE)).toBe(1);
        call(counter); // Checks the page while it holds 1.
        machine.invalidateTranslationPages(CODE >>> 12, (CODE >>> 12) + 1);
        put(CODE, movEax(2));
        expect(call(CODE)).toBe(2);
        call(WRITER, 1);
        expect(call(CODE)).toBe(1);
    });
});

test("code translated while read-only is translated again once it becomes writable", async () => {
    let writable = false;
    const target = CODE + PAGE;
    await withMachine(({ put, call, compiled, machine }) => {
        put(target, [...movEax(1), RET]);
        put(WRITER, [...storeEax(target + 1), RET]);
        call(WRITER, 1); // Writable code turns precise tracking on.
        expect(call(target)).toBe(1);
        const before = compiled();
        writable = true;
        machine.updateCodePermissions(target >>> 12, (target >>> 12) + 1);
        expect(call(target)).toBe(1);
        // The first translation does not look for writes to its own code.
        expect(compiled()).toBe(before + 1);
        call(WRITER, 5);
        expect(call(target)).toBe(5);
        writable = false;
        machine.updateCodePermissions(target >>> 12, (target >>> 12) + 1);
        expect(call(target)).toBe(5);
        expect(machine.lookup(target)).toBeGreaterThan(0);
    }, address => address < target || writable);
});

test("a relinked translation still reports its faults", async () => {
    await withMachine(({ put, call, machine }) => {
        const load = CODE + 5;
        put(CODE, [...movEax(0), 0x8b, 0x00, RET]); // mov eax,imm; mov eax,[eax]; ret
        put(WRITER, [...storeEax(CODE + 1), RET]);
        const faults: number[] = [];
        machine.onFault = (_cpu, _code, pc) => { faults.push(pc); return machine.stopAddress; };
        for (const address of [0x10, STACK, 0x10, STACK, 0x10]) {
            call(WRITER, address);
            call(CODE);
        }
        expect(faults).toEqual([load, load, load]);
        expect(machine.translationStats.relinked).toBe(3);
    });
});

const piece = (address: number, ...bytes: number[]) => [{ address, bytes: Uint8Array.from(bytes) }];

test("idle translations are given up oldest first", () => {
    const released: string[] = [];
    const idle = new IdleTranslations<string>(30, name => released.push(name));
    const memory = new Uint8Array(64);
    idle.add("a", 1, piece(1, 10), 10);
    idle.add("b", 1, piece(1, 11), 10);
    idle.add("c", 2, piece(2, 12), 10);
    memory[1] = 10;
    expect(idle.take(1, memory)).toBe("a");
    expect(idle.take(1, memory)).toBeUndefined();
    idle.add("a", 1, piece(1, 10), 10);
    idle.add("d", 3, piece(3, 13), 10);
    expect(released).toEqual(["b"]);
    expect(idle.count).toBe(3);
    idle.clear();
    expect(released.sort()).toEqual(["a", "b", "c", "d"]);
    expect(idle.take(1, memory)).toBeUndefined();
});

test("a second translation of the same code replaces the first", () => {
    const released: string[] = [];
    const idle = new IdleTranslations<string>(100, name => released.push(name));
    const memory = Uint8Array.of(0, 5);
    idle.add("old", 1, piece(1, 5), 10);
    idle.add("new", 1, piece(1, 5), 10);
    expect(released).toEqual(["old"]);
    expect(idle.take(1, memory)).toBe("new");
    expect(idle.count).toBe(0);
});

test("equal hashes do not make other code come back", () => {
    const idle = new IdleTranslations<string>(100, () => {});
    const memory = new Uint8Array(16), text = (value: string) => new TextEncoder().encode(value);
    // These two words have the same 32-bit FNV-1a hash.
    idle.add("declinate", 1, [{ address: 1, bytes: text("declinate") }], 10);
    memory.set(text("macallums"), 1);
    expect(idle.take(1, memory)).toBeUndefined();
    memory.set(text("declinate"), 1);
    expect(idle.take(1, memory)).toBe("declinate");
});

test("a module's trap sites leave and return without touching another module's", () => {
    const traps = new WwtTrapMap();
    const entries = Uint32Array.of(0x1000);
    const sites = (offset: number, eip: number) => WwtTrapMap.parse(Uint32Array.of(1, offset, eip, 0, 0).buffer);
    const eipAt = (offset: number) => {
        const error = new WebAssembly.RuntimeError("memory access out of bounds");
        Object.defineProperty(error, "stack",
            { value: `RuntimeError\n    at x86_1000 (wasm://wasm/1:wasm-function[3]:0x${offset.toString(16)})` });
        const trap = locateTrap(error)!;
        return traps.at(trap.entry, trap.offset)?.eip;
    };
    const first = sites(0x20, 0x1004), second = sites(0x30, 0x1008);
    traps.add(entries, first);
    traps.add(entries, second);
    traps.remove(entries, first);
    expect([eipAt(0x20), eipAt(0x30)]).toEqual([undefined, 0x1008]);
    traps.add(entries, first);
    expect([eipAt(0x20), eipAt(0x30)]).toEqual([0x1004, 0x1008]);
});
test("an address that keeps getting code of a new shape stays bounded", () => {
    const released: number[] = [];
    const idle = new IdleTranslations<number>(1 << 20, name => released.push(name));
    for (let length = 1; length <= 100; length++) idle.add(length, 1, piece(1, ...Array(length).fill(7)), 1);
    expect(idle.count).toBeLessThanOrEqual(8);
    expect(released.length).toBe(100 - idle.count);
});

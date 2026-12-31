import { expect, test } from "bun:test";
import { BottleShipMachine } from "../../src/worker/wwt/machine";
import { jumpTableWindows } from "../../src/worker/wwt/jump-table-windows";
import { WwtCompiler } from "../../src/worker/wwt/translator";

const ram = 4 << 20;
const code = 0x20000;
const table = 0x40010;
const stack = 0x54000;
const far = 0x30000;
const provider = process.env.WWT_TABLE_PROVIDER ?? new URL("../../public/wwt-provider/wwt_abi11.wasm", import.meta.url);

const program = new Uint8Array([
    0x83, 0xf8, 3, 0x77, 7,
    0xff, 0x24, 0x85, 0x10, 0x00, 0x04, 0x00,
    0xb8, 9, 0, 0, 0, 0xc3,
    0xb8, 10, 0, 0, 0, 0xc3,
    0xb8, 11, 0, 0, 0, 0xc3,
]);

test("table windows copy what the code's jumps read outside it", () => {
    const guest = new Uint8Array(ram);
    const words = new DataView(guest.buffer);
    expect(jumpTableWindows(program, code, guest)).toBeUndefined();
    for (const [index, target] of [code + 12, code + 18, far, code + 24].entries()) {
        words.setUint32(table + index * 4, target, true);
    }
    const records = jumpTableWindows(program, code, guest)!;
    const view = new DataView(records.buffer);
    expect([view.getUint32(0, true), view.getUint32(4, true)]).toEqual([table, 8]);
    expect([view.getUint32(8, true), view.getUint32(12, true)]).toEqual([code + 12, code + 18]);
    expect(records.length).toBe(16);
    expect(jumpTableWindows(program, table - 8, guest)).toBeUndefined();
    expect(jumpTableWindows(program, code, guest.subarray(0, table + 6), ram)!.length).toBe(12);
    expect(jumpTableWindows(program, code, guest, table + 3)).toBeUndefined();
    expect(jumpTableWindows(program.subarray(0, 11), code, guest)).toBeUndefined();
});

const bytes = await Bun.file(provider).arrayBuffer();
const compiler = await WwtCompiler.fromBytes(bytes, "fast");

test("a table that changes after translation still decides the jump", async () => {
    const machine = new BottleShipMachine(compiler, ram);
    try {
        await machine.init();
        machine.codeEnd = pc => (pc & -4096) + 64;
        const cpu = machine.newCpu();
        const memory = new Uint8Array(machine.memory.buffer);
        const view = new DataView(memory.buffer);
        const { GPR, PREEMPT_AT } = machine.abi.cpu;
        memory.set(program, code);
        memory.set([0xb8, 12, 0, 0, 0, 0xc3], far);
        const first = code + 18, second = code + 24;
        const fill = (...targets: number[]) => targets.forEach((target, index) => view.setUint32(table + index * 4, target, true));
        const execute = (index: number) => {
            new Uint32Array(memory.buffer, cpu + GPR, 8).set([index, 5, 7, 7, stack, 11, 13, 17]);
            view.setUint32(cpu + PREEMPT_AT, 0x70000000, true);
            view.setUint32(stack, machine.stopAddress, true);
            expect(machine.run(cpu, code)).toBe(machine.stopAddress);
            return view.getUint32(cpu + GPR, true);
        };
        const all = () => [0, 1, 2, 3, 4].map(execute);
        fill(first, second, second, first);
        const before = machine.translationStats.compiled;
        expect(all()).toEqual([10, 11, 11, 10, 9]);
        const hints = WebAssembly.Module.exports(compiler.module).some(e => e.name === "wwt_translate_with_data");
        if (process.env.WWT_TABLE_PROVIDER) expect(hints).toBe(true);
        if (hints) expect(machine.translationStats.compiled - before).toBe(1);
        const translated = machine.lookup(code);
        fill(second, far, first, second);
        expect(all()).toEqual([11, 12, 10, 11, 9]);
        expect(machine.lookup(code)).toBe(translated);
    } finally {
        machine.dispose();
    }
});

test("demand translation sends bounded hints only to a capable compiler", async () => {
    const local = await WwtCompiler.fromBytes(bytes, "fast");
    const exports = local["wasm"];
    const received: number[][] = [];
    local["wasm"] = {
        ...exports,
        wwt_translate_with_data(code, length, base, entries, count, known, knownCount, opt, flags, data, size) {
            const view = new DataView(exports.memory.buffer, data, size);
            received.push([size, view.getUint32(0, true), view.getUint32(4, true), view.getUint32(8, true)]);
            return exports.wwt_translate(code, length, base, entries, count, known, knownCount, opt, flags);
        },
    };
    const guest = new Uint8Array(ram);
    new DataView(guest.buffer).setUint32(table, code + 12, true);
    const page = new Uint8Array(4097);
    page.set(program);
    local.translate(page, code, [], ram, false, 1, "ignore", guest);
    local.translate(program, code, [], ram, false, 0, "ignore", guest);
    local.translate(program, code, [], table, false, 1, "ignore", guest);
    expect(received).toEqual([]);
    local.translate(page.subarray(0, 4096), code, [], ram, false, 1, "ignore", guest);
    expect(received).toEqual([[12, table, 4, code + 12]]);
});

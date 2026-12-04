import { expect, test } from "bun:test";
import { emulateWwtPortIo } from "../../src/worker/wwt/port-io";

function fixture(bytes: number[], port = 0x3b4) {
    const cpu = {
        mem8: Uint8Array.from([0, ...bytes]),
        reg32: Int32Array.of(0x12345678, 0, port),
        instruction_pointer: Int32Array.of(1),
        io: { ports: [] as Array<{ write8?: (value: number) => void } | undefined> },
    };
    return cpu;
}

test("Win9x empty ports retire writes and return all ones at each read width", () => {
    const write = fixture([0xee]);
    let retired = 0;
    expect(emulateWwtPortIo(write, 1, () => {
        expect(write.instruction_pointer[0]).toBe(2);
        retired++;
    }, true, () => true)).toBe(true);
    expect(retired).toBe(1);
    expect(write.reg32[0]).toBe(0x12345678);

    for (const [instruction, expected] of [
        [[0xec], 0x123456ff],
        [[0x66, 0xed], 0x1234ffff],
        [[0xed], -1],
    ] as const) {
        const read = fixture([...instruction], 0);
        expect(emulateWwtPortIo(read, 1, undefined, true, () => true)).toBe(true);
        expect(read.reg32[0]).toBe(expected);
        expect(read.instruction_pointer[0]).toBe(1 + instruction.length);
    }
});

test("NT and missing HLE registrations retain the original port fault", () => {
    for (const [port, legacy] of [[0x3b4, false], [0xb077, true]] as const) {
        const cpu = fixture([0xef], port);
        expect(emulateWwtPortIo(cpu, 1, undefined, true, () => legacy)).toBe(false);
        expect(cpu.instruction_pointer[0]).toBe(1);
    }
});

test("registered virtual handlers take precedence in Win9x", () => {
    const cpu = fixture([0xee]);
    let value = 0;
    cpu.io.ports[0x3b4] = { write8: byte => { value = byte; } };
    expect(emulateWwtPortIo(cpu, 1, undefined, true, () => true)).toBe(true);
    expect(value).toBe(0x78);
});

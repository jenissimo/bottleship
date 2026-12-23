import { expect, test } from "bun:test";
import { ApiTranscript } from "../../src/worker/core/thunking/api-transcript";

test("the API transcript keeps arguments within the arity and out-parameters after the return", () => {
    const memory = new DataView(new ArrayBuffer(0x30000));
    const esp = 0x20000, out = 0x21000;
    [0x11, out, 0x22, 0x33].forEach((v, i) => memory.setUint32(esp + 4 + i * 4, v, true));
    const names = ["", "kernel32:ReadFile", "user32:GetCursorPos"];
    const arity = Int8Array.of(-1, 3, -1);
    const t = new ApiTranscript();
    t.record(1, 1, 0x401000, memory, esp, memory.byteLength);
    expect(t.armed).toBe(false);

    t.arm(2);
    t.record(1, 1, 0x401000, memory, esp, memory.byteLength);
    memory.setUint32(out, 0x1234, true);
    t.recordReturn(1, memory, memory.byteLength);
    t.record(2, 2, 0x402000, memory, esp, memory.byteLength);
    t.record(2, 2, 0x402000, memory, esp, memory.byteLength);
    t.recordReturn(7, memory, memory.byteLength);

    expect(t.status()).toEqual({ armed: true, count: 2, dropped: 1, capacity: 2 });
    const [read, cursor] = t.entries(names, arity);
    expect(read).toEqual({ i: 0, thread: 1, name: "kernel32:ReadFile", caller: 0x401000,
        args: [0x11, out, 0x22, null], ret: 1, after: [null, 0x1234, null, null] });
    // The dropped third call must not take the second one's result.
    expect(cursor.ret).toBeNull();
    expect(cursor.args).toEqual([0x11, out, 0x22, 0x33]);
});

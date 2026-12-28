import { expect, test } from "bun:test";
import { getCtrl, setCtrl, CTRL_PLAY_CURSOR, CTRL_WRITE_CURSOR, CTRL_BLOCK_BYTES } from "../../src/audio/audio-ring-buffer";
import { WwtCompiler } from "../../src/worker/wwt/translator";
import { installWin64Audio } from "../../src/worker/wwt/win64/audio";
import { Win64Handles } from "../../src/worker/wwt/win64/handles";
import { Win64Machine } from "../../src/worker/wwt/win64/machine";
import { Win64Threads } from "../../src/worker/wwt/win64/threads";

test("Win64 waveOut respects the worklet cursor across wrap, completion, reset and close", async () => {
    const compiler = await WwtCompiler.fromBytes(await Bun.file("public/wwt-provider/wwt_abi11.wasm").arrayBuffer(), "fast");
    const machine = new Win64Machine(compiler, { guestMiB: 8, nativeMiB: 8, memory64: false });
    const threads = new Win64Threads(machine, new Win64Handles(), () => {});
    const { call, memory, imports } = machine;
    const stack = memory.allocate(4096) + 4096n;
    const capacity = 256 * 1024, length = capacity + 24;
    const info = memory.allocate(4096), header = info + 64n, format = info + 16n;
    const samples = memory.allocate(length);
    const audio = installWin64Audio(machine, threads);
    const original = Object.getOwnPropertyDescriptor(globalThis, "self");
    let ring: SharedArrayBuffer | undefined;
    Object.defineProperty(globalThis, "self", {
        configurable: true, value: {
            postMessage(m: { type: string; payload: { sab?: SharedArrayBuffer } }) {
                if (m.type === "audio_register") ring = m.payload.sab;
                if (m.type === "audio_unregister") ring = undefined;
            },
        },
    });
    function wave(name: string, ...args: bigint[]) {
        call.enter(machine.stop, stack, args);
        imports.dispatch(call, imports.resolve("winmm.dll", "waveOut" + name)!);
        return Number(call.reg(0));
    }
    try {
        const fmt = memory.view(format, 18);
        fmt.setUint16(0, 1, true);
        fmt.setUint16(2, 2, true);
        fmt.setUint32(4, 22050, true);
        fmt.setUint32(8, 88200, true);
        fmt.setUint16(12, 4, true);
        fmt.setUint16(14, 16, true);
        expect(wave("Open", 0n, -1n, format, 0n, 0n, 1n)).toBe(0);
        expect(ring).toBeUndefined();
        expect(wave("Open", info, -1n, format, 0n, 0n, 0n)).toBe(0);
        expect(ring).toBeDefined();
        const device = memory.u64(info);
        const flags = () => memory.u32(header + 24n);
        const op = (name: string) => wave(name, device, header, 48n);
        memory.set64(header, samples);
        memory.set32(header + 8n, length);
        memory.bytes(samples, length).fill(87);
        memory.set32(samples + BigInt(capacity), 0x01234567);
        expect(op("Write")).toBe(34);
        expect(op("PrepareHeader")).toBe(0);
        expect(op("Write")).toBe(0);
        expect(flags()).toBe(18);
        expect(getCtrl(ring!, CTRL_WRITE_CURSOR)).toBe(capacity - 4);
        expect(op("UnprepareHeader")).toBe(33);
        expect(wave("Close", device)).toBe(33);
        setCtrl(ring!, CTRL_PLAY_CURSOR, capacity - 4);
        expect(op("UnprepareHeader")).toBe(33);
        expect(getCtrl(ring!, CTRL_WRITE_CURSOR)).toBe(24);
        expect(new DataView(ring!).getUint32(CTRL_BLOCK_BYTES, true)).toBe(0x01234567);
        setCtrl(ring!, CTRL_PLAY_CURSOR, 24);
        expect(op("UnprepareHeader")).toBe(0);
        expect(flags()).toBe(1);
        expect(audio.stats.bytesPlayed).toBe(length);
        expect(op("PrepareHeader")).toBe(0);
        expect(op("Write")).toBe(0);
        const retired = ring!;
        expect(wave("Reset", device)).toBe(0);
        expect(flags()).toBe(3);
        expect(audio.stats.completed).toBe(1);
        expect(audio.stats.cancelled).toBe(1);
        memory.set32(header + 8n, 16);
        expect(op("Write")).toBe(0);
        setCtrl(retired, CTRL_PLAY_CURSOR, 16);
        expect(ring).not.toBe(retired);
        expect(getCtrl(ring!, CTRL_PLAY_CURSOR)).toBe(0);
        expect(op("UnprepareHeader")).toBe(33);
        setCtrl(ring!, CTRL_PLAY_CURSOR, 16);
        expect(op("UnprepareHeader")).toBe(0);
        expect(audio.stats.bytesPlayed).toBe(length + 16);
        expect(wave("Close", device)).toBe(0);
        expect(ring).toBeUndefined();
    } finally {
        audio.dispose();
        threads.dispose();
        if (original) Object.defineProperty(globalThis, "self", original);
        else Reflect.deleteProperty(globalThis, "self");
    }
});

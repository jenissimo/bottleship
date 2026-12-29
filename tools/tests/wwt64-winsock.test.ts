import { describe, expect, test } from "bun:test";
import { WwtCompiler } from "../../src/worker/wwt/translator";
import { Win64Handles } from "../../src/worker/wwt/win64/handles";
import { Win64Heap } from "../../src/worker/wwt/win64/heap";
import { Win64Machine } from "../../src/worker/wwt/win64/machine";
import { Win64Threads } from "../../src/worker/wwt/win64/threads";
import { installWin64Winsock } from "../../src/worker/wwt/win64/winsock";

const compiler = await WwtCompiler.fromBytes(await Bun.file("public/wwt-provider/wwt_abi11.wasm").arrayBuffer(), "fast");
const ERROR = 0xffff_ffffn;
const INVALID_SOCKET = 0xffff_ffff_ffff_ffffn;

function harness() {
    const machine = new Win64Machine(compiler, { guestMiB: 8, nativeMiB: 8, memory64: false });
    const { memory, call, imports } = machine;
    const heap = new Win64Heap(machine);
    const handles = new Win64Handles();
    installWin64Winsock(machine, { fileSystem: undefined as never }, new Win64Threads(machine, handles, () => {}).guest, handles, heap);
    const stack = memory.allocate(65536) + 65536n;
    call.setGs(memory.allocate(4096));
    const startup = memory.allocate(4096), output = startup + 512n;
    let strings = memory.allocate(4096);
    function string(value: string) {
        const pointer = strings;
        const data = new TextEncoder().encode(value + "\0");
        memory.bytes(pointer, data.length).set(data);
        strings += BigInt(data.length);
        return pointer;
    }
    function api(name: string, ...args: bigint[]): bigint {
        call.enter(machine.stop, stack, args);
        expect(imports.dispatch(call, imports.resolve("WS2_32.DLL", name)!)).toBe(machine.stop);
        return call.reg(0);
    }
    return { api, memory, startup, output, string, handles, heap };
}

describe("WWT Win64 Winsock", () => {
    test("a SOCKET fills its register, and so does INVALID_SOCKET", () => {
        const { api, startup, handles } = harness();
        expect(api("socket", 2n, 1n, 6n)).toBe(INVALID_SOCKET);
        expect(api("WSAStartup", 0x202n, startup)).toBe(0n);
        const client = api("socket", 2n, 1n, 6n);
        expect(handles.get(client)).toEqual({ kind: "socket" });
        expect(api("closesocket", client + 0x1_00000000n)).toBe(ERROR);
        expect(api("WSAGetLastError")).toBe(10038n);
        expect(api("WSACleanup")).toBe(0n);
        expect(handles.get(client)).toBeNull();
    });

    test("freeaddrinfo gives all memory of a result back", () => {
        const { api, memory, startup, output, string, heap } = harness();
        api("WSAStartup", 0x202n, startup);
        expect(api("getaddrinfo", string("localhost"), string("80"), 0n, output)).toBe(0n);
        expect(heap.snapshot().blocks).toBe(1);
        api("freeaddrinfo", memory.u64(output));
        expect(heap.snapshot().blocks).toBe(0);
    });
});

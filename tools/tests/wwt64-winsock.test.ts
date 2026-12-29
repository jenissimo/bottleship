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
    installWin64Winsock(machine, new Win64Threads(machine, handles, () => {}).guest, handles, heap);
    const stack = memory.allocate(65536) + 65536n;
    call.setGs(memory.allocate(4096));
    const startup = memory.allocate(4096), addr = startup + 512n, len = addr + 64n, output = addr + 128n;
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
    return { api, memory, startup, addr, len, output, string, handles, heap };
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

    test("numeric addresses and local host records use aligned Win64 pointers, no external resolver", () => {
        const { api, memory, startup, addr, len, output, string, heap } = harness();
        api("WSAStartup", 0x202n, startup);
        const text = string("[::1]:8080");
        memory.set32(len, 16);
        expect(api("WSAStringToAddressA", text, 23n, 0n, addr, len)).toBe(ERROR);
        expect(api("WSAGetLastError")).toBe(10014n);
        expect(memory.u32(len)).toBe(28);
        expect(api("WSAStringToAddressA", text, 23n, 0n, addr, len)).toBe(0n);
        expect(memory.view(addr, 28).getUint16(2)).toBe(8080);
        expect(memory.bytes(addr, 28)[23]).toBe(1);
        const hints = output + 32n;
        memory.set32(hints + 8n, 1);
        memory.set32(hints + 12n, 6);
        expect(api("getaddrinfo", string("localhost"), string("25565"), hints, output)).toBe(0n);
        const first = memory.u64(output), second = memory.u64(first + 40n);
        expect(memory.u32(first + 4n)).toBe(23);
        expect(memory.u64(first + 16n)).toBe(28n);
        expect(memory.u32(second + 4n)).toBe(2);
        expect(memory.u64(second + 16n)).toBe(16n);
        expect(memory.u64(second + 40n)).toBe(0n);
        const v4 = memory.u64(second + 32n);
        expect(memory.view(v4, 16).getUint16(2)).toBe(25565);
        expect(memory.u32(v4 + 4n)).toBe(0x0100007f);
        api("freeaddrinfo", first);
        expect(heap.snapshot().blocks).toBe(0);
        expect(api("getaddrinfo", string("example.invalid"), 0n, hints, output)).toBe(11001n);
        expect(memory.u64(output)).toBe(0n);
        expect(api("WSAGetLastError")).toBe(11001n);
        const host = api("gethostbyname", string("localhost"));
        expect(memory.u32(host + 16n)).toBe(0x00040002);
        expect(memory.u32(memory.u64(memory.u64(host + 24n)))).toBe(0x0100007f);
        expect(api("WSACleanup")).toBe(0n);
        expect(heap.snapshot().blocks).toBe(0);
    });
});

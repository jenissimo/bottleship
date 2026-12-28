import { describe, expect, test } from "bun:test";
import { WwtCompiler } from "../../src/worker/wwt/translator";
import { Win64Handles } from "../../src/worker/wwt/win64/handles";
import { Win64Heap } from "../../src/worker/wwt/win64/heap";
import { Win64Machine } from "../../src/worker/wwt/win64/machine";
import { installWin64Winsock } from "../../src/worker/wwt/win64/winsock";

const compiler = await WwtCompiler.fromBytes(await Bun.file("public/wwt-provider/wwt_abi11.wasm").arrayBuffer(), "fast");
const ERROR = 0xffff_ffffn;
const INVALID_SOCKET = 0xffff_ffff_ffff_ffffn;

function harness() {
    const machine = new Win64Machine(compiler, { guestMiB: 8, nativeMiB: 8, memory64: false });
    const { memory, call, imports } = machine;
    const heap = new Win64Heap(machine);
    const handles = new Win64Handles();
    const deadlines = new Map<number, () => void>();
    const network = installWin64Winsock(machine, {
        deadline(ms, expire) {
            deadlines.set(ms, expire);
            return () => { deadlines.delete(ms); };
        },
    }, handles, heap);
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
    const pending: Promise<number | bigint | void>[] = [];
    machine.suspendAsync = work => { pending.push(work); };
    function api(name: string, ...args: bigint[]): Promise<bigint> {
        call.enter(machine.stop, stack, args);
        expect(imports.dispatch(call, imports.resolve("WS2_32.DLL", name)!)).toBe(machine.stop);
        const work = pending.shift();
        if (!work) return Promise.resolve(call.reg(0));
        return work.then(value => typeof value === "bigint" ? BigInt.asUintN(64, value) : BigInt((value ?? 0) >>> 0));
    }
    return { api, memory, startup, addr, len, output, string, handles, heap, deadlines, network };
}

describe("WWT Win64 Winsock", () => {
    test("Win64 WSADATA offsets, reference counts, 64-bit SOCKET and 32-bit int failures", async () => {
        const { api, memory, startup, handles } = harness();
        expect(await api("socket", 2n, 1n, 6n)).toBe(INVALID_SOCKET);
        expect(await api("WSAGetLastError")).toBe(10093n);
        expect(await api("WSAStartup", 0n, startup)).toBe(10092n);
        expect(await api("WSAStartup", 0x202n, 0n)).toBe(10014n);
        memory.set32(startup + 408n, 0xcafebabe);
        expect(await api("WSAStartup", 0x303n, startup)).toBe(0n);
        expect(memory.u32(startup)).toBe(0x02020202);
        expect(memory.u64(startup + 8n)).toBe(0n);
        expect(memory.bytes(startup + 16n, 1)[0]).not.toBe(0);
        expect(memory.bytes(startup + 273n, 1)[0]).not.toBe(0);
        expect(memory.u32(startup + 408n)).toBe(0xcafebabe);
        expect(await api("WSAStartup", 0x101n, startup)).toBe(0n);
        expect(memory.u32(startup)).toBe(0x02020101);
        const client = await api("socket", 2n, 1n, 6n);
        expect(client).not.toBe(INVALID_SOCKET);
        expect(await api("closesocket", client + 0x1_00000000n)).toBe(ERROR);
        expect(await api("WSAGetLastError")).toBe(10038n);
        expect(await api("WSACleanup")).toBe(0n);
        expect(handles.count).toBe(1);
        expect(await api("WSACleanup")).toBe(0n);
        expect(handles.count).toBe(0);
        expect(await api("WSACleanup")).toBe(ERROR);
        expect(await api("WSAGetLastError")).toBe(10093n);
    });

    test("numeric addresses and local host records use aligned Win64 pointers, no external resolver", async () => {
        const { api, memory, startup, addr, len, output, string, heap } = harness();
        await api("WSAStartup", 0x202n, startup);
        const text = string("[::1]:8080");
        memory.set32(len, 16);
        expect(await api("WSAStringToAddressA", text, 23n, 0n, addr, len)).toBe(ERROR);
        expect(await api("WSAGetLastError")).toBe(10014n);
        expect(memory.u32(len)).toBe(28);
        expect(await api("WSAStringToAddressA", text, 23n, 0n, addr, len)).toBe(0n);
        expect(memory.view(addr, 28).getUint16(2)).toBe(8080);
        expect(memory.bytes(addr, 28)[23]).toBe(1);
        const hints = output + 32n;
        memory.set32(hints + 8n, 1);
        memory.set32(hints + 12n, 6);
        expect(await api("getaddrinfo", string("localhost"), string("25565"), hints, output)).toBe(0n);
        const first = memory.u64(output), second = memory.u64(first + 40n);
        expect(memory.u32(first + 4n)).toBe(23);
        expect(memory.u64(first + 16n)).toBe(28n);
        expect(memory.u32(second + 4n)).toBe(2);
        expect(memory.u64(second + 16n)).toBe(16n);
        expect(memory.u64(second + 40n)).toBe(0n);
        const v4 = memory.u64(second + 32n);
        expect(memory.view(v4, 16).getUint16(2)).toBe(25565);
        expect(memory.u32(v4 + 4n)).toBe(0x0100007f);
        await api("freeaddrinfo", first);
        expect(heap.snapshot().blocks).toBe(0);
        expect(await api("getaddrinfo", string("example.invalid"), 0n, hints, output)).toBe(11001n);
        expect(memory.u64(output)).toBe(0n);
        expect(await api("WSAGetLastError")).toBe(11001n);
        const host = await api("gethostbyname", string("localhost"));
        expect(memory.u32(host + 16n)).toBe(0x00040002);
        expect(memory.u32(memory.u64(memory.u64(host + 24n)))).toBe(0x0100007f);
        expect(await api("WSACleanup")).toBe(0n);
        expect(heap.snapshot().blocks).toBe(0);
    });

    test("a real virtual TCP connection wakes select and recv, handles EOF and nonblocking polling", async () => {
        const { api, memory, startup, addr, len, output, string, deadlines } = harness();
        await api("WSAStartup", 0x202n, startup);
        memory.set32(len, 16);
        expect(await api("WSAStringToAddressA", string("127.0.0.1:31234"), 2n, 0n, addr, len)).toBe(0n);
        const listener = await api("socket", 2n, 1n, 6n);
        expect(await api("bind", listener, addr, 16n)).toBe(0n);
        expect(await api("listen", listener, 3n)).toBe(0n);
        const client = await api("socket", 2n, 1n, 6n);
        expect(await api("connect", client, addr, 16n)).toBe(0n);
        const other = await api("accept", listener, 0n, 0n);
        expect(other).not.toBe(INVALID_SOCKET);
        const readset = output + 64n, timeout = output + 128n;
        memory.set32(readset, 1);
        memory.set32(readset + 4n, 0xabcd);
        memory.set64(readset + 8n, other);
        expect(await api("select", 0n, readset, 0n, 0n, timeout)).toBe(0n);
        expect(memory.u32(readset)).toBe(0);
        memory.set32(readset, 1);
        memory.set32(timeout, 1);
        const expires = api("select", 0n, readset, 0n, 0n, timeout);
        expect(deadlines.has(1000)).toBe(true);
        deadlines.get(1000)!();
        expect(await expires).toBe(0n);
        expect(memory.u32(readset)).toBe(0);
        memory.set32(readset, 1);
        const waiting = api("select", 0n, readset, 0n, 0n, timeout);
        expect(await api("send", client, string("hello"), 5n, 0n)).toBe(5n);
        expect(await waiting).toBe(1n);
        expect(deadlines.size).toBe(0);
        expect(memory.u32(readset + 4n)).toBe(0xabcd);
        expect(memory.u64(readset + 8n)).toBe(other);
        expect(await api("ioctlsocket", other, 0x4004667fn, len)).toBe(0n);
        expect(memory.u32(len)).toBe(5);
        expect(await api("recv", other, output, 32n, 0n)).toBe(5n);
        expect(Buffer.from(memory.bytes(output, 5)).toString()).toBe("hello");
        const receive = api("recv", other, output, 32n, 0n);
        expect(await api("send", client, string("ack"), 3n, 0n)).toBe(3n);
        expect(await receive).toBe(3n);
        expect(Buffer.from(memory.bytes(output, 3)).toString()).toBe("ack");
        memory.set32(len, 1);
        expect(await api("ioctlsocket", other, 0x8004667en, len)).toBe(0n);
        expect(await api("recv", other, output, 32n, 0n)).toBe(ERROR);
        expect(await api("WSAGetLastError")).toBe(10035n);
        memory.set32(len, 4);
        expect(await api("getsockopt", other, 0xffffn, 0x1007n, output, len)).toBe(0n);
        expect(memory.u32(output)).toBe(0);
        expect(await api("shutdown", client, 1n)).toBe(0n);
        expect(await api("recv", other, output, 32n, 0n)).toBe(0n);
        expect(await api("closesocket", client)).toBe(0n);
        expect(await api("closesocket", other)).toBe(0n);
        expect(await api("closesocket", listener)).toBe(0n);
        expect(await api("WSACleanup")).toBe(0n);
    });
});

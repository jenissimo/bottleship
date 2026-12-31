import { expect, test } from "bun:test";
import { System } from "../../src/worker/core/system";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { createSystemExports } from "../../src/worker/modules/user32/system";
import { readWinHelp } from "../../src/worker/modules/user32/winhelp";
import { preserveMemBinding } from "./helpers/scoped-process-state";

preserveMemBinding();

function fixture() {
    const data = new Uint8Array(1024);
    const view = new DataView(data.buffer);
    const word = (p: number, x: number) => view.setUint16(p, x, true);
    const long = (p: number, x: number) => view.setUint32(p, x, true);
    long(0, 0x35f3f);
    long(4, 16);
    long(20, 294);
    word(25, 0x293b);
    word(29, 256);
    word(57, 1);
    word(65, 4);
    word(69, 0xffff);
    let at = 71, file = 320;
    const add = (name: string, n: number) => {
        data.set(new TextEncoder().encode(name), at);
        at += name.length + 1;
        long(at, file);
        at += 4;
        long(file + 4, n);
        file += 9 + n;
        return file - n;
    };
    const sys = add("|SYSTEM", 12);
    word(sys, 0x036c);
    word(sys + 2, 33);
    word(sys + 10, 4);
    const index = add("|PhrIndex", 29);
    long(index, 1);
    long(index + 4, 1);
    long(index + 12, 4);
    data[index + 24] = 2;
    data[index + 28] = 6;
    data.set([82, 101, 97, 100], add("|PhrImage", 4));
    const links: number[] = [];
    function record(type: number, payload: number[], length: number, next: number) {
        const head = new Uint8Array(21), v = new DataView(head.buffer);
        v.setUint32(0, 21 + payload.length, true);
        v.setUint32(4, length, true);
        v.setUint32(12, next, true);
        v.setUint32(16, 21, true);
        head[20] = type;
        links.push(...head, ...payload);
    }
    record(2, [65, 0, 66, 0], 4, 37);
    record(32, [0, 3, 33], 5, 0xffffffff);
    const topic = add("|TOPIC", 12 + links.length + Math.ceil(links.length / 8));
    long(topic + 4, 12);
    let dst = topic + 12;
    while (links.length) {
        const group = links.splice(0, 8);
        data.set(group, ++dst);
        dst += group.length;
    }
    return data;
}

test("WinHelp reads a Hall phrase and a literal, omitting title macros", () => {
    expect(readWinHelp(fixture())).toEqual([{ title: "A", text: "Read!\n" }]);
});

test("incomplete directories and circular links yield no help", () => {
    const bad = fixture();
    expect(readWinHelp(bad.subarray(0, 280))).toEqual([]);
    bad[69] = bad[70] = 0;
    expect(readWinHelp(bad)).toEqual([]);
});

test("WinHelp opens the file for HELP_CONTENTS and HELP_FINDER only", async () => {
    const memory = new Uint8Array(0x11000), name = 0x10100;
    memory.set(new TextEncoder().encode("GAME.HLP\0"), name);
    Mem.bind(() => memory);
    const system = System.getInstance() as any, files = system.fileSystem, post = (globalThis as any).postMessage;
    const posted: any[] = [], data = fixture();
    system.fileSystem = { resolvePath: (path: string) => path, getFileSize: () => data.length, open: async () => ({}), read: async () => data };
    (globalThis as any).postMessage = (message: unknown) => posted.push(message);
    try {
        const { WinHelpA } = createSystemExports();
        for (const [command, answer] of [[3, 1], [0x0b, 1], [0x102, 0]] as const) {
            posted.length = 0;
            expect(await WinHelpA!({} as never, memory, [0, name, command, 0])).toBe(answer);
            expect(posted.length).toBe(answer);
        }
    } finally {
        system.fileSystem = files;
        (globalThis as any).postMessage = post;
    }
});

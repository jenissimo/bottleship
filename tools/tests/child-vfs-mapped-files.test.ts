/** A child process has its files in its parent and its views in memory of its own. Both have to agree. */
import { expect, test } from "bun:test";
import { CHILD_IO_BYTES, createChildVfsClient } from "../../src/worker/core/child-vfs";
import { Section, Sections, type View } from "../../src/worker/winapi/kernel32/sections";

const PATH = "C:\\a.dat", READ_WRITE = 0xc0000000, OPEN_EXISTING = 3, PAGE_READWRITE = 4;

/** The parent, which answers before the child begins to wait. */
function parent(contents: Uint8Array) {
    const buffer = new SharedArrayBuffer(CHILD_IO_BYTES), control = new Int32Array(buffer, 0, 2), payload = new Uint8Array(buffer, 8);
    const positions: number[] = [], state = { contents, exists: true };
    const handle = (position: number) => ({ childHandle: positions.push(position) - 1, kind: "file", path: PATH, access: READ_WRITE, source: "overlay" });
    const answers: Record<string, (id: number, value: any) => unknown> = {
        openSync: () => handle(0), duplicateHandle: (_, position) => handle(position), getFileSize: () => state.contents.length,
        tell: id => positions[id], setPosition: (id, position) => positions[id] = position,
        read(id, size) {
            const bytes = state.contents.subarray(positions[id]!, positions[id]! + size);
            positions[id]! += bytes.length;
            return { childBytes: [...bytes] };
        },
        write(id, bytes: Uint8Array) {
            state.contents.set(bytes, positions[id]!);
            positions[id]! += bytes.length;
            return bytes.length;
        },
        deleteFile: () => !(state.exists = false),
    };
    const files = createChildVfsClient(buffer, ({ method, args }) => {
        const [first, second] = args as [{ childHandle: number }, unknown];
        const reply = new TextEncoder().encode(JSON.stringify({ value: answers[method]!(first.childHandle, second) }));
        payload.set(reply);
        Atomics.store(control, 1, reply.length);
        Atomics.store(control, 0, 1);
    }, "C:\\");
    return { files, state };
}

test("views, reads and writes of a child agree, and the parent gets what a view has changed", async () => {
    const { files, state } = parent(Uint8Array.from({ length: 0x1800 }, (_, i) => i & 0xff)), ram = new Uint8Array(0x20000);
    const sections = new Sections({ allocate: () => 0x10000, free() {}, blockBytes: (address, size) => ram.subarray(address, address + size) });
    const file = files.openSync(PATH, READ_WRITE, OPEN_EXISTING)!, section = new Section(sections, 0x1800, files.duplicateHandle(file), PAGE_READWRITE);
    sections.add(files, section);
    const view = sections.map(files, section, 0, 0x2000, PAGE_READWRITE, 0) as View;
    expect(await view.block.loading).toBe(0);
    expect([...ram.subarray(view.base, view.base + 3)]).toEqual([0, 1, 2]);

    ram[view.base + 1] = 99;
    expect([...files.readSync(file, 3)!]).toEqual([0, 99, 2]);
    expect(files.writeSync(file, Uint8Array.of(77))).toBe(1);
    expect([ram[view.base + 3], state.contents[1], state.contents[3]]).toEqual([77, 1, 77]);

    expect(await files.deleteFile("C:\\other.dat")).toBe(true);
    expect(sections.isMapped(PATH)).toBe(true);
    expect(sections.unmap(files, view)).toBe(0);
    expect([...state.contents.subarray(0, 5)]).toEqual([0, 99, 2, 77, 4]);
    expect(await files.deleteFile(PATH)).toBe(true);
    expect(sections.isMapped(PATH)).toBe(false);
});

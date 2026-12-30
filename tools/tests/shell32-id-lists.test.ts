import { afterEach, beforeEach, expect, test } from "bun:test";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { System } from "../../src/worker/core/system";
import { Shell32 } from "../../src/worker/modules/shell32";
import { VirtualFileSystem } from "../../src/worker/runtime/filesystem/vfs";
import { installFakeOpfs } from "./fixtures/fake-opfs";

const OUT = 0x100, PATH = 0x200, FOREIGN = 0x800, HEAP = 0x1000;
const E_INVALIDARG = 0x80070057, E_OUTOFMEMORY = 0x8007000e;
const CSIDL_DESKTOP = 0x00, CSIDL_PERSONAL = 0x05, CSIDL_DRIVES = 0x11, CSIDL_LOCAL_APPDATA = 0x1c, CSIDL_FLAG_CREATE = 0x8000;

const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
const system = System.getInstance();
let before: Pick<System, "process" | "fileSystem">;
let mem: Uint8Array, view: DataView, top: number, vfs: VirtualFileSystem;
let exports: Shell32["exports"], allocate: (size: number) => number;

beforeEach(async () => {
    installFakeOpfs();
    before = { process: system.process, fileSystem: system.fileSystem };
    mem = new Uint8Array(0x2000);
    view = new DataView(mem.buffer);
    Mem.bind(() => mem);
    top = HEAP;
    allocate = size => { const at = top; top += size + 15 & ~15; return at; };
    vfs = new VirtualFileSystem();
    await vfs.initOverlay("shell32-id-lists");
    const shell32 = new Shell32();
    const process = {
        getCurrentMemory: () => mem, getMemory: () => mem,
        // The lists come from the task allocator of ole32.
        getModule: (name: string) => name === "ole32" ? { exports: { CoTaskMemAlloc: (_: unknown, _mem: unknown, [size]: number[]) => allocate(size!) } } : undefined,
    };
    Object.assign(system, { process, fileSystem: vfs });
    shell32.initialize(system.process!);
    exports = shell32.exports;
});

afterEach(async () => {
    await vfs.flushAll();
    Object.assign(system, before);
    if (originalNavigator) Object.defineProperty(globalThis, "navigator", originalNavigator);
    else Reflect.deleteProperty(globalThis, "navigator");
});

const call = (name: string, ...args: number[]) => Number(exports[name]!({} as never, mem, args)) >>> 0;
const listOf = (csidl: number): number => {
    expect(call("SHGetSpecialFolderLocation", 0, csidl, OUT)).toBe(0);
    return view.getUint32(OUT, true);
};
function pathOf(list: number, wide = false): string | null {
    mem.fill(0xcc, PATH, PATH + 520);
    const found = call(wide ? "SHGetPathFromIDListW" : "SHGetPathFromIDListA", list, PATH);
    let text = "";
    for (let at = PATH; ; at += wide ? 2 : 1) {
        const unit = wide ? view.getUint16(at, true) : mem[at]!;
        if (!unit) break;
        text += String.fromCharCode(unit);
    }
    expect(found).toBe(text ? 1 : 0);
    return text || null;
}

test("a list leads to the folder it was asked for", () => {
    const documents = listOf(CSIDL_PERSONAL), settings = listOf(CSIDL_LOCAL_APPDATA);
    expect(pathOf(documents)).toBe("C:\\My Documents");
    expect(pathOf(documents, true)).toBe("C:\\My Documents");
    expect(pathOf(settings)).toBe("C:\\Windows\\Local Settings\\Application Data");
    expect(vfs.directoryExists("C:\\My Documents")).toBe(true);
});

test("is as long as its items say", () => {
    const list = listOf(CSIDL_PERSONAL), size = view.getUint16(list, true);
    expect(size).toBeGreaterThan(2);
    expect(view.getUint16(list + size, true)).toBe(0);
    // What a program does to keep a list: it copies the items and the end.
    mem.copyWithin(FOREIGN, list, list + size + 2);
    expect(pathOf(FOREIGN)).toBe("C:\\My Documents");
});

test("the desktop is the empty list, and My Computer has no path", () => {
    const desktop = listOf(CSIDL_DESKTOP);
    expect(view.getUint16(desktop, true)).toBe(0);
    expect(pathOf(desktop)).not.toBeNull();
    const drives = listOf(CSIDL_DRIVES);
    expect(view.getUint16(drives, true)).not.toBe(0);
    expect(pathOf(drives)).toBeNull();
});

test("SHGetFolderLocation gives the same list", () => {
    expect(call("SHGetFolderLocation", 0, CSIDL_PERSONAL | CSIDL_FLAG_CREATE, 0, 0, OUT)).toBe(0);
    expect(pathOf(view.getUint32(OUT, true))).toBe("C:\\My Documents");
});

test("a list of somebody else, none at all and a full heap are refused", () => {
    view.setUint16(FOREIGN, 20, true);
    mem.fill(0x41, FOREIGN + 2, FOREIGN + 20);
    view.setUint16(FOREIGN + 20, 0, true);
    expect(pathOf(FOREIGN)).toBeNull();
    expect(call("SHGetPathFromIDListA", 0, PATH)).toBe(0);
    expect(call("SHGetPathFromIDListA", listOf(CSIDL_PERSONAL), 0)).toBe(0);
    expect(call("SHGetSpecialFolderLocation", 0, CSIDL_PERSONAL, 0)).toBe(E_INVALIDARG);
    allocate = () => 0;
    view.setUint32(OUT, 1, true);
    expect(call("SHGetSpecialFolderLocation", 0, CSIDL_PERSONAL, OUT)).toBe(E_OUTOFMEMORY);
    expect(view.getUint32(OUT, true)).toBe(0);
});

import { expect, test } from "bun:test";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { System } from "../../src/worker/core/system";
import { registerFileIoPathExports } from "../../src/worker/modules/kernel32/file-io-path";
import type { ThunkImplementation } from "../../src/worker/core/thunking/thunk-dispatcher";
import { VirtualFileSystem } from "../../src/worker/runtime/filesystem/vfs";
import type { ZipArchive, ZipEntry } from "@bottleship/formats/zip";

test("ANSI short paths fit a long-name buffer and reopen the same ROM file", () => {
    const mem = new Uint8Array(0x8000);
    Mem.bind(() => mem);
    const api: Record<string, ThunkImplementation> = {};
    registerFileIoPathExports(api);
    const sys = System.getInstance();
    const vfs = new VirtualFileSystem();
    const names = ["Program Files/Signal Action.wav", "Program Files/Signal Button.wav", "Program Files/SIGNAL~1.WAV"];
    vfs.mountRom(null as unknown as ZipArchive, "rom", new Map(names.map(name =>
        [name, { name: "rom/" + name, isDirectory: false, compressedSize: 1, uncompressedSize: 1, compression: 0, localHeaderOffset: 0 } as ZipEntry])));
    const path = "C:\\Program Files\\Signal Button.wav";
    const short = "C:\\PROGRA~1\\SIGNAL~3.WAV";
    const desc = Object.getOwnPropertyDescriptor(sys, "fileSystem");
    Object.defineProperty(sys, "fileSystem", { value: vfs, configurable: true });
    try {
        mem.set(new TextEncoder().encode(path + "\0"), 0x1000);
        const run = (n: number) => api.GetShortPathNameA({} as never, mem, [0x1000, 0x2000, n]);
        expect(run(0)).toBe(short.length + 1);
        expect(run(short.length)).toBe(short.length + 1);
        expect(mem[0x2000]).toBe(0);
        expect(run(path.length)).toBe(short.length);
        expect(new TextDecoder().decode(mem.slice(0x2000, 0x2001 + short.length))).toBe(short + "\0");
        expect(vfs.fileExists(short.toLowerCase())).toBe(true);
        expect(vfs.resolvePath(short).toLowerCase()).toBe(path.toLowerCase());
        expect(vfs.resolvePath("C:\\PROGRA~1\\SIGNAL~1.WAV").toUpperCase()).toBe("C:\\PROGRAM FILES\\SIGNAL~1.WAV");
        expect(api.GetLongPathNameA({} as never, mem, [0x2000, 0x3000, 260])).toBe(path.length);
    } finally {
        if (desc) Object.defineProperty(sys, "fileSystem", desc);
        else Reflect.deleteProperty(sys, "fileSystem");
    }
});

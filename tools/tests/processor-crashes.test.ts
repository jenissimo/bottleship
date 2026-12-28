import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { getContainerDir } from "../../src/worker/runtime/filesystem/container-store";
import { PROCESSOR_CRASHES_FILE, noteProcessorCrash, secondProcessorIsSuspect } from "../../src/worker/wwt/processors/processor-crashes";

const GAME = "app:racer", OTHER = "app:golf";
const files = new Map<string, string>();

function folder(path: string): unknown {
    return {
        kind: "directory",
        getDirectoryHandle: async (name: string) => folder(`${path}/${name}`),
        getFileHandle: async (name: string, options?: { create?: boolean }) => {
            const file = `${path}/${name}`;
            if (!files.has(file) && !options?.create) throw new DOMException("no such file", "NotFoundError");
            return {
                kind: "file",
                getFile: async () => new Blob([files.get(file) ?? ""]),
                createWritable: async () => ({ write: async (text: string) => { files.set(file, text); }, close: async () => {} }),
            };
        },
    };
}

const before = Object.getOwnPropertyDescriptor(globalThis, "navigator");
beforeEach(() => {
    files.clear();
    Object.defineProperty(globalThis, "navigator", { value: { storage: { getDirectory: async () => folder("") } }, configurable: true });
});
afterAll(() => {
    if (before) Object.defineProperty(globalThis, "navigator", before);
    else delete (globalThis as { navigator?: unknown }).navigator;
});

describe("crashes and the number of guest processors", () => {
    test("a crash with two makes the second one suspect, for this game only", async () => {
        expect(await secondProcessorIsSuspect(GAME)).toBe(false);
        expect(await noteProcessorCrash(GAME, 2)).toBe(true);
        expect(await secondProcessorIsSuspect(GAME)).toBe(true);
        expect(await secondProcessorIsSuspect(OTHER)).toBe(false);
    });

    test("a crash with one as well clears it: the game gets two again", async () => {
        await noteProcessorCrash(GAME, 2);
        expect(await noteProcessorCrash(GAME, 1)).toBe(false);
        expect(await secondProcessorIsSuspect(GAME)).toBe(false);
        expect(await noteProcessorCrash(GAME, 2)).toBe(false);
        expect(await secondProcessorIsSuspect(GAME)).toBe(false);
    });

    test("a crash with one alone says nothing", async () => {
        expect(await noteProcessorCrash(GAME, 1)).toBe(false);
        expect(files.size).toBe(0);
        await noteProcessorCrash(GAME, 2);
        expect(await secondProcessorIsSuspect(GAME)).toBe(true);
    });

    test("another build starts anew, and so does an unreadable file", async () => {
        await noteProcessorCrash(GAME, 2);
        const [path, text] = [...files][0]!;
        expect(path).toEndWith(PROCESSOR_CRASHES_FILE);
        for (const content of [JSON.stringify({ ...JSON.parse(text), build: "older" }), "{"]) {
            files.set(path, content);
            expect(await secondProcessorIsSuspect(GAME)).toBe(false);
            await noteProcessorCrash(GAME, 2);
            expect(await secondProcessorIsSuspect(GAME)).toBe(true);
        }
    });

    test("a browser without storage starts and crashes as before", async () => {
        Object.defineProperty(globalThis, "navigator", { value: {}, configurable: true });
        expect(await getContainerDir(GAME, true)).toBeNull();
        expect(await noteProcessorCrash(GAME, 2)).toBe(false);
        expect(await secondProcessorIsSuspect(GAME)).toBe(false);
    });
});

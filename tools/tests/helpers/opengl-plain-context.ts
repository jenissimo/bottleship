import { spyOn } from "bun:test";
import { opengl32Module } from "../../../src/worker/api/opengl32.api";
import { Logger } from "../../../src/worker/core/logger";
import type { openGLRig } from "./opengl-rig";

const OUT = 0x100;
const UNTOUCHED = 0xDEADBEEF;

/** Names an old program may ask for: the declared functions and the spellings of extensions. */
export function oldEntryPointNames(): string[] {
    const names = opengl32Module.functions.map(({ name }) => name);
    return [...new Set([...names, ...names.flatMap(name => [`${name}ARB`, `${name}EXT`])])].sort();
}

/** Everything a program can learn about a context made by wglCreateContext: strings, every integer
 *  glGetIntegerv knows, and the functions wglGetProcAddress hands out. */
export function describePlainContext(rig: ReturnType<typeof openGLRig>) {
    const quiet = spyOn(Logger, "warn").mockImplementation(() => {});
    try {
        rig.makeCurrent(rig.call("wglCreateContext", 0xdc));
        const strings: Record<string, string | null> = {};
        for (let name = 0x1F00; name <= 0x1F03; name++) strings[name.toString(16)] = rig.readText(rig.call("glGetString", name));
        strings["8b8c"] = rig.readText(rig.call("glGetString", 0x8B8C));
        const integers: Record<string, number[]> = {};
        for (let name = 0; name < 0x10000; name++) {
            for (let i = 0; i < 16; i++) rig.view.setUint32(OUT + i * 4, UNTOUCHED, true);
            rig.call("glGetIntegerv", name, OUT);
            const values = Array.from({ length: 16 }, (_, i) => rig.view.getUint32(OUT + i * 4, true));
            const written = values.slice(0, values.findLastIndex(value => value !== UNTOUCHED) + 1);
            if (written.length !== 1 || written[0] !== 0) integers[name.toString(16)] = written;
        }
        return {
            strings, integers,
            wglExtensions: [rig.call("wglGetExtensionsStringARB", 0xdc), rig.call("wglGetExtensionsStringEXT")].map(rig.readText),
            entryPoints: Object.fromEntries(oldEntryPointNames().map(name => [name, rig.nameOf(rig.procAddress(name))]).filter(([, target]) => target)),
        };
    } finally {
        quiet.mockRestore();
    }
}

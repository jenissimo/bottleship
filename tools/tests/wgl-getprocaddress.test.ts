/**
 * wglGetProcAddress must resolve against the SAME registry kernel32's
 * GetProcAddress uses (the ThunkGenerator's stub table), not ModuleRegistry.
 *
 * HLE modules have no PE image, so ModuleRegistry knows nothing about them —
 * a title that ships no guest DLLs has an empty ModuleRegistry and every
 * wglGetProcAddress then returns NULL. Engines resolve extension entry points
 * that way exclusively, and treat "extension advertised by glGetString but
 * entry point NULL" as fatal, so the two lookups disagreeing is a hard stop
 * rather than a degraded-quality path.
 *
 * The two DO differ on one point, deliberately: GetProcAddress may hand back a stub for
 * a declared-but-unimplemented export, whereas for wglGetProcAddress NULL is the
 * documented "this extension is absent" answer — a non-NULL pointer tells the engine the
 * extension is present, so it calls it and believes the garbage return.
 *
 * Contract mirrored from the WGL spec / Wine's wglGetProcAddress:
 *   - no current context            -> NULL
 *   - name not provided             -> NULL
 *   - declared but not implemented  -> NULL
 *   - provided entry point          -> the callable stub address
 */

import { describe, expect, test } from "bun:test";
import { GLCommandStream } from "../../src/worker/modules/opengl32/context";
import { createWglExports } from "../../src/worker/modules/opengl32/wgl";
import { OpenGL32 } from "../../src/worker/modules/opengl32";
import { resolveHleExportAddress } from "../../src/worker/core/thunking/export-resolver";

const NAME_PTR = 0x1000;

/**
 * ThunkGenerator + dispatcher stand-in: the lookups the early-return path uses, plus the
 * address -> stub -> registered-handler introspection wglGetProcAddress gates on.
 * `unimplemented` names resolve to an address whose functionId has no handler.
 */
function makeDispatcher(stubs: Record<string, number>, unimplemented: readonly string[] = []) {
    const lookups: string[] = [];
    const dead = new Set<number>();
    for (const name of unimplemented) {
        const addr = stubs[`opengl32:${name}`.toLowerCase()] ?? stubs[name.toLowerCase()];
        if (addr !== undefined) dead.add(addr >>> 0);
    }
    return {
        lookups,
        thunkGenerator: {
            getDataExportAddress: () => undefined,
            getExportAddress: (key: string) => {
                lookups.push(key);
                return stubs[key.toLowerCase()];
            },
            getStubByAddress: (addr: number) => ({ functionId: addr >>> 0 }),
        },
        getImplementationInfo: (functionId: number) =>
            dead.has(functionId >>> 0) ? null : { arity: 3, argCount: 1 },
    };
}

function makeHarness(stubs: Record<string, number>, unimplemented: readonly string[] = []) {
    const mem = new Uint8Array(0x8000);
    const dispatcher = makeDispatcher(stubs, unimplemented);
    // ctx.presenter left undefined so wglMakeCurrent stays free of System singletons.
    const ctx: any = {
        process: { getCurrentMemory: () => mem, dispatcher },
        stringCache: new Map(),
        commands: new GLCommandStream(),
    };
    // The first wglMakeCurrent sizes the viewport from the drawable; a fixed size keeps
    // this harness free of the window table as well.
    const api = createWglExports(ctx, () => ({ width: 640, height: 480 }));
    const call = (name: string, ...args: number[]) =>
        (api[name]!({ esp: 0 } as any, mem, args as any) as number) >>> 0;

    const writeName = (s: string) => {
        for (let i = 0; i < s.length; i++) mem[NAME_PTR + i] = s.charCodeAt(i);
        mem[NAME_PTR + s.length] = 0;
        return NAME_PTR;
    };
    const gpa = (s: string) => call("wglGetProcAddress", writeName(s));
    const makeCurrent = () => {
        const hglrc = call("wglCreateContext", 0xdc);
        expect(call("wglMakeCurrent", 0xdc, hglrc)).toBe(1);
        return hglrc;
    };
    return { mem, call, gpa, makeCurrent, dispatcher };
}

describe("wglGetProcAddress", () => {
    test("uses the core implementation for EXT indexed range draws", () => {
        const h = makeHarness({ "opengl32:gldrawrangeelements": 0x21000070 });
        h.makeCurrent();
        expect(h.gpa("glDrawRangeElementsEXT")).toBe(0x21000070);
    });

    test("returns NULL when there is no current context", () => {
        const h = makeHarness({ "opengl32:gllockarraysext": 0x21000010 });
        expect(h.gpa("glLockArraysEXT")).toBe(0);
    });

    test("resolves an extension entry point through the thunk registry", () => {
        const h = makeHarness({
            "opengl32:gllockarraysext": 0x21000010,
            "opengl32:glunlockarraysext": 0x21000020,
        });
        h.makeCurrent();
        expect(h.gpa("glLockArraysEXT")).toBe(0x21000010);
        expect(h.gpa("glUnlockArraysEXT")).toBe(0x21000020);
        // Qualified "dll:name" is tried first — that is the key GetProcAddress uses.
        expect(h.dispatcher.lookups).toContain("opengl32:glLockArraysEXT");
    });

    test("GL_EXT_compiled_vertex_array entry points are resolvable whenever the extension is advertised", () => {
        // The engine-fatal case: glGetString(GL_EXTENSIONS) promises the extension,
        // so both entry points must be handed out or the promise is a lie.
        const advertised = "GL_ARB_multitexture GL_EXT_compiled_vertex_array";
        const h = makeHarness({
            "opengl32:gllockarraysext": 0x21000010,
            "opengl32:glunlockarraysext": 0x21000020,
            "opengl32:glactivetexturearb": 0x21000030,
        });
        h.makeCurrent();
        if (advertised.includes("GL_EXT_compiled_vertex_array")) {
            expect(h.gpa("glLockArraysEXT")).not.toBe(0);
            expect(h.gpa("glUnlockArraysEXT")).not.toBe(0);
        }
        if (advertised.includes("GL_ARB_multitexture")) {
            expect(h.gpa("glActiveTextureARB")).not.toBe(0);
        }
    });

    test("falls back to the core function for an ARB alias we do not export directly", () => {
        const h = makeHarness({ "opengl32:glmultitexcoord1f": 0x21000040 });
        h.makeCurrent();
        expect(h.gpa("glMultiTexCoord1fARB")).toBe(0x21000040);
    });

    test("returns NULL for an entry point we genuinely do not provide", () => {
        const h = makeHarness({});
        h.makeCurrent();
        expect(h.gpa("glSomethingWeNeverImplemented")).toBe(0);
    });

    test("an empty name is NULL, never a stray pointer", () => {
        const h = makeHarness({ "opengl32:": 0x21000050 });
        h.makeCurrent();
        expect(h.gpa("")).toBe(0);
    });

    // The API descriptor carrying a signature only means the name is DECLARED. Handing
    // its stub out claims the extension exists; the guest then calls it and takes the
    // untouched-out-param garbage as a real answer.
    test("returns NULL for a declared entry point with no registered handler", () => {
        const h = makeHarness(
            { "opengl32:glsomethingdeclaredonly": 0x21000060 },
            ["glSomethingDeclaredOnly"],
        );
        h.makeCurrent();
        expect(h.gpa("glSomethingDeclaredOnly")).toBe(0);
    });

    test("an ARB alias of an unimplemented core function is NULL too", () => {
        const h = makeHarness(
            { "opengl32:glmultitexcoord1f": 0x21000070 },
            ["glMultiTexCoord1f"],
        );
        h.makeCurrent();
        expect(h.gpa("glMultiTexCoord1fARB")).toBe(0);
    });
});

describe("resolveHleExportAddress", () => {
    test("resolves only the qualified dll:name key", () => {
        const qualified = makeDispatcher({ "opengl32:glgetstring": 0x2100aaaa });
        expect(resolveHleExportAddress(qualified, "opengl32", "glGetString")).toBe(0x2100aaaa);

        const bare = makeDispatcher({ "glgetstring": 0x2100bbbb });
        expect(resolveHleExportAddress(bare, "opengl32", "glGetString")).toBe(0);
    });

    test("does not leak a same-named export across HLE modules", () => {
        const dispatcher = makeDispatcher({ "otherdll:mempoolinit": 0x2100cccc, "mempoolinit": 0x2100cccc });
        expect(resolveHleExportAddress(dispatcher, "bicrt", "MemPoolInit")).toBe(0);
    });

    test("does not turn cross-module signature metadata into a kernel32 export", () => {
        const dispatcher = makeDispatcher({});
        expect(resolveHleExportAddress(dispatcher, "kernel32", "MemPoolInit")).toBe(0);
        expect(dispatcher.lookups).toEqual(["kernel32:MemPoolInit"]);
    });

    test("returns 0 without a dispatcher rather than inventing a pointer", () => {
        expect(resolveHleExportAddress(undefined, "opengl32", "glGetString")).toBe(0);
        expect(resolveHleExportAddress({}, "opengl32", "glGetString")).toBe(0);
    });

    test("data exports win over code stubs (they are variables, not callables)", () => {
        const dispatcher = {
            thunkGenerator: {
                getDataExportAddress: (_dll: string, name: string) =>
                    name === "_acmdln" ? 0x00401234 : undefined,
                getExportAddress: () => 0x21000000,
            },
        };
        expect(resolveHleExportAddress(dispatcher, "msvcrt", "_acmdln")).toBe(0x00401234);
    });
});

describe("WGL extensions string", () => {
    function harness() {
        const mem = new Uint8Array(0x8000);
        const allocs: number[] = [];
        let next = 0x4000;
        const ctx: any = {
            process: {
                getCurrentMemory: () => mem,
                dispatcher: makeDispatcher({}),
                memory: { alloc: (n: number) => { const a = next; next += (n + 7) & ~7; allocs.push(a); return a; } },
            },
            stringCache: new Map(),
            commands: new GLCommandStream(),
        };
        const api = createWglExports(ctx, () => ({ width: 640, height: 480 }));
        const call = (name: string, ...args: number[]) => (api[name]!({ esp: 0 } as any, mem, args as any) as number) >>> 0;
        const read = (p: number) => { let e = p; while (mem[e]) e++; return new TextDecoder().decode(mem.subarray(p, e)); };
        return { call, read, allocs };
    }

    test("wglGetExtensionsStringEXT exists and names what has entry points behind it; ARB returns the same string", () => {
        const h = harness();
        const ext = h.call("wglGetExtensionsStringEXT");
        expect(ext).not.toBe(0);
        expect(h.read(ext).split(" ").sort()).toEqual(["WGL_ARB_create_context", "WGL_ARB_create_context_profile", "WGL_ARB_extensions_string", "WGL_ARB_pixel_format", "WGL_EXT_extensions_string"]);
        expect(h.call("wglGetExtensionsStringARB", 0xdc)).toBe(ext);
    });

    test("the string is written once per process, however often it is queried", () => {
        const h = harness();
        const first = h.call("wglGetExtensionsStringEXT");
        for (let i = 0; i < 50; i++) {
            expect(h.call("wglGetExtensionsStringARB", 0xdc)).toBe(first);
            expect(h.call("wglGetExtensionsStringEXT")).toBe(first);
        }
        expect(h.allocs.length).toBe(1);
    });

    test("wglGetProcAddress hands out the EXT entry point once it is registered", () => {
        const h = makeHarness({ "opengl32:wglgetextensionsstringext": 0x21000060 });
        h.makeCurrent();
        expect(h.gpa("wglGetExtensionsStringEXT")).toBe(0x21000060);
    });

    test("swap interval: no current context fails, the interval belongs to the window, not the context", () => {
        const h = harness();
        expect(h.call("wglSwapIntervalEXT", 2)).toBe(0);
        const a1 = h.call("wglCreateContext", 0xa0), a2 = h.call("wglCreateContext", 0xa0), b = h.call("wglCreateContext", 0xb0);
        expect(h.call("wglMakeCurrent", 0xa0, a1)).toBe(1);
        expect(h.call("wglGetSwapIntervalEXT")).toBe(1);
        expect(h.call("wglSwapIntervalEXT", 0)).toBe(1);
        expect(h.call("wglMakeCurrent", 0xb0, b)).toBe(1);
        expect(h.call("wglGetSwapIntervalEXT")).toBe(1);
        expect(h.call("wglSwapIntervalEXT", 2)).toBe(1);
        expect(h.call("wglMakeCurrent", 0xa0, a2)).toBe(1);
        expect(h.call("wglGetSwapIntervalEXT")).toBe(0);
        expect(h.call("wglMakeCurrent", 0, 0)).toBe(1);
        expect(h.call("wglSwapIntervalEXT", 3)).toBe(0);
        expect(h.call("wglMakeCurrent", 0xb0, b)).toBe(1);
        expect(h.call("wglGetSwapIntervalEXT")).toBe(2);
        expect(h.call("wglSwapIntervalEXT", -1)).toBe(0);
        expect(h.call("wglGetSwapIntervalEXT")).toBe(2);
    });

    test("a module reset drops the cached string and the intervals; the next query writes a fresh string", () => {
        const m = new OpenGL32() as any;
        m.wgl.extensionsString = 0x4000;
        m.wgl.swapIntervals = { d160: 0 };
        m.wgl.currentHglrc = 5;
        m.reset();
        expect(m.wgl.extensionsString).toBe(0);
        expect(m.wgl.swapIntervals).toEqual({});
        expect(m.wgl.currentHglrc).toBe(0);
    });

    test("a function the context does not offer stays absent, although the module registers it under both names", () => {
        const names = ["wglChoosePixelFormatARB", "wglCreateContextAttribsARB", "glCreateShader", "glVertexAttribPointer", "glLockArraysEXT"];
        const both = Object.fromEntries(["opengl32", "openglicd"].flatMap((dll, d) =>
            names.map((name, n) => [`${dll}:${name}`.toLowerCase(), 0x21000100 + (d * names.length + n) * 16])));
        const h = makeHarness(both);
        h.makeCurrent();
        expect(names.filter(name => h.gpa(name))).toEqual(["wglChoosePixelFormatARB", "wglCreateContextAttribsARB", "glLockArraysEXT"]);
    });
});

import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { openglIcdModule } from "../../src/worker/api/openglicd.api";
import { System } from "../../src/worker/core/system";
import { hleModuleMayHaveImage } from "../../src/worker/core/hle-system-catalog";
import { DRIVER_MODULE, extensionsOf } from "../../src/worker/modules/opengl32/capabilities";
import plainContext from "./fixtures/opengl-plain-context.json";
import { describePlainContext, oldEntryPointNames } from "./helpers/opengl-plain-context";
import { openGLRig } from "./helpers/opengl-rig";
import { preserveMemBinding } from "./helpers/scoped-process-state";

preserveMemBinding();

const flags = globalThis as { __gl32Contexts?: boolean };
afterEach(() => { delete flags.__gl32Contexts; });

const DRIVER_NAMES = openglIcdModule.functions.map(({ name }) => name);
const rig = () => openGLRig(DRIVER_NAMES);

const LIST = 0x200, OUT = 0x300, COUNT = 0x380;
const MAJOR = 0x2091, MINOR = 0x2092, FLAGS = 0x2094, PROFILE = 0x9126;
const CORE = 1, COMPATIBILITY = 2, DEBUG = 1, FORWARD = 2;
const INVALID_VERSION = 0x2095, INVALID_PROFILE = 0x2096;

/** Runs `body` and returns the code it left in GetLastError, 0 if it set none. */
function lastErrorOf(body: () => void): number {
    let code = 0;
    const spy = spyOn(System.getInstance().scheduler, "setLastError").mockImplementation((value: number) => { code = value; });
    try { body(); } finally { spy.mockRestore(); }
    return code;
}

function writeList(r: ReturnType<typeof rig>, values: readonly number[], at = LIST): number {
    values.forEach((value, i) => r.view.setInt32(at + i * 4, value, true));
    r.view.setInt32(at + values.length * 4, 0, true);
    return at;
}
const create = (r: ReturnType<typeof rig>, ...attributes: number[]) => r.call("wglCreateContextAttribsARB", 0xdc, 0, writeList(r, attributes));
const integer = (r: ReturnType<typeof rig>, name: number) => {
    r.call("glGetIntegerv", name, OUT);
    return r.view.getUint32(OUT, true);
};

describe("a plain context", () => {
    // The fixture was recorded from the module before it knew any newer context; since then only state
    // that used to answer 0, the fog mode default and the supported point and line ranges have changed.
    test("without newer contexts answers exactly what it always answered", () => {
        flags.__gl32Contexts = false;
        expect(describePlainContext(rig())).toEqual(plainContext);
    });

    test("without newer contexts hands out no function of the driver", () => {
        flags.__gl32Contexts = false;
        const r = rig();
        r.makeCurrent(r.call("wglCreateContext", 0xdc));
        for (const name of DRIVER_NAMES) expect([name, r.procAddress(name)]).toEqual([name, 0]);
    });

    test("differs from that in the ways to a newer context only", () => {
        const now = describePlainContext(rig());
        const names = [...plainContext.wglExtensions[0].split(" "), "WGL_ARB_pixel_format", "WGL_ARB_create_context", "WGL_ARB_create_context_profile"].join(" ");
        const entryPoints = { ...plainContext.entryPoints, wglChoosePixelFormatARB: "wglChoosePixelFormatARB" };
        expect(now).toEqual({ ...plainContext, entryPoints, wglExtensions: [names, names] });
        const r = rig();
        r.makeCurrent(r.call("wglCreateContext", 0xdc));
        expect(DRIVER_NAMES.filter(name => r.procAddress(name))).toEqual(DRIVER_NAMES.filter(name => name.startsWith("wgl")));
    });

    test("the fixture covers the names it is compared for", () => {
        expect(Object.keys(plainContext.entryPoints).length).toBeGreaterThan(400);
        expect(Object.keys(plainContext.entryPoints).every(name => oldEntryPointNames().includes(name))).toBe(true);
    });
});

test("functions of the driver have no DLL a program could load", () => {
    expect(openglIcdModule.name).toBe(DRIVER_MODULE);
    expect(hleModuleMayHaveImage(DRIVER_MODULE)).toBe(false);
    expect(hleModuleMayHaveImage("opengl32")).toBe(true);
});

describe("wglCreateContextAttribsARB", () => {
    const answer = (...attributes: number[]) => {
        const r = rig();
        let hglrc = 0;
        const error = lastErrorOf(() => { hglrc = create(r, ...attributes); });
        if (!hglrc) return error;
        r.makeCurrent(hglrc);
        return [r.readText(r.call("glGetString", 0x1F02)), integer(r, 0x9126), integer(r, 0x821E)];
    };

    test("gives the plain context for what it can do", () => {
        expect(answer()).toEqual(["1.3.0", 0, 0]);
        expect(answer(MAJOR, 1, MINOR, 1)).toEqual(["1.3.0", 0, 0]);
    });

    test("gives 3.2 for everything between, compatible unless the program wants less", () => {
        for (const [major, minor] of [[1, 4], [1, 5], [2, 0], [2, 1], [3, 0], [3, 1]]) {
            expect(answer(MAJOR, major, MINOR, minor)).toEqual(["3.2.0", COMPATIBILITY, 0]);
        }
        expect(answer(MAJOR, 3, FLAGS, FORWARD)).toEqual(["3.2.0", CORE, 1]);
        expect(answer(MAJOR, 3, MINOR, 2)).toEqual(["3.2.0", CORE, 0]);
        expect(answer(MAJOR, 3, MINOR, 2, PROFILE, COMPATIBILITY, FLAGS, DEBUG)).toEqual(["3.2.0", COMPATIBILITY, 2]);
    });

    test("fails for versions, profiles and attributes that do not exist, or that we do not have", () => {
        for (const [major, minor] of [[0, 0], [1, 6], [2, 2], [3, 4], [5, 0], [3, 3], [4, 0], [4, 6], [-1, 0], [3, -1]]) {
            expect(answer(MAJOR, major, MINOR, minor, PROFILE, COMPATIBILITY)).toBe(INVALID_VERSION);
        }
        expect(answer(MAJOR, 2, FLAGS, FORWARD)).toBe(INVALID_VERSION);
        for (const profile of [0, 3, 4]) expect(answer(MAJOR, 3, MINOR, 2, PROFILE, profile)).toBe(INVALID_PROFILE);
        expect(answer(MAJOR, 3, MINOR, 1, PROFILE, 3)).toEqual(["3.2.0", COMPATIBILITY, 0]);
        expect(answer(0x1234, 1)).toBe(87);
        expect(answer(FLAGS, 8)).toBe(87);
    });

    test("with the flag off fails for everything above the plain context", () => {
        flags.__gl32Contexts = false;
        expect(answer(MAJOR, 1, MINOR, 3)).toEqual(["1.3.0", 0, 0]);
        for (const [major, minor] of [[1, 4], [2, 0], [3, 2]]) expect(answer(MAJOR, major, MINOR, minor, PROFILE, CORE)).toBe(INVALID_VERSION);
    });

    test("a context to share with has to exist", () => {
        const r = rig();
        expect(lastErrorOf(() => { expect(r.call("wglCreateContextAttribsARB", 0xdc, 77, 0)).toBe(0); })).toBe(4317);
        const first = r.call("wglCreateContext", 0xdc);
        expect(r.call("wglCreateContextAttribsARB", 0xdc, first, 0)).toBeGreaterThan(first);
    });
});

describe("a 3.2 context", () => {
    const current = (profile: number) => {
        const r = rig();
        r.makeCurrent(create(r, MAJOR, 3, MINOR, 2, PROFILE, profile));
        return r;
    };

    test("reports its version in every way there is", () => {
        const r = current(COMPATIBILITY);
        expect([integer(r, 0x821B), integer(r, 0x821C)]).toEqual([3, 2]);
        expect(r.readText(r.call("glGetString", 0x8B8C))).toBe("1.50");
        expect(r.nameOf(r.procAddress("glGetStringi"))).toBe("glGetStringi");
    });

    test("lists the same extensions one by one and as one string", () => {
        const r = current(COMPATIBILITY);
        const count = integer(r, 0x821D);
        const names = Array.from({ length: count }, (_, i) => r.readText(r.call("glGetStringi", 0x1F03, i)));
        expect(names.join(" ")).toBe(r.readText(r.call("glGetString", 0x1F03))!);
        expect(names).toContain("GL_ARB_compatibility");
        expect(r.call("glGetStringi", 0x1F03, count)).toBe(0);
        expect(r.call("glGetError")).toBe(0x0501);
        expect(r.call("glGetStringi", 0x1F02, 0)).toBe(0);
        expect(r.call("glGetError")).toBe(0x0500);
    });

    test("of the core profile has no list in one string", () => {
        const r = current(CORE);
        expect(r.call("glGetString", 0x1F03)).toBe(0);
        expect(r.call("glGetError")).toBe(0x0500);
        expect(integer(r, 0x821D)).toBe(extensionsOf({ set: "3.2", profile: CORE, flags: 0 }).length);
    });

    test("lives next to a plain one: each answers for itself, and the texts of both stay valid", () => {
        const r = rig();
        const plain = r.call("wglCreateContext", 0xdc), newer = create(r, MAJOR, 3, MINOR, 2);
        r.makeCurrent(plain);
        const plainVersion = r.call("glGetString", 0x1F02);
        expect(r.procAddress("glGetStringi")).toBe(0);
        r.makeCurrent(newer);
        const newerVersion = r.call("glGetString", 0x1F02);
        expect(r.procAddress("glGetStringi")).not.toBe(0);
        r.makeCurrent(plain);
        expect(r.call("glGetString", 0x1F02)).toBe(plainVersion);
        expect([r.readText(plainVersion), r.readText(newerVersion)]).toEqual(["1.3.0", "3.2.0"]);
        expect(r.procAddress("glGetStringi")).toBe(0);
    });
});

describe("WGL_ARB_pixel_format", () => {
    const choose = (integers: readonly number[], floats: readonly number[] = [], max = 32) => {
        const r = rig();
        floats.forEach((value, i) => i % 2 ? r.view.setFloat32(0x280 + i * 4, value, true) : r.view.setInt32(0x280 + i * 4, value, true));
        const ok = r.call("wglChoosePixelFormatARB", 0xdc, writeList(r, integers), floats.length ? 0x280 : 0, max, OUT, COUNT);
        if (!ok) return null;
        return Array.from({ length: r.view.getUint32(COUNT, true) }, (_, i) => r.view.getUint32(OUT + i * 4, true));
    };
    const attributes = (format: number, names: readonly number[], kind: "iv" | "fv" = "iv", layer = 0) => {
        const r = rig();
        names.forEach((name, i) => r.view.setInt32(LIST + i * 4, name, true));
        if (!r.call(`wglGetPixelFormatAttrib${kind}ARB`, 0xdc, format, layer, names.length, LIST, OUT)) return null;
        return names.map((_, i) => kind === "iv" ? r.view.getInt32(OUT + i * 4, true) : r.view.getFloat32(OUT + i * 4, true));
    };
    const DOUBLE = 0x2011, RED = 0x2015, ALPHA = 0x201B, DEPTH = 0x2022, STENCIL = 0x2023, SAMPLE_BUFFERS = 0x2041, SAMPLES = 0x2042;

    test("agrees with DescribePixelFormat for every format", () => {
        const [count] = attributes(0, [0x2000])!;
        const r = rig();
        expect(r.call("wglDescribePixelFormat", 0xdc, 1, 40, OUT)).toBe(count);
        for (let format = 1; format <= count; format++) {
            r.call("wglDescribePixelFormat", 0xdc, format, 40, OUT);
            const described = [9, 10, 11, 12, 13, 14, 15, 16, 17, 23, 24].map(offset => r.mem[OUT + offset]);
            expect(attributes(format, [0x2014, RED, 0x2016, 0x2017, 0x2018, 0x2019, 0x201A, ALPHA, 0x201C, DEPTH, STENCIL])).toEqual(described);
            expect(attributes(format, [DOUBLE])).toEqual([r.mem[OUT + 4] & 1]);
        }
    });

    test("a request gives the formats that meet it, the closest first", () => {
        const best = choose([DOUBLE, 1, DEPTH, 24, STENCIL, 8, RED, 8, ALPHA, 8, SAMPLE_BUFFERS, 0, SAMPLES, 0])!;
        expect(attributes(best[0], [DOUBLE, DEPTH, STENCIL, RED, ALPHA])).toEqual([1, 24, 8, 8, 8]);
        expect(best).toHaveLength(1);
        for (const format of choose([DEPTH, 16])!) expect(attributes(format, [DEPTH])![0]).toBeGreaterThanOrEqual(16);
        expect(attributes(choose([DEPTH, 16])![0], [DEPTH])).toEqual([16]);
        expect(choose([DOUBLE, 1], [DEPTH, 23.5])!.length).toBeGreaterThan(0);
        expect(choose([], [], 3)).toEqual([1, 2, 3]);
    });

    test("no format has samples, and saying so is no error", () => {
        expect(choose([SAMPLE_BUFFERS, 1, SAMPLES, 4])).toEqual([]);
        expect(attributes(1, [SAMPLE_BUFFERS, SAMPLES], "fv")).toEqual([0, 0]);
    });

    test("unknown attributes, formats and layers fail", () => {
        expect(choose([0x7777, 1])).toBeNull();
        expect(attributes(1, [0x7777])).toBeNull();
        expect(attributes(99, [DEPTH])).toBeNull();
        expect(attributes(1, [DEPTH], "iv", 1)).toBeNull();
    });
});

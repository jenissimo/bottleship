import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { avrtModule } from "../../src/worker/api/avrt.api";
import { dnsapiModule } from "../../src/worker/api/dnsapi.api";
import { iphlpapiModule } from "../../src/worker/api/iphlpapi.api";
import { mprModule } from "../../src/worker/api/mpr.api";
import { oleaccModule } from "../../src/worker/api/oleacc.api";
import { winhttpModule } from "../../src/worker/api/winhttp.api";
import { APIRegistry } from "../../src/worker/core/api-registry";
import { HLE_SYSTEM_DLL_NAMES } from "../../src/worker/core/hle-system-catalog";
import { Riched32 } from "../../src/worker/modules/riched32";
import { captureUser32Classes, findWindowClass, resetUser32Classes, restoreUser32Classes } from "../../src/worker/modules/user32/class";
import { lanNetwork } from "../../src/worker/net/lan-network";
import { STATELESS_MODULES } from "../../src/worker/savestate/stateless-modules";
import { registerCoreParticipants } from "../../src/worker/savestate/core-participants";
import { newObjectGraph } from "../../src/worker/savestate/object-codecs";

const HOST_FIELDS = new Set(["name", "exports", "process"]);

const MODULES: Record<string, () => Promise<object>> = {
    x3daudio1_7: async () => new (await import("../../src/worker/modules/x3daudio1_7")).X3DAudio1_7(),
    shlwapi: async () => new (await import("../../src/worker/modules/shlwapi")).Shlwapi(),
    shfolder: async () => new (await import("../../src/worker/modules/shfolder")).Shfolder(),
    psapi: async () => new (await import("../../src/worker/modules/psapi")).Psapi(),
    secur32: async () => new (await import("../../src/worker/modules/secur32")).Secur32(),
    uxtheme: async () => new (await import("../../src/worker/modules/uxtheme")).Uxtheme(),
    dwmapi: async () => new (await import("../../src/worker/modules/dwmapi")).Dwmapi(),
    shcore: async () => new (await import("../../src/worker/modules/shcore")).Shcore(),
    msimg32: async () => new (await import("../../src/worker/modules/msimg32")).Msimg32(),
    wintrust: async () => new (await import("../../src/worker/modules/wintrust")).Wintrust(),
    iphlpapi: async () => new (await import("../../src/worker/modules/iphlpapi")).Iphlpapi(),
    crypt32: async () => new (await import("../../src/worker/modules/crypt32")).Crypt32(),
    winspool: async () => new (await import("../../src/worker/modules/winspool")).Winspool(),
    bcrypt: async () => new (await import("../../src/worker/modules/bcrypt")).BCrypt(),
    rpcrt4: async () => new (await import("../../src/worker/modules/rpcrt4")).Rpcrt4(),
    powrprof: async () => new (await import("../../src/worker/modules/powrprof")).Powrprof(),
    faultrep: async () => new (await import("../../src/worker/modules/faultrep")).Faultrep(),
    wininet: async () => new (await import("../../src/worker/modules/wininet")).Wininet(),
    riched32: async () => new (await import("../../src/worker/modules/riched32")).Riched32(),
    w32skrnl: async () => new (await import("../../src/worker/modules/w32skrnl")).W32skrnl(),
    wing32: async () => new (await import("../../src/worker/modules/wing32")).Wing32(),
    d3dim700: async () => new (await import("../../src/worker/modules/d3dim700")).D3dim700(),
    hid: async () => new (await import("../../src/worker/modules/hid")).Hid(),
    oledlg: async () => new (await import("../../src/worker/modules/oledlg")).Oledlg(),
    shell32: async () => new (await import("../../src/worker/modules/shell32")).Shell32(),
    advapi32: async () => new (await import("../../src/worker/modules/advapi32")).Advapi32(),
};

describe("stateless modules", () => {
    test("every stateless module has an instance check or supplies only declarative failure stubs", () => {
        expect([...Object.keys(MODULES), mprModule.name, avrtModule.name, dnsapiModule.name, oleaccModule.name, winhttpModule.name, "dpnhpast"].sort()).toEqual(Object.keys(STATELESS_MODULES).sort());
        expect(mprModule.functions.every(fn => fn.onUnimplemented !== undefined)).toBe(true);
    });

    test("a declared module object holds nothing but its name, exports and process", async () => {
        for (const [name, make] of Object.entries(MODULES)) {
            const instance = await make();
            const extra = Object.keys(instance).filter(k => !HOST_FIELDS.has(k) && Reflect.get(instance, k) !== lanNetwork);
            expect({ name, extra }).toEqual({ name, extra: [] });
        }
    });

    test("the network query modules offer nothing that has to outlive a call", () => {
        expect(iphlpapiModule.functions.map(fn => fn.name).sort())
            .toEqual(["GetAdaptersAddresses", "GetAdaptersInfo", "GetIfEntry", "GetInterfaceInfo"]);
        for (const fn of dnsapiModule.functions) expect(fn.onUnimplemented ?? fn.returnType).toBe(fn.name.startsWith("DnsQuery_") ? "win32Status" : "void");
    });

    test("avrt, oleacc, winhttp and dpnhpast have no code that could keep anything", () => {
        expect(oleaccModule.functions.map(fn => fn.name)).toEqual(["LresultFromObject", "AccessibleObjectFromWindow", "CreateStdAccessibleObject"]);
        expect(winhttpModule.functions.map(fn => fn.name)).toEqual(["WinHttpGetIEProxyConfigForCurrentUser"]);
        for (const name of ["avrt", "oleacc", "winhttp", "dpnhpast"]) expect(existsSync(`${import.meta.dir}/../../src/worker/modules/${name}.ts`)).toBe(false);
        expect(HLE_SYSTEM_DLL_NAMES.has("dpnhpast")).toBe(true);
        expect(APIRegistry.getInstance().getModuleNames().map(name => name.toLowerCase())).not.toContain("dpnhpast");
    });

    test("wininet never gives out an internet handle", async () => {
        const wininet = new (await import("../../src/worker/modules/wininet")).Wininet();
        wininet.initialize(undefined as never);
        for (const name of ["InternetOpen", "InternetOpenUrl", "InternetConnect", "HttpOpenRequest"]) for (const suffix of ["A", "W"])
            expect(wininet.exports[name + suffix]!(undefined as never, new Uint8Array(), new Array(8).fill(1))).toMatchObject({ value: 0 });
    });

    test("the classes that riched32 registers are saved with user32", () => {
        const before = captureUser32Classes();
        try {
            resetUser32Classes();
            new Riched32().reset();
            const saved = captureUser32Classes();
            resetUser32Classes();
            expect(findWindowClass("RichEdit20A", 0)?.controlClass).toBeUndefined();
            restoreUser32Classes(saved);
            expect(findWindowClass("RichEdit20A", 0)?.controlClass).toBe("RichEdit");
        } finally {
            restoreUser32Classes(before);
        }
    });

    test("an open handle of a handle-backed module is refused by name", () => {
        registerCoreParticipants();
        const graph = newObjectGraph();
        expect(() => graph.ref({ kind: "scm" }, "kernel 0x1008")).toThrow(/no savestate codec for Object \(scm\)/);
    });
});

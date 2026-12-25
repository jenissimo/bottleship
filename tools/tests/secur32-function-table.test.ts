import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { APIRegistry } from "../../src/worker/core/api-registry";
import { Mem } from "../../src/worker/core/memory/mem-accessor";
import { secur32Module } from "../../src/worker/api/secur32.api";
import { SECURITY_FUNCTION_TABLE, Secur32 } from "../../src/worker/modules/secur32";
import { preserveMemBinding } from "./helpers/scoped-process-state";

preserveMemBinding();

const mem = new Uint8Array(0x10000);
const registry = APIRegistry.getInstance();
const addresses = new Map<string, number>();
let next = 0x1000;
const dispatcher = {
    thunkGenerator: { getExportAddress: (name: string) => addresses.get(name) },
};
const secur32 = new Secur32();

beforeAll(() => {
    Mem.bind(() => mem);
    registry.registerModule(secur32Module as never);
    secur32Module.functions.forEach((fn, index) => addresses.set(`secur32:${fn.name}`, 0x400000 + index * 16));
    secur32.initialize({
        dispatcher,
        memory: { alloc: (size: number) => { const at = next; next += (size + 15) & ~15; return at; } },
    } as never);
});
afterAll(() => secur32.reset());

const read = (at: number) => new DataView(mem.buffer).getUint32(at, true);
const init = (suffix: string) => (secur32.exports[`InitSecurityInterface${suffix}`] as unknown as () => number)();

describe("SSPI function table", () => {
    for (const suffix of ["A", "W"]) {
        test(`InitSecurityInterface${suffix} returns a table that names the module's own exports`, () => {
            const table = init(suffix);
            expect(table).toBeGreaterThan(0);
            expect(read(table)).toBe(1);
            SECURITY_FUNCTION_TABLE.forEach((entry, index) => {
                const name = entry && (entry[1] ? entry[0] + suffix : entry[0]);
                const expected = name ? addresses.get(`secur32:${name}`) : 0;
                expect(expected).toBeDefined();
                expect({ name, address: read(table + 4 + index * 4) }).toEqual({ name, address: expected! });
            });
        });

        test(`InitSecurityInterface${suffix} takes no arguments`, () => {
            expect(registry.hasExportedFunction("secur32", `InitSecurityInterface${suffix}`)).toBe(true);
            expect(registry.getStackCleanupBytes("secur32", `InitSecurityInterface${suffix}`)).toBe(0);
        });
    }

    test("the slots a TLS client calls sit at their Windows offsets", () => {
        const table = init("A");
        const slot = (offset: number) => read(table + offset);
        expect(slot(0x0c)).toBe(addresses.get("secur32:AcquireCredentialsHandleA")!);
        expect(slot(0x18)).toBe(addresses.get("secur32:InitializeSecurityContextA")!);
        expect(slot(0x2c)).toBe(addresses.get("secur32:QueryContextAttributesA")!);
        expect(slot(0x40)).toBe(addresses.get("secur32:FreeContextBuffer")!);
        expect(slot(0x44)).toBe(addresses.get("secur32:QuerySecurityPackageInfoA")!);
        expect(slot(0x64)).toBe(addresses.get("secur32:EncryptMessage")!);
        expect(slot(0x68)).toBe(addresses.get("secur32:DecryptMessage")!);
    });
});

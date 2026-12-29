import { describe, expect, test } from "bun:test";
import type { X86Context } from "../../src/worker/core/thunking/thunk-dispatcher";
import { ComObjects, E_NOTIMPL, extend, UNKNOWN, type ComGuest } from "../../src/worker/winapi/com";
import * as Interfaces from "../../src/worker/winapi/d3d1x/interfaces";
import { parametersOf, type SharedExports } from "../../src/worker/winapi/guest";
import { exports32 } from "../../src/worker/winapi/guest32";

describe("the tables of Direct3D 10 and 11", () => {
    test("have as many methods as the Windows SDK declares", () => {
        const count = Object.fromEntries(Object.entries(Interfaces).map(([name, { methods }]) => [name, Object.keys(methods).length]));
        expect(count).toMatchObject({
            IDXGIFactory: 12, IDXGIFactory1: 14, IDXGIAdapter: 10, IDXGIAdapter1: 11, IDXGIOutput: 19, IDXGIDevice: 12, IDXGIDevice1: 14, IDXGISwapChain: 18,
            ID3D10Device: 98, ID3D10Device1: 101, ID3D10Buffer: 13, ID3D10Texture2D: 13, ID3D10ShaderResourceView1: 10,
            ID3D11Device: 43, ID3D11DeviceContext: 115, ID3D11Buffer: 11, ID3D11Texture2D: 11, ID3D11ShaderResourceView: 9,
        });
    });

    test("use the letters that both ABIs read", () => {
        for (const { name, methods } of Object.values(Interfaces)) {
            for (const [method, signature] of Object.entries<string>(methods)) expect(`${name}.${method} ${signature}`).toMatch(/ [phuif]*:[uv]$/);
        }
    });

    test("answer for the interfaces that they extend", () => {
        expect(Interfaces.IDXGISwapChain.iids).toEqual([Interfaces.IDXGISwapChain, Interfaces.IDXGIDeviceSubObject, Interfaces.IDXGIObject].map(({ iids }) => iids[0]!));
    });
});

test("a FLOAT of an i386 program is a number", () => {
    const seen: number[] = [], { Scale } = exports32({ Scale: ["uff:v", (_guest, ...args) => { seen.push(...args); return 0; }] });
    Scale!({} as X86Context, new Uint8Array(0), [3, 0x3f200000, 0xc0000000]);
    expect(seen).toEqual([3, 0.625, -2]);
    expect(parametersOf("uff:v", 2).args).toBe(3);
});

test("a method gets all of its arguments, and one without behaviour names itself", () => {
    const IThing = extend(UNKNOWN, "IThing", "11111111-0000-0000-0000-000000000000", { Take: "uuuuuuuu:u", Leave: ":v", Wait: "u:u" });
    let table: SharedExports<ComGuest> = {};
    const seen: number[] = [], refused: string[] = [];
    const guest = { upper: 0, vtable: (_name: string, methods: typeof table) => { table = methods; return 0x1000; }, addObject: () => 0x2000 } as unknown as ComGuest;
    const objects = new ComObjects<string>(guest, () => {}, message => refused.push(message));
    const { address } = objects.create(objects.define(IThing, { Take: (self, ...args) => { seen.push(...args); expect(self.data).toBe("data"); }, Leave: () => {} }), "data");
    expect(Object.keys(table)).toEqual(["QueryInterface", "AddRef", "Release", "Take", "Leave", "Wait"]);
    expect(table.Take![1](guest, address, 1, 2, 3, 4, 5, 6, 7, 8)).toBe(0);
    expect(seen).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(table.Wait![1](guest, address, 5)).toBe(E_NOTIMPL);
    expect(refused).toEqual(["IThing.Wait"]);
    expect(() => objects.define(extend(UNKNOWN, "IWide", "2", { Take: "uuuuuuuuu:u" }), { Take: () => 0 })).toThrow("IWide.Take");
});

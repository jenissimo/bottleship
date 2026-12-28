import { describe, expect, test } from "bun:test";
import { checkDxDeviceFormat } from "../../src/worker/backends/webgpu/shared/dx-format-support";

const HAL = 1;
const X8R8G8B8 = 22;
const D24S8 = 75;
const D24X8 = 77;
const D16 = 80;
const SURFACE = 1;
const TEXTURE = 3;
const CUBE = 5;
const DEPTHSTENCIL = 2;
const NOTAVAILABLE = 0x8876086a;

const ask = (version: 8 | 9, usage: number, type: number, format: number): number =>
    checkDxDeviceFormat(version, 0, HAL, X8R8G8B8, usage, type, format) >>> 0;

describe("CheckDeviceFormat depth textures without DEPTHSTENCIL usage", () => {
    for (const format of [D24S8, D24X8, D16]) {
        test(`D3D9 reports format ${format} as a sampleable texture`, () => {
            expect(ask(9, 0, TEXTURE, format)).toBe(0);
            expect(ask(9, DEPTHSTENCIL, TEXTURE, format)).toBe(0);
        });
        test(`D3D9 keeps refusing format ${format} as a plain surface or cube`, () => {
            expect(ask(9, 0, SURFACE, format)).toBe(NOTAVAILABLE);
            expect(ask(9, 0, CUBE, format)).toBe(NOTAVAILABLE);
        });
        test(`D3D8 answer for format ${format} is unchanged`, () => {
            expect(ask(8, 0, TEXTURE, format)).toBe(NOTAVAILABLE);
        });
    }
});

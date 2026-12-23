/**
 * D3D9 ignores a write to oCn when render target n is not set, and the draw goes on. One pixel
 * shader therefore has to serve a pass with a second target and a pass without it.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { useWebGpuFlags } from "./helpers/scoped-globals";
import { makeRig, OUT_ADDR, scopeRigToFile, type Rig } from "./helpers/d3d9-savestate-rig";
import { D3DFMT_A8R8G8B8, ok, reg, VS_TOKENS } from "./helpers/d3d9-savestate-scene";

scopeRigToFile();
useWebGpuFlags("GPUShaderStage");

const MOV = (2 << 24) | 1, COLOROUT = 8, CONST = 2, SWIZZLE = 0xe4 << 16;
/** ps_2_0: mov oC0, c0; mov oC1, c1 */
const PS_TWO_COLORS = [0xffff0200,
    MOV, reg(COLOROUT, 0), reg(CONST, 0, 0) | SWIZZLE,
    MOV, reg(COLOROUT, 1), reg(CONST, 1, 0) | SWIZZLE, 0x0000ffff];
const SCRATCH = 0x3000;

let rig: Rig | null = null;
afterEach(() => { rig?.off(); rig = null; });

async function twoColorDevice() {
    const r = rig = await makeRig({ split: false });
    const built: GPURenderPipelineDescriptor[] = [];
    Object.assign(r.gpu.device, {
        createShaderModule: ({ code }: { code: string }) => ({ code, getCompilationInfo: async () => ({ messages: [] }) }),
        createBindGroupLayout: (d: object) => d,
        createPipelineLayout: (d: object) => d,
        pushErrorScope() { },
        popErrorScope: async () => null,
        createRenderPipeline: (d: GPURenderPipelineDescriptor) => { built.push(d); return {}; },
    });
    const dev = r.devicePtr;
    const words = new Uint32Array(r.mem.buffer);
    const made = async (name: string, ...args: number[]) => { await ok(r, `IDirect3DDevice9_${name}`, dev, ...args, OUT_ADDR); return r.u32(OUT_ADDR); };
    words.set(VS_TOKENS.map(t => t >>> 0), SCRATCH / 4);
    await ok(r, "IDirect3DDevice9_SetVertexShader", dev, await made("CreateVertexShader", SCRATCH));
    words.set(PS_TWO_COLORS.map(t => t >>> 0), SCRATCH / 4);
    await ok(r, "IDirect3DDevice9_SetPixelShader", dev, await made("CreatePixelShader", SCRATCH));
    // D3DVERTEXELEMENT9: FLOAT4 POSITION at stream 0 offset 0, then D3DDECL_END.
    words.set([0, 3, 0xff, 17], SCRATCH / 4);
    await ok(r, "IDirect3DDevice9_SetVertexDeclaration", dev, await made("CreateVertexDeclaration", SCRATCH));

    await ok(r, "IDirect3DDevice9_CreateTexture", dev, 64, 48, 1, 1, D3DFMT_A8R8G8B8, 0, OUT_ADDR, 0);
    await ok(r, "IDirect3DTexture9_GetSurfaceLevel", r.u32(OUT_ADDR), 0, OUT_ADDR);
    const surface = r.u32(OUT_ADDR);
    const resolve = () => (r.device as unknown as { resolveProgrammablePipeline: Resolve })
        .resolveProgrammablePipeline("triangle-list", false, 16, 1);
    return {
        built, resolve,
        setSecondTarget: (on: boolean) => ok(r, "IDirect3DDevice9_SetRenderTarget", dev, 1, on ? surface : 0),
    };
}
type Resolve = (topology: "triangle-list", forceCullNone: boolean, stride: number, slotMask: number) => number;

const fragment = (d: GPURenderPipelineDescriptor) => (d.fragment!.module as unknown as { code: string }).code;

describe("a pixel shader that writes oC1", () => {
    test("draws with and without a second render target, each with its own pipeline", async () => {
        const d = await twoColorDevice();
        const alone = d.resolve();
        expect(alone).toBeGreaterThanOrEqual(0);
        await d.setSecondTarget(true);
        const both = d.resolve();
        expect(both).toBeGreaterThanOrEqual(0);
        expect(both).not.toBe(alone);
        await d.setSecondTarget(false);
        expect(d.resolve()).toBe(alone);

        const [first, second] = d.built;
        expect([...first!.fragment!.targets]).toHaveLength(1);
        expect(fragment(first!)).not.toContain("@location(1) color1");
        expect([...second!.fragment!.targets]).toHaveLength(2);
        expect(fragment(second!)).toContain("@location(1) color1");
    });
});

/** d3d10.dll, d3d10_1.dll, d3d11.dll and dxgi.dll: the functions that make a device or a factory. */
import type { FunctionDescriptor, ModuleDescriptor } from "./types";

const makeFunc = (name: string, args: number): FunctionDescriptor => ({
    name,
    params: Array.from({ length: args }, (_, i) => ({ name: `arg${i}`, type: "u32" as const })),
    returnType: "u32",
    callingConvention: "stdcall",
    onUnimplemented: "hresult",
});

export const d3d10Module: ModuleDescriptor = {
    name: "d3d10",
    functions: [makeFunc("D3D10CreateDevice", 6), makeFunc("D3D10CreateDeviceAndSwapChain", 8)],
};

export const d3d10_1Module: ModuleDescriptor = {
    name: "d3d10_1",
    functions: [makeFunc("D3D10CreateDevice1", 7), makeFunc("D3D10CreateDeviceAndSwapChain1", 9)],
};

export const d3d11Module: ModuleDescriptor = {
    name: "d3d11",
    functions: [makeFunc("D3D11CreateDevice", 10), makeFunc("D3D11CreateDeviceAndSwapChain", 12)],
};

export const dxgiModule: ModuleDescriptor = {
    name: "dxgi",
    functions: [makeFunc("CreateDXGIFactory", 2), makeFunc("CreateDXGIFactory1", 2)],
};

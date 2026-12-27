import { vertexFormatSize } from "../webgpu/shared/vertex-streams";

// Only DXGI formats whose byte layout and conversion match a native WebGPU fetch.
const attributes: Partial<Record<number, GPUVertexFormat>> = {
    2: "float32x4", 3: "uint32x4", 4: "sint32x4",
    6: "float32x3", 7: "uint32x3", 8: "sint32x3",
    10: "float16x4", 11: "unorm16x4", 12: "uint16x4", 13: "snorm16x4", 14: "sint16x4",
    16: "float32x2", 17: "uint32x2", 18: "sint32x2",
    24: "unorm10-10-10-2",
    28: "unorm8x4", 30: "uint8x4", 31: "snorm8x4", 32: "sint8x4",
    34: "float16x2", 35: "unorm16x2", 36: "uint16x2", 37: "snorm16x2", 38: "sint16x2",
    41: "float32", 42: "uint32", 43: "sint32",
    49: "unorm8x2", 50: "uint8x2", 51: "snorm8x2", 52: "sint8x2",
};

export function dxgiVertexFormat(format: number): GPUVertexFormat | undefined {
    return attributes[format];
}

export function dxgiVertexSize(format: number): number {
    const attribute = dxgiVertexFormat(format);
    return attribute ? vertexFormatSize(attribute) : 0;
}

export function dxgiTargetFormat(format: number): GPUTextureFormat | undefined {
    switch (format) {
        case 28: return "rgba8unorm";
        case 29: return "rgba8unorm-srgb";
        case 87: return "bgra8unorm";
        case 91: return "bgra8unorm-srgb";
    }
}

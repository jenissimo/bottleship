export interface D3D1xTarget {
    api: 100 | 101 | 110;
    hwnd?: number;
    width: number;
    height: number;
    format: number;
}

export interface D3D1xElement {
    semanticName: string;
    semanticIndex: number;
    format: number;
    offset: number;
}

export interface D3D1xIndex {
    bytes: Uint8Array;
    format: number;
    /** IASetIndexBuffer uses bytes. DrawIndexed starts in elements. */
    offset: number;
    firstIndex: number;
    indexCount: number;
    baseVertex: number;
}

/** Each underlying texture keeps this identity through all views, until final Release. */
export interface D3D1xDepth {
    width: number;
    height: number;
    format: number;
}

export interface D3D1xMip {
    rowPitch: number;
    bytes: Uint8Array;
}

export interface D3D1xTexture extends D3D1xDepth, D3D1xMip {
    /** Levels 1..N. Level zero is stored inline. */
    mips?: readonly D3D1xMip[];
}

export interface D3D1xRasterState {
    frontFace: GPUFrontFace;
    cullMode: GPUCullMode;
    scissor: boolean;
    depthBias: number;
    depthBiasClamp: number;
    depthBiasSlopeScale: number;
}

export interface D3D1xBlendState {
    writeMask: number;
    blend?: GPUBlendState;
    usesFactor?: boolean;
}

export interface D3D1xDepthState {
    depthWriteEnabled: boolean;
    depthCompare: GPUCompareFunction;
}

export interface D3D1xSampler {
    filter: number;
    addressU: number;
    addressV: number;
    addressW: number;
    minLOD: number;
    maxLOD: number;
}

type Slots<T> = readonly (T | undefined)[];

/** The resources here are owned snapshots. They must not alias guest memory. */
export interface D3D1xDraw {
    vertexShader: Uint8Array;
    pixelShader: Uint8Array;
    elements: readonly D3D1xElement[];
    vertices: Uint8Array;
    stride: number;
    offset: number;
    topology: number;
    firstVertex: number;
    vertexCount: number;
    /** When present, indexCount and baseVertex replace vertexCount and firstVertex. */
    index?: D3D1xIndex;
    vsConstants?: Slots<Uint8Array>;
    psConstants?: Slots<Uint8Array>;
    psTextures?: Slots<D3D1xTexture>;
    psSamplers?: Slots<D3D1xSampler>;
    depth?: D3D1xDepth;
    raster?: D3D1xRasterState;
    blend?: D3D1xBlendState;
    depthState?: D3D1xDepthState;
    blendFactor?: readonly [number, number, number, number];
    sampleMask?: number;
    scissor?: readonly [number, number, number, number];
    viewport: readonly [number, number, number, number, number, number];
}

export interface D3D1xDeviceSource {
    /** Each device keeps the sink it received, even after the host replaces its GPU. */
    acquireDevice(): D3D1xSink | number | Promise<D3D1xSink | number>;
}

export interface D3D1xSink {
    readonly removed?: boolean;
    /** The chain has the screen for itself. */
    fullScreen?: boolean;
    /** Called once when DXGI has exclusive use of the sink for a new chain. */
    beginSwapChain?(target: D3D1xTarget): number;
    clear(target: D3D1xTarget, color: readonly [number, number, number, number]): void;
    resizeBuffers?(old: D3D1xTarget, next: D3D1xTarget): number;
    clearDepthStencil?(depth: D3D1xDepth, flags: number, value: number, stencil: number): void;
    releaseResource?(resource: D3D1xTexture | D3D1xDepth): void;
    flush?(): void;
    /** Snapshot the swap chain in its native DXGI channel order. */
    copyBackBuffer?(target: D3D1xTarget): Promise<Uint8Array>;
    draw(target: D3D1xTarget, draw: D3D1xDraw): void;
    present(target: D3D1xTarget, interval: number, flags: number): number;
}

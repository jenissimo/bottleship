export interface D3D1xTarget {
    api: 100 | 101 | 110;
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

export interface D3D1xTexture extends D3D1xDepth {
    rowPitch: number;
    bytes: Uint8Array;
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
    viewport: readonly [number, number, number, number, number, number];
}

export interface D3D1xSink {
    clear(target: D3D1xTarget, color: readonly [number, number, number, number]): void;
    resizeBuffers?(old: D3D1xTarget, next: D3D1xTarget): number;
    clearDepthStencil?(depth: D3D1xDepth, flags: number, value: number, stencil: number): void;
    releaseResource?(resource: D3D1xTexture | D3D1xDepth): void;
    draw(target: D3D1xTarget, draw: D3D1xDraw): void;
    present(target: D3D1xTarget, interval: number, flags: number): number;
}

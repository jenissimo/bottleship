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
    viewport: readonly [number, number, number, number, number, number];
}

export interface D3D1xSink {
    clear(target: D3D1xTarget, color: readonly [number, number, number, number]): void;
    draw(target: D3D1xTarget, draw: D3D1xDraw): void;
    present(target: D3D1xTarget, interval: number, flags: number): number;
}

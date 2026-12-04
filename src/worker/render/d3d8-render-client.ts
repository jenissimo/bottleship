/**
 * Split D3D8's handle on the split engine's render worker (render/split/render-client.ts): D3D8
 * starts the worker when it is the first API to split, and registers where its frames are
 * composited — D3D9's screen layer, running D3D8's own canvas route.
 */

import { LogCategory } from "../core/logger";
import { System } from "../core/system";
import type { WebGPUBackend } from "../backends/webgpu/webgpu-backend";
import type { D3D8DeviceAdapter } from "../backends/webgpu/d3d8/d3d8-device-adapter";
import { D3D9ScreenLayer } from "../backends/webgpu/d3d9/d3d9-screen-layer";
import { presentD3D8FrameToCanvas, systemD3D8ScreenHost } from "../backends/webgpu/d3d8/d3d8-screen";
import {
    acquireSplitRenderClient, type RenderHandlerSource, type SplitRenderClient, type SplitRenderClientOwner,
} from "./split/render-client";

const D3D8_OWNER: SplitRenderClientOwner = { kind: "d3d8", label: "D3D8", logCategory: LogCategory.SYSTEM };

/** With `__d3d8Split`, the twin is the render worker's unless a boot opts out with `false`;
 *  CreateDevice falls back to an in-process twin when the worker cannot start. */
export function d3d8SplitWorkerWanted(): boolean {
    return (globalThis as { __d3d8SplitWorker?: boolean }).__d3d8SplitWorker !== false;
}

export async function acquireD3D8RenderClient(handlers: RenderHandlerSource, timeoutMs?: number): Promise<SplitRenderClient | null> {
    const client = await acquireSplitRenderClient(handlers, D3D8_OWNER, timeoutMs);
    client?.registerScreen<D3D8DeviceAdapter>(D3D8_OWNER.kind, (front) => new D3D9ScreenLayer(
        System.getInstance().services.render.getBackend() as WebGPUBackend, front, systemD3D8ScreenHost, presentD3D8FrameToCanvas));
    return client;
}

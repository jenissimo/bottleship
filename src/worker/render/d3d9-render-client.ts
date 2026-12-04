/**
 * Split D3D9's handle on the split engine's render worker (render/split/render-client.ts): D3D9
 * starts the worker when it is the first API to split, registers where its frames are
 * composited, and the harness reaches the worker by this name.
 */

import { LogCategory } from "../core/logger";
import { System } from "../core/system";
import type { WebGPUBackend } from "../backends/webgpu/webgpu-backend";
import type { D3D9Device } from "../backends/webgpu/d3d9/d3d9-device";
import { D3D9ScreenLayer } from "../backends/webgpu/d3d9/d3d9-screen-layer";
import {
    acquireSplitRenderClient, getSplitRenderClient, type RenderHandlerSource, type SplitRenderClient,
    type SplitRenderClientOwner,
} from "./split/render-client";

export type { RenderHandlerSource } from "./split/render-client";
export type D3D9RenderClient = SplitRenderClient;

const D3D9_OWNER: SplitRenderClientOwner = { kind: "d3d9", label: "D3D9", logCategory: LogCategory.D3D9 };

export function d3d9SplitWorkerWanted(): boolean {
    // On unless a boot opts out with `false`; CreateDevice still falls back when the worker cannot start.
    return (globalThis as { __d3d9SplitWorker?: boolean }).__d3d9SplitWorker !== false;
}

function withD3D9Screen(c: SplitRenderClient | null): SplitRenderClient | null {
    c?.registerScreen<D3D9Device>(D3D9_OWNER.kind, (front) =>
        new D3D9ScreenLayer(System.getInstance().services.render.getBackend() as WebGPUBackend, front));
    return c;
}

/** The one render worker, whichever API started it. */
export function getD3D9RenderClient(handlers?: RenderHandlerSource): D3D9RenderClient | null {
    return getSplitRenderClient(handlers, D3D9_OWNER);
}

export async function acquireD3D9RenderClient(handlers: RenderHandlerSource, timeoutMs?: number): Promise<D3D9RenderClient | null> {
    return withD3D9Screen(await acquireSplitRenderClient(handlers, D3D9_OWNER, timeoutMs));
}

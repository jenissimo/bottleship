/**
 * Split D3D8, render-worker side (the front side is split.ts): how the engine's render worker
 * builds D3D8 twins. Imported at worker start, so the D3D8 modules come in with load()
 * (render/split/render-twin.ts).
 */

import type { RenderTwinKind } from "../../render/split/render-twin";

export const d3d8RenderTwinKind: RenderTwinKind = {
    async load(host) {
        const [shared, fastPath, { D3D8DeviceAdapter }, { D3D8TwinArena }, { FFPRenderer }, { LogCategory }] = await Promise.all([
            import("./shared-state"),
            import("./fast-path"),
            import("../../backends/webgpu/d3d8/d3d8-device-adapter"),
            import("../../backends/webgpu/d3d8/d3d8-twin-arena"),
            import("../../backends/webgpu/shared"),
            import("../../core/logger"),
        ]);
        // Every registry read in this worker is the twin's side, and no guest-visible effect runs.
        shared.beginD3D8SplitReplay();
        // The ring handlers find a device by the guest's COM pointer: here, its twin.
        D3D8DeviceAdapter.onTwinBindDevicePointer = (ptr, twin) => { shared.devices.set(ptr, twin); };
        host.captureRingHandlers(fastPath.registerFastPathD3D8Functions as (dispatcher: never) => void);
        return {
            logCategory: LogCategory.SYSTEM,
            // The front has no render pass. Read the live twins only when the stats message
            // reaches this point in the replay stream. These cumulative counters survive stats resets.
            perfSnapshot: () => ({
                d3d8: Array.from(shared.devices, ([device, twin]) => ({
                    device,
                    presents: twin.getFrameSnapshot().presents,
                    draws: { ...twin.drawOutcomes },
                    lastPresentedDraws: { ...twin.lastPresentedDraws },
                    ffp: { ...twin.renderer.renderStats, pendingBatchDraws: twin.renderer.pendingBatchDraws },
                })),
            }),
            create: (slot, options) => {
                const backend = host.backend();
                const twin = new D3D8DeviceAdapter(new FFPRenderer(backend), options.width as number, options.height as number, backend, "render");
                twin.useTwinArena(new D3D8TwinArena());
                // Each present leaves as an ImageBitmap of its source; the emulator worker composites it.
                twin.setFrameSink((bitmap, meta) => host.postFrame(slot, bitmap, meta));
                return twin;
            },
        };
    },
};

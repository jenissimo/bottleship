/**
 * The ONE route from a D3D8 present source to the canvas, shared by the in-worker Present and
 * the split screen that composites a render-worker frame (d3d9-screen-layer.ts SplitFrameComposite),
 * so the two cannot put the same frame on screen differently.
 */

import { EmulatorConfig } from "../../../core/emulator-config-manager";
import { statsOverlay } from "../../../core/stats-overlay";
import { System } from "../../../core/system";
import type { D3D9CanvasPresenter, D3D9ScreenHost, D3D9ScreenOverlays } from "../d3d9/d3d9-screen-layer";
import { systemD3D9ScreenHost } from "../d3d9/d3d9-screen-layer";
import type { D3D9FrameMeta } from "../d3d9/d3d9-frame-handoff";

export function presentD3D8FrameToCanvas(
    backend: D3D9CanvasPresenter,
    sourceView: GPUTextureView,
    srcW: number,
    srcH: number,
    encoder: GPUCommandEncoder,
    overlays?: D3D9ScreenOverlays,
    meta?: Readonly<D3D9FrameMeta> | null,
): void {
    const context = backend.getContext();
    if (!context) return;
    const canvasTex = context.getCurrentTexture();
    const targetView = canvasTex.createView();
    // The guest-sized source on the host-sized canvas: without both extents the post-fx chain
    // reads src===out and aspect/integer scaling vanish. Nearest: a pixel-perfect present.
    backend.drawTexture(
        sourceView, targetView, encoder, true, undefined, undefined,
        EmulatorConfig.getInstance().screenBackgroundColor, true,
        { srcW: meta?.guestWidth ?? srcW, srcH: meta?.guestHeight ?? srcH, outW: canvasTex.width, outH: canvasTex.height, toCanvas: true, clientPlane: true },
    );
    // GDI first, then the video plane (D3D8's order). Rects: only live-dialog rects, [] none.
    if (overlays?.gdiOverlayCanvas) {
        const rects = overlays.gdiOverlayRects;
        if (!rects) backend.blit(overlays.gdiOverlayCanvas, targetView, encoder);
        else if (rects.length) backend.blitRects(overlays.gdiOverlayCanvas, targetView, encoder, rects);
    }
    if (overlays?.videoOverlayCanvas) backend.blit(overlays.videoOverlayCanvas, targetView, encoder);
    if (statsOverlay.isEnabled()) {
        const statsCanvas = statsOverlay.getCanvas();
        if (statsCanvas) {
            if (statsOverlay.isDirty()) {
                backend.updateStatsTexture(statsCanvas);
                statsOverlay.clearDirty();
            }
            backend.renderStatsOverlay(targetView, encoder);
        }
    }
}

/** The split D3D8 screen's emulator-side state: D3D9's, with D3D8's canvas-present edge. */
export const systemD3D8ScreenHost: D3D9ScreenHost = {
    ...systemD3D9ScreenHost,
    canvasPresented: () => System.getInstance().services.render.notifyCanvasPresent("d3d8"),
};

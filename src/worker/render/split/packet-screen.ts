import type { WebGPUBackend } from "../../backends/webgpu/webgpu-backend";
import { publishPresentRect, type PublishedPresentRect } from "../../backends/webgpu/shared/present-geometry";
import { statsOverlay } from "../../core/stats-overlay";

type Overlay = (view: GPUTextureView, encoder: GPUCommandEncoder) => void;

/** Imports completed canvas pixels. Tone mapping and aspect scaling have already run. */
export class PacketScreen {
    private texture: GPUTexture | null = null;
    private device: GPUDevice | null = null;
    private rect: PublishedPresentRect | null = null;

    constructor(private readonly backend: WebGPUBackend, private readonly ownStatsOverlay = true) {}

    import(bitmap: ImageBitmap, rect: PublishedPresentRect | null, overlay?: Overlay): boolean {
        try {
            const device = this.backend.getDevice(), queue = this.backend.getQueue(), format = this.backend.getFormat();
            const { width, height } = bitmap;
            if (!device || !queue || !format || !width || !height) return false;
            if (device !== this.device || this.texture?.width !== width || this.texture.height !== height) {
                this.destroy();
                this.texture = device.createTexture({
                    label: "render packet canvas",
                    size: { width, height }, format,
                    usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC |
                        GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT,
                });
                this.device = device;
            }
            queue.copyExternalImageToTexture({ source: bitmap }, { texture: this.texture }, { width, height });
            this.rect = rect;
            return this.repaint(overlay);
        } finally {
            bitmap.close();
        }
    }

    repaint(overlay?: Overlay): boolean {
        const source = this.texture, device = this.backend.getDevice(), queue = this.backend.getQueue();
        const context = this.backend.getContext();
        if (!source || !device || device !== this.device || !queue || !context) return false;
        const canvas = context.getCurrentTexture();
        const encoder = device.createCommandEncoder();
        const rect = this.rect;
        if (source.width === canvas.width && source.height === canvas.height) {
            encoder.copyTextureToTexture({ texture: source }, { texture: canvas }, {
                width: source.width, height: source.height,
            });
            if (rect) publishPresentRect(rect.srcW, rect.srcH, rect.outW, rect.outH, rect);
        } else {
            this.backend.drawTexture(source.createView(), canvas.createView(), encoder, false,
                canvas.width, canvas.height, { r: 0, g: 0, b: 0, a: 1 });
            if (rect) {
                const xScale = canvas.width / rect.outW, yScale = canvas.height / rect.outH;
                publishPresentRect(rect.srcW, rect.srcH, canvas.width, canvas.height, {
                    x: Math.round(rect.x * xScale), y: Math.round(rect.y * yScale),
                    w: Math.round(rect.w * xScale), h: Math.round(rect.h * yScale),
                });
            }
        }
        if (overlay) overlay(canvas.createView(), encoder);
        const stats = this.ownStatsOverlay && statsOverlay.isEnabled() ? statsOverlay.getCanvas() : null;
        if (stats) {
            if (statsOverlay.isDirty()) {
                this.backend.updateStatsTexture(stats);
                statsOverlay.clearDirty();
            }
            this.backend.renderStatsOverlay(canvas.createView(), encoder);
        }
        queue.submit([encoder.finish()]);
        return true;
    }

    destroy(): void {
        this.texture?.destroy();
        this.texture = null;
        this.device = null;
        this.rect = null;
    }
}

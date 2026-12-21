import { dxSrgbViewFormat, dxSrgbViewFormats } from "../shared/dx-sampler";

export class D3D9ColorSnapshot {
    private readonly copy: GPUTexture;
    private readonly linear: GPUTextureView;
    private srgb?: GPUTextureView;

    constructor(device: GPUDevice, private readonly source: GPUTexture) {
        this.copy = device.createTexture({
            size: [source.width, source.height],
            format: source.format,
            viewFormats: dxSrgbViewFormats(source.format),
            usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING,
        });
        this.linear = this.copy.createView();
    }

    view(srgb: boolean): GPUTextureView {
        const format = srgb && dxSrgbViewFormat(this.source.format);
        if (!format) return this.linear;
        return this.srgb ??= this.copy.createView({format});
    }

    encode(encoder: GPUCommandEncoder): void {
        encoder.copyTextureToTexture({texture: this.source}, {texture: this.copy},
            [this.source.width, this.source.height]);
    }
}

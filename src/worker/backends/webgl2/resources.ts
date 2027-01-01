type GL = WebGL2RenderingContext;
type Data = ArrayBufferLike | ArrayBufferView;

export function bytes(src: Data, offset = 0, size?: number) {
    const view = ArrayBuffer.isView(src);
    const stride = view && "BYTES_PER_ELEMENT" in src ? Number(src.BYTES_PER_ELEMENT) : 1;
    return new Uint8Array(
        view ? src.buffer : src,
        (view ? src.byteOffset : 0) + offset * stride,
        size === undefined ? src.byteLength - offset * stride : size * stride,
    );
}

export const MAX_BUFFER_SIZE = 256 * 1024 * 1024;

export function half(value: number, scratch = new DataView(new ArrayBuffer(4))): number {
    scratch.setFloat32(0, value);
    const bits = scratch.getUint32(0);
    const sign = (bits >>> 16) & 0x8000;
    const exponent = (bits >>> 23) & 0xff;
    const mantissa = bits & 0x7fffff;
    if (exponent === 0xff) return sign | 0x7c00 | (mantissa ? 0x200 : 0);
    const e = exponent - 127 + 15;
    if (e >= 0x1f) return sign | 0x7c00;
    if (e < -10) return sign;
    const shift = e > 0 ? 13 : 14 - e;
    const m = e > 0 ? mantissa : mantissa | 0x800000;
    const bias = (1 << (shift - 1)) - 1 + ((m >>> shift) & 1);
    return sign | ((Math.max(0, e) << 10) + ((m + bias) >>> shift));
}

export class BufferResource {
    private handle: WebGLBuffer | null = null;
    private mapped?: ArrayBuffer;
    private readback?: Uint8Array;
    private ranges: [number, ArrayBuffer][] = [];
    private mapOffset = 0;
    private mapEnd = 0;
    private writeMapping = false;
    readonly size: number;
    readonly usage: number;
    constructor(
        private gl: GL,
        d: GPUBufferDescriptor,
    ) {
        if (!Number.isSafeInteger(d.size) || d.size < 0 || d.size > MAX_BUFFER_SIZE) {
            const path = d.label || `createBuffer usage=0x${d.usage.toString(16)}`;
            throw new RangeError(`WebGL2 ${path} requested ${d.size} bytes (limit ${MAX_BUFFER_SIZE})`);
        }
        this.size = d.size;
        this.usage = d.usage;
        if (d.mappedAtCreation) {
            this.mapped = new ArrayBuffer(d.size);
            this.mapEnd = d.size;
            this.writeMapping = true;
        }
    }
    get mapState() {
        return this.mapped ? "mapped" : "unmapped";
    }
    ensureBuffer() {
        const gl = this.gl;
        if (!this.handle) {
            this.handle = gl.createBuffer();
            gl.bindBuffer(this.usage & 16 ? gl.ELEMENT_ARRAY_BUFFER : gl.ARRAY_BUFFER, this.handle);
            gl.bufferData(this.usage & 16 ? gl.ELEMENT_ARRAY_BUFFER : gl.ARRAY_BUFFER, this.size, gl.DYNAMIC_DRAW);
        }
        if (this.readback) {
            gl.bindBuffer(gl.COPY_WRITE_BUFFER, this.handle);
            gl.bufferSubData(gl.COPY_WRITE_BUFFER, 0, this.readback);
            this.readback = undefined;
        }
        return this.handle;
    }
    bind(target: number) {
        const handle = this.ensureBuffer();
        this.gl.bindBuffer(target, handle);
        return handle;
    }
    takePixels(offset: number, data: Uint8Array) {
        if ((this.usage & 1) && offset === 0 && data.byteLength === this.size) {
            this.readback = data;
        } else {
            this.write(offset, data);
        }
    }
    consumeReadback(size: number) {
        if (this.mapped || !this.readback || this.readback.byteLength !== size) return undefined;
        const bytes = this.readback;
        this.readback = undefined;
        return bytes;
    }
    write(offset: number, data: Uint8Array) {
        this.bind(this.gl.COPY_WRITE_BUFFER);
        this.gl.bufferSubData(this.gl.COPY_WRITE_BUFFER, offset, data);
    }
    async mapAsync(mode: number, offset = 0, size = this.size - offset) {
        if (this.mapped || offset < 0 || size < 0 || offset + size > this.size)
            throw new RangeError("Invalid buffer mapping");
        this.mapOffset = offset;
        this.mapEnd = offset + size;
        this.writeMapping = !!(mode & 2);
        this.mapped = new ArrayBuffer(size);
        if ((mode & 1) && this.readback) {
            new Uint8Array(this.mapped).set(this.readback.subarray(offset, offset + size));
        } else if (mode & 1) {
            this.bind(this.gl.COPY_READ_BUFFER);
            this.gl.getBufferSubData(this.gl.COPY_READ_BUFFER, offset, new Uint8Array(this.mapped));
        }
    }
    getMappedRange(offset = 0, size = this.size - offset) {
        if (!this.mapped) throw new Error("WebGL2 buffer not mapped");
        if (offset < this.mapOffset || size < 0 || offset + size > this.mapEnd)
            throw new RangeError("Invalid mapped range");
        const start = offset - this.mapOffset;
        const range = size === this.mapped.byteLength ? this.mapped : this.mapped.slice(start, start + size);
        if (this.writeMapping) this.ranges.push([offset, range]);
        return range;
    }
    unmap() {
        for (const [offset, range] of this.ranges) this.write(offset, new Uint8Array(range));
        this.ranges.length = 0;
        this.mapped = undefined;
    }
    destroy() {
        this.readback = undefined;
        this.gl.deleteBuffer(this.handle);
        this.handle = null;
    }
}

export function extent(s: GPUExtent3D): [number, number, number] {
    if ("width" in s) return [s.width, s.height ?? 1, s.depthOrArrayLayers ?? 1];
    const [w, h = 1, d = 1] = s;
    return [w, h, d];
}

export type Region = { texture: Texture; origin?: GPUOrigin3D; mipLevel?: number };
export function xyz(origin: GPUOrigin3D = {}): [number, number, number] {
    if (Symbol.iterator in origin) {
        const [x = 0, y = 0, z = 0] = origin;
        return [x, y, z];
    }
    return [origin.x ?? 0, origin.y ?? 0, origin.z ?? 0];
}

export class Texture {
    readonly handle: WebGLTexture;
    readonly width: number;
    readonly height: number;
    readonly depthOrArrayLayers: number;
    readonly format: GPUTextureFormat;
    readonly usage: number;
    readonly dimension: GPUTextureDimension;
    readonly sampleCount: number;
    readonly mipLevelCount: number;
    baseLevel = 0;
    maxLevel: number;
    readonly layout: number[];
    readonly target: number;
    constructor(
        private gl: GL,
        d: GPUTextureDescriptor,
    ) {
        [this.width, this.height, this.depthOrArrayLayers] = extent(d.size);
        this.format = d.format;
        this.dimension = d.dimension ?? "2d";
        this.usage = d.usage;
        this.sampleCount = d.sampleCount ?? 1;
        this.mipLevelCount = d.mipLevelCount ?? 1;
        this.maxLevel = this.mipLevelCount - 1;
        const formats: Partial<Record<GPUTextureFormat, number[]>> = {
            rgba8unorm: [gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, 4],
            bgra8unorm: [gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, 4],
            "rgba8unorm-srgb": [gl.SRGB8_ALPHA8, gl.RGBA, gl.UNSIGNED_BYTE, 4],
            "bgra8unorm-srgb": [gl.SRGB8_ALPHA8, gl.RGBA, gl.UNSIGNED_BYTE, 4],
            rgba16float: [gl.RGBA16F, gl.RGBA, gl.HALF_FLOAT, 8],
            rgba32float: [gl.RGBA32F, gl.RGBA, gl.FLOAT, 16],
            rg16float: [gl.RG16F, gl.RG, gl.HALF_FLOAT, 4],
            rg32float: [gl.RG32F, gl.RG, gl.FLOAT, 8],
            r16float: [gl.R16F, gl.RED, gl.HALF_FLOAT, 2],
            r32float: [gl.R32F, gl.RED, gl.FLOAT, 4],
            r8unorm: [gl.R8, gl.RED, gl.UNSIGNED_BYTE, 1],
            r16uint: [gl.R16UI, gl.RED_INTEGER, gl.UNSIGNED_SHORT, 2],
            r32uint: [gl.R32UI, gl.RED_INTEGER, gl.UNSIGNED_INT, 4],
            rg8unorm: [gl.RG8, gl.RG, gl.UNSIGNED_BYTE, 2],
            depth16unorm: [gl.DEPTH_COMPONENT16, gl.DEPTH_COMPONENT, gl.UNSIGNED_SHORT, 2],
            depth24plus: [gl.DEPTH_COMPONENT24, gl.DEPTH_COMPONENT, gl.UNSIGNED_INT, 4],
            depth32float: [gl.DEPTH_COMPONENT32F, gl.DEPTH_COMPONENT, gl.FLOAT, 4],
            "depth24plus-stencil8": [gl.DEPTH24_STENCIL8, gl.DEPTH_STENCIL, gl.UNSIGNED_INT_24_8, 4],
        };
        const layout = formats[d.format];
        if (!layout || this.sampleCount !== 1)
            throw new Error(`Unsupported WebGL2 texture: ${d.format} x${this.sampleCount}`);
        this.layout = layout;
        this.handle = gl.createTexture()!;
        const t = (this.target =
            this.dimension === "3d"
                ? gl.TEXTURE_3D
                : this.depthOrArrayLayers === 6
                  ? gl.TEXTURE_CUBE_MAP
                  : this.depthOrArrayLayers > 1
                    ? gl.TEXTURE_2D_ARRAY
                    : gl.TEXTURE_2D);
        gl.bindTexture(t, this.handle);
        if (t === gl.TEXTURE_3D || t === gl.TEXTURE_2D_ARRAY) {
            gl.texStorage3D(t, this.mipLevelCount, layout[0], this.width, this.height, this.depthOrArrayLayers);
        } else gl.texStorage2D(t, this.mipLevelCount, layout[0], this.width, this.height);
        gl.texParameteri(t, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(t, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texParameteri(t, gl.TEXTURE_MAX_LEVEL, this.mipLevelCount - 1);
    }
    createView(d: GPUTextureViewDescriptor = {}) {
        return {
            texture: this,
            mipLevel: d.baseMipLevel ?? 0,
            layer: d.baseArrayLayer ?? 0,
            levels: d.mipLevelCount,
            srgb: !!d.format?.endsWith("-srgb") && !this.format.endsWith("-srgb"),
        };
    }
    face(layer: number) {
        return this.target === this.gl.TEXTURE_CUBE_MAP ? this.gl.TEXTURE_CUBE_MAP_POSITIVE_X + layer : this.target;
    }
    write(dst: Region, data: Data, layout: GPUTexelCopyBufferLayout, size: GPUExtent3D) {
        const gl = this.gl;
        const [, format, type, bpp] = this.layout;
        const [x, y, z] = xyz(dst.origin);
        const [w, h, d] = extent(size);
        const pitch = layout.bytesPerRow ?? w * bpp;
        const rows = layout.rowsPerImage ?? h;
        const level = dst.mipLevel ?? 0;
        let src = bytes(data).subarray(layout.offset ?? 0);
        if (this.format.startsWith("bgra")) {
            src = src.slice(0, pitch * rows * d);
            for (let i = 0; i < src.length; i += 4) {
                const b = src[i];
                src[i] = src[i + 2];
                src[i + 2] = b;
            }
        }
        const view =
            type === gl.FLOAT
                ? new Float32Array(src.buffer, src.byteOffset, src.byteLength >> 2)
                : type === gl.UNSIGNED_INT
                  ? new Uint32Array(src.buffer, src.byteOffset, src.byteLength >> 2)
                  : type === gl.UNSIGNED_SHORT || type === gl.HALF_FLOAT
                    ? new Uint16Array(src.buffer, src.byteOffset, src.byteLength >> 1)
                    : src;
        gl.bindTexture(this.target, this.handle);
        gl.pixelStorei(gl.UNPACK_ROW_LENGTH, pitch / bpp);
        if (this.target === gl.TEXTURE_3D || this.target === gl.TEXTURE_2D_ARRAY) {
            gl.pixelStorei(gl.UNPACK_IMAGE_HEIGHT, rows);
            gl.texSubImage3D(this.target, level, x, y, z, w, h, d, format, type, view);
            gl.pixelStorei(gl.UNPACK_IMAGE_HEIGHT, 0);
        } else {
            for (let layer = 0; layer < d; layer++)
                gl.texSubImage2D(
                    this.face(z + layer),
                    level,
                    x,
                    y,
                    w,
                    h,
                    format,
                    type,
                    view,
                    (layer * pitch * rows) / view.BYTES_PER_ELEMENT,
                );
        }
        gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
    }
    destroy() {
        this.gl.deleteTexture(this.handle);
    }
}

export type View = ReturnType<Texture["createView"]>;

export function readbackTexels(gl: GL, texture: Texture, count: number) {
    const type = texture.layout[2];
    if (type === gl.UNSIGNED_INT || type === gl.UNSIGNED_SHORT) return { format: gl.RGBA_INTEGER, type: gl.UNSIGNED_INT, texels: new Uint32Array(count * 4) };
    if (type === gl.FLOAT || type === gl.HALF_FLOAT) return { format: gl.RGBA, type: gl.FLOAT, texels: new Float32Array(count * 4) };
    return { format: gl.RGBA, type: gl.UNSIGNED_BYTE, texels: new Uint8Array(count * 4) };
}

export function packTexels(gl: GL, texture: Texture, texels: ArrayLike<number>, w: number, h: number, bytesPerRow?: number) {
    const [, , type, bpp] = texture.layout;
    const name = texture.format;
    const channels = name.startsWith("rgba") || name.startsWith("bgra") ? 4 : name.startsWith("rg") ? 2 : 1;
    const size = bpp / channels;
    const pitch = bytesPerRow ?? w * bpp;
    const out = new Uint8Array((h - 1) * pitch + w * bpp);
    const view = new DataView(out.buffer);
    const scratch = type === gl.HALF_FLOAT ? new DataView(new ArrayBuffer(4)) : undefined;
    for (let row = 0; row < h; row++) {
        for (let col = 0; col < w; col++) {
            for (let c = 0; c < channels; c++) {
                const value = texels[(row * w + col) * 4 + c]!;
                const at = row * pitch + col * bpp + c * size;
                if (type === gl.FLOAT) view.setFloat32(at, value, true);
                else if (type === gl.HALF_FLOAT) view.setUint16(at, half(value, scratch), true);
                else if (size === 4) view.setUint32(at, value, true);
                else if (size === 2) view.setUint16(at, value, true);
                else out[at] = value;
            }
        }
    }
    return out;
}

export function comparison(gl: GL, v: GPUCompareFunction = "always") {
    return {
        never: gl.NEVER,
        less: gl.LESS,
        equal: gl.EQUAL,
        "less-equal": gl.LEQUAL,
        greater: gl.GREATER,
        "not-equal": gl.NOTEQUAL,
        "greater-equal": gl.GEQUAL,
        always: gl.ALWAYS,
    }[v];
}

export function sampler(gl: GL, d: GPUSamplerDescriptor = {}) {
    const s = gl.createSampler()!;
    if (d.compare !== undefined) {
        gl.samplerParameteri(s, gl.TEXTURE_COMPARE_MODE, gl.COMPARE_REF_TO_TEXTURE);
        gl.samplerParameteri(s, gl.TEXTURE_COMPARE_FUNC, comparison(gl, d.compare));
    }
    const wrap = (v?: GPUAddressMode) =>
        v === "repeat" ? gl.REPEAT : v === "mirror-repeat" ? gl.MIRRORED_REPEAT : gl.CLAMP_TO_EDGE;
    gl.samplerParameteri(s, gl.TEXTURE_WRAP_S, wrap(d.addressModeU));
    gl.samplerParameteri(s, gl.TEXTURE_WRAP_T, wrap(d.addressModeV));
    gl.samplerParameteri(s, gl.TEXTURE_WRAP_R, wrap(d.addressModeW));
    const linear = d.minFilter === "linear";
    gl.samplerParameteri(
        s,
        gl.TEXTURE_MIN_FILTER,
        d.mipmapFilter === "linear"
            ? linear
                ? gl.LINEAR_MIPMAP_LINEAR
                : gl.NEAREST_MIPMAP_LINEAR
            : linear
              ? gl.LINEAR_MIPMAP_NEAREST
              : gl.NEAREST_MIPMAP_NEAREST,
    );
    gl.samplerParameteri(s, gl.TEXTURE_MAG_FILTER, d.magFilter === "linear" ? gl.LINEAR : gl.NEAREST);
    gl.samplerParameterf(s, gl.TEXTURE_MIN_LOD, d.lodMinClamp ?? 0);
    gl.samplerParameterf(s, gl.TEXTURE_MAX_LOD, d.lodMaxClamp ?? 32);
    return s;
}

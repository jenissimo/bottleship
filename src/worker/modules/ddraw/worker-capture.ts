import { isValidAddress } from "../../core/memory/address-guard";
import { LogCategory } from "../../core/logger";
import { acquireSplitRenderClient, type SplitRenderClient } from "../../render/split/render-client";
import { decodeSurfaceFormatToRgba8, getSurfaceFormatLayout } from "../../backends/webgpu/shared/texture-formats";
import { readGpuTextureRgba } from "../../backends/webgpu/shared/gpu-readback";
import { gpuHoldsLatest, isBitmapTexture, isRenderSurface, type DirectDrawSurfaceState } from "./com-objects";
import { resolvePalette } from "./gpu-texture-utils";
import type { DDrawContext } from "./context";
import type { DDrawBackingRef, DDrawPacket } from "./render-packets";
import { ddrawPacketObservers, type DDrawPacketObserver } from "./packet-observer";

type Command = Extract<DDrawPacket, { type: "batch" }>["commands"][number];
type Draw = Extract<Command, { type: "draw" }>;
type PendingCommand = Command | Promise<Extract<Command, { type: "upload" }> | null>;
type Source = { ref: DDrawBackingRef; version: number; keyLow?: number; keyHigh?: number; paletteVersion?: number };
/** @transient(harness-only observers, dropped with their DirectDraw context) */
export const ddrawWorkerCaptures = new WeakMap<DDrawContext, DDrawWorkerCapture>();
/** @transient(address of a live harness capture in the render worker) */
let nextSlot = 1;

export class DDrawWorkerCapture implements DDrawPacketObserver {
    static async start(ctx: DDrawContext): Promise<DDrawWorkerCapture> {
        const client = await acquireSplitRenderClient(ctx.process.dispatcher,
            { kind: "ddraw", label: "DirectDraw", logCategory: LogCategory.DDRAW, packetOnly: true });
        if (!client) throw new Error("Shared DirectDraw render worker unavailable");
        const capture = new DDrawWorkerCapture(ctx, client);
        if (ctx.executor) ddrawPacketObservers.set(ctx.executor, capture);
        return capture;
    }

    private readonly slot = nextSlot++;
    private readonly resources = new WeakMap<object, Source>();
    private nextBackingId = 1;
    private commands: PendingCommand[] = [];
    private pendingBatches = 0;
    private tail = Promise.resolve();
    private latestMetrics: { drawReq: number; drawIndexedReq: number; skipBadRange: number; skipNoRT: number } | null = null;
    private error: string | null = null;
    private sent = 0;
    private unavailableInputs = 0;
    private unavailableCopies = 0;
    private gpuSnapshots = 0;
    private latestTarget: { ref: DDrawBackingRef; texture: GPUTexture } | null = null;

    private constructor(private readonly ctx: DDrawContext, private readonly client: SplitRenderClient) {}

    private surface(state: DirectDrawSurfaceState): Source {
        // Aliased COM wrappers and Flip-chain slots can name the same GPU storage.
        const key = state.gpuTexture ?? state;
        const existing = this.resources.get(key);
        if (existing) return existing;
        const ref: DDrawBackingRef = { id: this.nextBackingId++, generation: 1 };
        const { width, height, caps, pitch, format, gpuTextureFormat } = state;
        this.commands.push({ type: "create", surface: ref,
            description: { width, height, caps, pitch, format: { ...format }, gpuTextureFormat } });
        const source = { ref, version: -1 };
        this.resources.set(key, source);
        return source;
    }

    private texture(state: DirectDrawSurfaceState, mem: Uint8Array): DDrawBackingRef | undefined {
        const source = this.surface(state);
        const version = isRenderSurface(state) ? state.version : state.contentVersion ?? 0;
        const { srcColorKey: key } = state;
        if (source.version === version && source.keyLow === key?.low && source.keyHigh === key?.high &&
            source.paletteVersion === state.lastPaletteVersion) return source.ref;
        if (state.mipSublevels?.length) return;
        const { width, height, format, surfacePtr } = state;
        if (gpuHoldsLatest(state)) {
            const device = this.ctx.backend?.getDevice(), queue = this.ctx.backend?.getQueue();
            const texture = this.ctx.executor?.prepareSurfaceReadback(state);
            if (!device || !queue || !texture) return;
            this.gpuSnapshots++;
            // The texture-to-buffer copy is submitted in this call, before the guest
            // can write that texture again. Only its mapping and transfer can lag.
            this.commands.push(readGpuTextureRgba(device, queue, texture, width, height)
                .then(rgba => ({ type: "upload" as const, surface: source.ref, rgba }))
                .catch(error => { this.error = String(error); return null; }));
        } else {
            const layout = getSurfaceFormatLayout(format, width, height);
            const pitch = Math.max(state.pitch, layout.pitch);
            let rgba: Uint8Array;
            if (isBitmapTexture(state) && !key) {
                rgba = state.rgbaScratch.slice();
            } else {
                const size = layout.rows * pitch;
                if (!surfacePtr || surfacePtr + size > mem.length || !isValidAddress(mem, surfacePtr, size, "r")) return;
                rgba = decodeSurfaceFormatToRgba8(mem, surfacePtr, width, height, pitch, format,
                    undefined, key, resolvePalette(state));
            }
            if (rgba.length !== width * height * 4) return;
            this.commands.push({ type: "upload", surface: source.ref, rgba });
        }
        source.version = version;
        source.keyLow = key?.low;
        source.keyHigh = key?.high;
        source.paletteVersion = state.lastPaletteVersion;
        return source.ref;
    }

    clear(target: DirectDrawSurfaceState, flags: number, color: number, depth: number,
        viewport?: Extract<Command, { type: "clear" }>["viewport"],
        rects?: Extract<Command, { type: "clear" }>["rects"], stencil?: number): void {
        if (this.error) return;
        this.commands.push({ type: "clear", surface: this.surface(target).ref, flags, color, depth,
            viewport: viewport ? { ...viewport } : undefined, rects: rects?.map(rect => ({ ...rect })), stencil });
        if (this.commands.length >= 256) this.flush();
    }

    copy(src: DirectDrawSurfaceState, dst: DirectDrawSurfaceState): void {
        if (this.error) return;
        const from = this.texture(src, this.ctx.process.getCurrentMemory());
        if (!from) { this.unavailableCopies++; return; }
        this.commands.push({ type: "copy", from, to: this.surface(dst).ref });
        if (this.commands.length >= 256) this.flush();
    }

    draw(target: DirectDrawSurfaceState, textures: readonly (DirectDrawSurfaceState | null)[],
        mem: Uint8Array, draw: Omit<Draw, "type" | "surface" | "stages">): void {
        if (this.error) return;
        const stages: Draw["stages"] = [];
        for (const texture of textures) {
            const ref = texture ? this.texture(texture, mem) : null;
            if (ref === undefined) {
                this.unavailableInputs++;
                if (this.commands.length >= 256) this.flush();
                return;
            }
            stages.push(ref);
        }
        const surface = this.surface(target).ref;
        this.commands.push({ ...draw, type: "draw", surface, stages });
        if (target.gpuTexture) this.latestTarget = { ref: surface, texture: target.gpuTexture };
        this.sent++;
        if (this.commands.length >= 256) this.flush();
    }

    private flush(finish = false): void {
        if (!this.commands.length && !finish) return;
        const pending = this.commands;
        this.commands = [];
        if (this.pendingBatches >= 32) {
            this.error = "DirectDraw capture exceeded the pending batch limit";
            return;
        }
        this.pendingBatches++;
        this.tail = this.tail.then(async () => {
            const commands = (await Promise.all(pending)).filter(command => command !== null);
            if (this.error) return;
            const transfer: Transferable[] = [];
            for (const command of commands) {
                if (command.type === "upload") transfer.push(command.rgba.buffer);
                else if (command.type === "draw") transfer.push(command.geometry.bytes.buffer);
            }
            const packet: DDrawPacket = { type: "batch", commands, finish: finish ? { type: "flush" } : undefined };
            const value = await this.client.packet("ddraw", this.slot, packet, transfer) as {
                metrics?: NonNullable<DDrawWorkerCapture["latestMetrics"]>; error?: string;
            };
            if (value.error) throw new Error(value.error);
            this.latestMetrics = value.metrics ?? null;
        }).catch(error => { this.error = String(error); }).finally(() => { this.pendingBatches--; });
    }

    private async comparePixels(): Promise<{ pixels: number; differing: number } | null> {
        const target = this.latestTarget;
        const device = this.ctx.backend?.getDevice(), queue = this.ctx.backend?.getQueue();
        if (!target || !device || !queue || this.error) return null;
        this.ctx.executor?.flush();
        const { texture, ref } = target;
        const [local, reply] = await Promise.all([
            readGpuTextureRgba(device, queue, texture, texture.width, texture.height),
            this.client.packet("ddraw", this.slot, { type: "batch", commands: [],
                finish: { type: "read", surface: ref } } satisfies DDrawPacket),
        ]);
        const value = reply as { rgba?: Uint8Array; error?: string };
        if (!value.rgba || value.rgba.length !== local.length) {
            throw new Error(value.error ?? "DirectDraw replay returned a different extent");
        }
        const left = new Uint32Array(local.buffer, local.byteOffset, local.length / 4);
        const right = new Uint32Array(value.rgba.buffer, value.rgba.byteOffset, value.rgba.length / 4);
        let differing = 0;
        for (let i = 0; i < left.length; i++) if (left[i] !== right[i]) differing++;
        return { pixels: left.length, differing };
    }

    async finish(compare = false) {
        const executor = this.ctx.executor;
        if (executor && ddrawPacketObservers.get(executor) === this) ddrawPacketObservers.delete(executor);
        this.flush(true);
        try {
            await this.tail;
            return { sent: this.sent, unavailableInputs: this.unavailableInputs,
                unavailableCopies: this.unavailableCopies, gpuSnapshots: this.gpuSnapshots,
                metrics: this.latestMetrics, error: this.error, pixels: compare ? await this.comparePixels() : undefined };
        } finally {
            await this.client.packet("ddraw", this.slot, { type: "drop" } satisfies DDrawPacket);
        }
    }
}

import type { DDrawWebGPUExecutor } from "../../backends/webgpu/ddraw/ddraw-backend-executor";
import type { DirectDrawSurfaceState } from "./com-objects";
import type { Rect } from "./helpers";

export interface DDrawPacketObserver {
    retire(storage: object): void;
    clear(target: DirectDrawSurfaceState, flags: number, color: number, depth: number,
        viewport?: { x: number; y: number; width: number; height: number },
        rects?: Array<{ x1: number; y1: number; x2: number; y2: number }>, stencil?: number): void;
    copy(src: DirectDrawSurfaceState, dst: DirectDrawSurfaceState): void;
    blit(src: DirectDrawSurfaceState, dst: DirectDrawSurfaceState, srcRect: Rect, dstRect: Rect,
        colorKey?: { low: number; high: number }): void;
}
/** @transient(attached to an executor only for the current render capture) */
export const ddrawPacketObservers = new WeakMap<DDrawWebGPUExecutor, DDrawPacketObserver>();

/** @transient(notifications follow the physical backing, including texture-pool reuse) */
const backingObservers = new WeakMap<object, WeakRef<DDrawPacketObserver>>();

export function observeDDrawBacking(storage: object, observer: DDrawPacketObserver): void {
    backingObservers.set(storage, new WeakRef(observer));
}

export function retireDDrawBacking(storage: object): void {
    const observer = backingObservers.get(storage)?.deref();
    backingObservers.delete(storage);
    observer?.retire(storage);
}

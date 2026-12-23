/**
 * Render-worker contracts of the split engine: how an API's twins are built on the worker's
 * one GPUDevice (a twin kind, registered in twin-kinds.ts under its profile's `kind`) and how a
 * kind answers the requests only its twins can.
 *
 * A kind module is imported when the worker starts, before the emulator worker's flags have
 * arrived: it must import nothing at its top that reads a flag, and brings its API's modules
 * in with load().
 */

import type { LogCategory } from "../../core/logger";
import type { WebGPUBackend } from "../../backends/webgpu/webgpu-backend";
import type { EntryGate } from "./queue-walk";
import type { SplitDevice } from "./types";

/** Returned by a request handler that will answer through `ctx.reply` instead. */
export const REPLY_LATER: unique symbol = Symbol("reply later");

export interface RenderRequest {
    type: "request";
    id: number;
    kind: string;
    slot?: number;
    reset?: boolean;
    texPtr?: number;
    method?: string;
    [key: string]: unknown;
}

export interface RenderRequestContext {
    /** This kind's twins, by slot. */
    readonly twins: ReadonlyMap<number, SplitDevice>;
    /** This kind's factory, once a twin of it (or the worker's start) loaded it. */
    readonly factory: RenderTwinFactory | null;
    /** The answer to a request that returned REPLY_LATER: such a request must not hold the
     *  message chain, whose later batches may be what it waits for. */
    reply(value: unknown): void;
}

export type RenderTwinRequest = (msg: RenderRequest, ctx: RenderRequestContext) => unknown;

/** What the worker offers a kind. */
export interface RenderTwinHost {
    /** The worker's backend, once initialized (before any twin is created). */
    backend(): WebGPUBackend;
    /** Hand a presented frame to the emulator worker's screen for `slot`; takes the bitmap. */
    postFrame(slot: number, bitmap: ImageBitmap, meta: unknown): void;
    /** Run the front's WBUF handler registration and keep only the ring handlers, by name. */
    captureRingHandlers(register: (dispatcher: never) => void): void;
    /** Ask `gate` before every ring entry of the handler `name` ("dll:function"). The recorded
     *  calls have SplitDevice.splitReplayGate. */
    gateRingHandler(name: string, gate: EntryGate): void;
    /** A query readback settled: report what became answerable. */
    scheduleQueryResults(): void;
}

export interface RenderTwinFactory {
    readonly logCategory: LogCategory;
    /** A render-role twin for `slot`, from its profile's twinOptions. */
    create(slot: number, options: Record<string, unknown>): SplitDevice;
    /** The kind's perf ledger, with its devices. */
    perfSnapshot?(): unknown;
}

export interface RenderTwinKind {
    /** Import the API's modules (flags are set by now) and wire them into the worker. */
    load(host: RenderTwinHost): Promise<RenderTwinFactory>;
    readonly requests?: Readonly<Record<string, RenderTwinRequest>>;
}

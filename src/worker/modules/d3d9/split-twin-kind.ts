/**
 * Split D3D9, render-worker side (the front side is split.ts): how the engine's render worker
 * builds D3D9 twins, and the requests only a D3D9 twin answers. Imported at worker start, so
 * the D3D9 modules come in with load() (render/split/render-twin.ts).
 */

import type { D3D9Device } from "../../backends/webgpu/d3d9/d3d9-device";
import { REPLY_LATER, type RenderRequest, type RenderTwinKind } from "../../render/split/render-twin";

// Only the render worker imports this: D3D9Device tells its render-worker twins apart by it.
(globalThis as { __d3d9RenderWorker?: boolean }).__d3d9RenderWorker = true;

interface D3D9Request extends RenderRequest {
    level?: number; handle?: number; includeProgram?: boolean;
    min?: number; max?: number; target?: number; exclude?: boolean;
    vs?: number; ps?: number; expression?: string | null;
    timeoutMs?: number; maxVerts?: number; maxIndexedVerts?: number; minDraws?: number; minRenderTargets?: number;
    profile?: boolean;
}

/** Calls that encode what was recorded before them, so its pipelines have to be there. A call
 *  missing here costs time only (PipelineBuilds.finish). */
// @transient(constant table, identical in every session)
const ENCODING_CALLS: ReadonlySet<string> = new Set<keyof D3D9Device>([
    "present", "presentEx", "setRenderTarget", "setDepthStencilSurface", "setDepthStencilTexture", "clear",
    "clearTargetRects", "colorFillSurface", "stretchRect", "twinQuery", "recordQueryBegin", "recordQueryEnd",
    "readBackbufferIntoGuestTexture", "readTextureIntoGuestTexture", "textureReadbackForLock",
    "releaseStandaloneDepthSurface", "resetFromParams", "seedRenderTargetContents", "seedBackbufferImage",
    "seedDepthContents",
]);

type Twins = ReadonlyMap<number, D3D9Device>;
const d3d9 = (msg: RenderRequest): D3D9Request => msg as D3D9Request;
const twinsOf = (twins: ReadonlyMap<number, unknown>): Twins => twins as Twins;

export const d3d9RenderTwinKind: RenderTwinKind = {
    async load(host) {
        const [shared, fastPath, { D3D9Device }, queryManager, { LogCategory }] = await Promise.all([
            import("./shared-state"),
            import("./fast-path"),
            import("../../backends/webgpu/d3d9/d3d9-device"),
            import("./query-manager"),
            import("../../core/logger"),
        ]);
        queryManager.observeQueryBatchSettled(() => host.scheduleQueryResults());
        // Every registry read in this worker is the twin's side, and no guest-visible effect runs.
        shared.beginD3D9SplitReplay();
        host.captureRingHandlers(fastPath.registerFastPathD3D9Functions);
        for (const device of ["IDirect3DDevice9", "IDirect3DDevice9Ex"]) {
            host.gateRingHandler(`d3d9:${device}_SetRenderState`, (m32, ptr) => {
                const twin = shared.devices.lookup(m32[ptr >> 2]);
                return twin?.renderStateEndsPass(m32[(ptr + 4) >> 2], m32[(ptr + 8) >> 2])
                    ? twin.getBackendExecutor().pipelineBuilds.sideBySide() : null;
            });
        }
        return {
            logCategory: LogCategory.D3D9,
            create: (slot, options) => {
                const twin = new D3D9Device(host.backend());
                twin.role = "render";
                twin.isExtended = options.isExtended === true;
                twin.skipCleanLockReadback = options.skipCleanLockReadback === true;
                const executor = twin.getBackendExecutor();
                executor.mayWaitForPipelines = true;
                twin.splitReplayGate = (method) => ENCODING_CALLS.has(method) ? executor.pipelineBuilds.sideBySide() : null;
                // Each present leaves as a pre-PostFx ImageBitmap; the emulator worker composites it.
                executor.setFrameSink((bitmap, meta) => host.postFrame(slot, bitmap, meta));
                return twin;
            },
            // With the devices: the executor ledgers (encoded draws, pipeline/bind-group sets) live on them.
            perfSnapshot: () => shared.getD3D9PerfSnapshotWithDevices(),
        };
    },

    requests: {
        drawScrub: (raw, ctx) => {
            const msg = d3d9(raw);
            const devices = [];
            for (const [slot, twin] of twinsOf(ctx.twins)) {
                if (msg.slot !== undefined && msg.slot !== slot) continue;
                if (msg.min !== undefined) twin.setDrawScrub(msg.min, msg.max ?? -1, msg.target ?? 0, msg.exclude === true);
                devices.push({ slot, ...twin.getDrawScrub() });
            }
            return { producer: "render", devices };
        },
        shaderOutputOverride: (raw, ctx) => {
            const msg = d3d9(raw);
            for (const [slot, twin] of twinsOf(ctx.twins)) {
                if (msg.slot !== undefined && msg.slot !== slot) continue;
                twin.setShaderOutputOverride(msg.vs ?? 0, msg.ps ?? 0, msg.expression ?? null);
            }
            return { producer: "render", vs: msg.vs, ps: msg.ps, expression: msg.expression };
        },
        textureRgba: async (raw, ctx) => {
            const msg = d3d9(raw);
            let value: unknown = null;
            for (const [slot, twin] of twinsOf(ctx.twins)) {
                if (msg.slot !== undefined && slot !== msg.slot) continue;
                const result = await twin.readRenderTargetRgba(msg.texPtr ?? 0, msg.level ?? 0);
                if (result) value = result;
                if (result && !("err" in result)) break;
            }
            return value;
        },
        targetState: (_raw, ctx) =>
            [...twinsOf(ctx.twins)].map(([slot, twin]) => ({ slot, state: twin.getRtDebug(), passes: twin.getPassDebug() })),
        targetGallery: async (_raw, ctx) => {
            const rows = [];
            for (const [slot, twin] of twinsOf(ctx.twins)) {
                for (const row of await twin.renderTargetGallery()) rows.push({ device: slot, ...row });
            }
            return rows;
        },
        shaderCensus: async (raw, ctx) => {
            const { collectShaderCensus } = await import("../../harness/shader-census");
            const value = {
                collection: collectShaderCensus(raw.reset === true, twinsOf(ctx.twins)),
                perf: ctx.factory?.perfSnapshot?.() ?? null,
            };
            if (raw.reset) {
                const { resetD3D9Perf } = await import("./d3d9-perf");
                resetD3D9Perf();
            }
            return value;
        },
        pipelineMemo: async (raw) => {
            const memo = await import("../../backends/webgpu/d3d9/d3d9-pipeline-memo");
            const reset = raw.reset === true;
            return { producer: "render", ...(d3d9(raw).profile ? memo.d3d9PipelineMemoProfileStats(reset) : memo.d3d9PipelineMemoStats(reset)) };
        },
        shaderWgsl: (raw, ctx) => {
            const msg = d3d9(raw);
            for (const [slot, twin] of twinsOf(ctx.twins)) {
                if (msg.slot !== undefined && msg.slot !== slot) continue;
                const result = twin.shaderInstrumentationWgsl(msg.handle ?? 0, msg.includeProgram === true);
                if (result) return { device: slot, producer: "render", ...result };
            }
            return null;
        },
        captureFrame: async (raw, ctx) => {
            const msg = d3d9(raw);
            const capture = await import("../ddraw/frame-capture");
            if (capture.isCapturing()) throw new Error("a D3D9 frame capture is already armed");
            const recording = capture.startCapture("d3d9", { maxVerts: msg.maxVerts, maxIndexedVerts: msg.maxIndexedVerts, minDraws: msg.minDraws, minRenderTargets: msg.minRenderTargets });
            const timer = setTimeout(() => capture.cancelCapture(new Error("no D3D9 frame presented within capture timeout")), msg.timeoutMs ?? 5000);
            // Arm in message order, then release the queue: the next complete frame is carried
            // by FUTURE queue messages. Awaiting it here prevents those messages from replaying
            // and makes every capture time out.
            void recording.then(
                (frame) => ctx.reply(frame),
                (error) => ctx.reply({ error: String(error) }),
            ).finally(() => clearTimeout(timer));
            return REPLY_LATER;
        },
    },
};

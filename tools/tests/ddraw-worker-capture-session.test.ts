import { describe, expect, test } from "bun:test";
import { DDrawWorkerCapture, ddrawWorkerCaptures } from "../../src/worker/modules/ddraw/worker-capture";
import { D3DCLEAR_TARGET } from "../../src/worker/modules/ddraw/constants";

type Packet = { api: string; slot: number; command: { type: string; commands?: { type: string }[] } };

function harness(options: { holdReplies?: boolean } = {}) {
    const sent: Packet[] = [];
    const held: Array<() => void> = [];
    const client = {
        gpuLifecycle: { subscribe: () => () => {} },
        packet: (api: string, slot: number, command: Packet["command"]) => {
            sent.push({ api, slot, command });
            const reply = command.type === "batch" && (command as { finish?: { type: string } }).finish?.type === "read"
                ? { error: "no pixels in this test" } : { metrics: {} };
            if (!options.holdReplies) return Promise.resolve(reply);
            return new Promise(resolve => setTimeout(() => resolve(reply), 1));
        },
    };
    const ctx = {
        executor: { flush() {}, hasDepthAttachment: () => false, canCapturePacketDepth: () => true,
            canCapturePacketStencil: () => true },
        backend: { getDevice: () => undefined, getQueue: () => undefined },
        process: { getCurrentMemory: () => new Uint8Array(16) },
    };
    const Capture = DDrawWorkerCapture as unknown as new (ctx: unknown, client: unknown, live: boolean) => DDrawWorkerCapture;
    const capture = new Capture(ctx, client, true);
    const release = () => { for (const wake of held.splice(0)) wake(); };
    return { capture, ctx, sent, release };
}

const target = (width = 8, height = 8) => ({
    surfaceType: "render_surface", width, height, pitch: width * 4, caps: 0x2000,
    format: { flags: 0x40, bpp: 32, rMask: 0xff0000, gMask: 0xff00, bMask: 0xff, aMask: 0 },
    gpuTexture: { width, height, mipLevelCount: 1 }, version: 1, mode: "GPU_ONLY", gpuDirty: false,
}) as never;

const internal = (capture: DDrawWorkerCapture) => capture as unknown as {
    commands: unknown[]; flush(finish?: boolean): void; tail: Promise<void>;
    sceneTargets: Map<unknown, unknown>; error: string | null;
};

describe("DirectDraw worker session", () => {
    test("a slow worker never makes the front drop recorded batches", async () => {
        const { capture, sent } = harness({ holdReplies: true });
        const state = internal(capture);
        // Recorded faster than the worker answers: every batch is still pending when the next is cut.
        for (let i = 0; i < 40; i++) {
            state.commands.push({ type: "release", surface: { id: i + 1, generation: 1 } });
            state.flush();
        }
        await state.tail;
        expect(sent.filter(packet => packet.command.type === "batch")).toHaveLength(40);
        expect(capture.stats().error).toBeNull();
        expect(capture.stats().maxPendingBatches).toBeGreaterThan(1);
    });

    test("a partial clear outside a scene marks the worker copy stale instead of reading it back", () => {
        const { capture } = harness();
        const surface = target();
        capture.clear(surface, D3DCLEAR_TARGET, 0xff00ff00, 1, { x: 0, y: 0, width: 8, height: 8 });
        const commandsAfterFull = internal(capture).commands.length;
        capture.clear(surface, D3DCLEAR_TARGET, 0xff0000ff, 1, { x: 0, y: 0, width: 2, height: 2 });
        expect(internal(capture).commands.length).toBe(commandsAfterFull);
        expect(capture.stats().invalidations).toBe(1);
        capture.beginScene();
        capture.clear(surface, D3DCLEAR_TARGET, 0xff0000ff, 1, { x: 0, y: 0, width: 2, height: 2 });
        expect(internal(capture).commands.length).toBeGreaterThan(commandsAfterFull);
    });

    test("front-owned blits invalidate the worker copy rather than mirroring every source", () => {
        const { capture } = harness();
        const src = target(), dst = target();
        capture.clear(dst, D3DCLEAR_TARGET, 0, 1);
        const before = internal(capture).commands.length;
        capture.blit(src, dst, { left: 0, top: 0, right: 8, bottom: 8 }, { left: 0, top: 0, right: 8, bottom: 8 });
        capture.copy(src, dst);
        expect(internal(capture).commands.length).toBe(before);
        expect(capture.stats().invalidations).toBe(2);
    });

    test("a declined draw on a target the worker owns is not drawn over locally", () => {
        const { capture } = harness();
        const surface = target();
        const ref = { id: 99, generation: 1 };
        internal(capture).sceneTargets.set(ref, { state: surface, texture: (surface as { gpuTexture: unknown }).gpuTexture });
        (capture as unknown as { resources: WeakMap<object, unknown> }).resources
            .set((surface as { gpuTexture: object }).gpuTexture, { ref, version: 1 });
        expect(capture.allowLocalDraw(surface, [], true)).toBe(false);
        expect(capture.stats().skippedDraws).toBe(1);
        expect(capture.allowLocalDraw(target(), [], false)).toBe(true);
    });

    test("a failed scene import retires the session without rejecting EndScene", async () => {
        const { capture, ctx } = harness();
        ddrawWorkerCaptures.set(ctx as never, capture);
        const surface = target();
        const ref = { id: 7, generation: 1 };
        internal(capture).sceneTargets.set(ref, { state: surface, texture: (surface as { gpuTexture: unknown }).gpuTexture });
        await expect(capture.endScene()).resolves.toBeUndefined();
        expect(ddrawWorkerCaptures.has(ctx as never)).toBe(false);
        expect(capture.flushForInterop(surface)).toBeUndefined();
    });
});

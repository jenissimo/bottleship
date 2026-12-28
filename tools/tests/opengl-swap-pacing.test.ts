import { afterEach, beforeEach, expect, test } from "bun:test";
import { GLCommandStream, GLVertexArena, type OpenGLContext } from "../../src/worker/modules/opengl32/context";
import { GLFrameData } from "../../src/worker/modules/opengl32/frame-data";
import { OpenGLPresenter } from "../../src/worker/modules/opengl32/presenter";
import { framePacer } from "../../src/worker/core/frame-pacer";
import { System } from "../../src/worker/core/system";

const originalRaf = (globalThis as Record<string, unknown>).requestAnimationFrame;
const originalSystem = System.getInstance;
let rafCallbacks: FrameRequestCallback[] = [];

function context(): OpenGLContext {
    return {
        frameId: 0, commands: new GLCommandStream(), vertArena: new GLVertexArena(16), frame: new GLFrameData(), textures: new Map(),
        frameSnapshot: { frameId: 0, presents: 0, drawCalls: 0, clearCalls: 0, texUploads: 0, vertexCount: 0 },
    } as unknown as OpenGLContext;
}

function frame(): void {
    for (const cb of rafCallbacks.splice(0)) cb(performance.now());
}

beforeEach(() => {
    rafCallbacks = [];
    (globalThis as Record<string, unknown>).requestAnimationFrame = ((cb: FrameRequestCallback) => {
        rafCallbacks.push(cb);
        return rafCallbacks.length;
    }) as typeof requestAnimationFrame;
    System.getInstance = () => ({
        services: { render: { setActive() {}, getPresentSerial: () => 0, notifyPresent() {}, notifyGuestPresent() {} } },
    }) as unknown as System;
    framePacer.start();
    frame();
});

afterEach(() => {
    framePacer.stop();
    System.getInstance = originalSystem;
    (globalThis as Record<string, unknown>).requestAnimationFrame = originalRaf;
});

test("SwapBuffers with the default interval presents once per display refresh", async () => {
    const ctx = context();
    const presenter = new OpenGLPresenter(ctx);
    await presenter.present();
    const presents = ctx.frameSnapshot.presents;
    let done = false;
    const second = Promise.resolve(presenter.present()).then(() => { done = true; });
    await new Promise(r => setTimeout(r, 20));
    expect(done).toBe(false);
    expect(ctx.frameSnapshot.presents).toBe(presents);
    frame();
    await second;
    expect(ctx.frameSnapshot.presents).toBe(presents + 1);
});

test("swap interval 0 does not wait for a refresh", async () => {
    const ctx = context();
    const presenter = new OpenGLPresenter(ctx, () => 0);
    for (let i = 0; i < 4; i++) await presenter.present();
    expect(ctx.frameSnapshot.presents).toBe(4);
});

import { afterEach, expect, test } from "bun:test";
import { createWebGL2Device } from "../../src/worker/backends/webgl2/device";
import { useWebGpuFlags } from "./helpers/scoped-globals";

// createWebGL2Device defines the missing ones for good, read-only, in every later test file too.
useWebGpuFlags();

const originalFetch = globalThis.fetch;
afterEach(() => {
    globalThis.fetch = originalFetch;
});

function display() {
    const calls: Record<string, number> = {};
    let lost = false;
    const target = new EventTarget();
    const fire = (type: string) => {
        const event = new Event(type, { cancelable: true });
        target.dispatchEvent(event);
        return event.defaultPrevented;
    };
    const extension = {
        loseContext() {
            lost = true;
            queueMicrotask(() => fire("webglcontextlost"));
        },
        restoreContext() {
            lost = false;
            queueMicrotask(() => fire("webglcontextrestored"));
        },
    };
    const gl = new Proxy({} as WebGL2RenderingContext, {
        get: (_, key: string) => {
            if (key === key.toUpperCase()) return key;
            return () => {
                calls[key] = (calls[key] ?? 0) + 1;
                if (key === "isContextLost") return lost;
                if (key === "getExtension") return lost ? null : extension;
                if (key === "getError") return "NO_ERROR";
                if (key.startsWith("create") || key.startsWith("getProgram") || key.startsWith("getShader")) return {};
                return undefined;
            };
        },
    });
    const canvas = Object.assign(target, { width: 4, height: 4, getContext: () => gl });
    return {
        calls,
        canvas: canvas as unknown as OffscreenCanvas,
        crash() {
            lost = true;
            return fire("webglcontextlost");
        },
        recover() {
            lost = false;
            fire("webglcontextrestored");
        },
    };
}

async function open() {
    const wasm = Bun.file(new URL("../../public/webgl2-shaders.wasm", import.meta.url));
    globalThis.fetch = (async () => new Response(await wasm.arrayBuffer())) as unknown as typeof fetch;
    const screen = display();
    return { screen, ...(await createWebGL2Device(screen.canvas)) };
}

test("a crashed context reports the loss, ignores work and returns as a new device", async () => {
    const { screen, device, renew } = await open();
    expect(screen.crash()).toBe(true);
    expect((await device.lost).reason).toBe("unknown");
    let ran = false;
    device.queue.submit([[() => { ran = true; }]] as unknown as GPUCommandBuffer[]);
    expect(ran).toBe(false);

    let settled = false;
    const pending = renew().then((next) => { settled = true; return next; });
    await Bun.sleep(5);
    expect(settled).toBe(false);
    const extensions = screen.calls.getExtension;
    screen.recover();
    const next = await pending;
    expect(next).not.toBe(device);
    expect(next.queue).not.toBe(device.queue);
    expect(screen.calls.getExtension).toBeGreaterThan(extensions);
    next.queue.submit([[() => { ran = true; }]] as unknown as GPUCommandBuffer[]);
    expect(ran).toBe(true);

    screen.crash();
    expect((await next.lost).reason).toBe("unknown");
});

test("a context lost while commands run does not reach the guest as an error", async () => {
    const { screen, device } = await open();
    const batch = (error: () => void) => [[error]] as unknown as GPUCommandBuffer[];
    expect(() => device.queue.submit(batch(() => { throw new Error("real"); }))).toThrow("real");
    device.queue.submit(batch(() => { screen.crash(); throw new Error("link"); }));
});

test("a destroyed device can be renewed", async () => {
    const { device, renew } = await open();
    device.destroy();
    expect((await device.lost).reason).toBe("destroyed");
    expect(await renew()).not.toBe(device);
});

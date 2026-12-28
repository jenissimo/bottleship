import { variants } from "./fixture";

function session() {
    const worker = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
    let pending: ((reason: Error) => void) | undefined;
    function close() {
        worker.terminate();
        pending?.(new Error("Guest stopped"));
        pending = undefined;
    }
    function send<T>(data: object) {
        if (pending) throw new Error("Previous frame is still running");
        return new Promise<T>((resolve, reject) => {
            pending = reject;
            worker.onmessage = ({ data }) => {
                pending = undefined;
                if (data.error) reject(new Error(data.error));
                else resolve(data.result);
            };
            worker.onerror = event => {
                pending = undefined;
                reject(new Error(event.message || "Win64 worker failed to start"));
            };
            worker.postMessage(data);
        });
    }
    return { send, close };
}

export async function openGame(variant: typeof variants[number]) {
    const { send, close } = session();
    try {
        await send({ cmd: "open", name: "game-" + variant });
        return { close, frame: (keys: number) =>
            send<{ pixels: Uint8Array; state: Uint32Array }>({ cmd: "frame", keys }) };
    } catch (error) {
        close();
        throw error;
    }
}

async function verifyVariants(prefixes: string[], memory64?: boolean) {
    const results: object[] = [];
    for (const prefix of prefixes) {
        for (const api of variants) {
            const { send, close } = session();
            try {
                results.push(await send<object>({ cmd: "verify", name: prefix + api, memory64 }));
            } finally {
                close();
            }
        }
    }
    return results;
}

export function verifyAll(memory64?: boolean) {
    return verifyVariants(["", "game-"], memory64);
}

export function verifyIndexed(memory64?: boolean) {
    return verifyVariants(["indexed-"], memory64);
}

export function verifyResize(memory64?: boolean) {
    return verifyVariants(["resize-"], memory64);
}

export async function verifyDeviceLoss() {
    const { send, close } = session();
    try {
        return await send<object>({ cmd: "loss" });
    } finally {
        close();
    }
}

export async function verifyHigh() {
    const { send, close } = session();
    try {
        return await send<object>({ cmd: "verify", name: "game-d3d11", memory64: true, high: true });
    } finally {
        close();
    }
}

import type { CachedSource } from "./cached-source";
import { getContainerDir } from "./container-store";

/** Container-root file with the blocks a session read, in order. A cache: no part of a save. */
export const READ_ORDER_FILE = "read-order.bin";
const MAGIC = 0x31445242;
const SAVE_EVERY_MS = 15_000;
const SAVE_AFTER_BLOCKS = 16;

export function encodeReadOrder(identity: string, order: Uint32Array): Uint8Array<ArrayBuffer> {
    const name = new TextEncoder().encode(identity);
    const body = 8 + ((name.length + 3) & ~3);
    const out = new Uint8Array(body + order.length * 4);
    const view = new DataView(out.buffer);
    view.setUint32(0, MAGIC, true);
    view.setUint32(4, name.length, true);
    out.set(name, 8);
    new Uint32Array(out.buffer, body).set(order);
    return out;
}

/** Null when the file belongs to another version of the bundle: its offsets mean nothing here. */
export function decodeReadOrder(identity: string, data: Uint8Array): Uint32Array | null {
    if (data.length < 8) return null;
    const view = new DataView(data.buffer, data.byteOffset, data.length);
    const length = view.getUint32(4, true), body = 8 + ((length + 3) & ~3);
    if (view.getUint32(0, true) !== MAGIC || body > data.length) return null;
    if (new TextDecoder().decode(data.subarray(8, 8 + length)) !== identity) return null;
    return new Uint32Array(data.slice(body, body + ((data.length - body) & ~3)).buffer);
}

/** Replay the order of the last session through `cache`, and record this one for the next. */
export async function keepReadOrder(gameId: string, identity: string, cache: CachedSource): Promise<void> {
    const container = await getContainerDir(gameId, true);
    if (!container) return;
    try {
        const file = await (await container.getFileHandle(READ_ORDER_FILE)).getFile();
        const order = decodeReadOrder(identity, new Uint8Array(await file.arrayBuffer()));
        if (order && !cache.isClosed) cache.replayReadOrder(order);
    } catch { /* no earlier session */ }
    let saved = 0;
    const timer = setInterval(() => {
        if (cache.isClosed) { clearInterval(timer); return; }
        if (cache.readCount - saved < SAVE_AFTER_BLOCKS) return;
        saved = cache.readCount;
        const data = encodeReadOrder(identity, cache.readOrder());
        void (async () => {
            const writable = await (await container.getFileHandle(READ_ORDER_FILE, { create: true })).createWritable();
            await writable.write(data);
            await writable.close();
        })().catch(() => clearInterval(timer));
    }, SAVE_EVERY_MS);
}
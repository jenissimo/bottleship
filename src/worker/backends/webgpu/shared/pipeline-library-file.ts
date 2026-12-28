/**
 * The on-disk half of the pipeline library: one append-only log per title and per device role.
 *
 * Everything in it is content-addressed (a text by its hash, a pipeline by the hash of its
 * spec), so records carry no indices, two tabs of one title may append in any order, and a
 * damaged record is recognized by its own key. After the magic the log is a run of frames,
 * `u32 length, u8 kind, payload`:
 *   TEXT      u32[2] key, deflate-raw UTF-8   what a pipeline names: WGSL, a layout, D3D bytecode ...
 *   PIPELINE  UTF-8 JSON PipelineSpec or PipelineSource   naming its texts by key
 *   SESSION   u32 number                      the USED frames after it belong to this session
 *   USED      u32[2] key ...                  pipelines the title asked for, in that order
 *
 * A bundle carries the same log as `wgb-shaders.bin`, with sources only: WGSL is good for the version
 * that generated it, a source for every later one.
 */

import { getContainerDir } from "../../../runtime/filesystem/container-store";

export type DeviceRole = "main" | "render";

export interface PipelineSpec {
    layout: string;
    vertex: string;
    fragment: string | null;
    /** The descriptor without its layout, modules and label. */
    state: Omit<GPURenderPipelineDescriptor, "layout" | "vertex" | "fragment" | "label"> & {
        vertex: Omit<GPUVertexState, "module">;
        fragment?: Omit<GPUFragmentState, "module">;
    };
}

/** A pipeline in the title's own terms: its shaders as it handed them to the API, and what they are
 *  linked with. The backend of that API makes the descriptor again from it. */
export interface PipelineSource {
    api: string;
    program: string;
    vertex: string;
    fragment: string | null;
    state: unknown;
}

/** The texts a pipeline cannot be built without. */
export function namedTexts(spec: PipelineSpec | PipelineSource): string[] {
    const first = "api" in spec ? spec.program : spec.layout;
    return [first, spec.vertex, spec.fragment].filter((key): key is string => key !== null);
}

export interface LibraryPipeline {
    spec: string;
    /** The last session that asked for it, and when in that session. */
    session: number;
    order: number;
}

export interface LibraryImage {
    session: number;
    texts: Map<string, Uint8Array>;
    pipelines: Map<string, LibraryPipeline>;
    /** A frame could not be read; what precedes it is good. */
    damaged: boolean;
}

export interface LibraryStore {
    read(): Promise<Uint8Array | null>;
    /** Add frames at the end of the log, starting it when there is none. */
    append(frames: Uint8Array): Promise<void>;
    replace(log: Uint8Array): Promise<void>;
}

const TEXT = 1, PIPELINE = 2, SESSION = 3, USED = 4;
// @transient(constant bytes, identical in every session)
const MAGIC = new TextEncoder().encode("BSPIPE02");
const VERSION_AT = 7, WITHOUT_SOURCES = 0x31;
const HEADER_BYTES = 5;
const MAX_LOG_BYTES = 128 * 1024 * 1024;

/** 64-bit content key as 16 hex digits (both lanes of cyrb53). */
export function contentKey(text: string): string {
    let a = 0xdeadbeef, b = 0x41c6ce57;
    for (let i = 0; i < text.length; i++) {
        const c = text.charCodeAt(i);
        a = Math.imul(a ^ c, 2654435761);
        b = Math.imul(b ^ c, 1597334677);
    }
    const lo = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
    const hi = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(lo ^ (lo >>> 13), 3266489909);
    return (hi >>> 0).toString(16).padStart(8, "0") + (lo >>> 0).toString(16).padStart(8, "0");
}

function frame(kind: number, payloadBytes: number): { bytes: Uint8Array; view: DataView } {
    const bytes = new Uint8Array(HEADER_BYTES + payloadBytes);
    const view = new DataView(bytes.buffer);
    view.setUint32(0, payloadBytes, true);
    bytes[4] = kind;
    return { bytes, view };
}

function putKey(view: DataView, at: number, key: string): void {
    view.setUint32(at, parseInt(key.slice(0, 8), 16), true);
    view.setUint32(at + 4, parseInt(key.slice(8), 16), true);
}

function readKey(view: DataView, at: number): string {
    return view.getUint32(at, true).toString(16).padStart(8, "0") + view.getUint32(at + 4, true).toString(16).padStart(8, "0");
}

export function textFrame(key: string, deflated: Uint8Array): Uint8Array {
    const { bytes, view } = frame(TEXT, 8 + deflated.length);
    putKey(view, HEADER_BYTES, key);
    bytes.set(deflated, HEADER_BYTES + 8);
    return bytes;
}

export function pipelineFrame(spec: string): Uint8Array {
    const utf8 = new TextEncoder().encode(spec);
    const { bytes } = frame(PIPELINE, utf8.length);
    bytes.set(utf8, HEADER_BYTES);
    return bytes;
}

export function sessionFrame(session: number): Uint8Array {
    const { bytes, view } = frame(SESSION, 4);
    view.setUint32(HEADER_BYTES, session, true);
    return bytes;
}

export function usedFrame(keys: readonly string[]): Uint8Array {
    const { bytes, view } = frame(USED, keys.length * 8);
    keys.forEach((key, i) => putKey(view, HEADER_BYTES + i * 8, key));
    return bytes;
}

export function joinBytes(parts: readonly Uint8Array[]): Uint8Array {
    const out = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0));
    let at = 0;
    for (const part of parts) { out.set(part, at); at += part.length; }
    return out;
}

/** Whether a title's own log is from before pipelines were remembered by their sources: it names every
 *  program by the WGSL of that day. A bundle's list has the same frames and only ever held sources. */
export function predatesSources(log: Uint8Array): boolean {
    return log[VERSION_AT] === WITHOUT_SOURCES;
}

export function parseLibrary(log: Uint8Array): LibraryImage {
    const image: LibraryImage = { session: 0, texts: new Map(), pipelines: new Map(), damaged: true };
    if (!MAGIC.every((byte, i) => log[i] === byte || (i === VERSION_AT && predatesSources(log)))) return image;
    const view = new DataView(log.buffer, log.byteOffset, log.byteLength);
    const utf8 = new TextDecoder();
    let at = MAGIC.length, session = 0, order = 0;
    while (at < log.length) {
        if (at + HEADER_BYTES > log.length) return image;
        const length = view.getUint32(at, true), kind = log[at + 4], start = at + HEADER_BYTES, end = start + length;
        if (end > log.length) return image;
        if (kind === TEXT && length > 8) image.texts.set(readKey(view, start), log.subarray(start + 8, end));
        else if (kind === PIPELINE) {
            const spec = utf8.decode(log.subarray(start, end)), key = contentKey(spec);
            if (!image.pipelines.has(key)) image.pipelines.set(key, { spec, session: 0, order: 0 });
        } else if (kind === SESSION && length === 4) {
            session = view.getUint32(start, true);
            image.session = Math.max(image.session, session);
        } else if (kind === USED && length % 8 === 0) {
            for (let k = start; k < end; k += 8) {
                const pipeline = image.pipelines.get(readKey(view, k));
                if (pipeline && session > pipeline.session) { pipeline.session = session; pipeline.order = order++; }
            }
        } else return image;
        at = end;
    }
    image.damaged = false;
    return image;
}

export function serializeLibrary(image: Pick<LibraryImage, "texts" | "pipelines">): Uint8Array {
    const parts: Uint8Array[] = [MAGIC];
    for (const [key, deflated] of image.texts) parts.push(textFrame(key, deflated));
    const sessions = new Map<number, Array<[string, LibraryPipeline]>>();
    for (const entry of image.pipelines) {
        parts.push(pipelineFrame(entry[1].spec));
        const used = sessions.get(entry[1].session);
        if (used) used.push(entry);
        else sessions.set(entry[1].session, [entry]);
    }
    for (const session of [...sessions.keys()].sort((a, b) => a - b)) {
        const used = sessions.get(session)!.sort((a, b) => a[1].order - b[1].order);
        parts.push(sessionFrame(session), usedFrame(used.map(([key]) => key)));
    }
    return joinBytes(parts);
}

/** What is worth rebuilding: pipelines asked for within `keepSessions`, newest first and at
 *  most `limit`, that still have their texts; and only the texts those name. */
export function retainRecent(image: LibraryImage, keepSessions: number, limit: number): LibraryImage {
    const pipelines = new Map<string, LibraryPipeline>(), texts = new Map<string, Uint8Array>();
    const newestFirst = [...image.pipelines].sort(([, a], [, b]) => b.session - a.session || a.order - b.order);
    for (const [key, pipeline] of newestFirst) {
        if (pipelines.size >= limit || pipeline.session <= image.session - keepSessions) break;
        const named = namedTexts(JSON.parse(pipeline.spec));
        if (!named.every((k) => image.texts.has(k))) continue;
        for (const k of named) texts.set(k, image.texts.get(k)!);
        pipelines.set(key, pipeline);
    }
    return { session: image.session, texts, pipelines, damaged: image.damaged };
}

/** The pipelines of `images` a bundle can carry, each once, the first image's first. Null when none is a source. */
export function bundleLog(images: readonly LibraryImage[]): { log: Uint8Array; pipelines: number } | null {
    const texts = new Map<string, Uint8Array>(), pipelines = new Map<string, LibraryPipeline>();
    for (const image of images) {
        for (const [key, { spec }] of retainRecent(image, Infinity, Infinity).pipelines) {
            const source = JSON.parse(spec) as PipelineSpec | PipelineSource;
            if (!("api" in source) || pipelines.has(key)) continue;
            for (const name of namedTexts(source)) texts.set(name, image.texts.get(name)!);
            pipelines.set(key, { spec, session: 1, order: pipelines.size });
        }
    }
    return pipelines.size ? { log: serializeLibrary({ texts, pipelines }), pipelines: pipelines.size } : null;
}

/** The log of one title's `role` device, in the title's own container: it goes with the title. */
export function opfsLibraryStore(gameId: string, role: DeviceRole): LibraryStore {
    const name = `pipelines-${role}.bin`;
    const locked = <T>(run: () => Promise<T>): Promise<T> =>
        navigator.locks ? navigator.locks.request(`bottleship-${name}-${gameId}`, run) as Promise<T> : run();
    const write = async (frames: Uint8Array, append: boolean): Promise<void> => {
        const handle = await (await getContainerDir(gameId, true))?.getFileHandle(name, { create: true });
        if (!handle) return;
        const size = append ? (await handle.getFile()).size : 0;
        if (size + frames.length > MAX_LOG_BYTES) return;
        const writer = await handle.createWritable({ keepExistingData: append });
        try {
            if (append && size === 0) await writer.write(MAGIC);
            else if (append) await writer.seek(size);
            await writer.write(frames as Uint8Array<ArrayBuffer>);
            await writer.close();
        } catch (error) {
            await writer.abort().catch(() => undefined);
            throw error;
        }
    };
    return {
        read: () => locked(async () => {
            const container = await getContainerDir(gameId, false);
            const handle = await container?.getFileHandle(name).catch(() => null);
            return handle ? new Uint8Array(await (await handle.getFile()).arrayBuffer()) : null;
        }),
        append: (frames) => locked(() => write(frames, true)),
        replace: (log) => locked(() => write(log, false)),
    };
}

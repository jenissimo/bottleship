import type {
    D3D1xDepth, D3D1xDeviceSource, D3D1xDraw, D3D1xElement, D3D1xIndex, D3D1xSampler, D3D1xSink, D3D1xTarget, D3D1xTexture,
} from "../../backends/d3d1x/commands";
import { DxbcError, parseDxbc, parseDxbcShader } from "../../backends/d3d1x/dxbc";
import { dxgiIndexSize, dxgiTargetFormat, dxgiVertexSize, indexedVertexCount } from "../../backends/d3d1x/formats";
import { recordGpuError } from "../../core/gpu-error-log";
import { Logger, LogCategory } from "../../core/logger";
import {
    ComObjects, E_INVALIDARG, E_NOTIMPL, E_OUTOFMEMORY, E_POINTER, exported, IUnknown, pointerIn, readableBytes, reading, storePointer, writableBytes, writing,
    type ComGuest, type ComInterface, type ComMethod, type ComMethods, type ComObject, type ComType,
} from "../com";
import { handleValue, type GuestMemory, type SharedExports } from "../guest";
import { struct, type PointerSize } from "../struct";
import { createDxgi, INVALID_CALL, MODE_SIZE, readMode, type DxgiObject } from "./dxgi";
import * as Interfaces from "./interfaces";
import {
    CONSTANT_BUFFER, DEFAULT, DYNAMIC, INDEX_BUFFER, readBuffer, readSampler, readTexture, UNSUPPORTED, updateTexture,
    VERTEX_BUFFER, viewDescriptor,
    type ViewKind,
} from "./resources";
import { closestMode, type Area, type DisplayMode, type Screen } from "./screen";
import { readBlend, readDepthState, readRaster } from "./states";

const DEVICE_REMOVED = 0x887a0005;
/** DXGI_SWAP_CHAIN_FLAG. Without the second one, full screen leaves the display mode as it is. */
const NONPREROTATED = 1, ALLOW_MODE_SWITCH = 2, GDI_COMPATIBLE = 4;
const SWAP_EFFECT_SEQUENTIAL = 1, MOST_BUFFERS = 16;
const DEFAULT_LATENCY = 3, MOST_LATENCY = 16, HIGHEST_PRIORITY = 7;
const FL10 = 0xa000, FL10_1 = 0xa100, FL11 = 0xb000;
type Api = D3D1xTarget["api"];
/** What the calling thread has to wait for before a frame with this interval can go to the screen. */
export type PresentTurn = (interval: number) => Promise<void> | undefined;
type ObjectRef = ComObject<Payload>;
const bindings = ["vs", "ps", "layout", "buffer", "view", "index", "depthView", "blend", "depthState", "raster"] as const;
type Binding = typeof bindings[number];
const limits = { vsConstants: 14, psConstants: 14, psTextures: 128, psSamplers: 16 };
type Slot = keyof typeof limits;
const slots = Object.keys(limits) as Slot[];

type MethodOf<Interface> = Interface extends ComInterface<infer Name> ? Name : never;

const SWAP_CHAIN = struct({
    width: "u32", height: "u32", refresh: "u32", refreshDenominator: "u32", format: "u32", scanlineOrder: "u32", scaling: "u32",
    samples: "u32", quality: "u32", usage: "u32", buffers: "u32", window: "ptr", windowed: "u32", swapEffect: "u32", flags: "u32",
});
const MAPPED = struct({ data: "ptr", rowPitch: "u32", depthPitch: "u32" });
const INPUT_ELEMENT = struct({ semantic: "ptr", index: "u32", format: "u32", slot: "u32", offset: "u32", slotClass: "u32", stepRate: "u32" });

/** @transient(back-buffer ownership follows the lifetime of the process's presentation sink) */
const backBuffers = new WeakMap<D3D1xSink, D3D1xTarget>();

function isMapped(obj?: ObjectRef): boolean { return !!obj?.data.mapped; }

interface State {
    sink: D3D1xSink;
    owner: ObjectRef;
    immediate?: ObjectRef;
    dxgi?: ObjectRef;
    /** The one that the program has given, or that of a factory of its own once somebody asks for it. */
    adapter?: DxgiObject;
    priority: number;
    latency: number;
    textureType: ComType;
    api: Api;
    featureLevel: number;
    flags: number;
    bindings: Partial<Record<Binding, ObjectRef>>;
    slots: Partial<Record<Slot, (ObjectRef | undefined)[]>>;
    inputs: Pick<D3D1xDraw, Slot>;
    samplers: Map<string, ObjectRef>;
    states: Map<string, ObjectRef>;
    blendFactor?: D3D1xDraw["blendFactor"];
    sampleMask?: number;
    scissor?: D3D1xDraw["scissor"];
    indexFormat: number;
    indexOffset: number;
    viewport?: D3D1xDraw["viewport"];
    topology: number;
    stride: number;
    offset: number;
}

interface Chain {
    /** The one that has made it, if any. Otherwise the chain belongs to the factory of the device. */
    factory?: DxgiObject;
    presents: number;
    /** What full screen has changed, as long as it lasts. */
    before?: { readonly mode: DisplayMode; readonly area?: Area };
}

interface Payload {
    state: State;
    chain?: Chain;
    target?: D3D1xTarget;
    texture?: ObjectRef;
    sampled?: D3D1xTexture;
    depth?: D3D1xDepth;
    staging?: D3D1xDepth;
    copy?: Promise<Uint8Array | undefined>;
    mapped?: boolean;
    mapping?: boolean;
    mapAddress?: number;
    usage?: number;
    raster?: D3D1xDraw["raster"];
    depthState?: D3D1xDraw["depthState"];
    blend?: D3D1xDraw["blend"];
    stateKey?: string;
    signature?: ReturnType<typeof parseDxbc>["inputSignature"];
    layouts?: WeakMap<D3D1xElement[], D3D1xElement[]>;
    sampler?: D3D1xSampler;
    samplerKey?: string;
    bindFlags?: number;
    descriptor?: Uint8Array;
    bytes?: Uint8Array;
    elements?: D3D1xElement[];
}

// Keep previously submitted commands independent of subsequent binding updates.
function refreshInputs(state: State, key: Slot): void {
    const objects = state.slots[key];
    if (!objects) return;
    while (objects.length && !objects[objects.length - 1]) objects.pop();
    if (!objects.length) {
        delete state.slots[key];
        delete state.inputs[key];
        return;
    }
    if (key === "psTextures") state.inputs[key] = objects.map(o => o?.data.texture?.data.sampled);
    else if (key === "psSamplers") state.inputs[key] = objects.map(o => o?.data.sampler);
    else state.inputs[key] = objects.map(o => o?.data.bytes);
}

function readTarget(descriptor: Uint8Array, pointerSize: PointerSize, api: Api, screen: Screen): D3D1xTarget | number {
    const desc = new DataView(descriptor.buffer, descriptor.byteOffset, descriptor.byteLength), at = SWAP_CHAIN[pointerSize];
    let width = desc.getUint32(at.width, true), height = desc.getUint32(at.height, true);
    const format = desc.getUint32(at.format, true), low = desc.getUint32(at.window, true), buffers = desc.getUint32(at.buffers, true);
    const hwnd = pointerSize === 4 ? low : handleValue(low, desc.getUint32(at.window + 4, true));
    const flags = desc.getUint32(at.flags, true);
    if (!hwnd || !(desc.getUint32(at.usage, true) & 0x20) || !buffers || buffers > MOST_BUFFERS ||
        desc.getUint32(at.swapEffect, true) > SWAP_EFFECT_SEQUENTIAL ||
        flags & ~(NONPREROTATED | ALLOW_MODE_SWITCH | GDI_COMPATIBLE)) return INVALID_CALL;
    if (!width || !height) {
        const size = screen.clientArea(hwnd);
        if (!size) return INVALID_CALL;
        ({ width, height } = size);
        if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) return INVALID_CALL;
        desc.setUint32(at.width, width, true);
        desc.setUint32(at.height, height, true);
    }
    if (!dxgiTargetFormat(format) || width > 8192 || height > 8192 ||
        desc.getUint32(at.samples, true) !== 1 || desc.getUint32(at.quality, true) !== 0 || flags & GDI_COMPATIBLE) return UNSUPPORTED;
    return { api, hwnd, width, height, format };
}

function readSemantic(memory: GuestMemory, address: number): string | undefined {
    let name = "";
    for (let i = 0; i < 256; ++i) {
        const byte = reading(memory, address + i, 1).getUint8(address + i);
        if (!byte) return name || undefined;
        if (byte < 0x21 || byte > 0x7e) return;
        name += String.fromCharCode(byte);
    }
}

function inputElements(memory: GuestMemory, descriptions: number, count: number, code: number, length: number): D3D1xElement[] | number {
    if (!count || count > 32) return E_INVALIDARG;
    const signature = parseDxbc(readableBytes(memory, code, length));
    if (signature.shader && signature.shader.stage !== "vertex") return E_INVALIDARG;
    const at = INPUT_ELEMENT[memory.pointerSize], data = reading(memory, descriptions, at.size * count);
    const elements: D3D1xElement[] = [];
    let end = 0;
    for (let i = 0; i < count; ++i) {
        const desc = descriptions + i * at.size;
        const semanticName = readSemantic(memory, pointerIn(memory, data, desc + at.semantic));
        const semanticIndex = data.getUint32(desc + at.index, true);
        const format = data.getUint32(desc + at.format, true);
        const size = dxgiVertexSize(format);
        if (!semanticName || elements.some(elem => elem.semanticIndex === semanticIndex &&
            elem.semanticName.toUpperCase() === semanticName.toUpperCase())) return E_INVALIDARG;
        if (!size || data.getUint32(desc + at.slot, true) !== 0 || data.getUint32(desc + at.slotClass, true) !== 0 ||
            data.getUint32(desc + at.stepRate, true) !== 0) return UNSUPPORTED;
        const alignment = Math.min(4, size);
        let offset = data.getUint32(desc + at.offset, true);
        if (offset === 0xffffffff) offset = Math.ceil(end / alignment) * alignment;
        if (offset % alignment || offset + size > 2048) return E_INVALIDARG;
        elements.push({ semanticName, semanticIndex, format, offset });
        end = offset + size;
    }
    if (!signature.inputSignature.length || signature.inputSignature.some(input =>
        input.systemValueType === 0 && !elements.some(elem => elem.semanticIndex === input.semanticIndex &&
            elem.semanticName.toUpperCase() === input.semanticName.toUpperCase()))) return E_INVALIDARG;
    return elements;
}

function readFloats(memory: GuestMemory, address: number): [number, number, number, number] {
    const data = reading(memory, address, 16);
    return [data.getFloat32(address, true), data.getFloat32(address + 4, true), data.getFloat32(address + 8, true), data.getFloat32(address + 12, true)];
}

function readViewport(memory: GuestMemory, address: number, d3d11: boolean): State["viewport"] {
    const v = reading(memory, address, 24);
    // D3D10_VIEWPORT uses two signed origins and two unsigned sizes. D3D11 uses floats throughout.
    const x = d3d11 ? v.getFloat32(address, true) : v.getInt32(address, true);
    const y = d3d11 ? v.getFloat32(address + 4, true) : v.getInt32(address + 4, true);
    const w = d3d11 ? v.getFloat32(address + 8, true) : v.getUint32(address + 8, true);
    const h = d3d11 ? v.getFloat32(address + 12, true) : v.getUint32(address + 12, true);
    const min = v.getFloat32(address + 16, true), max = v.getFloat32(address + 20, true);
    if (x >= 0 && y >= 0 && w >= 0 && h >= 0 && Number.isFinite(x + y + w + h) &&
        min >= 0 && max <= 1 && min <= max) return [x, y, w, h, min, max];
}

/** What Direct3D 11 chooses of the levels that the program accepts. */
function chooseLevel(memory: GuestMemory, levels: number, count: number): number {
    if (!levels && !count) return FL11;
    if (!levels || !count) return E_INVALIDARG;
    const list = reading(memory, levels, count * 4);
    for (let i = 0; i < count; ++i) {
        const level = list.getUint32(levels + i * 4, true);
        if (level === FL11 || level === FL10_1 || level === FL10) return level;
        if (level !== 0x9300 && level !== 0x9200 && level !== 0x9100) return E_INVALIDARG;
    }
    return UNSUPPORTED;
}

interface DeviceRequest {
    readonly adapter: number;
    readonly driver: number;
    readonly software: number;
    readonly flags: number;
    readonly sdk: number;
    /** Only a function that makes a swap chain has these two. */
    readonly swapDesc?: number;
    readonly swapOut?: number;
    readonly deviceOut: number;
    readonly levelOut?: number;
    readonly contextOut?: number;
    level(): number;
}

/** DXGI and Direct3D 10, 10.1 and 11 for one program. It gets the tables of an interface with the first object that needs them. */
export function createD3D1x(guest: ComGuest, source: D3D1xSink | D3D1xDeviceSource, screen: Screen, turn?: PresentTurn) {
    const { memory } = guest, { pointerSize } = memory;
    const drawDropReasons: Record<string, number> = {};
    const stats = {
        get liveObjects(): number { return com.liveObjects + dxgi.com.liveObjects; },
        get created(): number { return com.created + dxgi.com.created; },
        get released(): number { return com.released + dxgi.com.released; },
        draws: 0, indexedDraws: 0, droppedDraws: 0, emptyDraws: 0,
        get drawDropReasons() { return { ...drawDropReasons }; },
        clears: 0, depthClears: 0, presents: 0, resizes: 0, resizeFailures: 0,
        maps: 0, unmaps: 0, bufferUpdates: 0, textureUpdates: 0, readbacks: 0,
        invalidCalls: 0, lastError: "",
    };
    function invalid(message: string): void {
        ++stats.invalidCalls;
        stats.lastError = message;
    }
    function bind(state: State, key: Binding, next?: ObjectRef): void {
        const old = state.bindings[key];
        if (old === next) return;
        state.bindings[key] = next;
        // Only D3D11 retains references to bound objects.
        if (state.api !== 110) return;
        if (next) com.hold(next);
        if (old) com.drop(old);
    }
    function clearState(state: State): void {
        for (const key of bindings) bind(state, key);
        for (const key of slots) {
            const objects = state.slots[key];
            if (!objects) continue;
            if (state.api === 110) for (const obj of objects) if (obj) com.drop(obj);
            delete state.slots[key];
            delete state.inputs[key];
        }
        state.viewport = undefined;
        state.blendFactor = state.scissor = state.sampleMask = undefined;
        state.indexFormat = state.indexOffset = 0;
        state.stride = state.offset = state.topology = 0;
    }
    function destroy(obj: ObjectRef): void {
        const { state, texture } = obj.data;
        const { sink } = state;
        if (obj === state.owner) {
            clearState(state);
            if (state.immediate) com.drop(state.immediate);
            if (state.dxgi) com.drop(state.dxgi);
            if (state.adapter) dxgi.com.release(state.adapter);
        } else if (state.api !== 110) {
            for (const key of bindings) if (state.bindings[key] === obj) bind(state, key);
            for (const key of slots) {
                const objects = state.slots[key];
                if (!objects?.includes(obj)) continue;
                for (let i = 0; i < objects.length; ++i) if (objects[i] === obj) objects[i] = undefined;
                refreshInputs(state, key);
            }
        }
        if (obj.data.chain) {
            leaveFullScreen(obj.data);
            if (obj.data.chain.factory) dxgi.com.release(obj.data.chain.factory);
        }
        if (texture) com.drop(texture);
        // A GetBuffer reference or a bound RTV may keep the texture alive after the chain is released.
        if (obj.type === state.textureType && obj.data.target && backBuffers.get(sink) === obj.data.target) {
            backBuffers.delete(sink);
        }
        if (obj.data.mapAddress) guest.free(obj.data.mapAddress);
        if (obj.data.stateKey) state.states.delete(obj.data.stateKey);
        if (obj.data.samplerKey) state.samplers.delete(obj.data.samplerKey);
        const resource = obj.data.sampled ?? obj.data.depth;
        if (resource && !sink.removed) sink.releaseResource?.(resource);
    }
    const com: ComObjects<Payload> = new ComObjects<Payload>(guest, destroy, invalid, (obj, iid) => {
        const { state } = obj.data;
        // The DXGI device has its own vtable but shares the D3D device's IUnknown identity.
        if (obj === state.dxgi && (iid === IUnknown || state.owner.type.iids.includes(iid))) return state.owner;
        if (obj === state.owner && Interfaces.IDXGIDevice1.iids.includes(iid)) {
            return state.dxgi ??= com.create(dxgiTypes().device, { state }, state.owner, true);
        }
    });
    const output = (out: number, object: ObjectRef) => com.give(out, object);
    function child(out: number, type: ComType, payload: Payload): number {
        if (!out) return 1; // S_FALSE, validation-only creation.
        const obj = com.create(type, payload, payload.state.owner);
        if (payload.texture) com.hold(payload.texture);
        storePointer(memory, out, obj.address);
        return 0;
    }
    /** Where the program wants a pointer is NULL until there is one. Returns the place. */
    function clear(out: number): number {
        if (out) storePointer(memory, out, 0);
        return out;
    }
    function answer32(out: number, value: number, withoutPlace: number): number {
        if (!out) return withoutPlace;
        writing(memory, out, 4).setUint32(out, value, true);
        return 0;
    }
    function getDesc(self: ObjectRef, out: number): number {
        const descriptor = self.data.descriptor!;
        writableBytes(memory, out, descriptor.length).set(descriptor);
        return 0;
    }
    function resizeBuffers(chain: Payload, count: number, width: number, height: number, format: number, flags: number): number {
        const { state } = chain;
        const { sink } = state;
        if (sink.removed) return DEVICE_REMOVED;
        const back = chain.texture!, bound = state.bindings.view;
        // DXGI can retire the immediate context's private view. Each other view,
        // including one returned by OMGetRenderTargets, still blocks replacement.
        const implicit = state.api === 110 && bound?.data.texture === back && !bound.refs && bound.holds === 1;
        if (back.refs || back.holds !== (implicit ? 2 : 1)) return INVALID_CALL;
        const descriptor = chain.descriptor!.slice(), at = SWAP_CHAIN[pointerSize];
        const desc = new DataView(descriptor.buffer);
        if (count) desc.setUint32(at.buffers, count, true);
        if (format) desc.setUint32(at.format, format, true);
        desc.setUint32(at.width, width, true);
        desc.setUint32(at.height, height, true);
        desc.setUint32(at.flags, flags, true);
        const target = readTarget(descriptor, pointerSize, state.api, screen);
        if (typeof target === "number") return target;
        const replacement = com.create(back.type, { state, target }, state.owner, true);
        try {
            const hr = sink.resizeBuffers?.(chain.target!, target) ?? 0;
            if (hr & 0x80000000) return hr;
            chain.texture = replacement;
            chain.descriptor = descriptor;
            chain.target = target;
            backBuffers.set(sink, target);
            if (implicit) bind(state, "view");
            com.drop(back);
            return hr;
        } finally {
            if (chain.texture !== replacement) com.drop(replacement);
        }
    }
    function prepareSwap(descriptor: Uint8Array, api: Api, sink: D3D1xSink): D3D1xTarget | number {
        if (sink.removed) return DEVICE_REMOVED;
        const target = readTarget(descriptor, pointerSize, api, screen);
        if (typeof target === "number") return target;
        if (backBuffers.has(sink)) return UNSUPPORTED;
        const hr = sink.beginSwapChain?.(target) ?? 0;
        return hr & 0x80000000 ? hr : target;
    }
    function publishSwap(state: State, target: D3D1xTarget, descriptor: Uint8Array, out: number, factory?: DxgiObject): void {
        const back = com.create(state.textureType, { state, target }, state.owner, true);
        const chain = com.create(dxgiTypes().swap, { state, target, texture: back, descriptor, chain: { factory, presents: 0 } }, state.owner);
        if (factory) dxgi.com.addRef(factory);
        backBuffers.set(state.sink, target);
        storePointer(memory, out, chain.address);
        if (!described(chain.data, "windowed")) enterFullScreen(chain.data);
    }
    const dxgi = createDxgi(guest, screen, invalid, (factory, device, description, out) => {
        const obj = com.get(device);
        if (!clear(out) || !description || !obj?.refs || obj !== obj.data.state.owner && obj !== obj.data.state.dxgi) return INVALID_CALL;
        const { state } = obj.data;
        const descriptor = readableBytes(memory, description, SWAP_CHAIN[pointerSize].size).slice();
        const target = prepareSwap(descriptor, state.api, state.sink);
        if (typeof target === "number") return target;
        publishSwap(state, target, descriptor, out, factory);
        return 0;
    });
    const adapterOf = (state: State): DxgiObject => state.adapter ??= dxgi.defaultAdapter();
    const factoryOf = ({ state, chain }: Payload): DxgiObject => chain?.factory ?? adapterOf(state).parent!;
    const monitorOf = (chain: Payload): DxgiObject => factoryOf(chain).data.adapter!.data.output!;

    /** What GetDesc tells of a chain. */
    const described = (chain: Payload, field: "windowed" | "flags") =>
        new DataView(chain.descriptor!.buffer).getUint32(SWAP_CHAIN[pointerSize][field], true);
    function setWindowed(data: Payload, windowed: boolean): void {
        new DataView(data.descriptor!.buffer).setUint32(SWAP_CHAIN[pointerSize].windowed, Number(windowed), true);
        data.state.sink.fullScreen = !windowed;
    }
    /** A program can let the display mode follow the chain. The back buffer keeps its size until the program calls ResizeBuffers. */
    function cover(data: Payload, mode: DisplayMode): void {
        if (described(data, "flags") & ALLOW_MODE_SWITCH) screen.setMode(closestMode(screen, mode));
        screen.cover(data.target!.hwnd!);
    }
    function enterFullScreen(data: Payload): void {
        data.chain!.before = { mode: screen.mode(), area: screen.clientArea(data.target!.hwnd!) };
        const { width, height } = data.target!, { refreshRate } = readMode(new DataView(data.descriptor!.buffer), 0);
        cover(data, { width, height, refreshRate });
        setWindowed(data, false);
    }
    function leaveFullScreen(data: Payload): void {
        const { before } = data.chain!;
        if (!before) return;
        data.chain!.before = undefined;
        const { mode, area } = before, now = screen.mode();
        if (now.width !== mode.width || now.height !== mode.height || now.refreshRate !== mode.refreshRate) screen.setMode(mode);
        if (area) screen.place(data.target!.hwnd!, area);
        setWindowed(data, true);
    }

    const defineDxgi = () => ({
        device: com.define(Interfaces.IDXGIDevice1, {
            GetParent: (self, iid, out) => dxgi.com.query(adapterOf(self.data.state), iid, out),
            GetAdapter(self, out) {
                if (!clear(out)) return E_INVALIDARG;
                dxgi.com.give(out, adapterOf(self.data.state));
                return 0;
            },
            SetGPUThreadPriority({ data: { state } }, priority) {
                if (Math.abs(priority) > HIGHEST_PRIORITY) return E_INVALIDARG;
                state.priority = priority;
                return 0;
            },
            GetGPUThreadPriority: (self, out) => answer32(out, self.data.state.priority, E_INVALIDARG),
            SetMaximumFrameLatency({ data: { state } }, frames) {
                if (frames > MOST_LATENCY) return INVALID_CALL;
                state.latency = frames;
                return 0;
            },
            GetMaximumFrameLatency: (self, out) => answer32(out, self.data.state.latency, INVALID_CALL),
        }),
        swap: com.define(Interfaces.IDXGISwapChain, {
            GetParent: (self, iid, out) => dxgi.com.query(factoryOf(self.data), iid, out),
            GetDevice: (self, iid, out) => com.query(self.data.state.owner, iid, out),
            Present(self, interval, flags) {
                if (interval > 4 || flags & ~1) return INVALID_CALL;
                if (self.data.state.sink.removed) return DEVICE_REMOVED;
                if (flags & 1) return 0; // DXGI_PRESENT_TEST does not submit work.
                const wait = turn?.(interval);
                return wait ? guest.park(wait.then(() => present(self, interval, flags))) : present(self, interval, flags);
            },
            GetBuffer(self, index, iid, out) {
                if (!clear(out)) return E_POINTER;
                // The others are for reading, and only those of a sequential chain.
                if (index) return INVALID_CALL;
                return com.query(self.data.texture!, iid, out);
            },
            SetFullscreenState({ data }, on, monitor) {
                if (monitor && (!on || !dxgi.known(monitor, "output"))) return INVALID_CALL;
                if (!on) leaveFullScreen(data);
                else if (!data.chain!.before) enterFullScreen(data);
                return 0;
            },
            GetFullscreenState({ data }, on, out) {
                const { before } = data.chain!;
                if (on) writing(memory, on, 4).setUint32(on, before ? 1 : 0, true);
                if (clear(out) && before) dxgi.com.give(out, monitorOf(data));
                return 0;
            },
            GetDesc: getDesc,
            ResizeBuffers(self, count, width, height, format, flags) {
                const hr = resizeBuffers(self.data, count, width, height, format, flags);
                if (hr & 0x80000000) ++stats.resizeFailures;
                else ++stats.resizes;
                return hr;
            },
            ResizeTarget({ data }, description) {
                if (!description) return INVALID_CALL;
                const mode = readMode(reading(memory, description, MODE_SIZE), description);
                if (data.chain!.before) {
                    cover(data, mode);
                    return 0;
                }
                const area = screen.clientArea(data.target!.hwnd!);
                if (area) screen.place(data.target!.hwnd!, { ...area, width: mode.width, height: mode.height });
                return 0;
            },
            GetContainingOutput({ data }, out) {
                if (!clear(out)) return INVALID_CALL;
                dxgi.com.give(out, monitorOf(data));
                return 0;
            },
            GetLastPresentCount: (self, out) => answer32(out, self.data.chain!.presents, INVALID_CALL),
        }),
    });
    let definedDxgi: ReturnType<typeof defineDxgi> | undefined;
    const dxgiTypes = () => definedDxgi ??= defineDxgi();

    function present(chain: ObjectRef, interval: number, flags: number): number {
        // Other threads run while this one waits for its turn. They can release the chain or lose the device.
        if (!chain.refs) return INVALID_CALL;
        const { sink } = chain.data.state;
        if (sink.removed) return DEVICE_REMOVED;
        const hr = sink.present(chain.data.target!, interval, flags);
        if (hr & 0x80000000) return hr;
        ++chain.data.chain!.presents;
        ++stats.presents;
        return hr;
    }

    function defineApi(api: Api): { texture: ComType; device: ComType; context?: ComType } {
        const d11 = api === 110;
        /** Only what both versions of the interface have can be given for it. */
        const either = <Eleven extends string, Ten extends string>(eleven: ComInterface<Eleven>, ten: ComInterface<Ten>) =>
            (d11 ? eleven : ten) as unknown as ComInterface<Eleven & Ten>;
        const defineChild = <Method extends string>(type: ComInterface<Method>, methods?: ComMethods<Payload, Method>) =>
            com.define<string>(type, { GetDevice: (self, out) => output(out, self.data.state.owner), ...methods });
        const texture = defineChild(either(Interfaces.ID3D11Texture2D, Interfaces.ID3D10Texture2D), {
            GetType: (_, out) => writing(memory, out, 4).setUint32(out, 3, true),
            GetDesc(self, out) {
                if (self.data.descriptor) return getDesc(self, out);
                const { width, height, format } = self.data.target!;
                const desc = writing(memory, out, 44);
                [width, height, 1, 1, format, 1, 0, 0, 0x20, 0, 0].forEach((v, i) => desc.setUint32(out + i * 4, v, true));
            },
        });
        const described = { GetDesc: getDesc };
        const viewMethods = { ...described, GetResource: (self: ObjectRef, out: number) => output(out, self.data.texture!) };
        const view = defineChild(either(Interfaces.ID3D11RenderTargetView, Interfaces.ID3D10RenderTargetView), viewMethods);
        const depthView = defineChild(either(Interfaces.ID3D11DepthStencilView, Interfaces.ID3D10DepthStencilView), viewMethods);
        const srv = api === 101 ? defineChild(Interfaces.ID3D10ShaderResourceView1, { ...viewMethods, GetDesc1: getDesc })
            : defineChild(either(Interfaces.ID3D11ShaderResourceView, Interfaces.ID3D10ShaderResourceView), viewMethods);
        const sampler = defineChild(either(Interfaces.ID3D11SamplerState, Interfaces.ID3D10SamplerState), described);
        const buffer = defineChild(either(Interfaces.ID3D11Buffer, Interfaces.ID3D10Buffer), {
            ...described, GetType: (_, out) => writing(memory, out, 4).setUint32(out, 1, true),
        });
        const vs = defineChild(either(Interfaces.ID3D11VertexShader, Interfaces.ID3D10VertexShader));
        const ps = defineChild(either(Interfaces.ID3D11PixelShader, Interfaces.ID3D10PixelShader));
        const layout = defineChild(either(Interfaces.ID3D11InputLayout, Interfaces.ID3D10InputLayout));
        const blend = defineChild(either(Interfaces.ID3D11BlendState, Interfaces.ID3D10BlendState), described);
        const depthState = defineChild(either(Interfaces.ID3D11DepthStencilState, Interfaces.ID3D10DepthStencilState), described);
        const raster = defineChild(either(Interfaces.ID3D11RasterizerState, Interfaces.ID3D10RasterizerState), described);
        const types = { vs, ps, layout, buffer, view, index: buffer, depthView, blend, depthState, raster };
        const slotTypes = { psSamplers: sampler, psTextures: srv, vsConstants: buffer, psConstants: buffer };

        function lookup(state: State, ptr: number, type: ComType): ObjectRef | undefined {
            const value = com.get(ptr);
            if (value?.type === type && value.refs && value.data.state === state) return value;
        }
        const resourceOf = (state: State, ptr: number) => lookup(state, ptr, buffer) ?? lookup(state, ptr, texture);
        function set(state: State, key: Binding, ptr: number): void {
            const obj = ptr ? lookup(state, ptr, types[key]) : undefined;
            if (ptr && !obj) return invalid("Invalid " + types[key].name);
            bind(state, key, obj);
        }
        function createState(key: "blend" | "depthState" | "raster", size: number,
            decode: typeof readBlend | typeof readDepthState | typeof readRaster): ComMethod<Payload> {
            return (self, description, out) => {
                if (!clear(out)) return E_POINTER;
                const { state } = self.data;
                const descriptor = readableBytes(memory, description, size).slice();
                const stateKey = key + String.fromCharCode(...descriptor);
                const existing = state.states.get(stateKey);
                if (existing) {
                    output(out, existing);
                    return 0;
                }
                const value = decode(new DataView(descriptor.buffer));
                if (typeof value === "number") return value;
                const obj = com.create(types[key], { state, descriptor, stateKey, [key]: value }, state.owner);
                state.states.set(stateKey, obj);
                storePointer(memory, out, obj.address);
                return 0;
            };
        }
        function setSlots(key: Slot): ComMethod<Payload> {
            const type = slotTypes[key];
            return (self, start, count, pointers) => {
                const { state } = self.data;
                if (!count) return;
                if (start + count > limits[key]) return invalid("Invalid slot range for " + key);
                const data = reading(memory, pointers, count * pointerSize);
                const next: (ObjectRef | undefined)[] = [];
                let changed = false;
                for (let i = 0; i < count; ++i) {
                    const ptr = pointerIn(memory, data, pointers + i * pointerSize);
                    const obj = ptr ? lookup(state, ptr, type) : undefined;
                    if (ptr && (!obj || type === buffer && obj.data.bindFlags !== CONSTANT_BUFFER)) {
                        return invalid("Invalid resource for " + key);
                    }
                    next.push(obj);
                    if (state.slots[key]?.[start + i] !== obj) changed = true;
                }
                if (!changed) return;
                const objects = state.slots[key] ??= [];
                for (let i = 0; i < count; ++i) {
                    const old = objects[start + i], obj = next[i];
                    if (old === obj) continue;
                    if (d11 && obj) com.hold(obj);
                    objects[start + i] = obj;
                    if (d11 && old) com.drop(old);
                }
                refreshInputs(state, key);
            };
        }
        function createView(kind: ViewKind, type: ComType): ComMethod<Payload> {
            return (self, ptr, description, out) => {
                clear(out);
                const { state } = self.data;
                const resource = lookup(state, ptr, texture);
                const source = resource?.data[kind];
                if (!resource || !source) return E_INVALIDARG;
                const descriptor = viewDescriptor(memory, description, d11, kind, source.format,
                    1 + (resource.data.sampled?.mips?.length ?? 0));
                if (typeof descriptor === "number") return descriptor;
                return child(out, type, { state, texture: resource, descriptor, target: resource.data.target });
            };
        }
        function setShader(key: "vs" | "ps"): ComMethod<Payload> {
            return (self, ptr, _instances, count) => {
                if (d11 && count) return invalid("Shader class instances are unsupported");
                set(self.data.state, key, ptr);
            };
        }
        function createShader(stage: "vertex" | "pixel"): ComMethod<Payload> {
            // Only D3D11 has a class linkage before the last argument.
            return (self, code, length, linkage, last) => {
                const out = clear(d11 ? last : linkage);
                const { state } = self.data;
                if (d11 && linkage) return UNSUPPORTED;
                try {
                    const { bytes, shader, inputSignature } = parseDxbcShader(readableBytes(memory, code, length), stage);
                    if (shader.major === 5 && state.featureLevel < FL11 ||
                        shader.major === 4 && shader.minor === 1 && state.featureLevel < FL10_1) return E_INVALIDARG;
                    if (stage === "pixel") return child(out, ps, { state, bytes });
                    return child(out, vs, { state, bytes, signature: inputSignature, layouts: new WeakMap() });
                } catch (error) {
                    if (error instanceof DxbcError) return E_INVALIDARG;
                    throw error;
                }
            };
        }

        // Fixed reasons only. Cache the keys per method and keep details out of the census.
        function dropReporter(method: string) {
            const name = (d11 ? "D3D11" : api === 101 ? "D3D10.1" : "D3D10") + "." + method;
            const keys: Record<string, string> = {};
            return (reason: string, invalidCall = true, detail?: unknown) => {
                const key = keys[reason] ??= `${name}: ${reason}`;
                if (invalidCall) invalid(key);
                ++stats.droppedDraws;
                const seen = drawDropReasons[key] = (drawDropReasons[key] ?? 0) + 1;
                if (seen === 1) Logger.warn(LogCategory.COM, `Draw dropped: ${key}` + (detail === undefined ? "" : ` (${detail})`));
            };
        }
        function unsupportedDraw(method: string) {
            const drop = dropReporter(method);
            return () => {
                drop("Unsupported method");
                return E_NOTIMPL;
            };
        }
        function draw(indexed: boolean): ComMethod<Payload> {
            const drop = dropReporter(indexed ? "DrawIndexed" : "Draw");
            return (self, count, first, baseVertex) => {
                const { sink } = self.data.state;
                if (!count) { ++stats.emptyDraws; return; }
                if (sink.removed) return drop("Device removed", false);
                const { bindings: b, stride, offset, topology, viewport: vp, inputs, indexFormat, indexOffset } = self.data.state;
                const target = b.view?.data.target;
                const depth = b.depthView?.data.texture?.data.depth;
                const vertices = b.buffer?.data.bytes, layout = b.layout?.data.elements;
                const vertexShader = b.vs?.data.bytes, pixelShader = b.ps?.data.bytes;
                if (!target) return drop("Missing render target");
                if (!vertexShader) return drop("Missing vertex shader");
                if (!pixelShader) return drop("Missing pixel shader");
                if (!vertices) return drop("Missing vertex buffer");
                if (!layout) return drop("Missing input layout");
                if (!vp) return drop("Missing viewport");
                if (!topology) return drop("Missing primitive topology");
                if (!vp[2] || !vp[3]) { ++stats.emptyDraws; return; }
                const { vsConstants, psConstants } = self.data.state.slots;
                if (isMapped(b.buffer) || indexed && isMapped(b.index) || vsConstants?.some(isMapped) || psConstants?.some(isMapped)) {
                    return drop("Draw from mapped buffer");
                }
                // Only attributes consumed by this VS participate in the fetch. A shared layout may have extra fields.
                const { signature, layouts } = b.vs!.data;
                let elements = layouts!.get(layout);
                if (!elements) {
                    elements = layout.filter(e => signature!.some(s => s.semanticIndex === e.semanticIndex &&
                        s.semanticName.toUpperCase() === e.semanticName.toUpperCase()));
                    layouts!.set(layout, elements);
                }
                let index: D3D1xIndex | undefined;
                let endVertex = count + first;
                if (indexed) {
                    const bytes = b.index?.data.bytes;
                    if (!bytes) return drop("DrawIndexed without index buffer");
                    index = { bytes, format: indexFormat, offset: indexOffset, firstIndex: first,
                        indexCount: count, baseVertex };
                    endVertex = indexedVertexCount(index, topology);
                    if (endVertex < 0) return drop("Invalid index fetch or base vertex");
                }
                if (vp[0] + vp[2] > target.width || vp[1] + vp[3] > target.height) return drop("Unsupported viewport");
                for (const element of elements) {
                    const end = element.offset + dxgiVertexSize(element.format);
                    if (end > stride || endVertex && offset + (endVertex - 1) * stride + end > vertices.length) {
                        return drop("Invalid vertex fetch range");
                    }
                }
                const { scissor, blendFactor, sampleMask } = self.data.state;
                try {
                    sink.draw(target, { vertexShader, pixelShader, vertices, elements, viewport: vp, stride, offset,
                        raster: b.raster?.data.raster, depthState: b.depthState?.data.depthState, blend: b.blend?.data.blend,
                        scissor, blendFactor, sampleMask,
                        topology, firstVertex: indexed ? 0 : first, vertexCount: indexed ? 0 : count, index, depth, ...inputs });
                } catch (error) {
                    drop("Backend failure", false, error);
                    recordGpuError("throw", "d3d1x.draw", String(error));
                    throw error;
                }
                ++stats.draws;
                if (indexed) ++stats.indexedDraws;
            };
        }

        function replaceBuffer(obj: ObjectRef, bytes: Uint8Array): void {
            const { state } = obj.data;
            obj.data.bytes = bytes;
            if (state.slots.vsConstants?.includes(obj)) refreshInputs(state, "vsConstants");
            if (state.slots.psConstants?.includes(obj)) refreshInputs(state, "psConstants");
        }

        function update(self: ObjectRef, ptr: number, subresource: number, area: number, from: number, pitch: number): void {
            const { state } = self.data;
            const { sink } = state;
            if (sink.removed) return;
            const obj = resourceOf(state, ptr);
            if (!obj || obj.data.usage !== DEFAULT) return invalid("Invalid UpdateSubresource destination");
            const { bytes, sampled } = obj.data;
            if (bytes) {
                if (subresource || area && obj.data.bindFlags === CONSTANT_BUFFER) return invalid("Invalid buffer update");
                const box = area ? reading(memory, area, 24) : undefined;
                const left = box?.getUint32(area, true) ?? 0, right = box?.getUint32(area + 12, true) ?? bytes.length;
                if (left >= right || box && (box.getUint32(area + 4, true) >= box.getUint32(area + 16, true) ||
                    box.getUint32(area + 8, true) >= box.getUint32(area + 20, true))) return;
                if (right > bytes.length || box && (box.getUint32(area + 16, true) !== 1 || box.getUint32(area + 20, true) !== 1)) {
                    return invalid("Invalid buffer update box");
                }
                const data = readableBytes(memory, from, right - left);
                if (data.length === bytes.length) replaceBuffer(obj, data.slice());
                else {
                    const next = bytes.slice();
                    next.set(data, left);
                    replaceBuffer(obj, next);
                }
                ++stats.bufferUpdates;
            } else if (sampled) {
                const next = updateTexture(memory, sampled, subresource, area, from, pitch);
                if (!next) return invalid("Invalid texture update");
                if (next === sampled) return;
                obj.data.sampled = next;
                if (state.slots.psTextures?.some(view => view?.data.texture === obj)) refreshInputs(state, "psTextures");
                sink.releaseResource?.(sampled);
                ++stats.textureUpdates;
            } else invalid("Unsupported UpdateSubresource destination");
        }

        function copyResource(self: ObjectRef, to: number, from: number): void {
            const { state } = self.data;
            const { sink } = state;
            if (sink.removed) return;
            const dest = lookup(state, to, texture)?.data, src = lookup(state, from, texture)?.data;
            const t = dest?.staging, source = src?.target;
            if (!dest || !t || !source || dest.mapped || dest.mapping || !sink.copyBackBuffer || t.width !== source.width ||
                t.height !== source.height || t.format !== source.format) return invalid("Unsupported CopyResource");
            // Encode the copy immediately. Map may come after a later render or present.
            dest.copy = sink.copyBackBuffer(source).catch(() => undefined);
        }

        function mapped(obj: ObjectRef, out: number, size: number, pitch: number, src?: Uint8Array): number {
            const at = MAPPED[pointerSize];
            if (!memory.writable(out, at.size)) return E_POINTER;
            const address = obj.data.mapAddress ||= guest.allocate(size);
            if (!address) return E_OUTOFMEMORY;
            if (src) writableBytes(memory, address, size).set(src);
            memory.setPointer(out + at.data, address);
            memory.setU32(out + at.rowPitch, pitch);
            memory.setU32(out + at.depthPitch, size);
            obj.data.mapped = true;
            ++stats.maps;
            return 0;
        }

        function map(self: ObjectRef, ptr: number, subresource: number, mode: number, flags: number, out: number): number {
            const { state } = self.data;
            if (!out) return E_POINTER;
            writableBytes(memory, out, MAPPED[pointerSize].size).fill(0);
            if (state.sink.removed) return DEVICE_REMOVED;
            const obj = resourceOf(state, ptr);
            if (!obj || obj.data.mapped || obj.data.mapping || subresource || flags) return E_INVALIDARG;
            const { usage, bytes, staging, copy } = obj.data;
            if (bytes && usage === DYNAMIC && (mode === 4 || mode === 5 && obj.data.bindFlags !== CONSTANT_BUFFER)) {
                return mapped(obj, out, bytes.length, bytes.length, mode === 5 ? bytes : undefined);
            }
            if (mode !== 1 || !staging) return E_INVALIDARG;
            if (!copy) return UNSUPPORTED;
            const pitch = staging.width * 4, size = pitch * staging.height;
            com.hold(obj);
            obj.data.mapping = true;
            return guest.park(copy.then(data => {
                if (state.sink.removed || !data || data.length !== size) return DEVICE_REMOVED;
                const hr = mapped(obj, out, size, pitch, data);
                if (!hr) ++stats.readbacks;
                return hr;
            }).finally(() => {
                obj.data.mapping = false;
                com.drop(obj);
            }));
        }

        function unmap(self: ObjectRef, ptr: number, subresource: number): void {
            const obj = resourceOf(self.data.state, ptr);
            if (!obj?.data.mapped || subresource) return invalid("Resource not mapped");
            const { mapAddress, bytes } = obj.data;
            if (bytes) replaceBuffer(obj, readableBytes(memory, mapAddress!, bytes.length).slice());
            obj.data.mapped = false;
            ++stats.unmaps;
        }

        /** The device of D3D10 has them, and the immediate context of D3D11. */
        const commands: ComMethods<Payload, MethodOf<typeof Interfaces.ID3D10Device> & MethodOf<typeof Interfaces.ID3D11DeviceContext>> = {
            VSSetConstantBuffers: setSlots("vsConstants"),
            PSSetShaderResources: setSlots("psTextures"),
            PSSetShader: setShader("ps"),
            PSSetSamplers: setSlots("psSamplers"),
            VSSetShader: setShader("vs"),
            DrawIndexed: draw(true),
            Draw: draw(false),
            PSSetConstantBuffers: setSlots("psConstants"),
            IASetInputLayout: (self, ptr) => set(self.data.state, "layout", ptr),
            IASetVertexBuffers(self, slot, count, buffers, strides, offsets) {
                if (!count) return;
                if (slot !== 0 || count !== 1) return invalid("Only vertex stream 0 is supported");
                const ptr = pointerIn(memory, reading(memory, buffers, pointerSize), buffers);
                const stride = reading(memory, strides, 4).getUint32(strides, true), offset = reading(memory, offsets, 4).getUint32(offsets, true);
                if (ptr && (!stride || stride > 2048 || stride % 4 || offset % 4)) return invalid("Invalid vertex stride or offset");
                const { state } = self.data;
                const obj = ptr ? lookup(state, ptr, buffer) : undefined;
                if (ptr && !((obj?.data.bindFlags ?? 0) & VERTEX_BUFFER)) return invalid("Invalid vertex buffer");
                bind(state, "buffer", obj);
                state.stride = stride;
                state.offset = offset;
            },
            IASetIndexBuffer(self, ptr, format, offset) {
                const { state } = self.data;
                const obj = ptr ? lookup(state, ptr, buffer) : undefined;
                const size = dxgiIndexSize(format);
                if (ptr && (!obj || !((obj.data.bindFlags ?? 0) & INDEX_BUFFER) || !size ||
                    offset % size || offset > obj.data.bytes!.length)) return invalid("Invalid index buffer");
                bind(state, "index", obj);
                state.indexFormat = format;
                state.indexOffset = offset;
            },
            DrawIndexedInstanced: unsupportedDraw("DrawIndexedInstanced"),
            DrawInstanced: unsupportedDraw("DrawInstanced"),
            IASetPrimitiveTopology(self, topology) {
                if (topology > 5) return invalid("Unsupported primitive topology");
                self.data.state.topology = topology;
            },
            OMSetRenderTargets(self, count, colors, depthPtr) {
                if (count > 1) return invalid("Multiple color targets are unsupported");
                const { state } = self.data;
                const colorPtr = count ? pointerIn(memory, reading(memory, colors, pointerSize), colors) : 0;
                const colorObj = colorPtr ? lookup(state, colorPtr, view) : undefined;
                const depthObj = depthPtr ? lookup(state, depthPtr, depthView) : undefined;
                const target = colorObj?.data.target, depth = depthObj?.data.texture?.data.depth;
                if (colorPtr && !target || depthPtr && !depth || target && depth &&
                    (target.width !== depth.width || target.height !== depth.height)) return invalid("Incompatible OM views");
                bind(state, "view", colorObj);
                bind(state, "depthView", depthObj);
            },
            DrawAuto: unsupportedDraw("DrawAuto"),
            RSSetViewports(self, count, viewports) {
                if (count > 1) return invalid("Multiple viewports are unsupported");
                self.data.state.viewport = count ? readViewport(memory, viewports, d11) : undefined;
                if (count && !self.data.state.viewport) invalid("Unsupported viewport");
            },
            ClearRenderTargetView(self, ptr, color) {
                const { sink } = self.data.state;
                if (sink.removed) return;
                const target = lookup(self.data.state, ptr, view)?.data.target;
                if (!target) return invalid("Invalid render target view");
                sink.clear(target, readFloats(memory, color));
                ++stats.clears;
            },
            ClearDepthStencilView(self, ptr, flags, given, stencil) {
                const { sink } = self.data.state;
                if (sink.removed) return;
                const depth = lookup(self.data.state, ptr, depthView)?.data.texture?.data.depth;
                if (!depth || !flags || flags & ~3 || !sink.clearDepthStencil) return invalid("Invalid depth/stencil clear");
                const value = flags & 1 ? Math.min(1, Math.max(0, given)) : 1;
                if (Number.isNaN(value)) return invalid("Invalid depth clear value");
                const available = depth.format === 40 ? flags & 1 : flags;
                if (!available) return;
                sink.clearDepthStencil(depth, available, value, stencil & 0xff);
                ++stats.depthClears;
            },
            OMGetRenderTargets(self, count, colors, depth) {
                if (count > 8) return invalid("Invalid OM target count");
                const bytes = count * pointerSize;
                if (colors && count && (!memory.writable(colors, bytes) ||
                    depth && colors < depth + pointerSize && depth < colors + bytes) ||
                    depth && !memory.writable(depth, pointerSize)) return invalid("Invalid OM output pointers");
                const { view, depthView } = self.data.state.bindings;
                if (colors && count) {
                    writableBytes(memory, colors, bytes).fill(0);
                    if (view) output(colors, view);
                }
                if (depth) {
                    if (depthView) output(depth, depthView);
                    else memory.setPointer(depth, 0);
                }
            },
            ClearState: self => clearState(self.data.state),
        };
        const creation: ComMethods<Payload, MethodOf<typeof Interfaces.ID3D10Device> & MethodOf<typeof Interfaces.ID3D11Device>> = {
            CreateBuffer(self, description, initial, out) {
                clear(out);
                const resource = readBuffer(memory, description, initial, d11, !out);
                return typeof resource === "number" ? resource : child(out, buffer, { state: self.data.state, ...resource });
            },
            CreateTexture2D(self, description, initial, out) {
                clear(out);
                const resource = readTexture(memory, description, initial, d11, !out);
                return typeof resource === "number" ? resource : child(out, texture, { state: self.data.state, ...resource });
            },
            CreateShaderResourceView: createView("sampled", srv),
            CreateRenderTargetView: createView("target", view),
            CreateDepthStencilView: createView("depth", depthView),
            CreateInputLayout(self, descriptions, count, code, length, out) {
                clear(out);
                try {
                    const elements = inputElements(memory, descriptions, count, code, length);
                    if (typeof elements === "number") return elements;
                    return child(out, layout, { state: self.data.state, elements });
                } catch (error) {
                    if (error instanceof DxbcError) return E_INVALIDARG;
                    throw error;
                }
            },
            CreateVertexShader: createShader("vertex"),
            CreatePixelShader: createShader("pixel"),
            CreateSamplerState(self, description, out) {
                if (!clear(out)) return E_POINTER;
                const result = readSampler(memory, description);
                if (typeof result === "number") return result;
                const { state } = self.data;
                const existing = state.samplers.get(result.samplerKey);
                if (existing) {
                    output(out, existing);
                    return 0;
                }
                if (state.samplers.size >= 4096) return d11 ? 0x887c0001 : 0x88790001;
                const obj = com.create(sampler, { state, ...result }, state.owner);
                state.samplers.set(result.samplerKey, obj);
                storePointer(memory, out, obj.address);
                return 0;
            },
            GetCreationFlags: self => self.data.state.flags,
            GetDeviceRemovedReason: self => self.data.state.sink.removed ? DEVICE_REMOVED : 0,
        };
        const getFeatureLevel: ComMethod<Payload> = self => self.data.state.featureLevel;

        if (api === 100) return { texture, device: com.define(Interfaces.ID3D10Device, { ...commands, ...creation }) };
        if (api === 101) return { texture, device: com.define(Interfaces.ID3D10Device1, {
            ...commands, ...creation, CreateShaderResourceView1: createView("sampled", srv), GetFeatureLevel: getFeatureLevel,
        }) };
        const context = defineChild(Interfaces.ID3D11DeviceContext, {
            ...commands,
            Map: map,
            Unmap: unmap,
            OMSetBlendState(self, ptr, factor, sampleMask) {
                const { state } = self.data;
                state.blendFactor = factor ? readFloats(memory, factor) : undefined;
                state.sampleMask = sampleMask;
                set(state, "blend", ptr);
            },
            OMSetDepthStencilState: (self, ptr) => set(self.data.state, "depthState", ptr),
            DrawIndexedInstancedIndirect: unsupportedDraw("DrawIndexedInstancedIndirect"),
            DrawInstancedIndirect: unsupportedDraw("DrawInstancedIndirect"),
            RSSetState: (self, ptr) => set(self.data.state, "raster", ptr),
            RSSetScissorRects(self, count, rects) {
                if (count > 1) return invalid("Multiple scissor rectangles are unsupported");
                const r = count ? reading(memory, rects, 16) : undefined;
                self.data.state.scissor = r ? [r.getInt32(rects, true), r.getInt32(rects + 4, true),
                    r.getInt32(rects + 8, true), r.getInt32(rects + 12, true)] : undefined;
            },
            CopyResource: copyResource,
            UpdateSubresource: update,
            Flush(self) {
                const { sink } = self.data.state;
                if (!sink.removed) sink.flush?.();
            },
        });
        const device = com.define(Interfaces.ID3D11Device, {
            ...creation,
            CreateBlendState: createState("blend", 264, readBlend),
            CreateDepthStencilState: createState("depthState", 52, readDepthState),
            CreateRasterizerState: createState("raster", 40, readRaster),
            GetFeatureLevel: getFeatureLevel,
            GetImmediateContext: (self, out) => output(out, self.data.state.immediate!),
        });
        return { texture, device, context };
    }
    const apis: Partial<Record<Api, ReturnType<typeof defineApi>>> = {};

    function create(api: Api, request: DeviceRequest): number {
        const d11 = api === 110;
        const { adapter, driver, software, flags, sdk, swapDesc = 0, swapOut = 0, deviceOut, levelOut = 0, contextOut = 0 } = request;
        let badAddress = false, overlap = false;
        const outputs = [[swapOut, pointerSize], [deviceOut, pointerSize], [levelOut, 4], [contextOut, pointerSize]] as const;
        for (let i = 0; i < outputs.length; ++i) {
            const [out, size] = outputs[i];
            if (!out) continue;
            if (!memory.writable(out, size)) badAddress = true;
            else writableBytes(memory, out, size).fill(0);
            // Aliased results would lose a newly published reference before the caller could release it.
            for (let j = 0; j < i; ++j) {
                const [other, length] = outputs[j];
                if (other && other < out + size && out < other + length) overlap = true;
            }
        }
        if (badAddress) return E_POINTER;
        if (overlap) return E_INVALIDARG;
        if (!d11 && (!deviceOut || request.swapOut === 0)) return E_INVALIDARG;
        if (swapOut && !swapDesc) return E_INVALIDARG;
        if (sdk !== (d11 ? 7 : api === 101 ? 32 : 29)) return E_INVALIDARG;
        const given = adapter ? dxgi.known(adapter, "adapter") : undefined;
        // Direct3D 11 takes the kind of driver from the adapter.
        if (adapter && (!given || d11 && driver !== 0)) return E_INVALIDARG;
        if (software || driver !== (d11 && !adapter ? 1 : 0) || flags & ~0x29) return UNSUPPORTED;
        const level = request.level();
        if (level & 0x80000000) return level;
        const descriptor = swapOut ? readableBytes(memory, swapDesc, SWAP_CHAIN[pointerSize].size).slice() : undefined;
        const publish = (sink: D3D1xSink | number) => publishDevice(api, sink, given, flags, level, descriptor, swapOut, deviceOut, levelOut, contextOut);
        const acquired = "acquireDevice" in source ? source.acquireDevice() : source;
        if (!(acquired instanceof Promise)) return publish(acquired);
        // Only captured arguments survive parking. Other guest threads can run before DXBC loads.
        if (given) dxgi.com.addRef(given);
        return guest.park(acquired.then(sink => {
            for (const [out, size] of outputs) if (out && !memory.writable(out, size)) return E_POINTER;
            return publish(sink);
        }).finally(() => { if (given) dxgi.com.release(given); }));
    }
    function publishDevice(api: Api, sink: D3D1xSink | number, adapter: DxgiObject | undefined, flags: number, level: number,
        descriptor: Uint8Array | undefined, swapOut: number, deviceOut: number, levelOut: number, contextOut: number): number {
        if (typeof sink === "number") return sink;
        if (sink.removed) return DEVICE_REMOVED;
        const target = descriptor ? prepareSwap(descriptor, api, sink) : undefined;
        if (typeof target === "number") return target;
        if (levelOut) memory.setU32(levelOut, level);
        if (!swapOut && !deviceOut && !contextOut) return 1;
        const { texture, device, context } = apis[api] ??= defineApi(api);
        const state: State = {
            api, flags, sink, featureLevel: level, bindings: {}, topology: 0, stride: 0, offset: 0,
            indexFormat: 0, indexOffset: 0, slots: {}, inputs: {}, samplers: new Map(),
            owner: undefined!, textureType: texture, states: new Map(), adapter, priority: 0, latency: DEFAULT_LATENCY,
        };
        if (adapter) dxgi.com.addRef(adapter);
        state.owner = com.create(device, { state });
        if (context) {
            state.immediate = com.create(context, { state }, state.owner, true);
            if (contextOut) output(contextOut, state.immediate);
        }
        if (target) publishSwap(state, target, descriptor!, swapOut);
        if (deviceOut) memory.setPointer(deviceOut, state.owner.address);
        else com.release(state.owner);
        return 0;
    }

    const creator = (api: Api, signature: string, request: (...args: number[]) => DeviceRequest) =>
        exported(signature, invalid, (...args) => create(api, request(...args)));
    const level10 = () => FL10, level10_1 = (level: number) => () => level === FL10 || level === FL10_1 ? level : UNSUPPORTED;
    const level11 = (levels: number, count: number) => () => chooseLevel(memory, levels, count);
    const exports: Readonly<Record<string, SharedExports<ComGuest>>> = {
        "dxgi.dll": dxgi.exports,
        "d3d10.dll": {
            D3D10CreateDevice: creator(100, "pupuup:u", (adapter, driver, software, flags, sdk, deviceOut) =>
                ({ adapter, driver, software, flags, sdk, deviceOut, level: level10 })),
            D3D10CreateDeviceAndSwapChain: creator(100, "pupuuppp:u", (adapter, driver, software, flags, sdk, swapDesc, swapOut, deviceOut) =>
                ({ adapter, driver, software, flags, sdk, swapDesc, swapOut, deviceOut, level: level10 })),
        },
        "d3d10_1.dll": {
            D3D10CreateDevice1: creator(101, "pupuuup:u", (adapter, driver, software, flags, level, sdk, deviceOut) =>
                ({ adapter, driver, software, flags, sdk, deviceOut, level: level10_1(level) })),
            D3D10CreateDeviceAndSwapChain1: creator(101, "pupuuuppp:u", (adapter, driver, software, flags, level, sdk, swapDesc, swapOut, deviceOut) =>
                ({ adapter, driver, software, flags, sdk, swapDesc, swapOut, deviceOut, level: level10_1(level) })),
        },
        "d3d11.dll": {
            D3D11CreateDevice: creator(110, "pupupuuppp:u", (adapter, driver, software, flags, levels, count, sdk, deviceOut, levelOut, contextOut) =>
                ({ adapter, driver, software, flags, sdk, deviceOut, levelOut, contextOut, level: level11(levels, count) })),
            D3D11CreateDeviceAndSwapChain: creator(110, "pupupuuppppp:u",
                (adapter, driver, software, flags, levels, count, sdk, swapDesc, swapOut, deviceOut, levelOut, contextOut) =>
                    ({ adapter, driver, software, flags, sdk, swapDesc, swapOut, deviceOut, levelOut, contextOut, level: level11(levels, count) })),
        },
    };
    return { stats, exports };
}

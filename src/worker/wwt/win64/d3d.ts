import type {
    D3D1xDepth, D3D1xDeviceSource, D3D1xDraw, D3D1xElement, D3D1xIndex, D3D1xSampler, D3D1xSink, D3D1xTarget, D3D1xTexture,
} from "../../backends/d3d1x/commands";
import { DxbcError, parseDxbc, parseDxbcShader } from "../../backends/d3d1x/dxbc";
import { dxgiIndexSize, dxgiTargetFormat, dxgiVertexSize, indexedVertexCount } from "../../backends/d3d1x/formats";
import { recordGpuError } from "../../core/gpu-error-log";
import { Logger, LogCategory } from "../../core/logger";
import type { Win64Call, Win64Imports } from "./abi";
import { type ComMethods, type ComObject, type ComType, E_INVALIDARG, E_NOTIMPL, E_POINTER, IUnknown, Win64Com } from "./com";
import {
    CONSTANT_BUFFER, DEFAULT, DYNAMIC, INDEX_BUFFER, readBuffer, readSampler, readTexture, UNSUPPORTED, updateTexture,
    VERTEX_BUFFER, viewDescriptor,
    type ViewKind,
} from "./d3d-resources";
import { readBlend, readDepthState, readRaster } from "./d3d-states";
import { Win64AccessViolation, Win64Memory, WRITE } from "./memory";

const INVALID_CALL = 0x887a0001;
const DEVICE_REMOVED = 0x887a0005;
const FL10 = 0xa000, FL10_1 = 0xa100, FL11 = 0xb000;
type Api = D3D1xTarget["api"];
type ClientSize = (hwnd: bigint) => { width: number; height: number } | undefined;
type ObjectRef = ComObject<Payload>;
const bindings = ["vs", "ps", "layout", "buffer", "view", "index", "depthView", "blend", "depthState", "raster"] as const;
type Binding = typeof bindings[number];
const limits = { vsConstants: 14, psConstants: 14, psTextures: 128, psSamplers: 16 };
type Slot = keyof typeof limits;
const slots = Object.keys(limits) as Slot[];

/** @transient(Win64 back-buffer ownership follows the lifetime of the process's presentation sink) */
const backBuffers = new WeakMap<D3D1xSink, D3D1xTarget>();

function isMapped(obj?: ObjectRef): boolean { return !!obj?.data.mapped; }

interface State {
    sink: D3D1xSink;
    owner: ObjectRef;
    immediate?: ObjectRef;
    dxgi?: ObjectRef;
    factory?: ObjectRef;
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

interface Payload {
    state: State;
    adapter?: ObjectRef;
    target?: D3D1xTarget;
    texture?: ObjectRef;
    sampled?: D3D1xTexture;
    depth?: D3D1xDepth;
    staging?: D3D1xDepth;
    copy?: Promise<Uint8Array | undefined>;
    mapped?: boolean;
    mapping?: boolean;
    mapAddress?: bigint;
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

// DXGI_SWAP_CHAIN_DESC contains an aligned HWND at byte 48 on Win64.
function readTarget(desc: DataView, api: Api, clientSize?: ClientSize): D3D1xTarget | number {
    let width = desc.getUint32(0, true), height = desc.getUint32(4, true);
    const format = desc.getUint32(16, true), hwnd = desc.getBigUint64(48, true);
    if (!hwnd || !(desc.getUint32(36, true) & 0x20)) return INVALID_CALL;
    if (!width || !height) {
        const size = clientSize?.(hwnd);
        if (!size) return INVALID_CALL;
        width ||= size.width;
        height ||= size.height;
        if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) return INVALID_CALL;
        desc.setUint32(0, width, true);
        desc.setUint32(4, height, true);
    }
    if (!dxgiTargetFormat(format) || width > 8192 || height > 8192 ||
        desc.getUint32(28, true) !== 1 || desc.getUint32(32, true) !== 0 ||
        desc.getUint32(40, true) !== 1 || !desc.getUint32(56, true) ||
        desc.getUint32(60, true) !== 0 || desc.getUint32(64, true) !== 0) return UNSUPPORTED;
    return { api, hwnd, width, height, format };
}

function semantic(memory: Win64Memory, ptr: bigint): string | undefined {
    let name = "";
    for (let i = 0; i < 256; ++i) {
        const byte = memory.view(ptr + BigInt(i), 1).getUint8(0);
        if (!byte) return name || undefined;
        if (byte < 0x21 || byte > 0x7e) return;
        name += String.fromCharCode(byte);
    }
}

function inputElements(call: Win64Call): D3D1xElement[] | number {
    const count = call.u32(2);
    if (!count || count > 32) return E_INVALIDARG;
    const signature = parseDxbc(call.memory.bytes(call.arg(3), Number(call.arg(4))));
    if (signature.shader && signature.shader.stage !== "vertex") return E_INVALIDARG;
    const descriptors = call.memory.view(call.arg(1), 32 * count);
    const elements: D3D1xElement[] = [];
    let end = 0;
    for (let at = 0; at < count * 32; at += 32) {
        const semanticName = semantic(call.memory, descriptors.getBigUint64(at, true));
        const semanticIndex = descriptors.getUint32(at + 8, true);
        const format = descriptors.getUint32(at + 12, true);
        const size = dxgiVertexSize(format);
        if (!semanticName || elements.some(elem => elem.semanticIndex === semanticIndex &&
            elem.semanticName.toUpperCase() === semanticName.toUpperCase())) return E_INVALIDARG;
        if (!size || descriptors.getUint32(at + 16, true) !== 0 || descriptors.getUint32(at + 24, true) !== 0 ||
            descriptors.getUint32(at + 28, true) !== 0) return UNSUPPORTED;
        const alignment = Math.min(4, size);
        let offset = descriptors.getUint32(at + 20, true);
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

function viewport(call: Win64Call, d3d11: boolean): State["viewport"] {
    const v = call.memory.view(call.arg(2), 24);
    // D3D10_VIEWPORT uses two signed origins and two unsigned sizes. D3D11 uses floats throughout.
    const x = d3d11 ? v.getFloat32(0, true) : v.getInt32(0, true);
    const y = d3d11 ? v.getFloat32(4, true) : v.getInt32(4, true);
    const w = d3d11 ? v.getFloat32(8, true) : v.getUint32(8, true);
    const h = d3d11 ? v.getFloat32(12, true) : v.getUint32(12, true);
    const min = v.getFloat32(16, true), max = v.getFloat32(20, true);
    if (x >= 0 && y >= 0 && w >= 0 && h >= 0 && Number.isFinite(x + y + w + h) &&
        min >= 0 && max <= 1 && min <= max) return [x, y, w, h, min, max];
}

function featureLevel(call: Win64Call, api: Api): number {
    if (api === 100) return FL10;
    if (api === 101) return call.u32(4) === FL10 || call.u32(4) === FL10_1 ? call.u32(4) : UNSUPPORTED;
    const levels = call.arg(4), count = call.u32(5);
    if (!levels && !count) return FL11;
    if (!levels || !count) return E_INVALIDARG;
    const list = call.memory.view(levels, count * 4);
    for (let i = 0; i < count; ++i) {
        const level = list.getUint32(i * 4, true);
        if (level === FL11 || level === FL10_1 || level === FL10) return level;
        if (level !== 0x9300 && level !== 0x9200 && level !== 0x9100) return E_INVALIDARG;
    }
    return UNSUPPORTED;
}

export function installD3D1x(imports: Win64Imports, memory: Win64Memory, source: D3D1xSink | D3D1xDeviceSource, clientSize?: ClientSize,
    park?: (work: Promise<number | bigint | void>) => void) {
    const drawDropReasons: Record<string, number> = {};
    const stats = {
        get liveObjects(): number { return com.liveObjects; },
        get created(): number { return com.created; },
        get released(): number { return com.released; },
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
            if (state.factory) com.drop(state.factory);
        } else if (state.api !== 110) {
            for (const key of bindings) if (state.bindings[key] === obj) bind(state, key);
            for (const key of slots) {
                const objects = state.slots[key];
                if (!objects?.includes(obj)) continue;
                for (let i = 0; i < objects.length; ++i) if (objects[i] === obj) objects[i] = undefined;
                refreshInputs(state, key);
            }
        }
        if (texture) com.drop(texture);
        // A GetBuffer reference or a bound RTV may keep the texture alive after the chain is released.
        if (obj.type === state.textureType && obj.data.target && backBuffers.get(sink) === obj.data.target) {
            backBuffers.delete(sink);
        }
        if (obj.data.adapter) com.drop(obj.data.adapter);
        if (obj.data.mapAddress) memory.free(obj.data.mapAddress);
        if (obj.data.stateKey) state.states.delete(obj.data.stateKey);
        if (obj.data.samplerKey) state.samplers.delete(obj.data.samplerKey);
        const resource = obj.data.sampled ?? obj.data.depth;
        if (resource && !sink.removed) sink.releaseResource?.(resource);
    }
    const com: Win64Com<Payload> = new Win64Com<Payload>(imports, memory, destroy, invalid, (obj, iid) => {
        const { state } = obj.data;
        // The DXGI device has its own vtable but shares the D3D device's IUnknown identity.
        if (obj === state.dxgi && (iid === IUnknown || state.owner.type.iids.includes(iid))) return state.owner;
        if (obj === state.owner && dxgiDevice.iids.includes(iid)) {
            return state.dxgi ??= com.create(dxgiDevice, { state }, state.owner, true);
        }
    });
    function output(out: bigint, object: ObjectRef): void {
        memory.set64(out, object.address);
        com.addRef(object);
    }
    function child(out: bigint, type: ComType, payload: Payload): number {
        if (!out) return 1; // S_FALSE, validation-only creation.
        const obj = com.create(type, payload, payload.state.owner);
        if (payload.texture) com.hold(payload.texture);
        memory.set64(out, obj.address);
        return 0;
    }
    function argument(call: Win64Call, n: number): bigint {
        const ptr = call.arg(n);
        if (ptr) memory.set64(ptr, 0n);
        return ptr;
    }
    function resizeBuffers(c: Win64Call, chain: Payload): number {
        const { state } = chain;
        const { sink } = state;
        if (sink.removed) return DEVICE_REMOVED;
        const back = chain.texture!, bound = state.bindings.view;
        // DXGI can retire the immediate context's private view. Each other view,
        // including one returned by OMGetRenderTargets, still blocks replacement.
        const implicit = state.api === 110 && bound?.data.texture === back && !bound.refs && bound.holds === 1;
        if (back.refs || back.holds !== (implicit ? 2 : 1)) return INVALID_CALL;
        const descriptor = chain.descriptor!.slice();
        const desc = new DataView(descriptor.buffer);
        const count = c.u32(1), format = c.u32(4);
        if (count) desc.setUint32(40, count, true);
        if (format) desc.setUint32(16, format, true);
        desc.setUint32(0, c.u32(2), true);
        desc.setUint32(4, c.u32(3), true);
        desc.setUint32(64, c.u32(5), true);
        const target = readTarget(desc, state.api, clientSize);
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
        const target = readTarget(new DataView(descriptor.buffer, descriptor.byteOffset, descriptor.byteLength), api, clientSize);
        if (typeof target === "number") return target;
        if (backBuffers.has(sink)) return UNSUPPORTED;
        const hr = sink.beginSwapChain?.(target) ?? 0;
        return hr & 0x80000000 ? hr : target;
    }
    function publishSwap(state: State, target: D3D1xTarget, descriptor: Uint8Array, out: bigint): void {
        const back = com.create(state.textureType, { state, target }, state.owner, true);
        const chain = com.create(swap, { state, target, texture: back, descriptor }, state.owner);
        backBuffers.set(state.sink, target);
        memory.set64(out, chain.address);
    }
    function factoryFor(state: State): ObjectRef {
        if (!state.factory) {
            const parent = state.factory = com.create(factory, { state }, undefined, true);
            parent.data.adapter = com.create(adapter, { state }, parent, true);
        }
        return state.factory;
    }
    const dxgiObject = "aec22fb8-76f3-4639-9be0-28eb43a67a2e";
    const factory = com.define("IDXGIFactory", ["7b7166ec-21c7-44ae-b21a-c9ae321ae369", dxgiObject], 12, {
        7: (c, self) => {
            const out = argument(c, 2);
            if (!out) return E_POINTER;
            if (c.u32(1)) return 0x887a0002; // DXGI_ERROR_NOT_FOUND
            output(out, self.data.adapter!);
            return 0;
        },
        10: c => {
            const out = argument(c, 3), obj = com.get(c.arg(1));
            if (!out || !c.arg(2)) return E_POINTER;
            if (!obj?.refs || obj !== obj.data.state.owner && obj !== obj.data.state.dxgi) return INVALID_CALL;
            const { state } = obj.data;
            const descriptor = memory.bytes(c.arg(2), 72).slice();
            const target = prepareSwap(descriptor, state.api, state.sink);
            if (typeof target === "number") return target;
            publishSwap(state, target, descriptor, out);
            return 0;
        },
    });
    const adapter = com.define("IDXGIAdapter", ["2411e7e1-12ac-4ccf-bd14-9798e8534dc0", dxgiObject], 10, {
        6: (c, self) => com.query(self.parent!, c.arg(1), c.arg(2)),
        8: c => {
            const name = "BottleShip WebGPU";
            memory.bytes(c.arg(1), 304, WRITE).fill(0);
            const desc = memory.view(c.arg(1), 304, WRITE);
            for (let i = 0; i < name.length; ++i) desc.setUint16(i * 2, name.charCodeAt(i), true);
            desc.setBigUint64(296, 1n, true); // Locally unique ID of the virtual adapter.
            return 0;
        },
    });
    const dxgiDevice = com.define("IDXGIDevice", ["54ec77fa-1377-44e6-8c32-88fd5f44c84c", dxgiObject], 12, {
        6: (c, self) => com.query(factoryFor(self.data.state).data.adapter!, c.arg(1), c.arg(2)),
        7: (c, self) => {
            const out = argument(c, 1);
            if (!out) return E_POINTER;
            output(out, factoryFor(self.data.state).data.adapter!);
            return 0;
        },
    });
    const swap = com.define("IDXGISwapChain", [
        "310d36a0-d2e7-4c0a-aa04-6a9d23b8886a", "3d3e0379-f9de-4d58-bb6c-18d62992f1a6",
        dxgiObject,
    ], 18, {
        6: (c, self) => com.query(factoryFor(self.data.state), c.arg(1), c.arg(2)),
        7: (c, self) => com.query(self.data.state.owner, c.arg(1), c.arg(2)),
        8: (c, self) => {
            const interval = c.u32(1), flags = c.u32(2);
            if (interval > 4 || flags & ~1) return INVALID_CALL;
            const { sink } = self.data.state;
            if (sink.removed) return DEVICE_REMOVED;
            if (flags & 1) return 0; // DXGI_PRESENT_TEST does not submit work.
            const hr = sink.present(self.data.target!, interval, flags);
            if (!(hr & 0x80000000)) ++stats.presents;
            return hr;
        },
        9: (c, self) => {
            const out = argument(c, 3);
            if (!out) return E_POINTER;
            if (c.u32(1)) return INVALID_CALL;
            return com.query(self.data.texture!, c.arg(2), out);
        },
        12: (c, self) => {
            memory.bytes(c.arg(1), 72, WRITE).set(self.data.descriptor!);
            return 0;
        },
        13: (c, self) => {
            const hr = resizeBuffers(c, self.data);
            if (hr & 0x80000000) ++stats.resizeFailures;
            else ++stats.resizes;
            return hr;
        },
    });

    function register(api: Api): void {
        const d11 = api === 110;
        const prefix = d11 ? "ID3D11" : "ID3D10";
        const defineChild = (name: string, count: number, iids: string[], methods?: ComMethods<Payload>) =>
            com.define(prefix + name, [...iids, d11 ? "1841e5c8-16b0-489b-bcc8-44cfb0d5deae" : iid10("00")], count, {
                3: (c, self) => output(c.arg(1), self.data.state.owner),
                ...methods,
            });
        const iid10 = (suffix: string) => "9b7e4c" + suffix + "-342c-4106-a19f-4f2704f689f0";
        const resource = d11 ? "dc8e63f3-d12b-4952-b47b-5e45026a862d" : iid10("01");
        const texture = defineChild("Texture2D", d11 ? 11 : 13, [
            d11 ? "6f15aaf2-d208-4e89-9ab4-489535d34f9c" : iid10("04"), resource,
        ], {
            7: c => memory.set32(c.arg(1), 3),
            [d11 ? 10 : 12]: (c, self) => {
                if (self.data.descriptor) return memory.bytes(c.arg(1), 44, WRITE).set(self.data.descriptor);
                const { width, height, format } = self.data.target!;
                const desc = memory.view(c.arg(1), 44, WRITE);
                [width, height, 1, 1, format, 1, 0, 0, 0x20, 0, 0].forEach((v, i) => desc.setUint32(i * 4, v, true));
            },
        });
        const viewIID = d11 ? "839d1216-bb2e-412b-b7f4-a9dbebe08ed1" : "c902b03f-60a7-49ba-9936-2a3ab37a7e33";
        function getDesc(c: Win64Call, self: ObjectRef): void {
            const descriptor = self.data.descriptor!;
            memory.bytes(c.arg(1), descriptor.length, WRITE).set(descriptor);
        }
        const viewMethods: ComMethods<Payload> = {
            7: (c, self) => output(c.arg(1), self.data.texture!), 8: getDesc,
        };
        const view = defineChild("RenderTargetView", 9, [
            d11 ? "dfdba067-0b8d-4865-875b-d7b4516cc164" : iid10("08"), viewIID,
        ], viewMethods);
        const depthView = defineChild("DepthStencilView", 9, [
            d11 ? "9fdac92a-1876-48c3-afad-25b94f84a9b6" : iid10("09"), viewIID,
        ], viewMethods);
        const resourceIds = [d11 ? "b0e06fe0-8192-4e1a-b1ca-36d7414710b2" : iid10("07"), viewIID];
        if (api === 101) resourceIds.push(iid10("87"));
        const srv = defineChild("ShaderResourceView", api === 101 ? 10 : 9, resourceIds,
            api === 101 ? { ...viewMethods, 9: getDesc } : viewMethods);
        const sampler = defineChild("SamplerState", 8, [
            d11 ? "da6fea51-564c-4487-9810-f0d0f9b4e3a5" : iid10("0c"),
        ], { 7: getDesc });
        const buffer = defineChild("Buffer", d11 ? 11 : 13, [
            d11 ? "48570b85-d1ee-4fcd-a250-eb350722b037" : iid10("02"), resource,
        ], {
            7: c => memory.set32(c.arg(1), 1),
            [d11 ? 10 : 12]: getDesc,
        });
        const vs = defineChild("VertexShader", 7, [d11 ? "3b301d64-d678-4289-8897-22f8928b72f3" : iid10("0a")]);
        const ps = defineChild("PixelShader", 7, [d11 ? "ea82e40d-51dc-4f33-93d4-db7c9125ae8c" : "4968b601-9d00-4cde-8346-8e7f675819b6"]);
        const layout = defineChild("InputLayout", 7, [d11 ? "e4819ddc-4cf0-4025-bd26-5de82a3e07b7" : iid10("0b")]);
        const blend = defineChild("BlendState", 8, [
            d11 ? "75b68faa-347d-4159-8f45-a0640f01cd9a" : "edad8d19-8a35-4d6d-8566-2ea276cde161",
        ], { 7: getDesc });
        const depthState = defineChild("DepthStencilState", 8, [
            d11 ? "03823efb-8d8f-4e1c-9aa2-f64bb2cbfdf1" : "2b4b1cc8-a4ad-41f8-8322-ca86fc3ec675",
        ], { 7: getDesc });
        const raster = defineChild("RasterizerState", 8, [
            d11 ? "9bb4ab81-ab1a-4d8f-b506-fc04200b6ee7" : "a2a07292-89af-4345-be2e-c53d9fbb6e9f",
        ], { 7: getDesc });
        const types = { vs, ps, layout, buffer, view, index: buffer, depthView, blend, depthState, raster };
        const slotTypes = { psSamplers: sampler, psTextures: srv, vsConstants: buffer, psConstants: buffer };

        function lookup(state: State, ptr: bigint, type: ComType): ObjectRef | undefined {
            const value = com.get(ptr);
            if (value?.type === type && value.refs && value.data.state === state) return value;
        }
        function set(state: State, key: Binding, ptr: bigint): void {
            const obj = ptr ? lookup(state, ptr, types[key]) : undefined;
            if (ptr && !obj) return invalid("Invalid " + types[key].name);
            bind(state, key, obj);
        }
        function createState(key: "blend" | "depthState" | "raster", size: number,
            decode: typeof readBlend | typeof readDepthState | typeof readRaster) {
            return (c: Win64Call, self: ObjectRef) => {
                const out = argument(c, 2);
                if (!out) return E_POINTER;
                const { state } = self.data;
                const descriptor = memory.bytes(c.arg(1), size).slice();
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
                memory.set64(out, obj.address);
                return 0;
            };
        }
        function setSlots(key: Slot) {
            const type = slotTypes[key];
            return (c: Win64Call, self: ObjectRef) => {
                const { state } = self.data;
                const start = c.u32(1), count = c.u32(2);
                if (!count) return;
                if (start + count > limits[key]) return invalid("Invalid slot range for " + key);
                const ptrs = memory.view(c.arg(3), count * 8);
                const next: (ObjectRef | undefined)[] = [];
                let changed = false;
                for (let i = 0; i < count; ++i) {
                    const ptr = ptrs.getBigUint64(i * 8, true);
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
        function createView(kind: ViewKind, type: ComType) {
            return (c: Win64Call, self: ObjectRef) => {
                const out = argument(c, 3);
                const { state } = self.data;
                const resource = lookup(state, c.arg(1), texture);
                const source = resource?.data[kind];
                if (!resource || !source) return E_INVALIDARG;
                const descriptor = viewDescriptor(c, d11, kind, source.format,
                    1 + (resource.data.sampled?.mips?.length ?? 0));
                if (typeof descriptor === "number") return descriptor;
                return child(out, type, { state, texture: resource, descriptor, target: resource.data.target });
            };
        }
        function setShader(key: "vs" | "ps") {
            return (c: Win64Call, self: ObjectRef) => {
                if (d11 && c.u32(3)) return invalid("Shader class instances are unsupported");
                set(self.data.state, key, c.arg(1));
            };
        }
        function createShader(stage: "vertex" | "pixel") {
            return (c: Win64Call, self: ObjectRef) => {
                const out = argument(c, d11 ? 4 : 3);
                const { state } = self.data;
                if (d11 && c.arg(3)) return UNSUPPORTED;
                try {
                    const { bytes, shader, inputSignature } = parseDxbcShader(memory.bytes(c.arg(1), Number(c.arg(2))), stage);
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
        function draw(indexed: boolean) {
            const drop = dropReporter(indexed ? "DrawIndexed" : "Draw");
            return (c: Win64Call, self: ObjectRef) => {
                const count = c.u32(1), first = c.u32(2);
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
                        indexCount: count, baseVertex: c.i32(3) };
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

        function update(c: Win64Call, self: ObjectRef): void {
            const { state } = self.data, ptr = c.arg(1);
            const { sink } = state;
            if (sink.removed) return;
            const obj = lookup(state, ptr, buffer) ?? lookup(state, ptr, texture);
            if (!obj || obj.data.usage !== DEFAULT) return invalid("Invalid UpdateSubresource destination");
            const { bytes, sampled } = obj.data;
            if (bytes) {
                if (c.u32(2) || c.arg(3) && obj.data.bindFlags === CONSTANT_BUFFER) return invalid("Invalid buffer update");
                const box = c.arg(3) ? memory.view(c.arg(3), 24) : undefined;
                const left = box?.getUint32(0, true) ?? 0, right = box?.getUint32(12, true) ?? bytes.length;
                if (left >= right || box && (box.getUint32(4, true) >= box.getUint32(16, true) ||
                    box.getUint32(8, true) >= box.getUint32(20, true))) return;
                if (right > bytes.length || box && (box.getUint32(16, true) !== 1 || box.getUint32(20, true) !== 1)) {
                    return invalid("Invalid buffer update box");
                }
                const data = memory.bytes(c.arg(4), right - left);
                if (data.length === bytes.length) replaceBuffer(obj, data.slice());
                else {
                    const next = bytes.slice();
                    next.set(data, left);
                    replaceBuffer(obj, next);
                }
                ++stats.bufferUpdates;
            } else if (sampled) {
                const next = updateTexture(c, sampled);
                if (!next) return invalid("Invalid texture update");
                if (next === sampled) return;
                obj.data.sampled = next;
                if (state.slots.psTextures?.some(view => view?.data.texture === obj)) refreshInputs(state, "psTextures");
                sink.releaseResource?.(sampled);
                ++stats.textureUpdates;
            } else invalid("Unsupported UpdateSubresource destination");
        }

        function copyResource(c: Win64Call, self: ObjectRef): void {
            const { state } = self.data;
            const { sink } = state;
            if (sink.removed) return;
            const dest = lookup(state, c.arg(1), texture)?.data, src = lookup(state, c.arg(2), texture)?.data;
            const t = dest?.staging, source = src?.target;
            if (!dest || !t || !source || dest.mapped || dest.mapping || !sink.copyBackBuffer || t.width !== source.width ||
                t.height !== source.height || t.format !== source.format) return invalid("Unsupported CopyResource");
            // Encode the copy immediately. Map may come after a later render or present.
            dest.copy = sink.copyBackBuffer(source).catch(() => undefined);
        }

        function mapped(obj: ObjectRef, out: bigint, size: number, pitch: number, src?: Uint8Array): number {
            if (!memory.valid(out, 16, WRITE)) return E_POINTER;
            if (!obj.data.mapAddress) {
                try {
                    obj.data.mapAddress = memory.allocate(size);
                } catch (error) {
                    if (error instanceof RangeError) return 0x8007000e; // E_OUTOFMEMORY
                    throw error;
                }
            }
            const ptr = obj.data.mapAddress;
            if (src) memory.bytes(ptr, size, WRITE).set(src);
            memory.set64(out, ptr);
            memory.set32(out + 8n, pitch);
            memory.set32(out + 12n, size);
            obj.data.mapped = true;
            ++stats.maps;
            return 0;
        }

        function map(c: Win64Call, self: ObjectRef): number | void {
            const { state } = self.data;
            const ptr = c.arg(1), mode = c.u32(3), out = c.arg(5);
            if (!out) return E_POINTER;
            memory.bytes(out, 16, WRITE).fill(0);
            if (state.sink.removed) return DEVICE_REMOVED;
            const obj = lookup(state, ptr, buffer) ?? lookup(state, ptr, texture);
            if (!obj || obj.data.mapped || obj.data.mapping || c.u32(2) || c.u32(4)) return E_INVALIDARG;
            const { usage, bytes, staging, copy } = obj.data;
            if (bytes && usage === DYNAMIC && (mode === 4 || mode === 5 && obj.data.bindFlags !== CONSTANT_BUFFER)) {
                return mapped(obj, out, bytes.length, bytes.length, mode === 5 ? bytes : undefined);
            }
            if (mode !== 1 || !staging) return E_INVALIDARG;
            if (!copy || !park) return UNSUPPORTED;
            const pitch = staging.width * 4, size = pitch * staging.height;
            com.hold(obj);
            obj.data.mapping = true;
            park(copy.then(data => {
                if (state.sink.removed || !data || data.length !== size) return DEVICE_REMOVED;
                const hr = mapped(obj, out, size, pitch, data);
                if (!hr) ++stats.readbacks;
                return hr;
            }).finally(() => {
                obj.data.mapping = false;
                com.drop(obj);
            }));
        }

        function unmap(c: Win64Call, self: ObjectRef): void {
            const { state } = self.data, ptr = c.arg(1);
            const obj = lookup(state, ptr, buffer) ?? lookup(state, ptr, texture);
            if (!obj?.data.mapped || c.u32(2)) return invalid("Resource not mapped");
            const { mapAddress, bytes } = obj.data;
            if (bytes) replaceBuffer(obj, memory.bytes(mapAddress!, bytes.length).slice());
            obj.data.mapped = false;
            ++stats.unmaps;
        }

        const commands: ComMethods<Payload> = {
            [d11 ? 7 : 3]: setSlots("vsConstants"),
            [d11 ? 8 : 4]: setSlots("psTextures"),
            [d11 ? 9 : 5]: setShader("ps"),
            [d11 ? 10 : 6]: setSlots("psSamplers"),
            [d11 ? 11 : 7]: setShader("vs"),
            [d11 ? 12 : 8]: draw(true),
            [d11 ? 13 : 9]: draw(false),
            [d11 ? 16 : 10]: setSlots("psConstants"),
            [d11 ? 17 : 11]: (c, self) => set(self.data.state, "layout", c.arg(1)),
            [d11 ? 18 : 12]: (c, self) => {
                if (!c.u32(2)) return;
                if (c.u32(1) !== 0 || c.u32(2) !== 1) return invalid("Only vertex stream 0 is supported");
                const ptr = memory.u64(c.arg(3));
                const stride = memory.u32(c.arg(4)), offset = memory.u32(c.arg(5));
                if (ptr && (!stride || stride > 2048 || stride % 4 || offset % 4)) return invalid("Invalid vertex stride or offset");
                const { state } = self.data;
                const obj = ptr ? lookup(state, ptr, buffer) : undefined;
                if (ptr && !((obj?.data.bindFlags ?? 0) & VERTEX_BUFFER)) return invalid("Invalid vertex buffer");
                bind(state, "buffer", obj);
                state.stride = stride;
                state.offset = offset;
            },
            [d11 ? 19 : 13]: (c, self) => {
                const { state } = self.data;
                const ptr = c.arg(1), format = c.u32(2), offset = c.u32(3);
                const obj = ptr ? lookup(state, ptr, buffer) : undefined;
                const size = dxgiIndexSize(format);
                if (ptr && (!obj || !((obj.data.bindFlags ?? 0) & INDEX_BUFFER) || !size ||
                    offset % size || offset > obj.data.bytes!.length)) return invalid("Invalid index buffer");
                bind(state, "index", obj);
                state.indexFormat = format;
                state.indexOffset = offset;
            },
            [d11 ? 20 : 14]: unsupportedDraw("DrawIndexedInstanced"),
            [d11 ? 21 : 15]: unsupportedDraw("DrawInstanced"),
            [d11 ? 24 : 18]: (c, self) => {
                const topology = c.u32(1);
                if (topology > 5) return invalid("Unsupported primitive topology");
                self.data.state.topology = topology;
            },
            [d11 ? 33 : 24]: (c, self) => {
                if (c.u32(1) > 1) return invalid("Multiple color targets are unsupported");
                const { state } = self.data;
                const colorPtr = c.u32(1) ? memory.u64(c.arg(2)) : 0n, depthPtr = c.arg(3);
                const colorObj = colorPtr ? lookup(state, colorPtr, view) : undefined;
                const depthObj = depthPtr ? lookup(state, depthPtr, depthView) : undefined;
                const target = colorObj?.data.target, depth = depthObj?.data.texture?.data.depth;
                if (colorPtr && !target || depthPtr && !depth || target && depth &&
                    (target.width !== depth.width || target.height !== depth.height)) return invalid("Incompatible OM views");
                bind(state, "view", colorObj);
                bind(state, "depthView", depthObj);
            },
            [d11 ? 38 : 28]: unsupportedDraw("DrawAuto"),
            [d11 ? 44 : 30]: (c, self) => {
                const count = c.u32(1);
                if (count > 1) return invalid("Multiple viewports are unsupported");
                self.data.state.viewport = count ? viewport(c, d11) : undefined;
                if (count && !self.data.state.viewport) invalid("Unsupported viewport");
            },
            [d11 ? 50 : 35]: (c, self) => {
                const { sink } = self.data.state;
                if (sink.removed) return;
                const target = lookup(self.data.state, c.arg(1), view)?.data.target;
                if (!target) return invalid("Invalid render target view");
                const rgba = memory.view(c.arg(2), 16);
                sink.clear(target, [rgba.getFloat32(0, true), rgba.getFloat32(4, true),
                    rgba.getFloat32(8, true), rgba.getFloat32(12, true)]);
                ++stats.clears;
            },
            [d11 ? 53 : 36]: (c, self) => {
                const { sink } = self.data.state;
                if (sink.removed) return;
                const depth = lookup(self.data.state, c.arg(1), depthView)?.data.texture?.data.depth;
                const flags = c.u32(2);
                if (!depth || !flags || flags & ~3 || !sink.clearDepthStencil) return invalid("Invalid depth/stencil clear");
                // This is the fourth argument including this, so Depth is in XMM3, Stencil at RSP+40.
                const value = flags & 1 ? Math.min(1, Math.max(0, c.f32(3))) : 1;
                if (Number.isNaN(value)) return invalid("Invalid depth clear value");
                const available = depth.format === 40 ? flags & 1 : flags;
                if (!available) return;
                sink.clearDepthStencil(depth, available, value, c.u32(4) & 0xff);
                ++stats.depthClears;
            },
            [d11 ? 89 : 56]: (c, self) => {
                const count = c.u32(1), colors = c.arg(2), depth = c.arg(3);
                if (count > 8) return invalid("Invalid OM target count");
                const bytes = count * 8;
                if (colors && count && (!memory.valid(colors, bytes, WRITE) ||
                    depth && colors < depth + 8n && depth < colors + BigInt(bytes)) ||
                    depth && !memory.valid(depth, 8, WRITE)) return invalid("Invalid OM output pointers");
                const { view, depthView } = self.data.state.bindings;
                if (colors && count) {
                    memory.bytes(colors, bytes, WRITE).fill(0);
                    if (view) output(colors, view);
                }
                if (depth) {
                    if (depthView) output(depth, depthView);
                    else memory.set64(depth, 0n);
                }
            },
            [d11 ? 110 : 69]: (_, self) => clearState(self.data.state),
        };

        if (d11) {
            commands[14] = map;
            commands[15] = unmap;
            commands[35] = (c, self) => {
                const { state } = self.data;
                const f = c.arg(2) ? memory.view(c.arg(2), 16) : undefined;
                state.blendFactor = f ? [f.getFloat32(0, true), f.getFloat32(4, true),
                    f.getFloat32(8, true), f.getFloat32(12, true)] : undefined;
                state.sampleMask = c.u32(3);
                set(state, "blend", c.arg(1));
            };
            commands[36] = (c, self) => set(self.data.state, "depthState", c.arg(1));
            commands[39] = unsupportedDraw("DrawIndexedInstancedIndirect");
            commands[40] = unsupportedDraw("DrawInstancedIndirect");
            commands[43] = (c, self) => set(self.data.state, "raster", c.arg(1));
            commands[45] = (c, self) => {
                const count = c.u32(1);
                if (count > 1) return invalid("Multiple scissor rectangles are unsupported");
                const r = count ? memory.view(c.arg(2), 16) : undefined;
                self.data.state.scissor = r ? [r.getInt32(0, true), r.getInt32(4, true),
                    r.getInt32(8, true), r.getInt32(12, true)] : undefined;
            };
            commands[47] = copyResource;
            commands[48] = update;
            commands[111] = (_, self) => {
                const { sink } = self.data.state;
                if (!sink.removed) sink.flush?.();
            };
        }

        const context = d11 ? defineChild("DeviceContext", 115, ["c0bfa96c-e089-44fb-8eaf-26f8796190da"], commands) : undefined;
        const deviceIds = d11 ? ["db6f6ddb-ac77-4e88-8253-819df9bbf140"] : [iid10("0f")];
        const deviceMethods: ComMethods<Payload> = d11 ? {} : { ...commands };
        if (api === 101) {
            deviceIds.push(iid10("8f"));
            deviceMethods[98] = createView("sampled", srv);
            deviceMethods[100] = (_, self) => self.data.state.featureLevel;
        } else if (d11) {
            deviceMethods[20] = createState("blend", 264, readBlend);
            deviceMethods[21] = createState("depthState", 52, readDepthState);
            deviceMethods[22] = createState("raster", 40, readRaster);
            deviceMethods[37] = (_, self) => self.data.state.featureLevel;
            deviceMethods[40] = (c, self) => output(c.arg(1), self.data.state.immediate!);
        }
        const device = com.define(prefix + (api === 101 ? "Device1" : "Device"), deviceIds,
            d11 ? 43 : api === 101 ? 101 : 98, {
                ...deviceMethods,
                [d11 ? 3 : 71]: (c, self) => {
                    const out = argument(c, 3);
                    const resource = readBuffer(c, d11, !out);
                    return typeof resource === "number" ? resource : child(out, buffer, { state: self.data.state, ...resource });
                },
                [d11 ? 5 : 73]: (c, self) => {
                    const out = argument(c, 3);
                    const resource = readTexture(c, !out, d11);
                    return typeof resource === "number" ? resource : child(out, texture, { state: self.data.state, ...resource });
                },
                [d11 ? 7 : 75]: createView("sampled", srv),
                [d11 ? 9 : 76]: createView("target", view),
                [d11 ? 10 : 77]: createView("depth", depthView),
                [d11 ? 11 : 78]: (c, self) => {
                    const out = argument(c, 5);
                    try {
                        const elements = inputElements(c);
                        if (typeof elements === "number") return elements;
                        return child(out, layout, { state: self.data.state, elements });
                    } catch (error) {
                        if (error instanceof DxbcError) return E_INVALIDARG;
                        throw error;
                    }
                },
                [d11 ? 12 : 79]: createShader("vertex"),
                [d11 ? 15 : 82]: createShader("pixel"),
                [d11 ? 23 : 86]: (c, self) => {
                    const out = argument(c, 2);
                    if (!out) return E_POINTER;
                    const result = readSampler(c);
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
                    memory.set64(out, obj.address);
                    return 0;
                },
                [d11 ? 38 : 94]: (_, self) => self.data.state.flags,
                [d11 ? 39 : 63]: (_, self) => self.data.state.sink.removed ? DEVICE_REMOVED : 0,
            });

        function create(c: Win64Call, withSwap: boolean): number | void {
            const sdkArg = d11 ? 6 : api === 101 ? 5 : 4;
            const swapDesc = withSwap ? c.arg(sdkArg + 1) : 0n;
            const swapOut = withSwap ? c.arg(sdkArg + 2) : 0n;
            const deviceArg = sdkArg + (withSwap ? 3 : 1);
            const deviceOut = c.arg(deviceArg);
            const levelOut = d11 ? c.arg(deviceArg + 1) : 0n;
            const contextOut = d11 ? c.arg(deviceArg + 2) : 0n;
            let badAddress = false, overlap = false;
            const outputs = [[swapOut, 8], [deviceOut, 8], [levelOut, 4], [contextOut, 8]] as const;
            for (let i = 0; i < outputs.length; ++i) {
                const [out, size] = outputs[i];
                if (!out) continue;
                if (!memory.valid(out, size, WRITE)) badAddress = true;
                else memory.bytes(out, size, WRITE).fill(0);
                // Aliased results would lose a newly published reference before the caller could release it.
                for (let j = 0; j < i; ++j) {
                    const [other, length] = outputs[j];
                    if (other && other < out + BigInt(size) && out < other + BigInt(length)) overlap = true;
                }
            }
            if (badAddress) return E_POINTER;
            if (overlap) return E_INVALIDARG;
            if (!d11 && (!deviceOut || withSwap && !swapOut)) return E_INVALIDARG;
            if (swapOut && !swapDesc) return E_INVALIDARG;
            if (c.u32(sdkArg) !== (d11 ? 7 : api === 101 ? 32 : 29)) return E_INVALIDARG;
            if (d11 && c.arg(0) && c.u32(1) !== 0) return E_INVALIDARG;
            const flags = c.u32(3);
            if (c.arg(0) || c.arg(2) || c.u32(1) !== (d11 ? 1 : 0) || flags & ~0x21) return UNSUPPORTED;
            const level = featureLevel(c, api);
            if (level & 0x80000000) return level;
            const descriptor = swapOut ? memory.bytes(swapDesc, 72).slice() : undefined;
            const acquired = "acquireDevice" in source ? source.acquireDevice() : source;
            // Only captured arguments survive parking. Other guest threads can run before DXBC loads.
            if (acquired instanceof Promise) {
                if (!park) return UNSUPPORTED;
                park(acquired.then(sink => {
                    for (const [out, size] of outputs) if (out && !memory.valid(out, size, WRITE)) return E_POINTER;
                    return publishDevice(sink, flags, level, descriptor, swapOut, deviceOut, levelOut, contextOut);
                }));
                return;
            }
            return publishDevice(acquired, flags, level, descriptor, swapOut, deviceOut, levelOut, contextOut);
        }
        function publishDevice(sink: D3D1xSink | number, flags: number, level: number, descriptor: Uint8Array | undefined,
            swapOut: bigint, deviceOut: bigint, levelOut: bigint, contextOut: bigint): number {
            if (typeof sink === "number") return sink;
            if (sink.removed) return DEVICE_REMOVED;
            const target = descriptor ? prepareSwap(descriptor, api, sink) : undefined;
            if (typeof target === "number") return target;
            if (levelOut) memory.set32(levelOut, level);
            if (!swapOut && !deviceOut && !contextOut) return 1;
            const state: State = {
                api, flags, sink, featureLevel: level, bindings: {}, topology: 0, stride: 0, offset: 0,
                indexFormat: 0, indexOffset: 0, slots: {}, inputs: {}, samplers: new Map(),
                owner: undefined!, textureType: texture, states: new Map(),
            };
            state.owner = com.create(device, { state });
            if (context) {
                state.immediate = com.create(context, { state }, state.owner, true);
                if (contextOut) output(contextOut, state.immediate);
            }
            if (target) publishSwap(state, target, descriptor!, swapOut);
            if (deviceOut) memory.set64(deviceOut, state.owner.address);
            else com.release(state.owner);
            return 0;
        }

        const dll = d11 ? "d3d11.dll" : api === 101 ? "d3d10_1.dll" : "d3d10.dll";
        for (const withSwap of [false, true]) {
            const name = (d11 ? "D3D11" : "D3D10") + "CreateDevice" + (withSwap ? "AndSwapChain" : "") + (api === 101 ? "1" : "");
            imports.define(dll, name, c => {
                try {
                    return create(c, withSwap);
                } catch (error) {
                    if (!(error instanceof Win64AccessViolation)) throw error;
                    invalid(error.message);
                    return E_POINTER;
                }
            });
        }
    }
    register(100);
    register(101);
    register(110);
    return stats;
}

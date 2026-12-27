import type { D3D1xDraw, D3D1xElement, D3D1xSink, D3D1xTarget } from "../../backends/d3d1x/commands";
import { DxbcError, parseDxbc, parseDxbcShader } from "../../backends/d3d1x/dxbc";
import { dxgiTargetFormat, dxgiVertexSize } from "../../backends/d3d1x/formats";
import type { Win64Call, Win64Imports } from "./abi";
import { type ComMethods, type ComObject, type ComType, E_INVALIDARG, E_POINTER, Win64Com } from "./com";
import { Win64AccessViolation, Win64Memory, WRITE } from "./memory";

const INVALID_CALL = 0x887a0001, UNSUPPORTED = 0x887a0004;
const FL10 = 0xa000, FL10_1 = 0xa100, FL11 = 0xb000;
type Api = D3D1xTarget["api"];
type ObjectRef = ComObject<Payload>;
type Binding = "vs" | "ps" | "layout" | "buffer" | "view";

interface State {
    owner: ObjectRef;
    immediate?: ObjectRef;
    api: Api;
    featureLevel: number;
    flags: number;
    bindings: Partial<Record<Binding, ObjectRef>>;
    viewport?: D3D1xDraw["viewport"];
    topology: number;
    stride: number;
    offset: number;
}

interface Payload {
    state: State;
    target?: D3D1xTarget;
    texture?: ObjectRef;
    descriptor?: Uint8Array;
    bytes?: Uint8Array;
    elements?: D3D1xElement[];
}

const bindings: Binding[] = ["vs", "ps", "layout", "buffer", "view"];

// DXGI_SWAP_CHAIN_DESC contains an aligned HWND at byte 48 on Win64.
function readTarget(desc: DataView, api: Api): D3D1xTarget | number {
    const width = desc.getUint32(0, true), height = desc.getUint32(4, true);
    const format = desc.getUint32(16, true);
    if (!width || !height || !desc.getBigUint64(48, true) || !(desc.getUint32(36, true) & 0x20)) return INVALID_CALL;
    if (!dxgiTargetFormat(format) || width > 8192 || height > 8192 ||
        desc.getUint32(28, true) !== 1 || desc.getUint32(32, true) !== 0 ||
        desc.getUint32(40, true) !== 1 || !desc.getUint32(56, true) ||
        desc.getUint32(60, true) !== 0 || desc.getUint32(64, true) !== 0) return UNSUPPORTED;
    return { api, width, height, format };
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

export function installD3D1x(imports: Win64Imports, memory: Win64Memory, sink: D3D1xSink) {
    const stats = {
        get liveObjects(): number { return com.liveObjects; },
        get created(): number { return com.created; },
        get released(): number { return com.released; },
        draws: 0, clears: 0, presents: 0, invalidCalls: 0, lastError: "",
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
        state.viewport = undefined;
        state.stride = state.offset = state.topology = 0;
    }
    function destroy(obj: ObjectRef): void {
        const { state, texture } = obj.data;
        if (obj === state.owner) {
            clearState(state);
            if (state.immediate) com.drop(state.immediate);
        } else if (state.api !== 110) {
            for (const key of bindings) if (state.bindings[key] === obj) bind(state, key);
        }
        if (texture) com.drop(texture);
    }
    const com = new Win64Com<Payload>(imports, memory, destroy, invalid);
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
    const swap = com.define("IDXGISwapChain", [
        "310d36a0-d2e7-4c0a-aa04-6a9d23b8886a", "3d3e0379-f9de-4d58-bb6c-18d62992f1a6",
        "aec22fb8-76f3-4639-9be0-28eb43a67a2e",
    ], 18, {
        7: (c, self) => com.query(self.data.state.owner, c.arg(1), c.arg(2)),
        8: (c, self) => {
            const interval = c.u32(1), flags = c.u32(2);
            if (interval > 4 || flags & ~1) return INVALID_CALL;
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
                const { width, height, format } = self.data.target!;
                const desc = memory.view(c.arg(1), 44, WRITE);
                [width, height, 1, 1, format, 1, 0, 0, 0x20, 0, 0].forEach((v, i) => desc.setUint32(i * 4, v, true));
            },
        });
        const view = defineChild("RenderTargetView", 9, [
            d11 ? "dfdba067-0b8d-4865-875b-d7b4516cc164" : iid10("08"),
            d11 ? "839d1216-bb2e-412b-b7f4-a9dbebe08ed1" : "c902b03f-60a7-49ba-9936-2a3ab37a7e33",
        ], {
            7: (c, self) => output(c.arg(1), self.data.texture!),
            8: (c, self) => {
                memory.bytes(c.arg(1), 20, WRITE).fill(0);
                memory.set32(c.arg(1), self.data.target!.format);
                memory.set32(c.arg(1) + 4n, 4);
            },
        });
        const buffer = defineChild("Buffer", d11 ? 11 : 13, [
            d11 ? "48570b85-d1ee-4fcd-a250-eb350722b037" : iid10("02"), resource,
        ], {
            7: c => memory.set32(c.arg(1), 1),
            [d11 ? 10 : 12]: (c, self) => memory.bytes(c.arg(1), d11 ? 24 : 20, WRITE).set(self.data.descriptor!),
        });
        const vs = defineChild("VertexShader", 7, [d11 ? "3b301d64-d678-4289-8897-22f8928b72f3" : iid10("0a")]);
        const ps = defineChild("PixelShader", 7, [d11 ? "ea82e40d-51dc-4f33-93d4-db7c9125ae8c" : "4968b601-9d00-4cde-8346-8e7f675819b6"]);
        const layout = defineChild("InputLayout", 7, [d11 ? "e4819ddc-4cf0-4025-bd26-5de82a3e07b7" : iid10("0b")]);
        const types = { vs, ps, layout, buffer, view };

        function lookup(state: State, ptr: bigint, type: ComType): ObjectRef | undefined {
            const value = com.get(ptr);
            if (value?.type === type && value.refs && value.data.state === state) return value;
        }
        function set(state: State, key: Binding, ptr: bigint): void {
            const obj = ptr ? lookup(state, ptr, types[key]) : undefined;
            if (ptr && !obj) return invalid("Invalid " + types[key].name);
            bind(state, key, obj);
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
                    const { bytes, shader } = parseDxbcShader(memory.bytes(c.arg(1), Number(c.arg(2))), stage);
                    if (shader.major === 5 && state.featureLevel < FL11 ||
                        shader.major === 4 && shader.minor === 1 && state.featureLevel < FL10_1) return E_INVALIDARG;
                    return child(out, stage === "vertex" ? vs : ps, { state, bytes });
                } catch (error) {
                    if (error instanceof DxbcError) return E_INVALIDARG;
                    throw error;
                }
            };
        }

        const commands: ComMethods<Payload> = {
            [d11 ? 9 : 5]: setShader("ps"),
            [d11 ? 11 : 7]: setShader("vs"),
            [d11 ? 13 : 9]: (c, self) => {
                const vertexCount = c.u32(1), firstVertex = c.u32(2);
                if (!vertexCount) return;
                const { bindings: b, stride, offset, topology, viewport: vp } = self.data.state;
                const target = b.view?.data.target;
                const vertices = b.buffer?.data.bytes, elements = b.layout?.data.elements;
                const vertexShader = b.vs?.data.bytes, pixelShader = b.ps?.data.bytes;
                if (!target || !vertexShader || !pixelShader || !vertices || !elements || !vp || !topology) {
                    return invalid("Incomplete Draw state");
                }
                if (!vp[2] || !vp[3]) return;
                if (vp[0] + vp[2] > target.width || vp[1] + vp[3] > target.height ||
                    elements.some(element => {
                        const end = element.offset + dxgiVertexSize(element.format);
                        return end > stride || offset + (firstVertex + vertexCount - 1) * stride + end > vertices.length;
                    })) return invalid("Unsupported viewport or vertex fetch range");
                sink.draw(target, { vertexShader, pixelShader, vertices, elements, viewport: vp, stride, offset,
                    topology, firstVertex, vertexCount });
                ++stats.draws;
            },
            [d11 ? 17 : 11]: (c, self) => set(self.data.state, "layout", c.arg(1)),
            [d11 ? 18 : 12]: (c, self) => {
                if (!c.u32(2)) return;
                if (c.u32(1) !== 0 || c.u32(2) !== 1) return invalid("Only vertex stream 0 is supported");
                const ptr = memory.u64(c.arg(3));
                const stride = memory.u32(c.arg(4)), offset = memory.u32(c.arg(5));
                if (ptr && (!stride || stride > 2048 || stride % 4 || offset % 4)) return invalid("Invalid vertex stride or offset");
                const { state } = self.data;
                set(state, "buffer", ptr);
                state.stride = stride;
                state.offset = offset;
            },
            [d11 ? 24 : 18]: (c, self) => {
                const topology = c.u32(1);
                if (topology > 5) return invalid("Unsupported primitive topology");
                self.data.state.topology = topology;
            },
            [d11 ? 33 : 24]: (c, self) => {
                if (c.u32(1) > 1 || c.arg(3)) return invalid("Multiple targets and depth views are unsupported");
                set(self.data.state, "view", c.u32(1) ? memory.u64(c.arg(2)) : 0n);
            },
            [d11 ? 44 : 30]: (c, self) => {
                const count = c.u32(1);
                if (count > 1) return invalid("Multiple viewports are unsupported");
                self.data.state.viewport = count ? viewport(c, d11) : undefined;
                if (count && !self.data.state.viewport) invalid("Unsupported viewport");
            },
            [d11 ? 50 : 35]: (c, self) => {
                const target = lookup(self.data.state, c.arg(1), view)?.data.target;
                if (!target) return invalid("Invalid render target view");
                const rgba = memory.view(c.arg(2), 16);
                sink.clear(target, [rgba.getFloat32(0, true), rgba.getFloat32(4, true),
                    rgba.getFloat32(8, true), rgba.getFloat32(12, true)]);
                ++stats.clears;
            },
            [d11 ? 110 : 69]: (_, self) => clearState(self.data.state),
        };

        const context = d11 ? defineChild("DeviceContext", 115, ["c0bfa96c-e089-44fb-8eaf-26f8796190da"], commands) : undefined;
        const deviceIds = d11 ? ["db6f6ddb-ac77-4e88-8253-819df9bbf140"] : [iid10("0f")];
        if (api === 101) deviceIds.push(iid10("8f"));
        const device = com.define(prefix + (api === 101 ? "Device1" : "Device"), deviceIds,
            d11 ? 43 : api === 101 ? 101 : 98, {
                ...(!d11 ? commands : {}),
                [d11 ? 3 : 71]: (c, self) => {
                    const out = argument(c, 3);
                    const desc = memory.bytes(c.arg(1), d11 ? 24 : 20).slice();
                    const size = memory.u32(c.arg(1)), usage = memory.u32(c.arg(1) + 4n);
                    if (!size || usage === 1 && !c.arg(2)) return E_INVALIDARG;
                    if (usage > 1 || memory.u32(c.arg(1) + 8n) !== 1 || memory.u32(c.arg(1) + 12n) ||
                        memory.u32(c.arg(1) + 16n) || !c.arg(2)) return UNSUPPORTED;
                    const data = memory.view(c.arg(2), 16).getBigUint64(0, true);
                    if (!data) return E_INVALIDARG;
                    const bytes = memory.bytes(data, size);
                    if (!out) return 1;
                    return child(out, buffer, { state: self.data.state, bytes: bytes.slice(), descriptor: desc });
                },
                [d11 ? 9 : 76]: (c, self) => {
                    const out = argument(c, 3);
                    const { state } = self.data;
                    const resource = lookup(state, c.arg(1), texture);
                    if (!resource) return E_INVALIDARG;
                    const target = resource.data.target!;
                    if (c.arg(2)) {
                        const desc = memory.view(c.arg(2), 20);
                        const format = desc.getUint32(0, true);
                        if (format && format !== target.format || desc.getUint32(4, true) !== 4 ||
                            desc.getUint32(8, true)) return E_INVALIDARG;
                    }
                    return child(out, view, { state, texture: resource, target });
                },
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
                [d11 ? 38 : 94]: (_, self) => self.data.state.flags,
                ...(d11 ? {
                    37: (_: Win64Call, self: ObjectRef) => self.data.state.featureLevel,
                    40: (c: Win64Call, self: ObjectRef) => output(c.arg(1), self.data.state.immediate!),
                } : api === 101 ? { 100: (_: Win64Call, self: ObjectRef) => self.data.state.featureLevel } : {}),
            });

        function create(c: Win64Call, withSwap: boolean): number {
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
            const target = swapOut ? readTarget(memory.view(swapDesc, 72), api) : undefined;
            if (typeof target === "number") return target;
            if (levelOut) memory.set32(levelOut, level);
            if (!swapOut && !deviceOut && !contextOut) return 1;
            const state: State = {
                api, flags, featureLevel: level, bindings: {}, topology: 0, stride: 0, offset: 0,
                owner: undefined!,
            };
            state.owner = com.create(device, { state });
            if (context) {
                state.immediate = com.create(context, { state }, state.owner, true);
                if (contextOut) output(contextOut, state.immediate);
            }
            if (target) {
                const back = com.create(texture, { state, target }, state.owner, true);
                const descriptor = memory.bytes(swapDesc, 72).slice();
                const chain = com.create(swap, { state, target, texture: back, descriptor }, state.owner);
                memory.set64(swapOut, chain.address);
            }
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

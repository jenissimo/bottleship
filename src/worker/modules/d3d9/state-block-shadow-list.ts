/**
 * The guest-memory half of a state block: which setter-shadow slots it covers and the values it
 * holds for them (layout: writeShadowListTrampoline in capture-trampolines.ts).
 *
 * Capture and Apply are ring entries, performed when the ring drains, while the shadow tables are
 * compared when the guest calls a setter. Their trampolines therefore move the values between the
 * tables and this list at call time, which keeps the tables equal to the state the guest has set
 * so far. Without the list the only safe answer is to stop skipping from an Apply to the next
 * drain, and a title that brackets every material with Capture/Apply then never skips at all.
 *
 * The list is a copy. `D3D9StateBlockData` stays the state of record, and every Capture that runs
 * in JS rewrites the list from the device.
 */

import { Mem } from '../../core/memory/mem-accessor';
import { System } from '../../core/system';
import type { D3D9Device } from '../../backends/webgpu/d3d9/d3d9-device';
import type { D3D9StateBlockData, StateBlockEntry } from '../../backends/webgpu/d3d9/d3d9-state-block';
import { SHADOW_LIST_HEADER } from './capture-trampolines';
import { D3D9EX_SHADOWED_SETTERS, isD3D9SplitReplay, textureStageShadowSlot } from './shared-state';

/** Free dword of the state block's COM object that points at its list (0 = none). d3d9 keeps
 *  only the vtable (+0) and the reference count (+4) in the object. */
export const D3D9_STATE_BLOCK_SHADOW_LIST_OFFSET = 8;

/** Consecutive pairs of the list, filled from one entry. */
interface ShadowListRun {
    /** Address of the first pair's value word. */
    valueAddr: number;
    count: number;
    read(device: D3D9Device, i: number): number;
}

interface ShadowList {
    addr: number;
    size: number;
    /** The system pool the block came from: a process reset rewinds it and the address expires. */
    generation: number | undefined;
    /** The entry array the pairs were built from. */
    source: StateBlockEntry[];
    runs: ShadowListRun[];
}

// @transient(rebuilt at the next Apply or Capture of a restored block)
const lists = new WeakMap<D3D9StateBlockData, ShadowList>();

interface ShadowDispatcher {
    getShadowTrampolineInfo?: (dll: string, fn: string) => { shadowBase: number; slotCount: number } | null;
}

/** The shadow slots an entry restores, starting at `slot`. */
interface ShadowTarget {
    fn: string;
    slot: number;
    count: number;
    /** What the entry holds, and what the device holds now, for the i-th slot. */
    value(i: number): number;
    read(device: D3D9Device, i: number): number;
}

const one = (fn: string, slot: number, value: number, read: (device: D3D9Device) => number): ShadowTarget =>
    ({ fn, slot, count: 1, value: () => value, read });

function constants(
    fn: string, start: number, data: Float32Array, bank: (device: D3D9Device) => Uint32Array,
): ShadowTarget {
    const bits = new Uint32Array(data.buffer, data.byteOffset, data.length);
    const slot = start * 4;
    return { fn, slot, count: bits.length, value: i => bits[i]!, read: (device, i) => bank(device)[slot + i]! };
}

/** null = nothing the entry restores is shadowed. */
function shadowTarget(e: StateBlockEntry): ShadowTarget | null {
    switch (e.op) {
        case 'renderState': {
            const { state } = e;
            return one('IDirect3DDevice9_SetRenderState', state, e.value, d => d.getRenderState(state));
        }
        case 'samplerState': {
            const { sampler, type } = e;
            if (sampler < 0 || sampler >= 16 || type < 0 || type >= 16) return null;
            return one('IDirect3DDevice9_SetSamplerState', (sampler << 4) | type, e.value, d => d.getSamplerState(sampler, type));
        }
        case 'textureStageState': {
            const { stage, type } = e;
            const slot = textureStageShadowSlot(stage, type);
            if (slot < 0) return null;
            return one('IDirect3DDevice9_SetTextureStageState', slot, e.value, d => d.getTextureStageState(stage, type));
        }
        case 'texture': {
            const { stage } = e;
            if (stage < 0 || stage >= 16) return null;
            return one('IDirect3DDevice9_SetTexture', stage, e.texPtr, d => d.getBoundTexturePtr(stage));
        }
        case 'vertexShader':
            return one('IDirect3DDevice9_SetVertexShader', 0, e.handle, d => d.getVertexShaderComPtr());
        case 'pixelShader':
            return one('IDirect3DDevice9_SetPixelShader', 0, e.handle, d => d.getPixelShaderComPtr());
        case 'vertexShaderConstantF':
            return constants('IDirect3DDevice9_SetVertexShaderConstantF', e.start, e.data, d => d.vertexConstantWords);
        case 'pixelShaderConstantF':
            return constants('IDirect3DDevice9_SetPixelShaderConstantF', e.start, e.data, d => d.pixelConstantWords);
        default:
            return null;
    }
}

const listSize = (pairs: number): number => SHADOW_LIST_HEADER + pairs * 8;

/** Build the block's list and publish it in the COM object. No-op for a block that has one.
 *  `entries` hold the block's values only until its first Capture (a WASM-backed block refreshes
 *  them elsewhere), so a later caller passes the device it has just captured or applied. */
export function attachStateBlockShadowList(sbPtr: number, data: D3D9StateBlockData, device?: D3D9Device): void {
    if (lists.has(data)) return;
    const process = System.getInstance().process;
    const dispatcher = process?.dispatcher as unknown as ShadowDispatcher | undefined;
    if (!process || typeof dispatcher?.getShadowTrampolineInfo !== 'function') return;

    const parts: Array<{ base: number; count: number; target: ShadowTarget }> = [];
    let pairs = 0;
    for (const entry of data.entries) {
        const target = shadowTarget(entry);
        if (!target) continue;
        // An Ex device compares against its own tables, and both kinds are kept in step.
        for (const fn of [target.fn, D3D9EX_SHADOWED_SETTERS[target.fn]!]) {
            const table = dispatcher.getShadowTrampolineInfo('d3d9', fn);
            const count = table ? Math.min(target.count, table.slotCount - target.slot) : 0;
            if (count <= 0) continue;
            parts.push({ base: table!.shadowBase + target.slot * 4, count, target });
            pairs += count;
        }
    }

    const size = listSize(pairs);
    const addr = process.memory.allocSystemBlock(size) >>> 0;
    const mem = process.getCurrentMemory();
    const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
    const runs: ShadowListRun[] = [];
    view.setUint32(addr, data.devicePtr >>> 0, true);
    view.setUint32(addr + 4, pairs, true);
    let at = addr + SHADOW_LIST_HEADER;
    for (const { base, count, target } of parts) {
        runs.push({ valueAddr: at + 4, count, read: target.read });
        for (let i = 0; i < count; i++, at += 8) {
            view.setUint32(at, base + i * 4, true);
            view.setUint32(at + 4, (device ? target.read(device, i) : target.value(i)) >>> 0, true);
        }
    }
    lists.set(data, { addr, size, generation: process.memory.systemPoolGeneration, source: data.entries, runs });
    Mem.writeUint32(sbPtr + D3D9_STATE_BLOCK_SHADOW_LIST_OFFSET, addr);
}

/** Drop the list a restored block came back with: it names the tables of the session that saved
 *  it, and the dispatcher re-emits those after d3d9 restores its objects. */
export function dropRestoredShadowList(sbPtr: number): void {
    const at = sbPtr + D3D9_STATE_BLOCK_SHADOW_LIST_OFFSET;
    const saved = Mem.readUint32(at) ?? 0;
    if (saved === 0) return;
    Mem.writeUint32(at, 0);
    System.getInstance().process?.memory.freeSystemBlock(saved, listSize(Mem.readUint32(saved + 4) ?? 0));
}

/** The block's list goes back to the pool; the object stops naming it first. */
export function detachStateBlockShadowList(sbPtr: number, data: D3D9StateBlockData): void {
    const list = lists.get(data);
    if (!list) return;
    lists.delete(data);
    const memory = System.getInstance().process?.memory;
    if (!memory || memory.systemPoolGeneration !== list.generation) return;
    Mem.writeUint32(sbPtr + D3D9_STATE_BLOCK_SHADOW_LIST_OFFSET, 0);
    memory.freeSystemBlock(list.addr, list.size);
}

/** IDirect3DStateBlock9::Capture on the device, plus the list. Every JS route to Capture ends
 *  here: a Capture whose trampoline could not copy left the list marked stale. */
export function captureStateBlock(sbPtr: number, data: D3D9StateBlockData, device: D3D9Device): number {
    const hr = device.captureStateBlockData(data);
    // The list is guest memory: the front's, never the split render twin's.
    if (isD3D9SplitReplay()) return hr;
    if (lists.get(data)?.source !== data.entries) detachStateBlockShadowList(sbPtr, data);
    const list = lists.get(data);
    if (!list) {
        attachStateBlockShadowList(sbPtr, data, device);
        return hr;
    }
    // Our own block, once per Capture of every material: one view for the whole list.
    const mem = System.getInstance().process?.getCurrentMemory();
    if (!mem) return hr;
    const view = new DataView(mem.buffer, mem.byteOffset, mem.byteLength);
    for (const run of list.runs) {
        for (let i = 0; i < run.count; i++) view.setUint32(run.valueAddr + i * 8, run.read(device, i) >>> 0, true);
    }
    view.setUint32(list.addr, data.devicePtr >>> 0, true);
    return hr;
}

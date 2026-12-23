/** D3D8 buffers have public COM references and separate device/state-block ownership. */
import type { D3D8DeviceAdapter } from "../../backends/webgpu/d3d8/d3d8-device-adapter";
import { System } from "../../core/system";
import { freeComObject } from "../../core/com/com-memory";
import { forgetComObject, getComRefCount, releaseComRef, resourceToDevice } from "./shared-state";
import { d3d8Census } from "./census";
import { retireBufferStorage } from "../d3d-common/guest-buffer-lock";

export type BufferKind = "vb" | "ib";

export function retainBuffer(device: D3D8DeviceAdapter, kind: BufferKind, ptr: number): void {
    device.addBufferInternalRef(kind, ptr);
}

export function releaseBuffer(device: D3D8DeviceAdapter, kind: BufferKind, ptr: number): void {
    if (device.dropBufferInternalRef(kind, ptr)) retireBuffer(device, kind, ptr);
}

function retireBuffer(device: D3D8DeviceAdapter, kind: BufferKind, ptr: number): void {
    // The public count is the front's: a render twin is told every retirement as the front's
    // recorded destroyBuffer, the nested ones included (split.ts nestedRecorded).
    if (device.role === "render") return;
    if (!device.bufferUnreferenced(kind, ptr) || getComRefCount(ptr) !== 0) return;
    d3d8Census.destroys++;
    retireBufferStorage(ptr);
    device.destroyBuffer(kind, ptr);
    const process = System.getInstance().process;
    resourceToDevice.delete(ptr);
    forgetComObject(ptr);
    if (process) freeComObject(process.memory, ptr);
}

export function releaseBufferReference(ptr: number, kind: BufferKind): number {
    // Keep the public zero count available for GetStreamSource/GetIndices to AddRef again.
    const refs = releaseComRef(ptr, true);
    if (refs === undefined) return 1;
    const device = resourceToDevice.get(ptr);
    if (refs === 0 && device) retireBuffer(device, kind, ptr);
    return refs;
}

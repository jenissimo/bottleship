/**
 * Vertex/index buffer Lock answered in guest code, shared by D3D8 and D3D9.
 *
 * A buffer's storage is one guest allocation from Create to the end of its COM block, so the
 * pointer a Lock returns is `storage + Offset` and needs no JS. Both modules keep the storage
 * in the buffer's COM block, where writeMappedLockTrampoline reads it.
 *
 * D3DLOCK_NOOVERWRITE is the caller's promise not to touch bytes that draws may still read;
 * DISCARD and a plain lock allow exactly that, so they trap and the ring drains first.
 * READONLY promises nothing about other writers and is rare enough to leave to the trap.
 */
import { Mem } from "../../core/memory/mem-accessor";
import type { MappedLockSpec } from "../d3d9/capture-trampolines";
import { D3DLOCK_DISCARD, D3DLOCK_NOOVERWRITE, D3DLOCK_READONLY } from "./lock-flags";

const STORAGE_BASE_OFFSET = 0x10;
const STORAGE_SIZE_OFFSET = 0x14;

export const GUEST_BUFFER_LOCK: Readonly<MappedLockSpec> = {
    baseField: STORAGE_BASE_OFFSET,
    sizeField: STORAGE_SIZE_OFFSET,
    needFlags: D3DLOCK_NOOVERWRITE,
    trapFlags: D3DLOCK_DISCARD | D3DLOCK_READONLY,
};

/** The size goes in last: until it is there every lock traps. */
export function publishBufferStorage(bufferPtr: number, storage: number, size: number): void {
    Mem.writeUint32(bufferPtr + STORAGE_BASE_OFFSET, storage >>> 0);
    Mem.writeUint32(bufferPtr + STORAGE_SIZE_OFFSET, size >>> 0);
}

/** Before the storage is freed: a stale pointer to the block must reach JS and be refused. */
export function retireBufferStorage(bufferPtr: number): void {
    Mem.writeUint32(bufferPtr + STORAGE_SIZE_OFFSET, 0);
}
